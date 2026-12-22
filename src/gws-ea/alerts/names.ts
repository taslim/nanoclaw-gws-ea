/** What the operator calls each assistant. */
import { assistantFirstName } from '../assistant-name.js';
import type { ControlPlanePaths } from '../paths.js';
import { readRegistry } from '../registry.js';
import { loadInstanceRuntimeConfig } from '../service.js';

/** Undefined while the assistant is only partly created. */
async function profileName(paths: ControlPlanePaths, instanceId: string): Promise<string | undefined> {
  try {
    return assistantFirstName(await loadInstanceRuntimeConfig(paths.runtimeFile(instanceId)));
    // eslint-disable-next-line no-catch-all/no-catch-all -- The Workspace address names an assistant whose profile cannot be read.
  } catch {
    return undefined;
  }
}

/** Every registered assistant is considered, so two of one name are told apart wherever either is mentioned. */
export async function assistantNames(paths: ControlPlanePaths): Promise<(instanceId: string) => string> {
  const reservations = Object.values((await readRegistry(paths)).instances);
  const names = new Map(
    await Promise.all(
      reservations.map(
        async ({ instance_id: id, exclusive_resource_claims: claims }) =>
          [id, (await profileName(paths, id)) ?? claims.workspace_email] as const,
      ),
    ),
  );
  return (instanceId) => {
    const name = names.get(instanceId);
    if (name === undefined) return instanceId;
    const shared = [...names.values()].filter((other) => other === name).length > 1;
    return shared ? `${name} (${instanceId.slice(0, 8)})` : name;
  };
}
