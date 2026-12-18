import { GwsEaError } from './types.js';
import { parseJson } from './validation.js';

/**
 * OneCLI 1.45.0, packages/api/src/services/policy-grant-conversion/convert.ts:
 * grant conversion publishes from draft, discards network/behavioral rules and
 * resets a blocking project default. Inspect the latest active generation too.
 * With no published generation the OSS legacy pass first turns non-blocklist
 * policy_rules into network rules and copies the organization's default.
 * Only IDs and fixed labels may leave Postgres. Never select rule contents.
 */
export const POLICY_LOSS_QUERY = `
BEGIN READ ONLY;
WITH published AS (
  SELECT project_id, max(generation) AS generation
  FROM policy_rules_v2
  WHERE scope = 'project' AND status = 'published'
  GROUP BY project_id
), risks AS (
  SELECT r.project_id, r.status, r.id,
    CASE
      WHEN r.is_default AND r.action = 'block' THEN 'block-default'
      WHEN r.is_default OR r.source IN ('blocklist', 'default', 'grant') THEN NULL
      WHEN jsonb_typeof(r.conditions) = 'array' AND r.conditions <> '[]'::jsonb THEN 'behavioral'
      WHEN EXISTS (SELECT 1 FROM policy_rule_targets t WHERE t.rule_id = r.id AND t.kind = 'network') THEN 'network'
    END AS kind
  FROM policy_rules_v2 r LEFT JOIN published p USING (project_id)
  WHERE r.scope = 'project' AND r.enabled
    AND (r.status = 'draft' OR (r.status = 'published' AND r.generation = p.generation))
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
const identifier = (id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/u.test(id);

function affectedRule(row: unknown): string {
  if (Array.isArray(row) && row.length === 4) {
    const [project, kind, status, rule]: unknown[] = row;
    if (
      identifier(project) &&
      identifier(rule) &&
      (kind === 'network' || kind === 'behavioral' || kind === 'block-default') &&
      (status === 'draft' || status === 'published' || status === 'legacy')
    ) {
      return `project ${project}, ${status} ${kind} rule ${rule}`;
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
  throw new GwsEaError(
    'onecli_policy_loss',
    `OneCLI grant conversion would discard ${rules.join(' and ')}. ` +
      'Replace them with equivalent protections and publish the changes in legacy OneCLI before retrying. If that is not possible, stay on the current release.',
  );
}
