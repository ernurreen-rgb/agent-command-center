import { maskYaml } from './readonlyYaml';
import { parentPort } from 'node:worker_threads';
import { classifyJson, withPrivatePaths } from './projectReadonlyText';
import { cleanOpaqueText, type JsonPrivacy } from './readonlyJsonPrivacy';

// Dedicated shipped module. It opens no project paths and never executes project code.
// Messages are private to the parent/main process. Do not print policy, source or diagnostics.
const port = parentPort!;
port.once('message', ({ text, rules, notebook, yaml }: { text: string; rules: JsonPrivacy; notebook?:boolean; yaml?:boolean }) => {
  try {
    if (typeof text !== 'string' || Buffer.byteLength(text) > 2 * 1024 * 1024) throw new Error();
    const clean = withPrivatePaths(s => cleanOpaqueText(s, rules.values), rules.paths);
    if (yaml === true) {
      const masked = maskYaml(text, clean);
      port.postMessage(masked === undefined ? { reason: 'structured_withheld' } : { text: masked });
    } else port.postMessage(classifyJson(text, clean, notebook === true));
  } catch { port.postMessage({ reason: 'structured_withheld' }); }
  finally { port.close(); }
});
port.postMessage('ready');
