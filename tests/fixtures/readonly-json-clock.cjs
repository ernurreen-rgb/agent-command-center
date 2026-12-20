// Test-only observer around the shipped worker. Both timestamps are taken *inside*
// maskJson: validation parses the full source first; the span scan decodes an escaped
// token in its last row. No waiting, replacement classification or clock synchronization
// with the test thread. process.hrtime.bigint() has the same origin on both threads.
const { parentPort } = require('node:worker_threads');
const path = require('node:path');

parentPort.once('message', ({ text, clock, tailToken }) => {
  const parse = JSON.parse;
  JSON.parse = function (value, reviver) {
    if (value === text) Atomics.store(clock, 0, process.hrtime.bigint());
    if (value === tailToken) {
      Atomics.store(clock, 1, process.hrtime.bigint());
      JSON.parse = parse;
    }
    return parse(value, reviver);
  };
});
require(path.resolve('dist-electron/bridge/readonlyJson.cjs'));
