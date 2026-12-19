import { MAIN_GROUP_NAME } from './identity.js';
import type { runInstanceNclJson } from './ncl.js';
import { sameOnecliAppBoot, type OnecliAppBoot, type OnecliObservation } from './onecli.js';
import type { OnecliAgent } from './onecli-admin.js';
import type { OnecliRuntimeLayout } from './onecli-compose.js';
import { onecliUsesAgentGrants } from './pins.js';
import type { InstanceRuntimeConfig } from './service.js';
import { isRecord, optionalString, unwrapData } from './validation.js';

export async function publishedMainGroupId(
  runtime: InstanceRuntimeConfig,
  ncl: typeof runInstanceNclJson,
): Promise<string | undefined> {
  const profile = unwrapData(await ncl(runtime, ['gws-ea-profile', 'get']));
  return isRecord(profile) ? optionalString(profile.main_agent_group_id) : undefined;
}

export type OnecliBootReader = (layout: OnecliRuntimeLayout) => Promise<OnecliAppBoot>;

type MainAccess = { readonly kind: 'legacy' } | { readonly kind: 'grants'; readonly agentId: string };

interface MainAccessProbe {
  readonly layout: OnecliRuntimeLayout;
  readonly readBoot: OnecliBootReader;
  readonly mainGroupId: string;
  readonly listAgents: () => Promise<readonly OnecliAgent[]>;
  readonly check: (access: MainAccess) => Promise<string | undefined>;
}

async function accessProblem(probe: MainAccessProbe, version: string): Promise<string | undefined> {
  const matching = (await probe.listAgents()).filter((agent) => agent.identifier === probe.mainGroupId);
  const [agent] = matching;
  if (!agent) return 'Main has no OneCLI agent';
  if (matching.length > 1) return 'Several OneCLI agents claim main';
  if (agent.name !== MAIN_GROUP_NAME) return "Main's OneCLI agent is not named main";
  if (!onecliUsesAgentGrants(version)) {
    if (agent.secretMode !== 'all') {
      return `Main's OneCLI agent is granted ${agent.secretMode ?? 'unknown'} secrets, not all`;
    }
    return probe.check({ kind: 'legacy' });
  }
  if (agent.secretMode === 'all') return "Main's OneCLI agent is still in legacy all-secrets mode";
  return probe.check({ kind: 'grants', agentId: agent.id });
}

/** The deployed receipt can lag the app serving REST. Verify the same boot on both sides of every access check. */
export async function observeStableOnecli<T>(
  layout: OnecliRuntimeLayout,
  readBoot: OnecliBootReader,
  observe: (version: string) => Promise<T>,
): Promise<
  { readonly status: 'observed'; readonly value: T } | { readonly status: 'unknown'; readonly evidence: string }
> {
  const boot = () => readBoot(layout).catch(() => undefined);
  const before = await boot();
  if (!before) return { status: 'unknown', evidence: 'could not identify the running app' };
  const result = await observe(before.version).then(
    (value) => ({ status: 'observed' as const, value }),
    (error: unknown) => ({ status: 'failed' as const, error }),
  );
  const after = await boot();
  if (!after) return { status: 'unknown', evidence: 'could not recheck the running app' };
  if (!sameOnecliAppBoot(before, after)) return { status: 'unknown', evidence: 'app changed during checks' };
  if (result.status === 'failed') throw result.error;
  return result;
}

export async function observeMainAccess(probe: MainAccessProbe): Promise<OnecliObservation> {
  const result = await observeStableOnecli(probe.layout, probe.readBoot, (version) => accessProblem(probe, version));
  if (result.status === 'unknown') return { ...result, reason: "Cannot verify Main's OneCLI access" };
  return result.value ? { status: 'absent', reason: result.value } : { status: 'present' };
}
