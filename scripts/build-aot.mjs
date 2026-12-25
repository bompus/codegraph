#!/usr/bin/env bun
/**
 * Compile the built CLI (`dist/`) ahead of time into one program for this
 * platform: `dist/compiled/codegraph` (`codegraph.exe` on Windows). Run
 * `npm run build` and `npm run build:kernel` first, and write
 * `dist/build-revision.json` before this when the deployment uses one.
 *
 * The program holds the CLI, its worker threads, `schema.sql` and
 * `package.json`. It loads the native kernel from the checkout or deployment it
 * sits in, so it belongs to that folder and cannot be copied out alone. The
 * browser viewer is not included.
 *
 * Bun prefers a file on disk over the program's own copy when the path it was
 * compiled from still exists, so the build runs in a folder that is removed
 * afterwards.
 *
 * Needs Bun 1.5.0 or newer, whose ahead-of-time compiler is experimental.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import * as path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'dist', 'compiled');
const program = path.join(outDir, `codegraph${process.platform === 'win32' ? '.exe' : ''}`);

const CLI_ENTRY = 'dist/bin/compiled.js';
const REQUIRED_ASSETS = ['package.json', 'dist/db/schema.sql'];

function fail(message) {
  process.stderr.write(`build-aot: ${message}\n`);
  process.exit(1);
}

const [major, minor] = (process.versions.bun ?? '0.0').split('.').map(Number);
if (major < 1 || (major === 1 && minor < 5)) {
  fail(`needs Bun 1.5.0 or newer to run it, not ${process.versions.bun ? `Bun ${process.versions.bun}` : `Node ${process.versions.node}`}. Run: bun scripts/build-aot.mjs`);
}
for (const file of [CLI_ENTRY, ...REQUIRED_ASSETS]) {
  if (!existsSync(path.join(root, file))) fail(`${file} is missing. Run npm run build first.`);
}

// The program can start a worker only from a file that was compiled as an entry point.
const workers = readdirSync(path.join(root, 'dist'), { recursive: true })
  .map((file) => `dist/${String(file).replaceAll('\\', '/')}`)
  .filter((file) => file.endsWith('-worker.js') && !file.startsWith('dist/ui-server/'))
  .sort();

/** Every compiled module's name and bytes: another build's synthesis skips must not be reused. */
function fingerprint(dir) {
  const hash = createHash('sha256');
  const files = readdirSync(dir, { recursive: true }).map(String).filter((file) => file.endsWith('.js')).sort();
  for (const file of files) hash.update(file).update('\0').update(readFileSync(path.join(dir, file)));
  return hash.digest('hex').slice(0, 16);
}

rmSync(outDir, { recursive: true, force: true });
const hash = fingerprint(path.join(root, 'dist'));
const stage = mkdtempSync(path.join(root, '.aot-build-'));
try {
  cpSync(path.join(root, 'dist'), path.join(stage, 'dist'), { recursive: true });
  cpSync(path.join(root, 'package.json'), path.join(stage, 'package.json'));
  symlinkSync(path.join(root, 'node_modules'), path.join(stage, 'node_modules'), 'junction');
  const revision = path.join(stage, 'dist', 'build-revision.json');
  const stamped = existsSync(revision);
  const assets = [...REQUIRED_ASSETS, ...(stamped ? ['dist/build-revision.json'] : [])];
  const built = spawnSync(process.execPath, [
    'build', '--compile', '--aot', '--root=.',
    // jsonc-parser's CommonJS build hides its requires from the bundler.
    '--main-fields=module', '--main-fields=main',
    `--define=CODEGRAPH_COMPILED_FINGERPRINT=${JSON.stringify(hash)}`,
    ...assets.map((file) => `--asset=${file}`),
    `--outfile=${path.join(stage, path.basename(program))}`,
    CLI_ENTRY,
    ...workers,
  ], { cwd: stage, encoding: 'utf8', maxBuffer: 1 << 28 });
  if (built.status !== 0) throw new Error(`bun build failed\n${built.stderr ?? built.error}`);
  mkdirSync(outDir, { recursive: true });
  renameSync(path.join(stage, path.basename(program)), program);
  const run = spawnSync(program, ['--version'], { encoding: 'utf8' });
  if (run.status !== 0) throw new Error(`the program does not start\n${run.stderr || run.error}`);
  // The reloading launcher runs the program only when this names the deployed revision.
  if (stamped) renameSync(revision, path.join(outDir, 'build-revision.json'));
  console.log(`${path.relative(root, program)}: ${run.stdout.trim()}, ${Math.round(statSync(program).size / 1e6)} MB`);
} catch (error) {
  rmSync(outDir, { recursive: true, force: true });
  throw error;
} finally {
  rmSync(stage, { recursive: true, force: true });
}
