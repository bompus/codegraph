/**
 * Query pool — runs CPU-heavy read-tool calls on a pool of worker threads so
 * the shared daemon's main event loop stays free for the MCP transport.
 *
 * Why this exists: see {@link ./query-worker}. One daemon, one event loop, one
 * synchronous SQLite connection serializes every concurrent `codegraph_explore`
 * AND starves the transport (a 10-way wave delivered 0 transport heartbeats in
 * 25s — responses can't flush until the whole batch drains, so clients time
 * out). Spreading the dispatch across worker threads (each its own WAL read
 * connection) restores true multi-core parallelism and an idle main loop.
 *
 * Properties:
 *   - warm floor: one eager worker on construct, then paced background growth
 *     to a small floor (see DEFAULT_WARM_FLOOR), so a burst of short calls
 *     parallelizes instead of finishing serially before the first spawn could
 *     help. Beyond the floor the pool still grows to `size` on demand, and
 *     idle workers retire back down (see DEFAULT_IDLE_RETIRE_MS), so the floor
 *     costs a few extra connections only while calls are flowing.
 *   - crash recovery: a dead worker is respawned and its in-flight call retried
 *     once; a poison call that keeps crashing fails gracefully (never wedges the
 *     pool). A crash budget trips a circuit breaker (`healthy` → false) so the
 *     caller falls back to in-process dispatch instead of thrashing respawns.
 *   - graceful backstop: a call that can't be served within `softTimeoutMs`
 *     resolves with SUCCESS-shaped "busy, retry" guidance — never `isError`, so
 *     a momentary overload can't teach the agent to abandon codegraph — instead
 *     of hanging past the client's hard timeout.
 */

import { Worker } from 'worker_threads';
import * as path from 'path';
import * as os from 'os';
import type { ToolResult } from './tools';

/** Compiled sibling — `query-worker.js` lives next to this file in `dist/mcp/`. */
const WORKER_FILE = path.join(__dirname, 'query-worker.js');

/**
 * Minimal worker surface the pool drives — satisfied by a real `worker_threads`
 * Worker. Abstracted so tests can inject a fake worker and exercise the pool's
 * queue / growth / crash-recovery / backstop logic without spawning threads or
 * needing a built `dist/`.
 */
export interface PoolWorker {
  postMessage(msg: unknown): void;
  terminate(): Promise<number> | void;
  on(event: 'message', cb: (m: unknown) => void): void;
  on(event: 'error', cb: (e: Error) => void): void;
  on(event: 'exit', cb: (code: number) => void): void;
}

/** Default linger before a queued call is answered with busy-guidance. */
const DEFAULT_BUSY_TIMEOUT_MS = 45_000; // < the ~60s MCP client request timeout

/** How long a retired idle worker gets to close and exit before it is terminated. */
const RETIRE_TIMEOUT_MS = 5_000;

/** Hard ceiling on pool size regardless of core count / env. */
const MAX_POOL_SIZE = 16;

/**
 * Total worker deaths before the pool declares itself unhealthy and the caller
 * reverts to in-process dispatch. High enough to ride out a few transient
 * crashes, low enough that a systematically-broken worker (e.g. a platform that
 * can't spawn threads) degrades quickly instead of respawning forever.
 */
const CRASH_BUDGET = 12;

/**
 * Max workers cold-starting at once. A worker's cold start is heavy — full
 * module load (tree-sitter etc.) + opening a large WAL DB — and starting the
 * whole pool simultaneously thrashes CPU/I-O so badly it can stall the daemon's
 * main loop for tens of seconds. Warming a couple at a time keeps each start
 * fast; as one reports ready the next begins, so the pool still reaches full
 * size within a few calls of a burst, just without the thundering herd.
 */
const MAX_CONCURRENT_SPAWN = 2;

/**
 * Max workers cold-starting at once once the pool is warm. The 2-at-a-time cap
 * protects the COLD daemon — its first call can arrive before the eager worker
 * finishes starting, and a herd of full starts would stall the main loop. Once
 * `everReady`, a burst is what the pool exists for and the daemon is already
 * serving, so a burst may grow at twice that pace.
 */
const MAX_WARM_SPAWN = 4;

/**
 * How many workers the pool trickle-spawns ahead of demand. A burst of short
 * calls (e.g. 8 explores at ~15ms) finishes before the on-demand ladder could
 * spawn a second worker — the jobs then run serially anyway, plus IPC overhead,
 * which is strictly worse than an in-process serial dispatch. Keeping a small
 * floor of warm workers lets a real burst actually parallelize. The floor is
 * filled by paced background growth bounded by the spawn caps — never by a
 * thundering herd — on pool progress events and {@link warm} calls. `0`
 * restores lazy-only growth.
 */
const DEFAULT_WARM_FLOOR = 4;

function resolveWarmFloor(): number {
  const raw = process.env.CODEGRAPH_QUERY_POOL_WARM;
  if (raw === undefined || raw === '') return DEFAULT_WARM_FLOOR;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_WARM_FLOOR;
}

/**
 * A worker idle this long is retired, down to the one warm worker. Each holds a
 * V8 heap plus its own SQLite connection (page cache and memory map), so a
 * burst that grew the pool must not keep that memory for the daemon's
 * lifetime. `CODEGRAPH_QUERY_IDLE_RETIRE_MS=0` keeps every worker.
 */
const DEFAULT_IDLE_RETIRE_MS = 60_000;

function resolveIdleRetireMs(): number {
  const raw = process.env.CODEGRAPH_QUERY_IDLE_RETIRE_MS;
  if (raw === undefined || raw === '') return DEFAULT_IDLE_RETIRE_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_IDLE_RETIRE_MS;
}

/**
 * How long `destroy()` waits for a worker that is still starting up before
 * terminating it anyway. Terminating a worker while it is still loading its
 * modules can take the whole process down with an access violation
 * (0xC0000005, seen on Windows), and the daemon shuts its pool down whenever
 * it stops — a session that ends within a few seconds of starting has a
 * worker in exactly that state. A start takes about a second normally and a
 * few under heavy load; the cap only bounds a start that is wedged.
 */
const WORKER_START_SETTLE_MS = 15_000;

/**
 * How long a read call may wait for the pool's first worker to finish cold-
 * starting before falling back to in-process dispatch. The daemon's very
 * first tool call can land while the eager worker's handshake is still in
 * flight (a ~40 ms window even on a fast host); going in-process there pays a
 * seconds-long lazy module load on the transport thread — far worse than
 * waiting the remaining spawn latency out. Well under the in-process cold
 * cost, so a genuinely wedged spawn still loses to the in-process path.
 */
const READY_GRACE_MS = 4_000;

/** Shape of a message a worker posts back (ready handshake or a tool result). */
interface WorkerMessage {
  type?: string;
  ok?: boolean;
  id?: number;
  result?: ToolResult;
}

interface Job {
  id: number;
  toolName: string;
  args: Record<string, unknown>;
  resolve: (r: ToolResult) => void;
  retries: number;
  settled: boolean;
  enqueuedAt: number;
  /** When a worker took the call; unset while it waits in the queue. */
  startedAt?: number;
  /** How long workers that crashed on the call had run it. */
  crashedMs?: number;
  /** When the backstop answered the caller "busy" with the call unfinished. */
  busyAt?: number;
  softTimer?: NodeJS.Timeout;
}

export interface QueryPoolOptions {
  /** Default project root each worker opens at spawn, or null for per-call projects. */
  root: string | null;
  /** Max worker threads. Defaults to `clamp(cores-1, 1, 16)`. */
  size?: number;
  /** Linger before a queued call gets busy-guidance. Default 45s. */
  softTimeoutMs?: number;
  /** Retries for an in-flight call whose worker crashed. Default 1. */
  maxRetries?: number;
  /** Worker factory (tests inject a fake). Defaults to a real `worker_threads` Worker. */
  createWorker?: () => PoolWorker;
  /** Idle time before a worker beyond the first is retired; 0 never retires. */
  idleRetireMs?: number;
  /** How long a retired worker gets to close and exit by itself before it is terminated. Default 5s. */
  retireTimeoutMs?: number;
  /** How long destroy() waits on a worker still starting up (tests shorten it). Default 15s. */
  startSettleMs?: number;
  /**
   * Workers trickle-spawned ahead of demand (see DEFAULT_WARM_FLOOR). Capped at
   * `size`; 0 disables pre-warming. Default `CODEGRAPH_QUERY_POOL_WARM` or 4.
   */
  warmFloor?: number;
  /** A call that takes longer than this gets a log line saying where the time went. Default 10s. */
  slowCallLogMs?: number;
  /** Where those lines go (tests record them). Defaults to stderr, which the daemon keeps in daemon.log. */
  log?: (line: string) => void;
}

/**
 * Resolve the pool size from the `CODEGRAPH_QUERY_POOL_SIZE` override and the
 * machine's core count. `0` (or a negative) explicitly disables the pool (the
 * caller serves in-process — today's behavior). Unset → `clamp(cores-1, 1, 16)`:
 * leave a core for the main loop + OS, but never zero, since even one worker
 * frees the transport and lets responses flush incrementally.
 */
export function resolvePoolSize(envVal: string | undefined, cpuCount: number): number {
  if (envVal !== undefined && envVal !== '') {
    const n = Number(envVal);
    if (Number.isFinite(n) && n >= 0) return Math.min(Math.floor(n), MAX_POOL_SIZE);
    // non-numeric / negative → fall through to the default
  }
  return Math.max(1, Math.min(cpuCount - 1, MAX_POOL_SIZE));
}

function resolveBusyTimeoutMs(): number {
  const raw = process.env.CODEGRAPH_QUERY_BUSY_TIMEOUT_MS;
  if (raw === undefined || raw === '') return DEFAULT_BUSY_TIMEOUT_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1000) return DEFAULT_BUSY_TIMEOUT_MS;
  return Math.floor(n);
}

/** The pool's own "busy" answers, told apart by identity so no marker reaches a client. */
const busyAnswers = new WeakSet<ToolResult>();

/** Whether `result` is the pool saying it is busy, not a tool's answer. */
export function isBusyAnswer(result: ToolResult): boolean {
  return busyAnswers.has(result);
}

/**
 * Success-shaped guidance for a call the backstop answered unfinished (NEVER
 * isError — see the abandonment rule). It says which of two things happened,
 * because they call for different fixes (#3286): the call never reached a
 * worker, which is traffic, or a worker has been on it the whole time, which
 * is a slow query. The second used to be reported as the first, "waited 45s
 * in the queue", by a pool with every worker but one idle.
 */
function busyGuidance(waitedMs: number, ranMs?: number, crashedMs = 0): ToolResult {
  const secs = (ms: number): number => Math.max(1, Math.round(ms / 1000));
  const lead = ranMs === undefined
    ? `CodeGraph is busy serving other concurrent requests right now (${crashedMs >= 1000
      ? `a worker ran this call for ${secs(crashedMs)}s and stopped; it is waiting for another`
      : `this call waited ${secs(waitedMs)}s in the queue`}). ` +
      `This is NOT an error and the index is fine — wait a few seconds and retry this exact call; it will return normally. `
    : `CodeGraph is still working on this call: it has run for ${secs(ranMs)}s without finishing` +
      (waitedMs >= 1000 ? `, after ${secs(waitedMs)}s waiting for a free worker` : '') + `. ` +
      `This is NOT an error and the index is fine — a query can be this slow while the index is first read from disk ` +
      `or a large sync is under way, and the same call is usually quick once that is over. ` +
      `Wait a few seconds and retry this exact call. `;
  const result: ToolResult = {
    content: [{ type: 'text', text: lead + `If you can't wait, use your built-in tools for just this one step.` }],
  };
  busyAnswers.add(result);
  return result;
}

/** A call slower than this is worth a line in the log. */
const DEFAULT_SLOW_CALL_LOG_MS = 10_000;

/** Seconds to one decimal, for a log line. */
function logSecs(ms: number): string {
  return `${(Math.max(0, ms) / 1000).toFixed(1)}s`;
}

/** A call's time so far, by whether a worker was on it: one that crashed on it was. */
function timeSplit(job: Job, now: number): { waited: number; ran: number } {
  const ran = (job.crashedMs ?? 0) + now - (job.startedAt ?? now);
  return { waited: now - job.enqueuedAt - ran, ran };
}

export class QueryPool {
  private idle: PoolWorker[] = [];
  private queue: Job[] = [];
  private inflight = new Map<PoolWorker, Job>();
  private workers = new Set<PoolWorker>();
  // Workers spawned but not yet 'ready'. Growth must count these so a single
  // first call (with the eager worker still starting) doesn't spawn the WHOLE
  // pool at once — N simultaneous cold worker starts (each a full module load +
  // a large DB open) saturate the box and starve the main loop. Grow only when
  // the queue outstrips idle + pending.
  private pendingWorkers = new Set<PoolWorker>();
  // Each worker's start, settled when it posts 'ready' (either way) or goes
  // away — what destroy() waits on before terminating it (see
  // WORKER_START_SETTLE_MS).
  private starts = new Map<PoolWorker, { settled: Promise<void>; settle: () => void }>();
  private nextId = 1;
  private totalCrashes = 0;
  private destroyed = false;
  private readonly root: string | null;
  private readonly maxSize: number;
  private readonly softTimeoutMs: number;
  private readonly maxRetries: number;
  private readonly slowCallLogMs: number;
  private readonly log: (line: string) => void;
  private readonly createWorker: () => PoolWorker;
  /** When each idle worker became idle, for retirement. */
  private idleSince = new Map<PoolWorker, number>();
  private readonly idleRetireMs: number;
  private readonly retireTimeoutMs: number;
  private retireTimer?: ReturnType<typeof setInterval>;
  // Retired workers asked to exit, with the timer that terminates one that
  // hasn't by retireTimeoutMs and what destroy() waits on.
  private retiring = new Map<PoolWorker, { cap: NodeJS.Timeout; gone: Promise<void>; settle: () => void }>();
  private readonly startSettleMs: number;
  private readonly warmFloor: number;
  // Releases of a `projectPath` project in flight (releaseRoot): the workers
  // that have not said 'released' yet, and what to call once none is left.
  private releases = new Map<number, { waiting: Set<PoolWorker>; done: () => void }>();
  private nextReleaseId = 1;

  constructor(opts: QueryPoolOptions) {
    this.root = opts.root;
    this.maxSize = Math.max(1, Math.min(opts.size ?? Math.max(1, os.cpus().length - 1), MAX_POOL_SIZE));
    this.softTimeoutMs = opts.softTimeoutMs ?? resolveBusyTimeoutMs();
    this.maxRetries = opts.maxRetries ?? 1;
    this.createWorker = opts.createWorker ?? (() => new Worker(WORKER_FILE, { workerData: { root: this.root } }));
    this.idleRetireMs = opts.idleRetireMs ?? resolveIdleRetireMs();
    this.retireTimeoutMs = opts.retireTimeoutMs ?? RETIRE_TIMEOUT_MS;
    if (this.idleRetireMs > 0) {
      this.retireTimer = setInterval(() => this.retireIdle(), Math.max(1_000, this.idleRetireMs / 4));
      this.retireTimer.unref?.();
    }
    this.startSettleMs = opts.startSettleMs ?? WORKER_START_SETTLE_MS;
    this.slowCallLogMs = opts.slowCallLogMs ?? DEFAULT_SLOW_CALL_LOG_MS;
    this.log = opts.log ?? ((line) => { process.stderr.write(`[CodeGraph MCP] ${line}\n`); });
    this.warmFloor = Math.min(opts.warmFloor ?? resolveWarmFloor(), this.maxSize);
    // One eager warm worker, ready for the first call. A pool with no default
    // project waits for its first call instead: most such sessions never query.
    if (this.root !== null) this.spawnOne();
  }

  /** How many workers may be starting at once — stricter while the pool is cold. */
  private spawnCap(): number {
    return this.everReady ? MAX_WARM_SPAWN : MAX_CONCURRENT_SPAWN;
  }

  /**
   * Grow toward the warm floor (and from zero when nothing is running). Called
   * per dispatch and from {@link drain} on every worker progress event, so the
   * floor fills in the background bounded by the spawn cap. Calls are served
   * in-process until a worker is ready, so the call that triggers this does
   * not wait for it.
   */
  warm(): void {
    while (this.workers.size < this.warmFloor && this.pendingWorkers.size < this.spawnCap() && this.healthy) {
      this.spawnOne();
    }
  }

  /**
   * Terminate workers idle for `idleRetireMs`, oldest idle first. A pool with a
   * default project keeps one warm; a pool without one retires them all, since
   * {@link warm} starts another on the next call that names a project.
   * A retired worker leaves `workers` before it is retired, so its exit is
   * not counted as a crash (onWorkerGone ignores workers it no longer owns).
   */
  private retireIdle(now = Date.now()): void {
    if (this.destroyed) return;
    const keep = this.root === null ? 0 : 1;
    const stale = this.idle
      .filter((w) => now - (this.idleSince.get(w) ?? now) >= this.idleRetireMs)
      .sort((a, b) => (this.idleSince.get(a) ?? 0) - (this.idleSince.get(b) ?? 0));
    for (const w of stale) {
      if (this.workers.size <= keep) break;
      this.workers.delete(w);
      this.idle = this.idle.filter((x) => x !== w);
      this.idleSince.delete(w);
      this.retire(w);
    }
    // An empty pool is cold again: serve in-process until the next worker is ready.
    if (this.workers.size === 0) this.everReady = false;
  }

  /**
   * Ask an idle worker to exit by itself rather than terminating it: it closes
   * its connections and collects garbage first, so no marking is in flight when
   * its thread ends (see worker-teardown.ts — terminating a worker mid-mark
   * crashed the process on Windows). One that hasn't gone by `retireTimeoutMs`
   * is terminated, through the pool's start-aware path.
   */
  private retire(w: PoolWorker): void {
    const terminate = (): void => {
      void this.terminateStarted(w).then(() => this.retired(w));
    };
    const cap = setTimeout(terminate, this.retireTimeoutMs);
    cap.unref?.();
    let settle!: () => void;
    const gone = new Promise<void>((resolve) => { settle = resolve; });
    this.retiring.set(w, { cap, gone, settle });
    try {
      w.postMessage({ type: 'close' });
    } catch {
      // A worker that can't take the message is gone already: terminate it now.
      this.retired(w);
      terminate();
    }
  }

  /** A retiring worker has exited (or was terminated): stop its cap and release destroy(). */
  private retired(w: PoolWorker): void {
    const retirement = this.retiring.get(w);
    if (!retirement) return;
    clearTimeout(retirement.cap);
    this.retiring.delete(w);
    retirement.settle();
  }

  /** Put a worker back on the idle stack and note when it went idle. */
  private park(w: PoolWorker): void {
    this.idle.push(w);
    this.idleSince.set(w, Date.now());
  }

  /** Pool size cap (for logging/status). */
  get size(): number { return this.maxSize; }

  /** Live worker count (for tests/status). */
  get liveWorkers(): number { return this.workers.size; }

  /**
   * False once the crash budget is exhausted (or after destroy). The ToolHandler
   * checks this and falls back to in-process dispatch — a broken worker platform
   * degrades to today's behavior instead of failing tool calls.
   */
  get healthy(): boolean {
    return !this.destroyed && this.totalCrashes < CRASH_BUDGET;
  }

  /**
   * True once at least one worker has completed its cold start (posted the
   * 'ready' handshake). Until then the ToolHandler serves calls IN-PROCESS:
   * a worker cold start is a full module load + DB open — seconds normally,
   * tens of seconds on a loaded machine — and a call queued behind it gets
   * nothing until the 45s busy backstop. The daemon's very first tool call
   * hitting that window was the recurring #662 test flake (and a real
   * first-call stall for agents). The pool exists for CONCURRENT load, which
   * by definition arrives after warm-up; the pre-pool in-process path is
   * strictly better while nothing is warm. Stays true until idle retirement
   * empties the pool — crash-respawn gaps are covered by retry + backstop.
   */
  get ready(): boolean {
    return this.everReady && !this.destroyed;
  }
  private everReady = false;

  /**
   * Wait for the pool's first worker to post its 'ready' handshake, up to
   * {@link READY_GRACE_MS}. Returns whether the pool is ready afterward.
   * Covers the cold-window race between the eager spawn and the first client
   * call; resolves immediately once a worker is ready, or when nothing is on
   * its way up (project-less pools, crashed-out spawns, destroyed pools).
   */
  async awaitReady(graceMs = READY_GRACE_MS): Promise<boolean> {
    if (this.ready) return true;
    if (this.destroyed || this.pendingWorkers.size === 0) return false;
    const pending = [...this.pendingWorkers]
      .map((w) => this.starts.get(w)?.settled)
      .filter((p): p is Promise<void> => p !== undefined);
    if (pending.length === 0) return false;
    let cap: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.all(pending),
      new Promise<void>((resolve) => { cap = setTimeout(resolve, graceMs); cap.unref?.(); }),
    ]);
    clearTimeout(cap);
    return this.ready;
  }

  private spawnOne(): void {
    if (this.destroyed || this.workers.size >= this.maxSize) return;
    let w: PoolWorker;
    try {
      w = this.createWorker();
    } catch {
      this.totalCrashes++; // counts toward the circuit breaker
      return;
    }
    this.workers.add(w);
    this.pendingWorkers.add(w);
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => { settle = resolve; });
    this.starts.set(w, { settled, settle });
    w.on('message', (m) => this.onMessage(w, (m ?? {}) as WorkerMessage));
    w.on('error', () => { this.startSettled(w); this.releaseAnswered(w); this.onWorkerGone(w); });
    w.on('exit', (code) => { this.startSettled(w); this.releaseAnswered(w); this.retired(w); if (code !== 0) this.onWorkerGone(w); });
  }

  /**
   * Have every worker close its connection to the `projectPath` project at
   * `root`, and resolve once each has said so (or has gone, or `timeoutMs` has
   * passed). The main thread releases a project only after this, so a worker
   * never holds one the main thread let go of: when `codegraph index` rebuilds
   * it, one handle left open makes its delete of the database fail on Windows.
   * Workers retiring meanwhile are waited for too. The default project is not
   * this: the engine stops the whole pool for a rebuild of that one.
   */
  releaseRoot(root: string, timeoutMs = 10_000): Promise<void> {
    if (this.destroyed) return Promise.resolve();
    const retiring = Promise.all([...this.retiring.values()].map((retirement) => retirement.gone)).then(() => undefined);
    const waiting = new Set(this.workers);
    if (waiting.size === 0) return retiring;
    const id = this.nextReleaseId++;
    const answered = new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.releases.has(id)) return;
        this.releases.delete(id);
        this.log(`A query worker did not close ${root} within ${timeoutMs}ms; going on without it.`);
        resolve();
      }, timeoutMs);
      timer.unref?.();
      this.releases.set(id, { waiting, done: () => { clearTimeout(timer); resolve(); } });
    });
    for (const w of [...waiting]) {
      try {
        w.postMessage({ type: 'release', id, root });
      } catch {
        this.releaseAnswered(w, id); // already gone
      }
    }
    return Promise.all([answered, retiring]).then(() => undefined);
  }

  /** Worker `w` answered release `id` (or, with no id, went away and answers none). */
  private releaseAnswered(w: PoolWorker, id?: number): void {
    for (const [releaseId, release] of this.releases) {
      if (id !== undefined && releaseId !== id) continue;
      release.waiting.delete(w);
      if (release.waiting.size === 0) {
        this.releases.delete(releaseId);
        release.done();
      }
    }
  }

  private onMessage(w: PoolWorker, m: WorkerMessage): void {
    // Before the retired-worker check: destroy() waits on this for a worker
    // it has already let go of.
    if (m?.type === 'ready') this.startSettled(w);
    if (m?.type === 'released') {
      this.releaseAnswered(w, m.id);
      return;
    }
    if (!m || !this.workers.has(w)) return; // ignore late messages from retired workers
    if (m.type === 'ready') {
      if (!this.pendingWorkers.delete(w)) return; // already handled this handshake
      if (m.ok === false) {
        this.onWorkerGone(w); // failed opens consume the same budget as crashes
        return;
      }
      this.everReady = true;
      this.park(w);
      this.drain();
      return;
    }
    if (m.type === 'result') {
      const job = this.inflight.get(w);
      this.inflight.delete(w);
      this.park(w);
      if (job) this.noteFinished(job);
      if (job) this.settle(job, m.result ?? busyGuidance(0));
      this.drain();
    }
  }

  // A worker died (crash hook, OOM, segfault, exit≠0). Respawn a replacement and
  // retry its in-flight job once; a job that keeps crashing workers fails
  // gracefully so it can't loop the pool forever.
  private onWorkerGone(w: PoolWorker): void {
    if (!this.workers.has(w)) return; // already handled (error+exit both fire)
    this.workers.delete(w);
    this.pendingWorkers.delete(w);
    this.idle = this.idle.filter((x) => x !== w);
    this.idleSince.delete(w);
    this.totalCrashes++;
    const job = this.inflight.get(w);
    this.inflight.delete(w);
    try { void w.terminate(); } catch { /* already gone */ }
    if (this.healthy) this.spawnOne(); // keep capacity
    if (job) {
      if (job.retries < this.maxRetries && this.healthy) {
        job.retries++;
        job.crashedMs = (job.crashedMs ?? 0) + Date.now() - (job.startedAt ?? Date.now());
        job.startedAt = undefined; // waiting again, for the worker that replaces this one
        this.queue.unshift(job); // head of line — retry promptly
      } else {
        this.settle(job, { isError: true, content: [{ type: 'text', text: 'codegraph worker crashed; please retry the call.' }] });
      }
    }
    this.drain();
  }

  private drain(): void {
    // Refill toward the warm floor on every progress event, so a burst finds
    // idle workers instead of paying the cold-start ladder serially.
    this.warm();
    // Grow toward maxSize while queued work outstrips workers that are idle OR
    // already on their way up (pending) — so we never spawn the whole pool for a
    // single call whose eager worker just hasn't reported ready yet.
    while (
      this.queue.length > this.idle.length + this.pendingWorkers.size &&
      this.workers.size < this.maxSize &&
      this.pendingWorkers.size < this.spawnCap() &&
      this.healthy
    ) {
      this.spawnOne();
    }
    while (this.idle.length && this.queue.length) {
      // Skip jobs the backstop already answered.
      let job: Job | undefined;
      while (this.queue.length && (job = this.queue.shift()) && job.settled) job = undefined;
      if (!job || job.settled) break;
      const w = this.idle.pop()!;
      this.inflight.set(w, job);
      job.startedAt = Date.now();
      w.postMessage({ type: 'call', id: job.id, toolName: job.toolName, args: job.args });
    }
  }

  private settle(job: Job, result: ToolResult): void {
    if (job.settled) return; // already answered (by backstop or worker)
    job.settled = true;
    if (job.softTimer) clearTimeout(job.softTimer);
    job.resolve(result);
  }

  /** Run a read tool on the pool. Always resolves (never rejects). */
  run(toolName: string, args: Record<string, unknown>): Promise<ToolResult> {
    return new Promise<ToolResult>((resolve) => {
      const job: Job = {
        id: this.nextId++, toolName, args, resolve,
        retries: 0, settled: false, enqueuedAt: Date.now(),
      };
      // Don't let the caller wait past softTimeoutMs. The worker may still be
      // busy (we can't cancel synchronous CPU), but the CLIENT gets a prompt,
      // success-shaped "retry" instead of a hard timeout.
      job.softTimer = setTimeout(() => {
        if (!job.settled) this.answerBusy(job);
      }, this.softTimeoutMs);
      job.softTimer.unref?.();
      this.queue.push(job);
      this.drain();
    });
  }

  /**
   * The backstop: answer a caller whose call is not done, and say in the log
   * which it was, a call no worker had reached or one a worker is still on.
   * The tool's name only, never its arguments: a query can be the user's code.
   */
  private answerBusy(job: Job): void {
    const now = Date.now();
    job.busyAt = now;
    const { waited, ran } = timeSplit(job, now);
    if (job.startedAt === undefined) {
      this.log(
        `${job.toolName} was answered "busy" after ${logSecs(waited)} in the queue` +
        (ran >= 1000 ? `, after a worker had run it for ${logSecs(ran)} and crashed` : '') + `: no worker was free ` +
        `(${this.inflight.size} of ${this.workers.size} running a call, ${this.queue.filter((queued) => !queued.settled).length} waiting).`,
      );
      this.settle(job, busyGuidance(waited, undefined, ran));
      return;
    }
    this.log(
      `${job.toolName} was answered "busy" after ${logSecs(now - job.enqueuedAt)}: it waited ${logSecs(waited)} ` +
      `for a worker and has been running for ${logSecs(ran)}. The worker stays on it until it finishes.`,
    );
    this.settle(job, busyGuidance(waited, ran));
  }

  /** A worker has finished `job`: log it when it was slow, or when its caller had stopped waiting. */
  private noteFinished(job: Job): void {
    const now = Date.now();
    const { waited, ran } = timeSplit(job, now);
    if (job.busyAt !== undefined) {
      this.log(
        `${job.toolName} finished after running ${logSecs(ran)}; its caller had been answered "busy" ` +
        `${logSecs(now - job.busyAt)} earlier.`,
      );
    } else if (!job.settled && now - job.enqueuedAt >= this.slowCallLogMs) {
      this.log(
        `Slow call: ${job.toolName} took ${logSecs(now - job.enqueuedAt)} ` +
        `(waited ${logSecs(waited)} for a worker, ran ${logSecs(ran)}).`,
      );
    }
  }

  /**
   * {@link run}, but only when a warm worker is idle right now, so the call
   * starts at once; null, with nothing queued, when every worker is busy or
   * none has finished its cold start. For a caller that has its own way to
   * answer and must not wait behind other calls: the prompt hook (#3284). An
   * idle worker means nothing unsettled is queued (each idle worker drains the
   * queue), so the job goes straight to it.
   */
  tryRun(toolName: string, args: Record<string, unknown>): Promise<ToolResult> | null {
    if (!this.healthy || !this.ready || this.idle.length === 0) return null;
    return this.run(toolName, args);
  }

  private startSettled(w: PoolWorker): void {
    const start = this.starts.get(w);
    if (!start) return;
    this.starts.delete(w);
    start.settle();
  }

  /**
   * Terminate a worker, but not while it is still starting up: wait for it to
   * post 'ready' (or go away), up to `startSettleMs` (WORKER_START_SETTLE_MS —
   * see that constant for the crash this avoids).
   */
  private async terminateStarted(w: PoolWorker): Promise<void> {
    const start = this.starts.get(w);
    if (start) {
      let cap: NodeJS.Timeout | undefined;
      await Promise.race([
        start.settled,
        new Promise<void>((resolve) => { cap = setTimeout(resolve, this.startSettleMs); cap.unref?.(); }),
      ]);
      clearTimeout(cap);
    }
    try { await w.terminate(); } catch { /* already gone */ }
  }

  /**
   * Terminate all workers and answer any outstanding calls gracefully. A worker
   * still starting up is terminated once it has started (see
   * WORKER_START_SETTLE_MS); outstanding calls are answered first. A retired
   * worker still on its way out is waited for, not left to end with the process.
   */
  async destroy(): Promise<void> {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.retireTimer) clearInterval(this.retireTimer);
    const ws = [...this.workers];
    this.workers.clear();
    this.pendingWorkers.clear();
    this.idle = [];
    for (const job of [...this.inflight.values(), ...this.queue]) {
      this.settle(job, { isError: true, content: [{ type: 'text', text: 'codegraph is shutting down; retry shortly.' }] });
    }
    this.inflight.clear();
    this.queue = [];
    // Every worker is ending, and with it every connection a release waits on.
    for (const release of this.releases.values()) release.done();
    this.releases.clear();
    await Promise.all([
      ...ws.map((w) => this.terminateStarted(w)),
      ...[...this.retiring.values()].map((retirement) => retirement.gone),
    ]);
  }
}
