/**
 * The kernel's allocator keeps something for every thread that uses it. When a
 * worker thread was the first to load the addon and ended, mimalloc 3.3 took
 * the whole process down as the next worker loaded it (microsoft/mimalloc#1287).
 * CodeGraph's parse and query workers come and go like that.
 */
import { expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';

const KERNEL = path.join(__dirname, '..', 'codegraph-kernel', 'prebuilds', `${process.platform}-${process.arch}`, 'codegraph-kernel.node');

const SCRIPT = `
const { Worker, isMainThread, workerData } = require('node:worker_threads');
if (!isMainThread) {
  const addon = { exports: {} };
  process.dlopen(addon, workerData);
  const source = 'export function f(a: string) { return a.trim(); }\\n'.repeat(200);
  for (let i = 0; i < 5; i++) {
    addon.exports.extractFile('a.ts', source, 'typescript');
    addon.exports.parseTree('def f(a):\\n  return a\\n', 'python');
  }
} else {
  (async () => {
    for (let round = 0; round < 6; round++) {
      await Promise.all([0, 1, 2, 3].map(() => new Promise((resolve, reject) => {
        new Worker(__filename, { workerData: process.argv[2] }).on('error', reject)
          .on('exit', (code) => (code === 0 ? resolve() : reject(new Error('worker exit ' + code))));
      })));
    }
    console.log('DONE');
  })();
}
`;

// CI that builds the kernel sets CODEGRAPH_KERNEL_EXPECT: a missing one fails there.
it.runIf(fs.existsSync(KERNEL) || process.env.CODEGRAPH_KERNEL_EXPECT === '1')('worker threads that load the addon can end and be followed by others', ({ onTestFinished }) => {
  const dir = fs.mkdtempSync(path.join(process.env.HOME ?? process.env.USERPROFILE!, 'cg-worker-exit-'));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const script = path.join(dir, 'workers.cjs');
  fs.writeFileSync(script, SCRIPT);
  const result = spawnSync(process.execPath, [script, KERNEL], { encoding: 'utf8', timeout: 60_000 });
  expect({ status: result.status, signal: result.signal, stdout: result.stdout.trim() }).toEqual({ status: 0, signal: null, stdout: 'DONE' });
}, 90_000);
