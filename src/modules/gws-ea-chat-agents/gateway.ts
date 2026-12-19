import type { OnecliAgentGrants } from '../../gws-ea/onecli-admin.js';
import { sealedGatewayAdmin, sealedGatewayIdentity, setSealedGatewayGrants } from '../gws-ea-sealed-gateway/gateway.js';

/** Names chat agents in gateway errors. */
export const CHAT_AGENT = 'Chat agent';

function retiredGrantProblems({ secrets, connections }: OnecliAgentGrants): string[] {
  const problems: string[] = [];
  if (secrets.length) problems.push('its retired gateway identity still has secret grants');
  if (connections.length) problems.push('its retired gateway identity still has app connection grants');
  return problems;
}

/** A retired identity must be absent or have no remaining credentials. */
export async function retiredChatGatewayDrift(group: string): Promise<string[]> {
  const client = sealedGatewayAdmin(CHAT_AGENT);
  const current = await sealedGatewayIdentity(client, group, CHAT_AGENT);
  if (!current) return [];
  if (current.secretMode === 'all') return ['its retired gateway secret mode is all'];
  return retiredGrantProblems(await client.listAgentGrants(current.id));
}

export async function retireChatGateway(group: string): Promise<void> {
  const client = sealedGatewayAdmin(CHAT_AGENT);
  const current = await sealedGatewayIdentity(client, group, CHAT_AGENT);
  if (!current) return;
  if (current.secretMode === 'all') {
    throw new Error('Retired chat agent is in legacy all-secrets mode; upgrade or reconvert OneCLI');
  }
  await setSealedGatewayGrants(client, current.id, { kind: 'none' });
  const verified = await sealedGatewayIdentity(client, group, CHAT_AGENT);
  if (verified?.id !== current.id || verified.secretMode === 'all') {
    throw new Error('Chat agent gateway identity changed during retirement');
  }
  const problems = retiredGrantProblems(await client.listAgentGrants(verified.id));
  if (problems.length) throw new Error(`Chat agent retirement failed: ${problems.join('; ')}`);
}
