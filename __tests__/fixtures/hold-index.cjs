/**
 * Preloaded with `--require` into a `codegraph index` or `init`, to stop it
 * where another process can do it the most harm: the indexes it drops for its
 * bulk load are gone, and its first edge transaction has read but not written.
 * It creates `<CG_TEST_HOLD>.held` and goes on once `<CG_TEST_HOLD>.go` exists.
 */
const fs = require('fs');
const path = require('path');
const { isMainThread } = require('worker_threads');

const hold = process.env.CG_TEST_HOLD;
if (hold && isMainThread) {
  const { QueryBuilder } = require(path.resolve(__dirname, '../../dist/db/queries.js'));
  const read = QueryBuilder.prototype.getExistingNodeIds;
  QueryBuilder.prototype.getExistingNodeIds = function (ids) {
    const existing = read.call(this, ids);
    QueryBuilder.prototype.getExistingNodeIds = read;
    fs.writeFileSync(`${hold}.held`, '');
    const pause = new Int32Array(new SharedArrayBuffer(4));
    // Bounded, so a failed test can't leave this process behind.
    for (const end = Date.now() + 50_000; !fs.existsSync(`${hold}.go`) && Date.now() < end;) Atomics.wait(pause, 0, 0, 20);
    return existing;
  };
}
