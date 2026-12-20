import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { redactSecrets } from './driveSync';
import type { JsonMask } from './projectReadonlyJson';
import type { Clean } from './projectReadonlyText';
import { rawBlockRuns, type BlockRun } from './readonlyPrivacyEvidence';
import { samePrivacy, type JsonPrivacy } from './readonlyJsonPrivacy';

export type JsonWorkerOptions = { file: string; privacy: () => JsonPrivacy };
const defaultWorker: JsonWorkerOptions = {
  file: path.resolve(__dirname, '../../dist-electron/bridge/readonlyJson.cjs'),
  privacy: () => ({ values: [], paths: [] }),
};
const withheld = (): JsonMask => ({ reason: 'structured_withheld' });
const LARGE = 64 * 1024, LIMIT = 2 * 1024 * 1024;
let active = 0;

async function classifyInWorker(file: string, text: string, rules: JsonPrivacy, guard: () => void, notebook:boolean, yaml:boolean): Promise<JsonMask> {
  // Separate backstop from the two admitted file operations in the engine. Never enqueue file contents.
  if (active >= 2) return withheld();
  guard();
  active++;
  let worker: Worker | undefined, monitor: NodeJS.Timeout | undefined;
  try {
    try {
      worker = new Worker(file, { execArgv: [], env: {}, stdout: true, stderr: true,
        resourceLimits: { maxOldGenerationSizeMb: 160, maxYoungGenerationSizeMb: 24 } });
    } catch { return withheld(); }
    const w = worker;
    w.stdout?.resume(); w.stderr?.resume();
    return await new Promise<JsonMask>((resolve, reject) => {
      let sent = false, finished = false;
      const end = (mask: JsonMask) => { if (!finished) { finished = true; resolve(mask); } };
      const current = () => {
        if (finished) return false;
        try { guard(); return true; }
        catch (e) { finished = true; reject(e); return false; }
      };
      const until = Date.now() + 15_000;
      monitor = setInterval(() => { if (current() && Date.now() >= until) end(withheld()); }, 25);
      monitor.unref();
      w.on('message', (msg: unknown) => {
        if (!current()) return;
        if (!sent && msg === 'ready') {
          sent = true;
          try { w.postMessage({ text, rules, notebook, yaml }); } catch { end(withheld()); }
          return;
        }
        if (sent && msg && typeof msg === 'object') {
          if ('text' in msg && typeof msg.text === 'string' && msg.text.length <= 12 * LIMIT)
            return end({ text: msg.text });
          if ('reason' in msg && msg.reason === 'invalid_json') return end({ reason: 'invalid_json' });
        }
        end(withheld());
      });
      w.once('error', () => end(withheld()));
      w.once('exit', () => end(withheld()));
    });
  } finally {
    if (monitor) clearInterval(monitor);
    try { if (worker) await worker.terminate(); } finally { active--; }
  }
}

type Page = { blocks: BlockRun[]; mask?: JsonMask; cooperative: boolean; check: () => void };
export async function prepareJsonPage(
  text: string, file: string, partial: boolean, clean: Clean, guard: () => void, options?: JsonWorkerOptions,
): Promise<Page> {
  const blocks=await rawBlockRuns(text,guard);
  const yaml = /\.ya?ml$/i.test(file);
  if (!yaml && (!/\.(?:json|ipynb)$/i.test(file) || (text.length < LARGE / 4 && !partial)))
    return { blocks, cooperative: false, check: guard };
  const bytes = Buffer.byteLength(text);
  if (!yaml && !partial && bytes < LARGE) return { blocks, cooperative: false, check: guard };
  if (partial || bytes > LIMIT) return { blocks, cooperative: true, check: guard }; // Existing scan_limit, no worker.
  // An opaque caller-supplied closure cannot be structured-cloned. Never silently substitute a weaker cleaner.
  const runner = options ?? (clean === redactSecrets ? defaultWorker : undefined);
  if (!runner) return { blocks, mask: withheld(), cooperative: true, check: guard };
  const rules = runner.privacy();
  const check = () => {
    guard();
    if (!samePrivacy(rules, runner.privacy())) throw new Error('Sharing changed.');
  };
  const mask = await classifyInWorker(runner.file, text, rules, check, /\.ipynb$/i.test(file), yaml);
  check();
  return { blocks, mask, cooperative: true, check };
}
