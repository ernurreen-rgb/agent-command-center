'use strict';
// Observe actual getLine() calls in the bundled YAML lexer, not startup time,
// worker lifetime or result delivery. Neither parser input nor timing is changed.
const { parentPort } = require('node:worker_threads');
const path = require('node:path');
parentPort.once('message', ({ text, clock }) => {
  const indexOf = String.prototype.indexOf;
  String.prototype.indexOf = function (needle, start) {
    if (this === text && needle === '\n') {
      if (!Atomics.load(clock, 0)) Atomics.store(clock, 0, process.hrtime.bigint());
      if (start >= text.length * 0.95) {
        Atomics.store(clock, 1, process.hrtime.bigint());
        String.prototype.indexOf = indexOf;
      }
    }
    return indexOf.call(this, needle, start);
  };
});
require(path.resolve('dist-electron/bridge/readonlyJson.cjs'));
