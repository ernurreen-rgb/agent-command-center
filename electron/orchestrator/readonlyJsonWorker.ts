import { parentPort } from 'node:worker_threads';
import { classifyJson, withPrivatePaths } from './projectReadonlyText';
import { cleanOpaqueText, type JsonPrivacy } from './readonlyJsonPrivacy';

// Dedicated shipped module. It opens no project paths and never executes project code.
// Messages are private to the parent/main process. Do not print policy, source or diagnostics.
const port = parentPort!;
port.once('message', ({ text, rules, notebook }: { text: string; rules: JsonPrivacy; notebook?:boolean }) => {
  try {
    if (typeof text !== 'string' || Buffer.byteLength(text) > 2 * 1024 * 1024) throw new Error();
    const clean = withPrivatePaths(s => cleanOpaqueText(s, rules.values), rules.paths);
    port.postMessage(classifyJson(text, clean, notebook === true));
  } catch { port.postMessage({ reason: 'structured_withheld' }); }
  finally { port.close(); }
});
port.postMessage('ready');
