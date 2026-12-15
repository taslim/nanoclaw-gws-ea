import { TIMEZONE } from '../../config.js';
import { formatLocalTime } from '../../timezone.js';
import { loadPrincipalClock, type PrincipalClock } from './watch-policy.js';

export async function safePrincipalClock(): Promise<PrincipalClock> {
  /* eslint-disable no-catch-all/no-catch-all -- fall back to install timezone when whereabouts tables are absent */
  try {
    return await loadPrincipalClock();
  } catch {
    return () => TIMEZONE;
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

export function formatPrincipalTime(clock: PrincipalClock | undefined, iso: string | null): string {
  return clock && iso && Number.isFinite(Date.parse(iso)) ? formatLocalTime(iso, clock(iso)) : '';
}
