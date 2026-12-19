import { readEnvFile } from '../env.js';
import { createOnecliAdmin, type OnecliAdmin } from './onecli-admin.js';

/** Only the running host reads its environment. Control-plane operations supply the selected instance explicitly. */
export function createHostOnecliAdmin(unconfigured: string): OnecliAdmin {
  const keys = ['ONECLI_URL', 'ONECLI_API_KEY', 'ONECLI_GATEWAY_URL'];
  const stored = keys.every((key) => process.env[key]) ? undefined : readEnvFile(keys);
  const url = process.env.ONECLI_URL || stored?.ONECLI_URL;
  const key = process.env.ONECLI_API_KEY || stored?.ONECLI_API_KEY;
  if (!url || !key) throw new Error(unconfigured);
  return createOnecliAdmin(url, key, { gatewayUrl: process.env.ONECLI_GATEWAY_URL || stored?.ONECLI_GATEWAY_URL });
}
