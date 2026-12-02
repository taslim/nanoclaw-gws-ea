/** Pairing and principal proof are host-owned; credentials and binding codes never enter a group conversation. */
import { createHash, randomBytes } from 'node:crypto';
import { isErrno } from '../../community-portal/errors.js';
import fs from 'node:fs/promises';
import path from 'node:path';

import { getChannelAdapterExact, startChannelAdapter, stopChannelAdapter } from '../../channels/channel-registry.js';
import { answeredGuard, answeringAction, invalidArgs } from '../../cli/delivery-action.js';
import { register } from '../../cli/registry.js';
import { registerDeliveryAction } from '../../delivery.js';
import { readEnvFile } from '../../env.js';
import { ALLOW, DENY, defineGuardedAction } from '../../guard/index.js';
import { resolveControlPlanePaths, type ControlPlanePaths } from '../../gws-ea/paths.js';
import { claimInstanceWhatsApp } from '../../gws-ea/registry.js';
import { log } from '../../log.js';
import { onHostShutdown, onHostStart } from '../../host-lifecycle.js';
import { bindWhatsAppPrincipal, removeWhatsAppPrincipalBinding } from '../gws-ea-profile/bind.js';
import {
  assertMainCaller,
  getGwsEaProfile,
  getMainAgentGroupId,
  listVerifiedPrincipalUsers,
} from '../gws-ea-profile/db.js';
import { requirePrincipalDirectMessage } from '../gws-ea-profile/marks.js';
import { writeNoteForMain } from '../gws-ea-profile/main-note.js';
import { registerChatLifecycleTask } from '../gws-ea-chats/lifecycle-tasks.js';
import type { WhatsAppAdapter } from './adapter.js';
import { registerWhatsAppObserver, type WhatsAppReceived } from './observers.js';
import {
  isWhatsAppPrincipalUnavailable,
  outageAt,
  readWhatsAppLink,
  removeWhatsAppLink,
  updateWhatsAppLink,
  whatsappDirectory,
  type WhatsAppLink,
  type WhatsAppPerson,
} from './paths.js';
import {
  outageNoteText,
  principalNumberChangedNoteText,
  principalTimezoneForWhatsApp,
  reconnectedNoteText,
} from './status.js';

export const PAIRING_WINDOW_MS = 180_000;
const BINDING_WINDOW_MS = 30 * 60_000;
export type WhatsAppLinkCaller =
  | { readonly kind: 'operator' }
  | { readonly kind: 'principal'; readonly agentGroupId: string; readonly principalMessages: readonly string[] };
export interface WhatsAppLinkStatus {
  readonly state: 'unlinked' | WhatsAppLink['state'];
  readonly number?: string;
  readonly principal?: WhatsAppPerson;
  readonly bindingPending?: boolean;
}
export interface WhatsAppLinkingOptions {
  readonly directory: string;
  readonly paths: ControlPlanePaths;
  readonly instanceId: string;
}

/** E.164 as written by a person; only presentation punctuation and spacing are ignored. */
export function normalizeWhatsAppNumber(value: string): string {
  if (!/^\+?[\d\s().-]+$/u.test(value)) throw new Error('Give a phone number with its country code.');
  const digits = value.replace(/[^\d]/gu, '');
  const normalized = `+${digits}`;
  if (!/^\+[1-9]\d{6,14}$/u.test(normalized)) throw new Error('Give a phone number with its country code.');
  return normalized;
}
function containsNumber(text: string, number: string): boolean {
  return [...text.matchAll(/\+?\d(?:[\d\s().-]*\d)?/gu)].some(
    ([written]) => written.replace(/\D/gu, '') === number.slice(1),
  );
}
function containsBindingCode(text: string, code: string): boolean {
  return text.split(/\s+/u).some((word) => word.replace(/^[^A-Z0-9]+|[^A-Z0-9]+$/gu, '') === code);
}
/**
 * How a pairing attempt ended: its code timed out, its connection closed
 * before the account connected, or it failed while starting, which the link
 * request itself reports.
 */
type PairingEnd = 'deadline' | 'closed' | 'failed';
const PAIRING_END_NOTES: Readonly<Record<Exclude<PairingEnd, 'failed'>, string>> = {
  deadline:
    'The WhatsApp pairing code expired before the account connected. Tell the principal and get a fresh code when they are ready.',
  closed:
    "WhatsApp's pairing connection closed before the account connected. Tell the principal and get a fresh code when they are ready.",
};

function transport(): WhatsAppAdapter | undefined {
  return getChannelAdapterExact('whatsapp') as WhatsAppAdapter | undefined;
}
function status(record: WhatsAppLink | undefined): WhatsAppLinkStatus {
  return record
    ? { state: record.state, number: record.number, principal: record.principal, bindingPending: !!record.binding }
    : { state: 'unlinked' };
}

export interface MainWhatsAppStatus {
  readonly state: 'unlinked' | WhatsAppLink['state'];
  readonly connected: boolean;
  readonly number?: string;
  readonly bindingPending?: boolean;
  readonly loggedOutAt?: string;
  readonly principalNumberChanged?: boolean;
  readonly principalNumberChangedAt?: string;
  readonly error?: { readonly message: string; readonly at: string };
}

function bindingFingerprint(record: WhatsAppLink): string {
  return createHash('sha256')
    .update(record.principalVerifiedAt ?? record.principal?.phoneJid ?? '')
    .digest('hex')
    .slice(0, 16);
}

function isoTimestamp(value: string | undefined): string | undefined {
  return value && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : undefined;
}

async function ensureOutageRecord(directory: string, record: WhatsAppLink): Promise<WhatsAppLink> {
  if (record.outage) return record;
  const updated = await updateWhatsAppLink(directory, (current) => {
    if (!current || current.state !== 'needs-relink' || current.outage) return current;
    const at = isoTimestamp(current.error?.at);
    return {
      ...current,
      outage: { id: randomBytes(12).toString('hex'), ...(at ? { at } : {}) },
    };
  });
  return updated ?? record;
}

async function deliverOutageNote(
  directory: string,
  record: WhatsAppLink,
  syncedNoteIds?: Set<string>,
): Promise<boolean> {
  const withOutage = await ensureOutageRecord(directory, record);
  if (withOutage.state !== 'needs-relink' || !withOutage.outage) return false;
  const id = `whatsapp-link:outage:${withOutage.outage.id}`;
  if (syncedNoteIds?.has(id)) return true;
  const legacyAlreadyNotified = withOutage.outage.notified === true;
  const timezone = await principalTimezoneForWhatsApp(outageAt(withOutage));
  const latest = await readWhatsAppLink(directory);
  if (!latest || latest.state !== 'needs-relink' || latest.pairing || latest.outage?.id !== withOutage.outage.id)
    return false;
  const result = await writeNoteForMain({
    id,
    timestamp: outageAt(latest) ?? new Date().toISOString(),
    text: outageNoteText(latest, legacyAlreadyNotified, timezone),
    wake: !legacyAlreadyNotified,
  });
  if (result === 'written' || result === 'already-written') {
    syncedNoteIds?.add(id);
    return true;
  }
  log.warn('WhatsApp outage note remains pending: principal conversation unavailable', {
    outageId: withOutage.outage.id,
    result,
  });
  return false;
}

async function deliverPrincipalNumberChangedNote(record: WhatsAppLink, syncedNoteIds?: Set<string>): Promise<boolean> {
  if (!record.principal || !isWhatsAppPrincipalUnavailable(record) || !record.principalNumberChanged) return false;
  const id = `whatsapp-link:number-changed:${record.principal.lid}:${bindingFingerprint(record)}`;
  if (syncedNoteIds?.has(id)) return true;
  const result = await writeNoteForMain({
    id,
    timestamp: record.principalNumberChanged.at,
    text: principalNumberChangedNoteText(record),
    wake: true,
  });
  if (result === 'written' || result === 'already-written') {
    syncedNoteIds?.add(id);
    return true;
  }
  log.warn('WhatsApp changed-number note remains pending: principal conversation unavailable', {
    lid: record.principal.lid,
    result,
  });
  return false;
}

async function deliverReconnectedNote(
  directory: string,
  record: WhatsAppLink,
  syncedNoteIds?: Set<string>,
): Promise<WhatsAppLink> {
  const noticeId = record.reconnectedNoticeId;
  if (!noticeId || record.state !== 'connected') return record;
  const id = `whatsapp-link:reconnected:${noticeId}`;
  const result = await writeNoteForMain({
    id,
    timestamp: new Date().toISOString(),
    text: reconnectedNoteText(record),
    wake: true,
  });
  if (result !== 'written' && result !== 'already-written') {
    log.warn('WhatsApp reconnected note remains pending: principal conversation unavailable', {
      noticeId,
      result,
    });
    return record;
  }
  syncedNoteIds?.add(id);
  const updated = await updateWhatsAppLink(directory, (current) => {
    if (!current || current.reconnectedNoticeId !== noticeId) return current;
    const { reconnectedNoticeId: _cleared, ...ready } = current;
    return ready;
  });
  return updated ?? record;
}

/** Idempotently syncs any active WhatsApp link status notes to main's session. */
export async function syncWhatsAppMainNotes(directory: string, syncedNoteIds?: Set<string>): Promise<void> {
  let record = await readWhatsAppLink(directory);
  if (!record) return;
  if (record.state === 'needs-relink' && !record.pairing) await deliverOutageNote(directory, record, syncedNoteIds);
  if (isWhatsAppPrincipalUnavailable(record)) await deliverPrincipalNumberChangedNote(record, syncedNoteIds);
  if (record.state === 'connected' && record.reconnectedNoticeId)
    record = await deliverReconnectedNote(directory, record, syncedNoteIds);
}

/** Live WhatsApp link and connection status for canonical main (`ncl whatsapp status`). */
export async function readMainWhatsAppStatus(): Promise<MainWhatsAppStatus> {
  const directory = whatsappDirectory();
  const record = directory ? await readWhatsAppLink(directory) : undefined;
  if (!record) return { state: 'unlinked', connected: false };
  const loggedOutAt = record.state === 'needs-relink' ? outageAt(record) : undefined;
  const numberChanged = isWhatsAppPrincipalUnavailable(record);
  return {
    state: record.state,
    connected: record.state === 'connected' && transport()?.isConnected() === true,
    ...(record.number ? { number: record.number } : {}),
    ...(record.binding ? { bindingPending: true } : {}),
    ...(loggedOutAt ? { loggedOutAt } : {}),
    ...(numberChanged
      ? { principalNumberChanged: true, principalNumberChangedAt: record.principalNumberChanged?.at }
      : {}),
    ...(record.state !== 'connected' && record.error ? { error: record.error } : {}),
  };
}

export class WhatsAppLinking {
  private readonly unregister: () => void;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private timerEnd: PairingEnd = 'deadline';
  private pairingDeadline: number | undefined;
  private tail: Promise<unknown> = Promise.resolve();
  private adapterStateTail: Promise<unknown> = Promise.resolve();
  private readonly syncedNoteIds = new Set<string>();
  constructor(readonly options: WhatsAppLinkingOptions) {
    if (options.directory !== path.join(options.paths.instanceRoot(options.instanceId), 'secrets', 'whatsapp'))
      throw new Error('WhatsApp account state is not this assistant’s secrets directory');
    this.unregister = registerWhatsAppObserver({
      onMessage: (received) => this.serializeAdapterState(() => this.receive(received)),
      onConnectionUpdate: ({ update }) =>
        update.connection === 'open'
          ? this.serializeAdapterState(() => this.connection(update.connection))
          : this.connection(update.connection),
    });
  }
  close(): void {
    this.unregister();
    if (runtime === this) runtime = undefined;
    if (this.timer) clearTimeout(this.timer);
    this.syncedNoteIds.clear();
  }
  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const run = this.tail.then(work);
    this.tail = run.catch(() => undefined);
    return run;
  }
  private serializeAdapterState<T>(work: () => Promise<T>): Promise<T> {
    const run = this.adapterStateTail.then(work);
    this.adapterStateTail = run.catch(() => undefined);
    return run;
  }
  async status(): Promise<WhatsAppLinkStatus> {
    return status(await readWhatsAppLink(this.options.directory));
  }
  private async note(id: string, text: string): Promise<void> {
    const result = await writeNoteForMain({
      id: `whatsapp-link:${id}`,
      timestamp: new Date().toISOString(),
      text,
      wake: true,
    });
    if (result !== 'written' && result !== 'already-written')
      throw new Error('The principal’s conversation is unavailable for the WhatsApp linking note');
  }
  syncMainNotes(options: { readonly force?: boolean } = {}): Promise<void> {
    return this.serializeAdapterState(async () => {
      if (options.force) this.syncedNoteIds.clear();
      await syncWhatsAppMainNotes(this.options.directory, this.syncedNoteIds);
    });
  }
  private arm(expiresAt: number, end: PairingEnd = 'deadline'): void {
    if (this.timer) clearTimeout(this.timer);
    this.timerEnd = end;
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        void this.serialize(() => this.expire(this.timerEnd)).catch((error: unknown) =>
          log.error('Could not expire WhatsApp pairing', { err: error }),
        );
      },
      Math.max(1, expiresAt - Date.now()),
    );
    this.timer.unref();
  }
  /** Before each channel startup: a pairing this process did not start ends at once; its own keeps its deadline. */
  async reconcile(): Promise<void> {
    const record = await readWhatsAppLink(this.options.directory);
    // Account state is outside release snapshots. Withdraw authority resurrected by restoring the central DB.
    for (const principal of await listVerifiedPrincipalUsers()) {
      if (!principal.user_id.startsWith('whatsapp:')) continue;
      if (
        principal.user_id !== `whatsapp:${record?.principal?.lid ?? ''}` ||
        principal.verified_at !== record?.principalVerifiedAt
      )
        await removeWhatsAppPrincipalBinding(principal.user_id.slice('whatsapp:'.length));
    }
    if (record?.principal && record.principalVerifiedAt) await this.completeBinding(record);
    if (record?.state === 'needs-relink' && !record.pairing && !record.outage)
      await ensureOutageRecord(this.options.directory, record);
    if (!record?.pairing) return;
    if (record.pairing.expiresAt <= Date.now()) await this.expire('deadline');
    else if (this.pairingDeadline !== record.pairing.expiresAt) await this.expire('closed');
    else this.arm(record.pairing.expiresAt);
  }
  private async admitted(caller: WhatsAppLinkCaller, number?: string, principalNumber?: string): Promise<void> {
    if (caller.kind === 'operator') return;
    if (caller.agentGroupId !== (await getMainAgentGroupId()))
      throw new Error('Only the principal’s assistant may link WhatsApp.');
    if (caller.principalMessages.length === 0)
      throw new Error('Cite the principal’s own recent message from their direct conversation.');
    const messages = await Promise.all(caller.principalMessages.map((id) => requirePrincipalDirectMessage(id)));
    for (const wanted of [number, principalNumber])
      if (wanted && !messages.some(({ text }) => containsNumber(text, wanted)))
        throw new Error(`The principal did not give ${wanted} in the cited messages.`);
  }
  link(
    numberInput: string | undefined,
    principalInput: string | undefined,
    caller: WhatsAppLinkCaller,
  ): Promise<WhatsAppLinkStatus & { readonly pairingCode?: string }> {
    return this.serialize(async () => {
      let previous = await readWhatsAppLink(this.options.directory);
      const number = numberInput === undefined ? previous?.number : normalizeWhatsAppNumber(numberInput);
      const principalNumber =
        principalInput === undefined ? previous?.principalNumber : normalizeWhatsAppNumber(principalInput);
      if (!number || !principalNumber)
        throw new Error('Give the assistant’s own phone number and the number the principal uses.');
      if (number === principalNumber)
        throw new Error('The assistant needs its own number, different from the principal’s.');
      if (previous && (previous.number !== number || previous.principalNumber !== principalNumber))
        throw new Error('A re-link keeps the existing numbers and principal. Unlink first to link different numbers.');
      if ((numberInput === undefined) !== (principalInput === undefined))
        throw new Error('Give both numbers for a new link, or neither for a re-link.');
      await this.admitted(
        caller,
        previous && !numberInput ? undefined : number,
        previous && !principalInput ? undefined : principalNumber,
      );
      if (previous?.state === 'connected') {
        if (!previous.principal && previous.binding && previous.binding.expiresAt <= Date.now()) {
          await updateWhatsAppLink(this.options.directory, (current) => {
            if (!current || current.state !== 'connected' || current.principal || !current.binding) return current;
            if (current.binding.expiresAt > Date.now()) return current;
            const { binding: _binding, ...unbound } = current;
            return { ...unbound, profilePending: true };
          });
        }
        await this.serializeAdapterState(() => this.finishConnectedSetup());
        return status(await readWhatsAppLink(this.options.directory));
      }
      if (previous?.pairing && previous.pairing.expiresAt > Date.now())
        throw new Error('The current pairing code is still waiting to be entered.');
      if (previous?.pairing) {
        await this.expire('deadline');
        previous = await readWhatsAppLink(this.options.directory);
      }
      const profile = await getGwsEaProfile();
      if (!profile.main_agent_group_id || !profile.assistant_display_name)
        throw new Error('The assistant’s identity and principal conversation must be ready before linking WhatsApp.');
      await claimInstanceWhatsApp(this.options.paths, this.options.instanceId, number);
      const expiresAt = Date.now() + PAIRING_WINDOW_MS;
      this.pairingDeadline = expiresAt;
      await updateWhatsAppLink(this.options.directory, (current) => {
        const legacyOutageAt = current?.outage && !current.outage.at ? isoTimestamp(current.error?.at) : undefined;
        const outage = current?.outage
          ? { ...current.outage, ...(legacyOutageAt ? { at: legacyOutageAt } : {}) }
          : undefined;
        return {
          schema_version: 1,
          state: 'linking',
          number,
          principalNumber,
          ...(current?.account ? { account: current.account } : {}),
          ...(current?.principal ? { principal: current.principal } : {}),
          ...(current?.principalVerifiedAt ? { principalVerifiedAt: current.principalVerifiedAt } : {}),
          ...(outage ? { outage } : {}),
          ...(current?.principalNumberChanged ? { principalNumberChanged: current.principalNumberChanged } : {}),
          pairing: { expiresAt, previousState: current ? 'needs-relink' : null },
        };
      });
      this.arm(expiresAt);
      try {
        await startChannelAdapter('whatsapp');
        const adapter = transport();
        if (!adapter) throw new Error('WhatsApp could not start its pairing connection.');
        const pairingCode = await adapter.requestPairingCode(number.slice(1));
        return { ...status(await readWhatsAppLink(this.options.directory)), pairingCode };
      } catch (error) {
        await this.expire('failed');
        throw error;
      }
    });
  }
  resumeConnectedSetup(): Promise<void> {
    return this.serializeAdapterState(() => this.finishConnectedSetup());
  }
  private async finishConnectedSetup(): Promise<void> {
    let record = await readWhatsAppLink(this.options.directory);
    if (record?.state !== 'connected' || !transport()?.isConnected()) return;
    if (record.reconnectedNoticeId)
      record = await deliverReconnectedNote(this.options.directory, record, this.syncedNoteIds);
    const profilePending = record.profilePending || (!record.principal && !record.binding);
    if (profilePending) {
      await this.setOwnProfile();
      const updated = await updateWhatsAppLink(this.options.directory, (current) => {
        if (current?.state !== 'connected' || !transport()?.isConnected()) return current;
        if (!current.profilePending) return current;
        const { profilePending: _pending, ...ready } = current;
        return ready;
      });
      if (updated?.state !== 'connected' || !transport()?.isConnected()) return;
      record = updated;
      if (record.principal) await transport()?.releaseHeldPrincipal(record.principal.lid);
    }
    if (!record.principal && (!record.binding?.notified || (profilePending && record.binding.expiresAt <= Date.now())))
      await this.issueBinding();
  }
  private async issueBinding(): Promise<void> {
    let activeBinding: NonNullable<WhatsAppLink['binding']> | undefined;
    const current = await updateWhatsAppLink(this.options.directory, (existing) => {
      if (!existing || existing.state !== 'connected' || existing.principal) return existing;
      if (existing.binding && existing.binding.expiresAt > Date.now()) {
        activeBinding = existing.binding;
        return existing;
      }
      activeBinding = {
        code: `EA-${randomBytes(4).toString('hex').toUpperCase()}`,
        expiresAt: Date.now() + BINDING_WINDOW_MS,
      };
      return { ...existing, binding: activeBinding };
    });
    if (!current || !activeBinding) return;
    const binding = activeBinding;
    await this.note(
      `bind:${binding.code}`,
      `WhatsApp is connected as ${current.number}. Give the principal this binding code: ${binding.code}. Ask them to send it to ${current.number} from their own WhatsApp number, ${current.principalNumber}, within 30 minutes. No message has been sent to that number.`,
    );
    await updateWhatsAppLink(this.options.directory, (existing) =>
      existing?.binding?.code === binding.code
        ? { ...existing, binding: { ...existing.binding, notified: true } }
        : existing,
    );
  }
  private async setOwnProfile(): Promise<void> {
    const profile = await getGwsEaProfile();
    if (!profile.assistant_display_name) throw new Error('The assistant’s display name is unavailable.');
    const adapter = transport();
    if (!adapter) throw new Error('WhatsApp is not connected.');
    await adapter.setProfile(profile.assistant_display_name, 'Personal assistant');
  }
  private async connection(connection: 'open' | 'close' | 'connecting' | undefined): Promise<void> {
    if (connection === 'open') {
      const updated = await updateWhatsAppLink(this.options.directory, (current) => {
        if (!current) return current;
        this.pairingDeadline = undefined;
        if (this.timer) clearTimeout(this.timer);
        this.timer = undefined;
        if (current.number && current.account?.phoneJid !== `${current.number.slice(1)}@s.whatsapp.net`)
          throw new Error('The connected WhatsApp account does not match its admitted number.');
        const { pairing: _pairing, outage: _outage, error: _error, ...connected } = current;
        const reconnectedNoticeId =
          current.outage && current.principal ? current.outage.id : current.reconnectedNoticeId;
        return {
          ...connected,
          state: 'connected',
          profilePending: true,
          ...(reconnectedNoticeId ? { reconnectedNoticeId } : {}),
        };
      });
      if (updated) await this.finishConnectedSetup();
      return;
    }
    const record = await readWhatsAppLink(this.options.directory);
    if (!record) return;
    if (connection === 'close' && record.pairing) {
      // Do not teardown inside the transport's own awaited event: teardown waits for this event.
      this.arm(Date.now(), 'closed');
    } else if (connection === 'close' && record.state === 'needs-relink') {
      await deliverOutageNote(this.options.directory, record, this.syncedNoteIds);
    }
  }
  private async receive(received: WhatsAppReceived): Promise<'consume' | 'hold' | 'route'> {
    if (received.isGroup || !received.person) return 'route';
    const person = received.person;
    const record = await readWhatsAppLink(this.options.directory);
    if (!record) return 'route';
    if (record.principal?.lid === person.lid) {
      if (record.principal.phoneJid !== person.phoneJid) {
        // Persist before notifying main so principalContact() routes the note to Google Chat immediately.
        const updated = await updateWhatsAppLink(this.options.directory, (current) => {
          if (
            !current ||
            current.principal?.lid !== person.lid ||
            isWhatsAppPrincipalUnavailable(current) ||
            !current.principalVerifiedAt
          )
            return current;
          return {
            ...current,
            principalNumberChanged: {
              at: new Date().toISOString(),
              verifiedAt: current.principalVerifiedAt,
              ...(person.phoneJid ? { phoneJid: person.phoneJid } : {}),
            },
          };
        });
        if (updated) await deliverPrincipalNumberChangedNote(updated, this.syncedNoteIds);
        return 'consume';
      }
      if (isWhatsAppPrincipalUnavailable(record)) {
        await deliverPrincipalNumberChangedNote(record, this.syncedNoteIds);
        return 'consume';
      }
      if (record.binding && record.principalVerifiedAt) {
        await this.completeBinding(record);
        await transport()?.releaseHeldPrincipal(person.lid);
        return containsBindingCode(received.content.text, record.binding.code) ? 'consume' : 'route';
      }
      return 'route';
    }
    if (
      record.principal ||
      !record.principalNumber ||
      person.phoneJid !== `${record.principalNumber.slice(1)}@s.whatsapp.net`
    )
      return 'route';
    const binding = record.binding;
    const carriesCode = binding && containsBindingCode(received.content.text, binding.code);
    if (!binding || binding.expiresAt <= Date.now() || received.content.forwarded || !carriesCode) return 'hold';
    const verifiedAt = new Date().toISOString();
    // Persist authenticated proof before central state, so a failed binding retries without asking the person again.
    const verified = await updateWhatsAppLink(this.options.directory, (current) => {
      if (!current || current.principal || current.binding?.code !== binding.code) return current;
      return {
        ...current,
        principal: person,
        principalVerifiedAt: verifiedAt,
      };
    });
    if (!verified || verified.principal?.lid !== person.lid) return 'consume';
    await this.completeBinding(verified);
    await transport()?.releaseHeldPrincipal(person.lid);
    return 'consume';
  }
  private async completeBinding(record: WhatsAppLink): Promise<void> {
    if (!record.principal || !record.principalVerifiedAt) return;
    await bindWhatsAppPrincipal(record.principal, record.principalVerifiedAt);
    if (record.binding) {
      await updateWhatsAppLink(this.options.directory, (current) => {
        if (!current?.binding || current.principalVerifiedAt !== record.principalVerifiedAt) return current;
        const { binding: _binding, ...bound } = current;
        return bound;
      });
    }
  }
  private async discardPending(record: WhatsAppLink): Promise<void> {
    const number = record.number;
    if (!number) throw new Error('The WhatsApp account number is missing');
    const { WhatsAppIndex } = await import('./index-store.js');
    const index = new WhatsAppIndex(this.options.directory, () => `${number.slice(1)}@s.whatsapp.net`);
    try {
      index.discardUnrouted();
    } finally {
      index.close();
    }
  }
  private async expire(end: PairingEnd): Promise<void> {
    const record = await readWhatsAppLink(this.options.directory);
    if (!record?.pairing) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const hadAdapter = transport() !== undefined;
    await stopChannelAdapter('whatsapp');
    await this.adapterStateTail;
    this.pairingDeadline = undefined;
    const authFile = path.join(this.options.directory, 'auth.sqlite');
    const exists = await fs.access(authFile).then(
      () => true,
      (error: unknown) => {
        if (isErrno(error, 'ENOENT')) return false;
        throw error;
      },
    );
    let authenticated = false;
    let logoutProven = false;
    if (exists) {
      const { WhatsAppAuthStore } = await import('./auth-store.js');
      const auth = new WhatsAppAuthStore(this.options.directory);
      try {
        authenticated = auth.authenticated;
        const account = record.number ? `${record.number.slice(1)}@s.whatsapp.net` : undefined;
        logoutProven = !!account && auth.loggedOut(account);
        // A code request leaves its phone in the credentials, and Baileys then logs in instead of
        // registering, so the next pairing would never be offered. Keep only the logout proof.
        if (!authenticated && logoutProven && account) auth.clear({ kind: 'logged-out', account });
      } finally {
        auth.close();
      }
    }
    if (authenticated) {
      // rc14 can emit authenticated pairing credentials before its required socket restart, without an open event.
      await updateWhatsAppLink(this.options.directory, (current) => {
        if (!current) return current;
        const { pairing: _pairing, ...paired } = current;
        return { ...paired, state: 'connected' };
      });
      // Factory reconciliation has an outer startup in flight; only runtime expiry replaces an existing adapter.
      if (hadAdapter) await startChannelAdapter('whatsapp');
      return;
    }
    await this.discardPending(record);
    if (!logoutProven) await fs.rm(authFile, { force: true });
    if (record.pairing.previousState) {
      const previousState = record.pairing.previousState;
      await updateWhatsAppLink(this.options.directory, (current) => {
        if (!current) return current;
        const { pairing: _pairing, binding: _binding, ...previous } = current;
        return { ...previous, state: previousState };
      });
    } else {
      await removeWhatsAppLink(this.options.directory);
      await claimInstanceWhatsApp(this.options.paths, this.options.instanceId, undefined);
    }
    if (end !== 'failed') await this.note(`${end}:${record.pairing.expiresAt}`, PAIRING_END_NOTES[end]);
  }
  unlink(): Promise<WhatsAppLinkStatus> {
    return this.serialize(async () => {
      if (this.timer) clearTimeout(this.timer);
      this.timer = undefined;
      const adapter = transport();
      if (adapter) await adapter.logout();
      else {
        const { logoutWhatsAppAccount } = await import('./logout.js');
        await logoutWhatsAppAccount({ directory: this.options.directory });
      }
      await stopChannelAdapter('whatsapp');
      await this.adapterStateTail;
      const record = await readWhatsAppLink(this.options.directory);
      this.pairingDeadline = undefined;
      if (record) await this.discardPending(record);
      if (record?.principal) await removeWhatsAppPrincipalBinding(record.principal.lid);
      // Keep the native proof until both the durable link and its exclusive claim are gone.
      await removeWhatsAppLink(this.options.directory);
      await claimInstanceWhatsApp(this.options.paths, this.options.instanceId, undefined);
      await fs.rm(path.join(this.options.directory, 'auth.sqlite'), { force: true });
      this.syncedNoteIds.clear();
      return { state: 'unlinked' };
    });
  }
}

let runtime: WhatsAppLinking | undefined;
onHostStart(async () => {
  const directory = whatsappDirectory();
  if (!directory) return;
  if (runtime) await runtime.syncMainNotes({ force: true });
  else await syncWhatsAppMainNotes(directory);
});
registerChatLifecycleTask('gws-ea-whatsapp:link', async () => {
  try {
    await runtime?.resumeConnectedSetup();
  } finally {
    await runtime?.syncMainNotes();
  }
});
onHostShutdown(() => {
  runtime?.close();
  runtime = undefined;
});
export function whatsAppLinking(): WhatsAppLinking {
  if (runtime) return runtime;
  const directory = whatsappDirectory();
  const keys = ['GWS_EA_CONFIG_ROOT', 'GWS_EA_STATE_ROOT', 'GWS_EA_INSTANCE_ID'] as const;
  const values = { ...readEnvFile([...keys]), ...process.env };
  const configRoot = values.GWS_EA_CONFIG_ROOT;
  const stateRoot = values.GWS_EA_STATE_ROOT;
  const instanceId = values.GWS_EA_INSTANCE_ID;
  if (!directory || !configRoot || !stateRoot || !instanceId)
    throw new Error('The operator must update this assistant before linking WhatsApp.');
  runtime = new WhatsAppLinking({ directory, paths: resolveControlPlanePaths({ configRoot, stateRoot }), instanceId });
  return runtime;
}
export function linkWhatsApp(
  number: string | undefined,
  principalNumber: string | undefined,
  caller: WhatsAppLinkCaller,
) {
  return whatsAppLinking().link(number, principalNumber, caller);
}

const linkGuard = defineGuardedAction({
  action: 'whatsapp.link',
  async decide({ actor }) {
    return actor.kind === 'agent' && actor.agentGroupId === (await getMainAgentGroupId())
      ? ALLOW('Canonical main; the host additionally checks marked principal DM citations.')
      : DENY('Only canonical main may request WhatsApp linking.');
  },
});
registerDeliveryAction(
  'whatsapp_link',
  answeringAction('whatsapp_link', async (content, session) => {
    const ids = content.principal_messages;
    if (!Array.isArray(ids) || !ids.every((id: unknown): id is string => typeof id === 'string' && id.length > 0))
      throw invalidArgs('principal_messages must cite the principal’s marked messages.');
    if (
      (content.number !== undefined && typeof content.number !== 'string') ||
      (content.principal_number !== undefined && typeof content.principal_number !== 'string')
    )
      throw invalidArgs('Phone numbers must be strings.');
    return {
      ...(await linkWhatsApp(content.number, content.principal_number, {
        kind: 'principal',
        agentGroupId: session.agent_group_id,
        principalMessages: ids,
      })),
    };
  }),
  answeredGuard(linkGuard),
);
register({
  name: 'whatsapp-status',
  resource: 'whatsapp',
  description: 'Read live WhatsApp link and connection status.',
  access: 'open',
  parseArgs(raw) {
    const unknown = Object.keys(raw);
    if (unknown.length > 0) throw new Error(`Unknown WhatsApp status option: --${unknown[0].replace(/_/gu, '-')}`);
    return undefined;
  },
  handler: async (_args, ctx) => {
    await assertMainCaller(ctx, 'WhatsApp status');
    return readMainWhatsAppStatus();
  },
});
for (const operation of ['link', 'unlink', 'status'] as const)
  register({
    name: `gws-ea-whatsapp-${operation}`,
    description: `${operation} this assistant’s WhatsApp account.`,
    access: 'hidden',
    hostOnly: true,
    parseArgs(raw) {
      for (const key of Object.keys(raw))
        if (operation !== 'link' || !['number', 'principal_number'].includes(key))
          throw new Error(`Unknown WhatsApp option: --${key.replace(/_/gu, '-')}`);
      const number = raw.number;
      const principal = raw.principal_number;
      if (
        (number !== undefined && typeof number !== 'string') ||
        (principal !== undefined && typeof principal !== 'string')
      )
        throw new Error('Phone numbers must be strings.');
      return { number, principal };
    },
    handler: async (input) =>
      operation === 'link'
        ? linkWhatsApp(input.number, input.principal, { kind: 'operator' })
        : operation === 'unlink'
          ? whatsAppLinking().unlink()
          : whatsAppLinking().status(),
  });
