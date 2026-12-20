/** Google Chat as the assistant the operator chose, from its saved sign-in, so it works while that assistant is stopped. */
import { readGoogleGrantFile } from '../../modules/gws-ea-google/grant-file.js';
import type { GoogleGrant } from '../../modules/gws-ea-google/grant.js';
import {
  GoogleGrantRevokedError,
  GoogleScopeNotGrantedError,
  GoogleTokenError,
  mintServiceToken,
} from '../../modules/gws-ea-google/tokens.js';
import { GoogleApiError, type GoogleClientOptions } from '../../modules/gws-ea-inbox/gmail-api.js';
import { redact, safeErrorMessage } from '../redact.js';
import { googleGrantFile, type InstanceRuntimeConfig } from '../service.js';
import { GwsEaError } from '../types.js';
import type { AlertsSetupFailure } from './config.js';

export const CHAT = 'https://chat.googleapis.com/v1';

export async function alertsChat(
  runtime: InstanceRuntimeConfig,
): Promise<{ readonly client: GoogleClientOptions; readonly grant: GoogleGrant }> {
  const grant = await readGoogleGrantFile(googleGrantFile(runtime));
  if (!grant) throw new GwsEaError('sign_in_needed', 'This assistant is not signed in to Google.');
  const { accessToken } = await mintServiceToken(grant, 'chat');
  return { client: { token: () => Promise.resolve(accessToken) }, grant };
}

/** `fetch` rejects with a `TypeError` when no answer came at all. */
function unreachable(error: unknown): boolean {
  return error instanceof TypeError || (error instanceof DOMException && error.name === 'TimeoutError');
}

export function alertsFailure(error: unknown, otherwise: AlertsSetupFailure): AlertsSetupFailure {
  if (error instanceof GoogleGrantRevokedError || error instanceof GoogleScopeNotGrantedError)
    return { code: 'sign_in_needed', message: redact(error.message) };
  if (error instanceof GoogleApiError)
    return { code: error.retryable ? 'google_unavailable' : 'google_refused', message: redact(error.message) };
  if (error instanceof GoogleTokenError)
    return { code: error.refused ? 'google_refused' : 'google_unavailable', message: redact(error.message) };
  if (error instanceof GwsEaError) return { code: error.code, message: safeErrorMessage(error) };
  return unreachable(error) ? { code: 'google_unavailable', message: 'Google could not be reached.' } : otherwise;
}
