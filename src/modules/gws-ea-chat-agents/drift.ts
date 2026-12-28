import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { AnchoredDir } from '../../anchored-dir.js';
import { getGroupCapabilities, MCP_SERVERS_CAPABILITY, parseStoredCapabilities } from '../../capabilities.js';
import { GROUPS_DIR } from '../../config.js';
import { parseSkillSelection } from '../../container-config.js';
import { getAgentGroup } from '../../db/agent-groups.js';
import { getContainerConfig } from '../../db/container-configs.js';
import { getProviderHostContract } from '../../provider-contracts/index.js';
import { resolveProviderName } from '../../providers/provider-name.js';
import { groupSkillsOverlayDir } from '../../templates/create-agent.js';
import { hasBrowserAccess } from '../gws-ea-browser/access.js';
import { sealedGatewayDrift } from '../gws-ea-sealed-gateway/gateway.js';
import { mayObtainPrincipalPage, PRINCIPAL_PAGES_CAPABILITY } from '../gws-ea-web/page-link.js';
import { CHAT_AGENT } from './gateway.js';
import { expectedJobMcpServers, listJobOperatorSecretIds } from './operator-grants.js';
import {
  CHAT_SHARED_SKILLS,
  EXTERNAL_CHAT_CAPABILITIES,
  EXTERNAL_CHAT_PLUGIN,
  JOB_CHAT_CAPABILITIES,
  JOB_CHAT_PLUGIN,
} from './shape.js';

function sameKeys(held: readonly string[], wanted: readonly string[]): boolean {
  return (
    held.length === wanted.length && new Set(held).size === held.length && held.every((key) => wanted.includes(key))
  );
}

function carries(raw: string, empty: 'array' | 'object'): boolean {
  try {
    const value: unknown = JSON.parse(raw);
    return empty === 'array'
      ? !Array.isArray(value) || value.length !== 0
      : typeof value !== 'object' || value === null || Array.isArray(value) || Object.keys(value).length !== 0;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return true;
  }
}

function directories(directory: string): string[] {
  if (!fs.existsSync(directory)) return [];
  return fs
    .readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map((entry) => entry.name);
}

function errorCode(error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code) return code;
  const cause = (error as { cause?: NodeJS.ErrnoException } | null)?.cause;
  return cause?.code;
}

/**
 * A job agent keeps group-scoped provider state, so spawn-time `syncSharedSkillLinks`
 * writes the approved `CHAT_SHARED_SKILLS` symlinks (`/app/skills/<name>`) into the
 * same `.claude-shared/skills` directory that holds stamped plugin skills. Reject any
 * real directory, unapproved symlink, tampered target, or symlinked ancestor; for
 * session-sealed `external-chat`, the group-level directory must remain empty.
 */
function hasUnexpectedOverlaySkills(groupId: string, kind: 'external-chat' | 'job'): boolean {
  const overlay = groupSkillsOverlayDir(groupId);
  const root = path.dirname(path.dirname(overlay));
  let dir: AnchoredDir | null;
  try {
    dir = AnchoredDir.open(root, ['.claude-shared', 'skills']);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ELOOP' || code === 'ENOTDIR') return true;
    throw error;
  }
  if (!dir) return false;
  try {
    for (const name of dir.entries()) {
      const stat = dir.lstat(name);
      if (!stat.isDirectory() && !stat.isSymbolicLink()) continue;
      const approvedSharedLink =
        kind === 'job' &&
        stat.isSymbolicLink() &&
        CHAT_SHARED_SKILLS.includes(name) &&
        dir.readlink(name) === `/app/skills/${name}`;
      if (!approvedSharedLink) return true;
    }
    return false;
  } finally {
    dir.close();
  }
}

/** Both stored shape and effective policy grants constrain a chat container. */
export async function chatAgentDrift(
  groupId: string,
  kind: 'external-chat' | 'job',
  sessionProvider?: string | null,
): Promise<string[]> {
  const group = await getAgentGroup(groupId);
  const config = await getContainerConfig(groupId);
  if (!group || !config) return ['its agent group or container configuration is missing'];
  const baseline = kind === 'external-chat' ? EXTERNAL_CHAT_CAPABILITIES : JOB_CHAT_CAPABILITIES;
  const problems: string[] = [];
  const expectedMcpServers = kind === 'job' ? await expectedJobMcpServers(groupId) : {};
  const hasMcpGrants = kind === 'job' && Object.keys(expectedMcpServers).length > 0;
  const extraSecretIds = kind === 'job' ? await listJobOperatorSecretIds(groupId) : [];

  const stored = parseStoredCapabilities(config.capabilities, group.name);
  const granted = kind === 'job' && stored !== 'all' && stored.includes('browser-delegate');
  const storedBaseline = [
    ...baseline,
    ...(granted ? ['browser-delegate'] : []),
    ...(hasMcpGrants ? [MCP_SERVERS_CAPABILITY] : []),
  ];
  if (stored === 'all' || !sameKeys(stored, storedBaseline))
    problems.push('its stored capabilities differ from the release');
  const expected = [
    ...baseline,
    ...(kind === 'job' && (await hasBrowserAccess(groupId)) ? ['browser-delegate', 'browser-purchase-outcome'] : []),
    ...(kind === 'job' && (await mayObtainPrincipalPage(groupId)) ? [PRINCIPAL_PAGES_CAPABILITY] : []),
    ...(hasMcpGrants ? [MCP_SERVERS_CAPABILITY] : []),
  ];
  if (!sameKeys([...(await getGroupCapabilities(groupId))], expected))
    problems.push('its effective capabilities differ from its authorized grants');
  if (config.cli_scope !== 'disabled') problems.push('its CLI is not disabled');
  if (!hasMcpGrants) {
    if (carries(config.mcp_servers, 'object')) problems.push('it carries MCP servers');
  } else {
    let parsedServers: unknown;
    try {
      parsedServers = JSON.parse(config.mcp_servers);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      parsedServers = undefined;
    }
    if (
      typeof parsedServers !== 'object' ||
      parsedServers === null ||
      Array.isArray(parsedServers) ||
      !isDeepStrictEqual(parsedServers, expectedMcpServers)
    ) {
      problems.push('its MCP servers differ from its authorized operator grants');
    }
  }
  if (carries(config.packages_apt, 'array') || carries(config.packages_npm, 'array'))
    problems.push('it carries extra packages');
  if (carries(config.additional_mounts, 'array')) problems.push('it carries extra mounts');
  const skills = parseSkillSelection(config.skills, group.name);
  if (skills === 'all' || !sameKeys(skills, CHAT_SHARED_SKILLS)) problems.push('it carries unapproved shared skills');
  const plugin = kind === 'external-chat' ? EXTERNAL_CHAT_PLUGIN : JOB_CHAT_PLUGIN;
  if (directories(path.join(GROUPS_DIR, group.folder, 'plugins')).some((name) => name !== plugin))
    problems.push('it carries another stamped plugin');
  if (hasUnexpectedOverlaySkills(groupId, kind)) problems.push('its stamped plugins carry skills');
  if (kind === 'external-chat') {
    const provider = resolveProviderName(sessionProvider, config.provider);
    const contract = getProviderHostContract(provider);
    if (
      !contract ||
      contract.stateVolumes.some((volume) => volume.scope === 'group' && volume.sealedScope !== 'session')
    )
      problems.push(`its provider ${provider} does not isolate session state`);
  }
  problems.push(
    ...(await sealedGatewayDrift(groupId, CHAT_AGENT, extraSecretIds.length > 0 ? { extraSecretIds } : undefined)),
  );
  return problems;
}
