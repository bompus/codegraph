import { afterEach, beforeEach, expect, it } from 'vitest';
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { stopDaemonAt, isProcessAlive } from '../src/mcp/daemon-registry';
import { MCPEngine } from '../src/mcp/engine';
import { getWriterPidPath, readWriterLock, releaseWriterLock, tryAcquireWriterLock } from '../src/mcp/writer-lock';
import { recordedPids, recordSpawns, removeSpawnLog } from './daemon-candidates';
import { EXTRACTION_VERSION } from '../src/extraction/extraction-version';
import { INDEX_VERSION_WARNING_PREFIX } from '../src/mcp/index-version-warning';

const bin = path.resolve(__dirname, '../dist/bin/codegraph.js');
let root: string;
let children: ChildProcessWithoutNullStreams[];
const env = { ...process.env, CODEGRAPH_TELEMETRY: '0', DO_NOT_TRACK: '1',
  CODEGRAPH_NO_PROMPT_HOOK: '1', CODEGRAPH_NO_DAEMON: '', CODEGRAPH_DAEMON_IDLE_TIMEOUT_MS: '60000' };

async function until<T>(fn: () => T, timeout = 20000): Promise<NonNullable<T>> {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = fn();
    if (value) return value as NonNullable<T>;
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error('Timed out waiting for process/response');
}
function start(args: string[], extraEnv: NodeJS.ProcessEnv = {}, preload: string[] = []) {
  // Record the daemons a launcher spawns, for the teardown.
  const recorder = recordSpawns(root);
  const child = spawn(process.execPath, ['--liftoff-only', ...recorder.args, ...preload.flatMap(p => ['--require', p]), bin, ...args],
    { cwd: root, env: { ...env, ...recorder.env, ...extraEnv } });
  children.push(child);
  let out = '', err = '';
  child.stdout.on('data', b => out += b);
  child.stderr.on('data', b => err += b);
  child.stdin.on('error', () => {});
  return { child, output: () => out, errors: () => err };
}
type Server = ReturnType<typeof start>;
function send(server: Server, id: number, method: string, params: unknown = {}) {
  server.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
}
async function response(server: Server, id: number) {
  return until(() => server.output().split('\n').map(l => {
    try { return JSON.parse(l); } catch { return null; }
  }).find(m => m?.id === id));
}
async function client() {
  const server = start(['serve', '--mcp', '--path', root]);
  send(server, 1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {},
    clientInfo: { name: 'rebuild-test', version: '1' } });
  await response(server, 1);
  send(server, 2, 'tools/call', { name: 'codegraph_explore', arguments: { query: 'originalSymbol' } });
  expect((await response(server, 2)).result.isError).not.toBe(true);
  return server;
}
async function rebuild() {
  const cmd = start(['index', '--quiet']);
  await until(() => cmd.child.exitCode !== null || cmd.child.signalCode !== null, 60000);
  expect(cmd.errors()).not.toContain('Failed to index');
  expect(cmd.child.exitCode).toBe(0);
}
beforeEach(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-rebuild-')));
  children = [];
  fs.writeFileSync(path.join(root, 'app.ts'), 'export function originalSymbol() {}\n');
  const cg = await CodeGraph.init(root);
  await cg.indexAll();
  cg.close();
});
afterEach(async () => {
  releaseWriterLock(root, 'rebuild.pid');
  // Close each launcher's stdin and let it exit; never kill one. A launcher
  // serving calls in-process retries its daemon on a timer, and a retry that
  // comes due during a call spawns the daemon as soon as that call answers,
  // just as this teardown begins. On Windows a launcher killed mid-spawn leaves
  // that daemon suspended for good: it never runs, so no daemon.pid names it
  // and nothing can stop it.
  for (const child of children) child.stdin.end();
  await until(() => children.every(c => c.exitCode !== null || c.signalCode !== null), 30000);
  // Then stop every daemon the launchers recorded. One spawned as its launcher
  // exited may still be starting, and stopDaemonAt leaves a daemon running
  // until it answers, so keep at it until all have exited.
  const end = Date.now() + 30000;
  while (recordedPids(root).some(isProcessAlive)) {
    if (Date.now() > end) throw new Error(`Daemons ${recordedPids(root).filter(isProcessAlive).join(', ')} are still running`);
    await stopDaemonAt(root, { preserveUnverified: true });
    await new Promise(r => setTimeout(r, 25));
  }
  removeSpawnLog(root);
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}, 90000);

it.runIf(process.platform === 'win32')('rebuilds after the real MCP client closes with SQLite held by its daemon (#1325)', async () => {
  const server = await client();
  const pid = JSON.parse(fs.readFileSync(path.join(root, '.codegraph/daemon.pid'), 'utf8')).pid;
  server.child.stdin.end();
  await until(() => server.child.exitCode !== null);
  expect(isProcessAlive(pid)).toBe(true);
  await rebuild();
  expect(isProcessAlive(pid)).toBe(false);
  const cg = CodeGraph.openSync(root);
  try { expect(cg.searchNodes('originalSymbol').length).toBeGreaterThan(0); }
  finally { cg.close(); }
}, 90000);

it('keeps an active client from reopening SQLite during rebuild and serves the new graph afterward', async () => {
  const server = await client();
  // Hold the exact CLI rebuild fence to deterministically exercise a request
  // arriving between daemon termination and database recreation.
  expect(tryAcquireWriterLock(root, 'rebuild', 'rebuild.pid').kind).toBe('acquired');
  expect((await stopDaemonAt(root)).outcome).toMatch(/term|kill/);
  await until(() => server.errors().includes('connection lost'));
  send(server, 3, 'tools/call', { name: 'codegraph_explore', arguments: { query: 'originalSymbol' } });
  expect((await response(server, 3)).error.message).toContain('is being built right now');
  expect(readWriterLock(root)?.mode).not.toBe('fallback');
  releaseWriterLock(root, 'rebuild.pid');
  fs.writeFileSync(path.join(root, 'app.ts'), 'export function replacementSymbol() {}\n');
  await rebuild();
  send(server, 4, 'tools/call', { name: 'codegraph_explore', arguments: { query: 'replacementSymbol' } });
  const reply = await response(server, 4);
  expect(reply.error).toBeUndefined();
  expect(reply.result.isError).not.toBe(true);
  expect(JSON.stringify(reply.result)).toContain('replacementSymbol');
}, 90000);

it('rebuilds an out-of-date index the agent was told about while its session stays up, and the next answer has no note', async () => {
  // What the one-time note tells an agent to do on the user's yes: run
  // `codegraph index` from its own shell while this MCP session has the
  // project open through the shared daemon.
  const stale = CodeGraph.openSync(root);
  const writer = stale as unknown as { queries: { setMetadata(key: string, value: string): void } };
  writer.queries.setMetadata('indexed_with_version', '0.1.0');
  writer.queries.setMetadata('indexed_with_extraction_version', String(EXTRACTION_VERSION - 1));
  stale.close();

  const server = start(['serve', '--mcp', '--path', root]);
  send(server, 1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {},
    clientInfo: { name: 'rebuild-test', version: '1' } });
  await response(server, 1);
  send(server, 2, 'tools/call', { name: 'codegraph_explore', arguments: { query: 'originalSymbol' } });
  const first = await response(server, 2);
  expect(first.result.isError).not.toBe(true);
  expect(first.result.content[0].text.startsWith(INDEX_VERSION_WARNING_PREFIX)).toBe(true);
  expect(first.result.content[0].text).toContain('`codegraph index`');

  await rebuild();

  send(server, 3, 'tools/call', { name: 'codegraph_explore', arguments: { query: 'originalSymbol' } });
  const next = await response(server, 3);
  expect(next.error).toBeUndefined();
  expect(next.result.isError).not.toBe(true);
  expect(next.result.content[0].text).not.toContain(INDEX_VERSION_WARNING_PREFIX);
  expect(next.result.content[0].text).toContain('originalSymbol');
  // Answered from the rebuilt index: it carries the running engine's stamp.
  send(server, 4, 'tools/call', { name: 'codegraph_status', arguments: {} });
  const status = (await response(server, 4)).result.content[0].text;
  expect(status).toContain(`(extraction ${EXTRACTION_VERSION})`);
  expect(status).toContain('**Re-index recommended:** no');
}, 90000);

it('tells the agent the rebuild must wait when its own server holds the project without the daemon', async () => {
  // CODEGRAPH_NO_DAEMON=1: this session's server is the project's writer, and
  // `codegraph index` is refused while it runs, so the note must not tell the
  // agent to run it.
  const stale = CodeGraph.openSync(root);
  const writer = stale as unknown as { queries: { setMetadata(key: string, value: string): void } };
  writer.queries.setMetadata('indexed_with_version', '0.1.0');
  writer.queries.setMetadata('indexed_with_extraction_version', String(EXTRACTION_VERSION - 1));
  stale.close();

  const server = start(['serve', '--mcp', '--path', root], { CODEGRAPH_NO_DAEMON: '1' });
  send(server, 1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {},
    clientInfo: { name: 'rebuild-test', version: '1' } });
  await response(server, 1);
  send(server, 2, 'tools/call', { name: 'codegraph_explore', arguments: { query: 'originalSymbol' } });
  const first = await response(server, 2);
  expect(first.result.isError).not.toBe(true);
  const note = first.result.content[0].text.split('\n\n')[0];
  expect(note.startsWith(INDEX_VERSION_WARNING_PREFIX)).toBe(true);
  expect(note).toContain('do not run the rebuild yourself');
  expect(note).toContain("this session's CodeGraph server");
  expect(note).not.toContain('If they say yes, run `codegraph index`');

  // What the wording guards against: the rebuild is refused while it runs.
  const cmd = start(['index', '--quiet']);
  await until(() => cmd.child.exitCode !== null, 60000);
  expect(cmd.child.exitCode).toBe(1);
  expect(cmd.errors()).toContain('writer lock held');
}, 90000);

it('preserves a foreign writer and the existing database', async () => {
  expect(tryAcquireWriterLock(root, 'direct').kind).toBe('acquired');
  const before = fs.readFileSync(path.join(root, '.codegraph/codegraph.db'));
  try {
    const cmd = start(['index', '--quiet']);
    await until(() => cmd.child.exitCode !== null);
    expect(cmd.child.exitCode).toBe(1);
    expect(cmd.errors()).toContain('writer lock held');
    expect(readWriterLock(root)?.pid).toBe(process.pid);
    expect(fs.readFileSync(path.join(root, '.codegraph/codegraph.db'))).toEqual(before);
  } finally { releaseWriterLock(root); }
});

/** A first `codegraph init` stopped at its most fragile moment, until `finish` lets it go on or `kill` ends it. */
async function heldInit() {
  fs.rmSync(path.join(root, '.codegraph'), { recursive: true, force: true });
  fs.writeFileSync(path.join(root, 'app.ts'), 'export function originalSymbol() { return helperSymbol(); }\nexport function helperSymbol() {}\n');
  const hold = `${root}-hold`;
  const init = start(['init', '--yes'], { CODEGRAPH_PARALLEL_RESOLVE_MIN: '0', CG_TEST_HOLD: hold },
    [path.resolve(__dirname, 'fixtures/hold-index.cjs')]);
  await until(() => fs.existsSync(`${hold}.held`), 60000);
  const end = async (go: () => void) => {
    go();
    await until(() => init.child.exitCode !== null || init.child.signalCode !== null, 60000);
    for (const f of ['held', 'go']) fs.rmSync(`${hold}.${f}`, { force: true });
  };
  return { ...init, kill: () => end(() => init.child.kill('SIGKILL')), finish: () => end(() => fs.writeFileSync(`${hold}.go`, '')) };
}

it.each(['finish', 'kill'] as const)('a direct server started during a first `codegraph init` says so, then serves the project (%s)', async (ending) => {
  const init = await heldInit();
  const server = start(['serve', '--mcp', '--path', root], { CODEGRAPH_NO_DAEMON: '1' });
  let id = 0;
  const ask = async (method: string, params: unknown) => {
    send(server, ++id, method, params);
    return response(server, id);
  };
  const explore = () => ask('tools/call', { name: 'codegraph_explore', arguments: { query: 'originalSymbol' } });
  try {
    await ask('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'rebuild-test', version: '1' } });
    const during = await explore();
    expect(during.result.isError).not.toBe(true);
    expect(during.result.content[0].text).toContain('is being built right now');
  } finally { await init[ending](); }
  if (ending === 'finish') expect(init.child.exitCode, init.output()).toBe(0);
  // Without a call to prompt it, the server takes the writer slot and opens the project.
  await until(() => readWriterLock(root)?.pid === server.child.pid && readWriterLock(root)?.ready, 30000);
  expect((await explore()).result.content[0].text).toContain('function originalSymbol');
}, 120000);

it('`codegraph sync` leaves a running first `codegraph init` alone', async () => {
  const init = await heldInit();
  try {
    for (const flags of [[], ['--quiet']]) {
      const sync = start(['sync', ...flags]);
      await until(() => sync.child.exitCode !== null, 60000);
      expect(sync.child.exitCode, sync.output() + sync.errors()).toBe(0);
      expect(sync.output().includes('nothing was synced')).toBe(flags.length === 0);
    }
  } finally { await init.finish(); }
  expect(init.child.exitCode, init.output()).toBe(0);
  expect(readWriterLock(root, 'rebuild.pid')).toBeNull();
}, 120000);

it('a direct server leaves the writer slot free when the full index it waited for left no database', async () => {
  expect(tryAcquireWriterLock(root, 'rebuild', 'rebuild.pid').kind).toBe('acquired');
  const server = start(['serve', '--mcp', '--path', root], { CODEGRAPH_NO_DAEMON: '1' });
  send(server, 1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'rebuild-test', version: '1' } });
  await response(server, 1);
  for (const f of fs.readdirSync(path.join(root, '.codegraph'))) if (f.startsWith('codegraph.db')) fs.rmSync(path.join(root, '.codegraph', f));
  releaseWriterLock(root, 'rebuild.pid');
  await new Promise(r => setTimeout(r, 1000)); // four looks at the lock
  expect(readWriterLock(root)).toBeNull();
  const init = start(['init', '--yes']);
  await until(() => init.child.exitCode !== null, 60000);
  expect(init.child.exitCode, init.output()).toBe(0);
}, 90000);

it('keeps saying that a sub-project is being indexed between two scans for it', async () => {
  const workspace = path.join(root, 'workspace');
  const app = path.join(workspace, 'app');
  fs.mkdirSync(app, { recursive: true });
  fs.writeFileSync(path.join(workspace, 'package.json'), '{}');
  fs.renameSync(path.join(root, '.codegraph'), path.join(app, '.codegraph'));
  // Another live process, as the lock's own does not count.
  fs.writeFileSync(getWriterPidPath(app, 'rebuild.pid'), JSON.stringify({ pid: process.ppid, mode: 'rebuild', startedAt: Date.now() }));
  const engine = new MCPEngine({ watch: false });
  try {
    for (let call = 0; call < 2; call++) {
      engine.retryInitializeSync(workspace);
      const answer = await engine.getToolHandler().execute('codegraph_explore', { query: 'originalSymbol' });
      expect(answer.content[0]!.text).toContain('is being built right now');
    }
  } finally { await engine.stop(); }
});
