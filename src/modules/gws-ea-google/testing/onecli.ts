import type { AgentGoogleCredential } from '../grant.js';

/** Metadata returned by OneCLI for a Google token published by the host. */
export function googleSecretMetadata(credential: AgentGoogleCredential, id = credential.secretName) {
  return {
    id,
    name: credential.secretName,
    hostPattern: credential.host,
    type: 'generic',
    scope: 'project',
    valueSource: 'inline',
    injectionConfig: { headerName: 'Authorization', valueFormat: 'Bearer {value}' },
  };
}
