/**
 * The host's diagnostics record, installed when the host starts. Other processes and tests import host modules
 * without starting a host, so until then nothing is recorded.
 */
import path from 'node:path';

import { setLogSink } from '../log.js';
import { EMPTY_CATALOG, readCatalog } from './catalog.js';
import { setDiagnostics } from './recorder.js';
import { createDiagnosticsWriter, DIAGNOSTICS_DIRECTORY } from './writer.js';

const root = process.cwd();
const writer = createDiagnosticsWriter({
  root,
  directory: path.join(root, 'logs', DIAGNOSTICS_DIRECTORY),
  catalog: readCatalog(root) ?? EMPTY_CATALOG,
});
setDiagnostics(writer);
setLogSink(writer.log);
