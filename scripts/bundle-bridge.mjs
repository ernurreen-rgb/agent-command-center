import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const outDir = path.join(rootDir, 'dist-electron', 'bridge');

fs.mkdirSync(outDir, { recursive: true });

const bannerJs = `import { createRequire as __ccCreateRequire } from 'node:module';
const require = __ccCreateRequire(import.meta.url);`;

await esbuild.build({
  entryPoints: [path.join(rootDir, 'electron', 'orchestrator', 'mcpServer.mjs')],
  outfile: path.join(outDir, 'mcpServer.mjs'),
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  banner: { js: bannerJs },
  logLevel: 'info',
});

await esbuild.build({
  entryPoints: [path.join(rootDir, 'electron', 'orchestrator', 'ccTool.mjs')],
  outfile: path.join(outDir, 'ccTool.mjs'),
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  logLevel: 'info',
});

await import('./bundle-readonly-json.mjs');
console.log('Bundled bridge scripts and the read-only JSON/YAML worker to', outDir);
