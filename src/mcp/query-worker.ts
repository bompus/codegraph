/**
 * Query worker thread — issue: concurrent MCP tool calls starve the daemon.
 *
 * The shared daemon serves every session on ONE event loop with synchronous
 * `node:sqlite`. `codegraph_explore` is CPU-heavy (FTS + RWR/personalized-
 * PageRank + impact + output building) stitched together by microtask `await`s,
 * so N concurrent explores keep the microtask queue continuously full and
 * starve the macrotask phases — timers AND socket I/O. The transport freezes:
 * no response flushes, no request is read, until the whole batch drains. With
 * ~10 subagents that routinely exceeds the MCP client's request timeout.
 *
 * This worker moves the heavy read-tool dispatch OFF the daemon's main loop.
 * Each worker owns its OWN read connection (node:sqlite WAL allows N concurrent
 * readers across connections — verified: a worker reader sees the main writer's
 * committed catch-up/watcher writes), so {@link QueryPool} runs N tool calls in
 * true parallel up to core count while the main loop stays free for the MCP
 * transport. The worker runs {@link ToolHandler.executeReadTool} — validation +
 * dispatch + error classification — and returns the raw {@link ToolResult}; the
 * MAIN thread keeps the catch-up gate, the watcher-state notices (staleness /
 * worktree), `codegraph_status`, and telemetry, none of which a watcher-less
 * read connection can answer.
 */

import { parentPort, workerData } from 'worker_threads';
import type { ToolResult } from './tools';
import { collectBeforeExit } from '../worker-teardown';

interface WorkerInit {
  root: string | null;
}

interface CallMessage {
  type: 'call';
  id: number;
  toolName: string;
  args: Record<string, unknown>;
}

/** The pool retiring this idle worker (see QueryPool.retire). */
interface CloseMessage {
  type: 'close';
}

/**
 * What an idle worker does when the pool asks it to close: release what it
 * holds, run a full collection, then exit by itself.
 *
 * The collection comes before the exit on purpose: on Windows a worker thread
 * that ends while V8's concurrent marker is marking its heap can crash the
 * whole process, and a full collection finishes any marking in flight (see
 * worker-teardown.ts). The effects are passed in so a test can pin that order.
 */
export function closeWorker(effects: {
  closeProjects: () => void;
  closeGraph: () => void;
  collect: () => boolean;
  exit: (code: number) => void;
}): void {
  try { effects.closeProjects(); } catch { /* already closed */ }
  try { effects.closeGraph(); } catch { /* already closed */ }
  effects.collect();
  effects.exit(0);
}

/**
 * The pool letting a `projectPath` project go (the main thread released it, or
 * `codegraph index` is rebuilding it): close this worker's connection to it,
 * then say so.
 */
interface ReleaseMessage {
  type: 'release';
  id: number;
  root: string;
}

// Mirror the engine's lazy-require of the heavy CodeGraph + tools chain. This
// module is only ever loaded as a Worker, so the require runs once on spawn.
const loadCodeGraph = (): typeof import('../index').default =>
  (require('../codegraph') as typeof import('../codegraph')).default;
const loadToolHandler = (): typeof import('./tools').ToolHandler =>
  (require('./tools') as typeof import('./tools')).ToolHandler;

if (parentPort) {
  const port = parentPort;
  const { root } = workerData as WorkerInit;

  // Open the default project's READ connection once, if present. Other repos are
  // opened lazily on first cross-project (projectPath) call by the ToolHandler's
  // own per-handler cache. openSync does not start a watcher — workers are pure
  // readers; the single watcher/writer stays on the daemon's main thread.
  // `readOnly` skips the writer-side open work (migration/heal/WAL probes) that
  // only the daemon's connection may run, and `compactConnection` keeps the
  // per-worker page cache and mmap small so a grown pool's summed RSS stays
  // near a single connection's.
  //
  // A `projectPath` project is opened read-only too (#3286). A writable open
  // rebuilds the search table and the indexes an interrupted bulk load left
  // out: the writer's work (#1963). The main thread is that writer, and opens
  // every project before it sends a call here. A worker that started inside the
  // writer's bulk load found the search triggers gone and "repaired" them itself.
  let handler: InstanceType<typeof import('./tools').ToolHandler> | null = null;
  let cg: ReturnType<ReturnType<typeof loadCodeGraph>['openSync']> | null = null;
  let initError: string | null = null;
  try {
    cg = root ? loadCodeGraph().openSync(root, { readOnly: true, compactConnection: true }) : null;
    handler = new (loadToolHandler())(cg);
    handler.setProjectLifecycle({
      open: (projectRoot) => loadCodeGraph().openSync(projectRoot, { readOnly: true, compactConnection: true }),
      // No watcher and no catch-up here: the main thread ran both before the call.
      activate: async () => {},
      release: (project) => { project.close(); },
    });
  } catch (err) {
    initError = err instanceof Error ? err.message : String(err);
  }

  // Tell the pool we're up. `ok:false` lets the pool count a hard open failure
  // against its crash budget (→ fall back to in-process) without hanging.
  port.postMessage({ type: 'ready', ok: initError === null, error: initError });

  port.on('message', (msg: CallMessage | CloseMessage | ReleaseMessage) => {
    if (msg?.type === 'release') {
      const done = (): void => { port.postMessage({ type: 'released', id: msg.id }); };
      if (!handler) done();
      else void handler.releaseProject(msg.root).then(done, done);
      return;
    }
    if (msg?.type === 'close') {
      closeWorker({
        closeProjects: () => { void handler?.closeAll(); },
        closeGraph: () => { cg?.close(); },
        collect: collectBeforeExit,
        exit: (code) => process.exit(code),
      });
      return;
    }
    if (!msg || msg.type !== 'call') return;
    void serve(msg);
  });

  const serve = async (msg: CallMessage): Promise<void> => {
    // Test-only crash hook so the pool's worker-recovery path is exercisable
    // deterministically. Gated behind an env flag only the suite sets — inert in
    // normal operation (and `__test_crash__` isn't a real tool name anyway).
    if (msg.toolName === '__test_crash__' && process.env.CODEGRAPH_QUERY_WORKER_ALLOW_TEST_CRASH === '1') {
      process.exit(13);
    }
    if (!handler) {
      port.postMessage({
        type: 'result',
        id: msg.id,
        result: errorResult(`codegraph worker could not open the project: ${initError}`),
      });
      return;
    }
    try {
      // executeReadTool already classifies NotIndexed/PathRefusal/internal errors
      // into a ToolResult and never throws — the catch is belt-and-suspenders.
      const result: ToolResult = await handler.executeReadTool(msg.toolName, msg.args);
      port.postMessage({ type: 'result', id: msg.id, result });
    } catch (err) {
      port.postMessage({
        type: 'result',
        id: msg.id,
        result: errorResult(err instanceof Error ? err.message : String(err)),
      });
    }
  };
}

function errorResult(text: string): ToolResult {
  return { isError: true, content: [{ type: 'text', text }] };
}
