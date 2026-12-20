import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

// This fixed, standalone module lives outside app.asar in extraResources/bridge.
const root = fileURLToPath(new URL('../', import.meta.url));
await build({
  entryPoints: [path.join(root, 'electron/orchestrator/readonlyJsonWorker.ts')],
  outfile: path.join(root, 'dist-electron/bridge/readonlyJson.cjs'), bundle: true,
  platform: 'node', target: 'node20', format: 'cjs', logLevel: 'info',
});
