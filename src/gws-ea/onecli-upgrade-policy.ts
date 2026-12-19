import { GwsEaError } from './types.js';
import { parseJson } from './validation.js';

/**
 * OneCLI 1.45.0, packages/api/src/services/policy-grant-conversion/convert.ts:
 * Grant conversion publishes from draft, dropping rate limits, network and
 * behavioral rules, and a blocking default. Secret grants have no Block or
 * approval modifier. Only connected accounts in the project's pool can get a
 * stack. A provider-wide restriction or scope-wide Allow cannot cover future
 * credentials. Compare enabled draft rules to the latest publication by
 * their effect, including identities and targets, regardless of per-copy IDs.
 * With no published generation the OSS legacy pass first turns non-blocklist
 * policy_rules into network rules and copies the organization's default.
 * Only IDs and fixed labels may leave Postgres. Rule contents stay in the CTE.
 */
export const POLICY_LOSS_QUERY = `
BEGIN READ ONLY;
WITH published AS (
  SELECT project_id, max(generation) AS generation
  FROM policy_rules_v2
  WHERE scope = 'project' AND status = 'published'
  GROUP BY project_id
), rules AS (
  SELECT r.project_id, r.status, r.id,
    CASE
      WHEN r.is_default AND r.action = 'block' THEN 'block-default'
      WHEN r.is_default OR r.source IN ('blocklist', 'default') THEN NULL
      -- Conversion can recompile existing grants too, without their rate counters.
      WHEN r.action = 'allow' AND r.rate_limit IS NOT NULL THEN 'rate-limit'
      WHEN r.source = 'grant' THEN NULL
      WHEN jsonb_typeof(r.conditions) = 'array' AND r.conditions <> '[]'::jsonb THEN 'behavioral'
      WHEN EXISTS (SELECT 1 FROM policy_rule_targets t WHERE t.rule_id = r.id AND t.kind = 'network') THEN 'network'
      WHEN (r.action = 'block' OR r.require_approval)
        AND EXISTS (SELECT 1 FROM policy_rule_targets t WHERE t.rule_id = r.id AND t.kind = 'secret') THEN 'secret-policy'
      WHEN r.action = 'allow' AND EXISTS (
        SELECT 1 FROM policy_rule_targets t WHERE t.rule_id = r.id AND (
          (t.kind = 'secret' AND t.secret_id IS NULL AND t.secret_scope IN ('project', 'organization'))
          OR (t.kind = 'app' AND t.app_provider IS NOT NULL AND t.app_connection_scope IN ('project', 'organization'))
        )
      ) THEN 'scope-based'
      WHEN (r.action = 'block' OR r.require_approval) AND EXISTS (
        SELECT 1 FROM policy_rule_targets t WHERE t.rule_id = r.id
          AND t.kind = 'app' AND t.app_provider IS NOT NULL AND t.app_connection_id IS NULL
      ) THEN 'provider-wide'
      -- Match the converter's project and organization pool. Even identical
      -- draft and published rules vanish if the named connection is absent.
      WHEN EXISTS (
        SELECT 1 FROM policy_rule_targets t WHERE t.rule_id = r.id AND t.kind = 'connection'
          AND NOT EXISTS (
            SELECT 1 FROM app_connections c WHERE c.id = t.app_connection_id AND c.status = 'connected'
              AND (c.project_id = r.project_id OR (c.scope = 'organization' AND c.organization_id = pr.organization_id))
          )
      ) THEN 'unavailable-connection'
    END AS loss,
    -- 1.42 selects defaults separately and renumbers priorities on publish.
    -- Count earlier rules with a different decision. Adjacent equivalent
    -- decisions can trade places, but crossing a Block, approval, session
    -- policy or separate rate counter can change which restriction applies.
    jsonb_build_array(
      row_number() OVER (PARTITION BY r.project_id, r.status, r.is_default ORDER BY r.priority, r.id)
        - row_number() OVER (
          PARTITION BY r.project_id, r.status, r.is_default, r.action, r.require_approval, r.conditions,
            CASE WHEN r.rate_limit IS NOT NULL THEN r.id END
          ORDER BY r.priority, r.id
        ),
      r.is_default, r.source, r.action, r.rate_limit, r.rate_limit_window, r.require_approval, r.conditions,
      ARRAY(
        SELECT jsonb_build_array(i.agent_id, i.agent_group_id, i.user_id, i.group_id)
        FROM policy_rule_identities i WHERE i.rule_id = r.id ORDER BY 1
      ),
      ARRAY(
        SELECT jsonb_build_array(
          t.kind, t.app_provider, t.app_connection_scope, t.app_connection_id,
          ARRAY(SELECT unnest(t.app_tools) ORDER BY 1),
          t.secret_id, t.secret_scope, t.host_pattern, t.path_pattern, t.method
        )
        FROM policy_rule_targets t WHERE t.rule_id = r.id ORDER BY 1
      )
    ) AS effect
  FROM policy_rules_v2 r LEFT JOIN published p USING (project_id)
  JOIN projects pr ON pr.id = r.project_id
  WHERE r.scope = 'project' AND r.enabled
    AND (r.status = 'draft' OR (r.status = 'published' AND r.generation = p.generation))
), risks AS (
  -- Disabling or deleting a published rule leaves only its published effect.
  -- Compare both directions, including a newly enabled or retargeted draft.
  SELECT project_id, status, id,
    CASE
      WHEN loss IS NOT NULL THEN loss
      WHEN count(*) FILTER (WHERE status = 'draft') OVER copies
        <> count(*) FILTER (WHERE status = 'published') OVER copies THEN 'unpublished'
    END AS kind
  FROM rules
  WINDOW copies AS (PARTITION BY project_id, effect)
  UNION ALL
  SELECT r.project_id, 'legacy', r.id, 'network'
  FROM policy_rules r LEFT JOIN published p USING (project_id)
  WHERE p.project_id IS NULL AND r.scope = 'project' AND r.enabled
    AND (r.metadata->>'type') IS DISTINCT FROM 'blocklist'
  UNION ALL
  SELECT pr.id, 'legacy', 'default', 'block-default'
  FROM projects pr JOIN organizations o ON o.id = pr.organization_id
  LEFT JOIN published p ON p.project_id = pr.id
  WHERE p.project_id IS NULL AND o.policy_mode = 'deny'
)
SELECT coalesce(json_agg(json_build_array(project_id, kind, status, id) ORDER BY project_id, status, id), '[]'::json)
FROM risks WHERE kind IS NOT NULL;
COMMIT;
`;

const UNREADABLE = 'onecli_policy_unreadable';
const RISKS = new Set([
  'network',
  'behavioral',
  'block-default',
  'rate-limit',
  'secret-policy',
  'scope-based',
  'provider-wide',
  'unavailable-connection',
  'unpublished',
]);
const identifier = (id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/u.test(id);

function affectedRule(row: unknown): { kind: string; description: string } {
  if (Array.isArray(row) && row.length === 4) {
    const [project, kind, status, rule]: unknown[] = row;
    if (
      identifier(project) &&
      identifier(rule) &&
      typeof kind === 'string' &&
      RISKS.has(kind) &&
      (status === 'draft' || status === 'published' || status === 'legacy')
    ) {
      return {
        kind,
        description:
          kind === 'unpublished'
            ? `project ${project}, unpublished change to ${status} rule ${rule}`
            : `project ${project}, ${status} ${kind} rule ${rule}`,
      };
    }
  }
  throw new GwsEaError(UNREADABLE, 'OneCLI returned an invalid policy record.');
}

/** No output, partial output and an unreadable schema are not evidence that conversion is safe. */
export function assertConvertiblePolicies(output: string): void {
  const risks = parseJson(output, 'OneCLI policy inspection', UNREADABLE);
  if (!Array.isArray(risks)) throw new GwsEaError(UNREADABLE, 'OneCLI policy inspection did not return a list.');
  if (risks.length === 0) return;
  const rules = risks.map(affectedRule);
  const scopeAdvice = rules.some(({ kind }) => kind === 'scope-based')
    ? 'Scope-based rules would stop covering future credentials. Publish explicit grants for individual secrets and connections in 1.42 before retrying. '
    : '';
  const providerAdvice = rules.some(({ kind }) => kind === 'provider-wide')
    ? 'Provider-wide restrictions would stop protecting future connections. '
    : '';
  const connectionAdvice = rules.some(({ kind }) => kind === 'unavailable-connection')
    ? 'A rule names a connection that is disconnected or outside the project’s connection pool. '
    : '';
  throw new GwsEaError(
    'onecli_policy_loss',
    `OneCLI grant conversion would change policy for ${rules.map(({ description }) => description).join(' and ')}. ` +
      scopeAdvice +
      providerAdvice +
      connectionAdvice +
      'Publish or discard pending edits in legacy OneCLI. Replace protections that conversion would drop before retrying. If that is not possible, stay on the current release.',
  );
}
