import { afterEach, beforeEach, expect, it } from 'vitest';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { stopDaemonAt, isProcessAlive } from '../src/mcp/daemon-registry';
import { encodeLockInfo, getDaemonPidPath } from '../src/mcp/daemon-paths';
import { MCPEngine } from '../src/mcp/engine';
import { getWriterPidPath, readWriterLock, releaseWriterLock, tryAcquireWriterLock } from '../src/mcp/writer-lock';
import { recordedPids, recordSpawns, removeSpawnLog } from './daemon-candidates';
import { EXTRACTION_VERSION } from '../src/extraction/extraction-version';
import { INDEX_VERSION_WARNING_PREFIX } from '../src/mcp/index-version-warning';

const bin = path.resolve(__dirname, '../dist/bin/codegraph.js');
let root: string;
let children: ChildProcessWithoutNullStreams[];
/** Projects a test made outside `root`, removed after it. */
const extraDirs: string[] = [];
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
/** Preload that keeps a launcher from ever reaching a daemon (it serves in-process). */
const REFUSE_DAEMON_SPAWNS = path.resolve(__dirname, 'fixtures/refuse-detached-spawns.cjs');
function start(args: string[], extraEnv: NodeJS.ProcessEnv = {}, preload: string[] = [], cwd = root) {
  // Record the daemons a launcher spawns, for the teardown.
  const recorder = recordSpawns(root);
  const child = spawn(process.execPath, ['--liftoff-only', ...recorder.args, ...preload.flatMap(p => ['--require', p]), bin, ...args],
    { cwd, env: { ...env, ...recorder.env, ...extraEnv } });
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
async function response(server: Server, id: number, timeout?: number) {
  return until(() => server.output().split('\n').map(l => {
    try { return JSON.parse(l); } catch { return null; }
  }).find(m => m?.id === id), timeout);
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
async function rebuild(dir = root) {
  const cmd = start(['index', '--quiet'], {}, [], dir);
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
  for (const dir of extraDirs.splice(0)) {
    releaseWriterLock(dir, 'rebuild.pid');
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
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
  // Guidance, never a JSON-RPC error or isError: the agent asks again.
  const during = await response(server, 3);
  expect(during.error).toBeUndefined();
  expect(during.result.isError).not.toBe(true);
  expect(during.result.content[0].text).toContain('is being built right now');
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

/**
 * The descriptors process `pid` holds on the project's database files
 * (`codegraph.db`, its `-wal` and `-shm`) as `<fd> <path>`, memory maps
 * included (fd `mem` or `txt`); null where they can't be listed (Windows:
 * there `codegraph index` deleting the database is the check, since one open
 * handle makes that delete fail).
 */
function databaseHandles(pid: number, project = root): string[] | null {
  const dir = path.join(project, '.codegraph') + path.sep;
  const isDb = (p: string) => p.startsWith(dir) && path.basename(p).startsWith('codegraph.db');
  if (process.platform === 'linux') {
    const held: string[] = [];
    for (const fd of fs.readdirSync(`/proc/${pid}/fd`)) {
      try {
        const target = fs.readlinkSync(`/proc/${pid}/fd/${fd}`);
        if (isDb(target)) held.push(`${fd} ${target}`);
      } catch { /* closed meanwhile */ }
    }
    for (const line of fs.readFileSync(`/proc/${pid}/maps`, 'utf8').split('\n')) {
      const file = line.slice(line.indexOf('/'));
      if (line.includes('/') && isDb(file)) held.push(`mem ${file}`);
    }
    return held;
  }
  if (process.platform === 'darwin') {
    const out = spawnSync('lsof', ['-n', '-P', '-p', String(pid), '-F', 'fn'], { encoding: 'utf8' }).stdout ?? '';
    const held: string[] = [];
    let fd = '?';
    for (const line of out.split('\n')) {
      if (line.startsWith('f')) fd = line.slice(1);
      else if (line.startsWith('n') && isDb(line.slice(1))) held.push(`${fd} ${line.slice(1)}`);
    }
    return held;
  }
  return null;
}

/**
 * How many SQLite connections `pid` has open on the project's database: each
 * opens the `-wal` file once. A direct or fallback server has its own, and
 * one per query-pool worker that has started.
 */
function databaseConnections(pid: number, project = root): number | null {
  const held = databaseHandles(pid, project);
  return held && held.filter(h => /^\d+ /.test(h) && h.endsWith('codegraph.db-wal')).length;
}

/**
 * `pid` has let go of the project's database: the last SQLite connection to
 * close takes the `-wal` file with it. What can stay open is the native
 * resolver's idle connection, on the deleted `-wal`: on POSIX it is kept on
 * purpose (codegraph-kernel/src/resolve/live_conn.rs) and does not keep the
 * rebuild from replacing the database; on Windows, where it would, it closes.
 */
function expectDatabaseClosed(pid: number, project = root): void {
  const wal = path.join(project, '.codegraph', 'codegraph.db-wal');
  expect(fs.existsSync(wal), (databaseHandles(pid, project) ?? []).join('\n')).toBe(false);
}

/** Stamp the index as one an older engine built, so the session's first answer carries the note. */
function stampOutOfDate(project = root): void {
  const stale = CodeGraph.openSync(project);
  const writer = stale as unknown as { queries: { setMetadata(key: string, value: string): void } };
  writer.queries.setMetadata('indexed_with_version', '0.1.0');
  writer.queries.setMetadata('indexed_with_extraction_version', String(EXTRACTION_VERSION - 1));
  stale.close();
}

/** Every shape a tool call can fail in that teaches an agent to stop calling: none of them. */
function expectSuccessShaped(reply: { error?: unknown; result?: { isError?: boolean } }): void {
  expect(reply.error).toBeUndefined();
  expect(reply.result?.isError).not.toBe(true);
}

/**
 * A server that holds the project on its own — the MCP host's own process —
 * steps aside for `codegraph index` and comes back. Held here by hand first
 * (the test takes `rebuild.pid`, as the rebuild does before anything else), so
 * the step-aside can be looked at while it lasts, then for real.
 */
async function stepsAsideAndComesBack(server: Server, mode: 'direct' | 'fallback'): Promise<void> {
  const serverPid = server.child.pid!;
  send(server, 1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {},
    clientInfo: { name: 'rebuild-test', version: '1' } });
  await response(server, 1);
  send(server, 2, 'tools/call', { name: 'codegraph_explore', arguments: { query: 'originalSymbol' } });
  // A launcher gives an unreachable daemon a few seconds before serving in-process.
  const first = await response(server, 2, 60000);
  expectSuccessShaped(first);
  // The note tells the agent to run the rebuild, whoever serves the project.
  const note = first.result.content[0].text.split('\n\n')[0];
  expect(note.startsWith(INDEX_VERSION_WARNING_PREFIX)).toBe(true);
  expect(note).toContain(`If they say yes, run \`codegraph index\` in the project root (${root})`);
  await until(() => readWriterLock(root)?.pid === serverPid && readWriterLock(root)?.mode === mode && readWriterLock(root)?.ready);
  // Wait for the query pool's first worker to have its own connection open, so
  // stepping aside has to close that one too (where descriptors can be listed).
  if (databaseConnections(serverPid) !== null) await until(() => (databaseConnections(serverPid) ?? 0) >= 2, 30000);

  // The rebuild's first step: its lock. The server lets the writer lock go.
  expect(tryAcquireWriterLock(root, 'rebuild', 'rebuild.pid').kind).toBe('acquired');
  try {
    await until(() => server.errors().includes('Stepped aside for the rebuild'), 30000);
    expect(readWriterLock(root)).toBeNull();
    expectDatabaseClosed(serverPid);
    send(server, 3, 'tools/call', { name: 'codegraph_explore', arguments: { query: 'originalSymbol' } });
    const during = await response(server, 3);
    expectSuccessShaped(during);
    expect(during.result.content[0].text).toContain('is being built right now');
  } finally {
    releaseWriterLock(root, 'rebuild.pid');
  }
  // Back: the writer lock in its own mode, the index open again.
  await until(() => readWriterLock(root)?.pid === serverPid && readWriterLock(root)?.ready, 30000);
  expect(readWriterLock(root)?.mode).toBe(mode);
  const back = databaseHandles(serverPid);
  // (Not counting what the native resolver keeps of the deleted files.)
  if (back) expect(back.filter(h => !h.endsWith('(deleted)')).length).toBeGreaterThan(0);

  // The real rebuild, from another process, while the session stays up.
  fs.writeFileSync(path.join(root, 'app.ts'), 'export function originalSymbol() {}\nexport function rebuiltSymbol() {}\n');
  await rebuild();
  expect(server.child.exitCode).toBeNull();
  await until(() => readWriterLock(root)?.pid === serverPid && readWriterLock(root)?.ready, 30000);
  send(server, 4, 'tools/call', { name: 'codegraph_explore', arguments: { query: 'rebuiltSymbol' } });
  const next = await response(server, 4);
  expectSuccessShaped(next);
  expect(next.result.content[0].text).not.toContain(INDEX_VERSION_WARNING_PREFIX);
  expect(next.result.content[0].text).toContain('rebuiltSymbol');
  send(server, 5, 'tools/call', { name: 'codegraph_status', arguments: {} });
  const status = (await response(server, 5)).result.content[0].text;
  expect(status).toContain(`(extraction ${EXTRACTION_VERSION})`);
  expect(status).toContain('**Re-index recommended:** no');

  // The watcher is live again: an edit is synced without a call asking for it.
  const synced = server.errors().split('Auto-synced').length;
  fs.writeFileSync(path.join(root, 'later.ts'), 'export function addedAfterRebuild() {}\n');
  await until(() => server.errors().split('Auto-synced').length > synced, 30000);
  send(server, 6, 'tools/call', { name: 'codegraph_explore', arguments: { query: 'addedAfterRebuild' } });
  const edited = await response(server, 6);
  expectSuccessShaped(edited);
  expect(edited.result.content[0].text).toContain('later.ts');
  expect(server.child.exitCode).toBeNull();
}

it('steps aside for `codegraph index` when its own server holds the project in direct mode, and comes back', async () => {
  stampOutOfDate();
  const server = start(['serve', '--mcp', '--path', root], { CODEGRAPH_NO_DAEMON: '1' });
  await stepsAsideAndComesBack(server, 'direct');
}, 120000);

it('steps aside for `codegraph index` when a launcher serves the project in-process without a daemon, and comes back', async () => {
  stampOutOfDate();
  // No daemon can be reached, and the launcher does not retry: the session is
  // served in-process for its whole life, as the project's `fallback` writer.
  const server = start(['serve', '--mcp', '--path', root], { CODEGRAPH_DAEMON_RETRY_MS: '0' }, [REFUSE_DAEMON_SPAWNS]);
  await stepsAsideAndComesBack(server, 'fallback');
  expect(server.errors()).toContain('serving this session in-process');
}, 120000);

it('waits for the server that took over from a crashed daemon, whose lock file is still there', async () => {
  const server = start(['serve', '--mcp', '--path', root], { CODEGRAPH_NO_DAEMON: '1' });
  send(server, 1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {},
    clientInfo: { name: 'rebuild-test', version: '1' } });
  await response(server, 1);
  await until(() => readWriterLock(root)?.pid === server.child.pid && readWriterLock(root)?.ready, 30000);
  const gone = spawnSync(process.execPath, ['-e', '']).pid;
  fs.writeFileSync(getDaemonPidPath(root), encodeLockInfo({ pid: gone, version: '1.0.0', socketPath: path.join(root, 'gone.sock'), startedAt: Date.now() }));
  const index = start(['index']);
  await until(() => index.child.exitCode !== null, 60000);
  expect(index.child.exitCode, index.output() + index.errors()).toBe(0);
  expect(fs.existsSync(getDaemonPidPath(root))).toBe(false);
}, 120000);

it('a launcher that looks for a daemon again during the rebuild goes on serving other projects', async () => {
  const other = await indexedProject('other');
  const retryMs = 6000;
  const server = start(['serve', '--mcp', '--path', root], { CODEGRAPH_DAEMON_RETRY_MS: String(retryMs) }, [REFUSE_DAEMON_SPAWNS]);
  send(server, 1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {},
    clientInfo: { name: 'rebuild-test', version: '1' } });
  await response(server, 1);
  send(server, 2, 'tools/call', { name: 'codegraph_explore', arguments: { query: 'originalSymbol' } });
  await response(server, 2, 60000);
  expect(readWriterLock(root)).toMatchObject({ pid: server.child.pid, mode: 'fallback' });
  expect(tryAcquireWriterLock(root, 'rebuild', 'rebuild.pid').kind).toBe('acquired');
  try {
    await until(() => server.errors().includes('Stepped aside for the rebuild'), 30000);
    await new Promise(r => setTimeout(r, retryMs + 1000));
    send(server, 3, 'tools/call', { name: 'codegraph_explore', arguments: { query: 'otherMain', projectPath: other } });
    const elsewhere = await response(server, 3, 30000);
    expectSuccessShaped(elsewhere);
    expect(elsewhere.result.content[0].text).toContain('otherMain');
  } finally {
    releaseWriterLock(root, 'rebuild.pid');
  }
}, 120000);

it('comes back after a rebuild that is killed halfway', async () => {
  const server = start(['serve', '--mcp', '--path', root], { CODEGRAPH_NO_DAEMON: '1' });
  const serverPid = server.child.pid!;
  send(server, 1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {},
    clientInfo: { name: 'rebuild-test', version: '1' } });
  await response(server, 1);
  send(server, 2, 'tools/call', { name: 'codegraph_explore', arguments: { query: 'originalSymbol' } });
  expectSuccessShaped(await response(server, 2));
  await until(() => readWriterLock(root)?.pid === serverPid && readWriterLock(root)?.ready);
  // A rebuild that takes its lock and then the writer lock, as `codegraph
  // index` does, and is killed before it releases either.
  const writerLock = path.resolve(__dirname, '../dist/mcp/writer-lock.js');
  const rebuildScript = [
    `const lock = require(${JSON.stringify(writerLock)});`,
    `const root = ${JSON.stringify(root)};`,
    "lock.tryAcquireWriterLock(root, 'rebuild', 'rebuild.pid');",
    "const t = setInterval(() => { if (lock.tryAcquireWriterLock(root, 'rebuild').kind === 'acquired') { clearInterval(t); console.log('holding'); } }, 25);",
    'setInterval(() => {}, 1000);',
  ].join('\n');
  const killed = spawn(process.execPath, ['-e', rebuildScript], { env });
  let said = '';
  killed.stdout.on('data', b => said += b);
  try {
    await until(() => said.includes('holding'), 30000);
    send(server, 3, 'tools/call', { name: 'codegraph_explore', arguments: { query: 'originalSymbol' } });
    const during = await response(server, 3);
    expectSuccessShaped(during);
    expect(during.result.content[0].text).toContain('is being built right now');
  } finally {
    killed.kill('SIGKILL');
  }
  await until(() => killed.exitCode !== null || killed.signalCode !== null);
  // Both locks are left naming a process that is gone: that rebuild is over.
  expect(readWriterLock(root, 'rebuild.pid')?.pid).toBe(killed.pid);
  await until(() => readWriterLock(root)?.pid === serverPid, 30000);
  send(server, 4, 'tools/call', { name: 'codegraph_explore', arguments: { query: 'originalSymbol' } });
  const after = await response(server, 4);
  expectSuccessShaped(after);
  expect(after.result.content[0].text).toContain('originalSymbol');
  expect(server.child.exitCode).toBeNull();
  // The next `codegraph index` clears what the killed one left.
  await rebuild();
}, 120000);

/**
 * An indexed project with `<prefix>Main` and `<prefix>Helper`: in `parent`, or
 * in a temporary folder of its own (removed after the test).
 */
async function indexedProject(prefix: string, parent?: string): Promise<string> {
  const dir = parent ? path.join(parent, prefix) : fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-rebuild-pp-')));
  if (!parent) extraDirs.push(dir);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'app.ts'), `export function ${prefix}Main() {}\nexport function ${prefix}Helper() {}\n`);
  const cg = await CodeGraph.init(dir);
  await cg.indexAll();
  cg.close();
  return dir;
}

/**
 * A server that holds `rebuilt` only through `projectPath` steps aside for a
 * rebuild of it — that project's handles and writer lock only — while `other`
 * goes on being served, and reopens it on the first call after the rebuild.
 * `holder` names the process that holds the project: the session's own, or the
 * shared daemon.
 */
async function projectPathStepsAside(
  server: Server, rebuilt: string, otherArgs: Record<string, unknown>, holder: () => number,
): Promise<void> {
  stampOutOfDate(rebuilt);
  let id = 1;
  const call = async (name: string, args: Record<string, unknown>) => {
    send(server, ++id, 'tools/call', { name, arguments: args });
    return response(server, id, 60000);
  };
  send(server, 1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {},
    clientInfo: { name: 'rebuild-test', version: '1' } });
  await response(server, 1);
  const first = await call('codegraph_explore', { query: 'rebuiltMain', projectPath: rebuilt });
  expectSuccessShaped(first);
  expect(first.result.content[0].text.startsWith(INDEX_VERSION_WARNING_PREFIX)).toBe(true);
  expect(first.result.content[0].text).toContain(`If they say yes, run \`codegraph index\` in the project root (${rebuilt})`);
  expect((await call('codegraph_explore', otherArgs)).result.content[0].text).toContain('otherMain');
  const pid = holder();
  // Its lease holds the project's writer lock in fallback mode, which the rebuild waits on.
  await until(() => readWriterLock(rebuilt)?.pid === pid && readWriterLock(rebuilt)?.mode === 'fallback' && readWriterLock(rebuilt)?.ready, 30000);
  // A query worker's own connection to it too, where descriptors can be listed.
  if (databaseConnections(pid, rebuilt) !== null) {
    const end = Date.now() + 60000;
    while ((databaseConnections(pid, rebuilt) ?? 0) < 2) {
      if (Date.now() > end) throw new Error('No query worker opened the project');
      await call('codegraph_explore', { query: 'rebuiltHelper', projectPath: rebuilt });
      await new Promise(r => setTimeout(r, 100));
    }
  }

  expect(tryAcquireWriterLock(rebuilt, 'rebuild', 'rebuild.pid').kind).toBe('acquired');
  try {
    await until(() => readWriterLock(rebuilt) === null, 30000);
    // Not one handle on that project's database is left, the worker's included.
    expectDatabaseClosed(pid, rebuilt);
    const during = await call('codegraph_explore', { query: 'rebuiltMain', projectPath: rebuilt });
    expectSuccessShaped(during);
    expect(during.result.content[0].text).toContain('is being built right now');
    // The other project is served meanwhile.
    const elsewhere = await call('codegraph_explore', otherArgs);
    expectSuccessShaped(elsewhere);
    expect(elsewhere.result.content[0].text).toContain('otherMain');
  } finally {
    releaseWriterLock(rebuilt, 'rebuild.pid');
  }

  // The real rebuild, from another process, while the session stays up.
  fs.writeFileSync(path.join(rebuilt, 'app.ts'), 'export function rebuiltMain() {}\nexport function rebuiltAgain() {}\n');
  await rebuild(rebuilt);
  expect(server.child.exitCode).toBeNull();
  const next = await call('codegraph_explore', { query: 'rebuiltAgain', projectPath: rebuilt });
  expectSuccessShaped(next);
  expect(next.result.content[0].text).not.toContain(INDEX_VERSION_WARNING_PREFIX);
  expect(next.result.content[0].text).toContain('rebuiltAgain');
  const status = (await call('codegraph_status', { projectPath: rebuilt })).result.content[0].text;
  expect(status).toContain(`(extraction ${EXTRACTION_VERSION})`);
  expect(status).toContain('**Re-index recommended:** no');
  // Reopened with its watcher: an edit is synced without a call asking for it.
  await until(() => readWriterLock(rebuilt)?.pid === pid && readWriterLock(rebuilt)?.ready, 30000);
  fs.writeFileSync(path.join(rebuilt, 'later.ts'), 'export function rebuiltLater() {}\n');
  const end = Date.now() + 30000;
  for (;;) {
    const found = await call('codegraph_explore', { query: 'rebuiltLater', projectPath: rebuilt });
    if (found.result.content[0].text.includes('later.ts')) break;
    if (Date.now() > end) throw new Error('The watcher never synced the edit');
    await new Promise(r => setTimeout(r, 500));
  }
  expect(server.child.exitCode).toBeNull();
}

it('steps aside for a sub-project it reaches only by projectPath, in a workspace with no index of its own', async () => {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-rebuild-ws-')));
  extraDirs.push(ws);
  const rebuilt = await indexedProject('rebuilt', ws);
  const other = await indexedProject('other', ws);
  const server = start(['serve', '--mcp', '--path', ws], { CODEGRAPH_NO_DAEMON: '1' }, [], ws);
  await projectPathStepsAside(server, rebuilt, { query: 'otherMain', projectPath: other }, () => server.child.pid!);
}, 150000);

it('a launcher serving in-process steps aside for a second project it reaches by projectPath, and serves its own meanwhile', async () => {
  fs.writeFileSync(path.join(root, 'app.ts'), 'export function otherMain() {}\n');
  await rebuild();
  const rebuilt = await indexedProject('rebuilt');
  const server = start(['serve', '--mcp', '--path', root], { CODEGRAPH_DAEMON_RETRY_MS: '0' }, [REFUSE_DAEMON_SPAWNS]);
  await projectPathStepsAside(server, rebuilt, { query: 'otherMain' }, () => server.child.pid!);
  expect(server.errors()).toContain('serving this session in-process');
}, 150000);

it('the shared daemon steps aside for a second project it reaches by projectPath, and serves its own meanwhile', async () => {
  fs.writeFileSync(path.join(root, 'app.ts'), 'export function otherMain() {}\n');
  await rebuild();
  const rebuilt = await indexedProject('rebuilt');
  const server = start(['serve', '--mcp', '--path', root]);
  await projectPathStepsAside(server, rebuilt, { query: 'otherMain' },
    () => JSON.parse(fs.readFileSync(path.join(root, '.codegraph/daemon.pid'), 'utf8')).pid);
}, 150000);

it('preserves a foreign writer and the existing database', async () => {
  // This process stands in for a server that never steps aside, such as one
  // older than the hand-over: the rebuild waits for it, then gives up.
  expect(tryAcquireWriterLock(root, 'direct').kind).toBe('acquired');
  const before = fs.readFileSync(path.join(root, '.codegraph/codegraph.db'));
  try {
    const cmd = start(['index'], { CODEGRAPH_REBUILD_WAIT_MS: '1000' });
    await until(() => cmd.child.exitCode !== null);
    expect(cmd.child.exitCode).toBe(1);
    expect(cmd.output()).toContain(`Waiting up to 1s for the CodeGraph server with PID ${process.pid} (direct mode) to step aside`);
    expect(cmd.errors()).toContain('writer lock held');
    expect(cmd.errors()).toContain('did not step aside for the rebuild within 1s');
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
