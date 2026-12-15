/**
 * Shared wake-coordination guard between `router.ts`, `container-runner.ts`,
 * and lifecycle modules (`gws-ea-chats` close/move).
 *
 * Lives in a dedicated leaf module so modules and router can coordinate wake
 * vetoes, due-message requirements, and wake/stop fences without expanding
 * `container-runner.ts`'s export surface mocked by existing router tests.
 */
import type { Session } from './types.js';

export type WakeVetoHook = (session: Session) => boolean | Promise<boolean>;

const wakeVetos = new Map<string, WakeVetoHook>();
const wakeAbortVersions = new Map<string, number>();
const nextWakeRequiresDue = new Set<string>();
const inflightWakes = new Map<string, Promise<boolean>>();

/** Register a wake veto checked atomically before container spawn. Returning `true` suppresses the wake. */
export function registerWakeVeto(id: string, hook: WakeVetoHook): () => void {
  wakeVetos.set(id, hook);
  return () => {
    if (wakeVetos.get(id) === hook) wakeVetos.delete(id);
  };
}

export async function isWakeVetoed(session: Session): Promise<boolean> {
  for (const hook of wakeVetos.values()) {
    if (await hook(session)) return true;
  }
  return false;
}

/**
 * Scope the `countDueMessages() > 0` check exclusively to detached inbound
 * wakes from `router.ts` without changing the 1-arg `wakeContainer(session)`
 * signature. Consumed synchronously at the top of `spawnContainer`.
 */
export function markNextWakeRequiresDue(sessionId: string): void {
  nextWakeRequiresDue.add(sessionId);
}

export function clearNextWakeRequiresDue(sessionId: string): void {
  nextWakeRequiresDue.delete(sessionId);
}

export function consumeNextWakeRequiresDue(sessionId: string): boolean {
  return nextWakeRequiresDue.delete(sessionId);
}

export function currentWakeAbortVersion(sessionId: string): number {
  return wakeAbortVersions.get(sessionId) ?? 0;
}

export function trackInflightWake(sessionId: string, promise: Promise<boolean>): void {
  inflightWakes.set(sessionId, promise);
  void promise.finally(() => {
    if (inflightWakes.get(sessionId) === promise) inflightWakes.delete(sessionId);
  });
}

/**
 * Cancel any in-flight wake before `handle.start()` and wait for any wake
 * already past `beforeStart` to settle so callers (`stopChatSession`,
 * `stopSource`) never race a spawning container into a zombie.
 */
export async function cancelAndWaitForWake(sessionId: string): Promise<void> {
  wakeAbortVersions.set(sessionId, (wakeAbortVersions.get(sessionId) ?? 0) + 1);
  const inflight = inflightWakes.get(sessionId);
  if (inflight) {
    await inflight.catch(() => undefined);
  }
}
