/**
 * CodeGraph MCP Server
 *
 * Model Context Protocol server that exposes CodeGraph functionality
 * as tools for AI assistants like Claude.
 *
 * @module mcp
 *
 * @example
 * ```typescript
 * import { MCPServer } from 'codegraph';
 *
 * const server = new MCPServer('/path/to/project');
 * await server.start();
 * ```
 *
 * Runtime modes (decided in {@link MCPServer.start}):
 *
 * - **Direct** — one process serves one MCP client over stdio. The pre-#411
 *   behavior; used when the user opts out (`CODEGRAPH_NO_DAEMON=1`), no
 *   `.codegraph/` is reachable, or the daemon machinery fails for any reason.
 * - **Proxy** — what an MCP host actually talks to when sharing is on: a thin
 *   stdio↔socket pipe to the shared daemon. The proxy carries the #277 PPID
 *   watchdog, so a SIGKILL'd host reaps its proxy promptly. See {@link ./proxy.ts}.
 * - **Daemon** — a *detached* background process (its own session/process
 *   group) that serves N proxies over a Unix-domain socket / named pipe,
 *   sharing one CodeGraph + watcher + SQLite handle. Spawned on demand; never a
 *   child of any host, so it survives individual sessions and is reaped by
 *   client-refcount + idle timeout. See {@link ./daemon.ts} and issue #411.
 *
 * The detached-daemon + always-proxy split is the fix for the review finding
 * that the original in-process daemon (a) was the first host's child, so closing
 * that terminal severed every other client, and (b) disabled the PPID watchdog,
 * regressing #277 (orphaned daemons on host SIGKILL).
 */

import * as fs from 'fs';
import * as path from 'path';
import { spawn, StdioOptions, type ChildProcess } from 'child_process';
import { resolveServerRoot, getCodeGraphDir, canonicalProjectRoot, isInitialized, assertUnlinkedIndex } from '../directory';
import { StdioTransport } from './transport';
import { MCPEngine } from './engine';
import { MCPSession } from './session';
import {
  Daemon,
  clearStaleDaemonLock,
  installChangedReason,
  isProcessAlive,
  tryAcquireDaemonLock,
} from './daemon';
import { clearStaleDaemonArtifacts, stopOlderDaemon } from './daemon-registry';
import { connectWithHello, DAEMON_HELLO_TIMEOUT_MS, runLocalHandshakeProxy } from './proxy';
import { CodeGraphPackageJsonPath, CodeGraphPackageReleaseVersion, CodeGraphPackageVersion } from './version';
import {
  readWriterLock,
  getWriterPidPath,
  assertNoRebuild,
  isRebuildInProgress,
  isRebuildRunning,
  releaseWriterLock,
  tryAcquireWriterLock,
  writerLockHeldMessage,
  WRITER_LOCK_DEFER_ENV,
} from './writer-lock';

/** How often, and for how long, a replacement child retries the writer lock. */
const WRITER_HANDOVER_POLL_MS = 250;
const WRITER_HANDOVER_WAIT_MS = 30_000;
import {
  canProbeDaemonIdentity,
  daemonOptOutSet,
  decodeLockInfo,
  getDaemonPidPath,
  getDaemonSocketCandidates,
  probeDaemonIdentity,
} from './daemon-paths';
import { getTelemetry } from '../telemetry';
import { checkForUpdateInBackground } from '../upgrade/update-check';
import { EARLY_PPID } from './early-ppid';
import { cliArguments } from '../compiled';
import { supervisionLostReason, parsePpidPollMs, parseHostPpid } from './ppid-watchdog';
import { installMainThreadWatchdog, WatchdogHandle } from './liveness-watchdog';
import { armStartupHandshakeTimeout } from './startup-handshake';
import { treatStdinFailureAsShutdown } from './stdin-teardown';
import { HOST_PPID_ENV } from '../extraction/node-runtime-flags';

/** Default worker cap for a direct (single-client) session; see MCPEngineOptions.queryPoolDefaultMax (#1465). */
const DIRECT_QUERY_POOL_MAX = 2;

/**
 * Env var that marks a process as the *detached daemon* itself (set by
 * {@link spawnDetachedDaemon} when it re-invokes the CLI). Without it a
 * `serve --mcp` invocation is a launcher that connects-or-spawns; with it, the
 * process IS the daemon and must never try to spawn another (infinite spawn).
 */
const DAEMON_INTERNAL_ENV = 'CODEGRAPH_DAEMON_INTERNAL';
const DAEMON_EXPECTED_BUILD_ENV = 'CODEGRAPH_DAEMON_EXPECTED_BUILD';

/**
 * Env var naming the launcher that holds the project's writer slot for the
 * daemon it spawns, after stopping an older one (#2335). That daemon takes the
 * slot over instead of finding it held.
 */
const DAEMON_HANDOVER_ENV = 'CODEGRAPH_DAEMON_HANDOVER';

/**
 * Retries for the detached daemon arbitrating the O_EXCL lock against a racing
 * sibling. Tiny — the lock resolves on the first round in practice; the retries
 * only cover clearing a genuinely stale (dead-pid) lockfile.
 */
const TAKEOVER_MAX_RETRIES = 5;
const TAKEOVER_RETRY_DELAY_MS = 100;

/**
 * How long a daemon the writer slot is held for (#2335) waits out a racing
 * candidate that took the daemon lock first. That candidate cannot get the
 * slot, so it leaves; this bounds a wait that never ends.
 */
const HANDOVER_CANDIDATE_WAIT_MS = 5_000;

/**
 * A fallback that serves reads without a watcher or a writer lock (#1963).
 * Say so on stderr: otherwise a session that quietly stopped syncing looks
 * the same as a healthy one in the logs.
 */
function readOnlyFallback(root: string, holder: string): MCPEngine {
  process.stderr.write(`[CodeGraph MCP] Serving reads in-process without auto-sync: ${holder.replace(/\.$/, '')}.\n`);
  // Its read handle would keep `codegraph index` from replacing the database
  // on Windows, so it steps aside for a rebuild like a writing fallback.
  return new MCPEngine({ readOnly: true, rebuildHandover: { root } });
}

/**
 * Create an in-process fallback only when it cannot conflict with a live
 * legacy daemon. Plain-PID locks cannot prove daemon identity, but they still
 * prove that a process owns the legacy writer slot.
 */
function makeFallbackEngine(root: string): MCPEngine {
  assertNoRebuild(root);
  let existing: ReturnType<typeof decodeLockInfo> = null;
  try {
    existing = decodeLockInfo(fs.readFileSync(getDaemonPidPath(root), 'utf8'));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      throw new Error(`The daemon lock could not be read (${code ?? 'unknown error'}); refusing an in-process fallback.`);
    }
  }
  if (
    existing &&
    isProcessAlive(existing.pid) &&
    !canProbeDaemonIdentity(existing)
  ) {
    throw new Error(
      `Cannot start an in-process fallback while live legacy daemon pid ${existing.pid} holds the project lock.`
    );
  }
  const writer = readWriterLock(root);
  const liveWriter = writer && writer.pid > 0 && isProcessAlive(writer.pid);
  if (liveWriter || (existing && isProcessAlive(existing.pid))) {
    // A live process owns the writer lock: a daemon that stopped answering, or
    // another session's fallback. Serve reads without the lock or a watcher and
    // leave syncing to the holder. Refusing left this session with no CodeGraph,
    // and every later one too for as long as a fallback holder lived.
    const holder = liveWriter
      ? writerLockHeldMessage(writer, getWriterPidPath(root))
      : `live daemon pid ${existing!.pid} holds the project lock.`;
    return readOnlyFallback(root, holder);
  }
  // This session's own install was upgraded or removed underneath it (#2335):
  // its code no longer loads whole, so as the project's writer it would only
  // keep a daemon from the current install from starting. Its daemon exits
  // for the same reason, which is how it got here.
  if (CodeGraphPackageVersion !== '0.0.0-unknown' &&
      installChangedReason(CodeGraphPackageJsonPath, CodeGraphPackageReleaseVersion) !== null) {
    return readOnlyFallback(root, 'this session\'s CodeGraph install was upgraded or removed; restart the session to use the current one');
  }
  // The MCP host's own process, which `codegraph index` must not stop: it steps
  // aside for the rebuild and comes back after it.
  return new MCPEngine({
    writerLockRoot: root, queryPool: true, queryPoolDefaultMax: DIRECT_QUERY_POOL_MAX, rebuildHandover: { root },
  });
}

/**
 * How long a launcher waits for a freshly-spawned daemon to bind its socket
 * before giving up and running in-process. The daemon binds the socket *before*
 * the (backgrounded) engine/grammar warm-up, so this only needs to cover node
 * process startup. 60 × 100ms = 6s of headroom for a cold/slow box; on the
 * common path the socket appears within a few rounds.
 */
// Poll finely (25ms) so the proxy attaches the instant the freshly-spawned
// daemon binds, instead of waiting up to a coarse 100ms after — shaves the
// cold-start handshake (the window the headless agent races). Same ~6s total
// give-up budget (240 × 25ms), just finer granularity; socket-connect probes
// are cheap. Paired with deferring the CodeGraph load (engine.ts) off the bind
// path, this narrows the "No such tool available" race window.
const DAEMON_CONNECT_BUDGET_MS = 6_000;
const DAEMON_CONNECT_RETRY_DELAY_MS = 25;

/**
 * Probe the daemon's socket candidates in order (the in-project path first);
 * the first that gives a session wins. With a `deadline`, no hello wait runs past it.
 * The connect and the clock are injectable for tests.
 */
export async function connectAnyDaemonCandidate(
  candidates: readonly string[],
  deadline = Infinity,
  connect: typeof connectWithHello = connectWithHello,
  now: () => number = Date.now,
): Promise<Awaited<ReturnType<typeof connectWithHello>>> {
  // An answer that is no session (another version, or no proof) says something
  // listens, so the caller replaces it or serves in-process instead of spawning
  // and polling for 6s. It settles nothing about the other candidates: another
  // user's stand-in on the first must not hide this user's daemon on the next.
  let refused: Exclude<Awaited<ReturnType<typeof connectWithHello>>, object> = null;
  for (const candidate of candidates) {
    const left = deadline - now();
    if (left <= 0) break;
    const s = await connect(candidate, CodeGraphPackageVersion, Math.min(DAEMON_HELLO_TIMEOUT_MS, left));
    if (s !== null && typeof s !== 'string') return s;
    // No proof says least: it must not hide an older server the caller replaces.
    if (refused === null || refused === 'unproven') refused = s ?? refused;
  }
  return refused;
}

/**
 * Probe for a daemon every `retryDelayMs` until one answers or `budgetMs` of
 * wall time is spent. `probe` gets the deadline, and caps its own hello wait to
 * it. Resolves the socket, or null once the budget is spent, a daemon of
 * another version answers, or one can't prove it runs as this user. The clock
 * is injectable for tests.
 */
export async function pollForDaemon<S>(
  probe: (deadline: number) => Promise<S | 'older-version' | 'version-mismatch' | 'unproven' | null>,
  budgetMs: number = DAEMON_CONNECT_BUDGET_MS,
  retryDelayMs: number = DAEMON_CONNECT_RETRY_DELAY_MS,
  clock: { now(): number; sleep(ms: number): Promise<void> } = { now: Date.now, sleep },
): Promise<S | null> {
  const deadline = clock.now() + budgetMs;
  for (;;) {
    await clock.sleep(retryDelayMs);
    if (clock.now() >= deadline) return null;
    const answer = await probe(deadline);
    // Another version answering, older or not, waits for the next retry: one
    // replacement per attempt, so this can never loop. One that can't prove it
    // runs as this user gets no session; it serves in-process.
    if (answer === 'older-version' || answer === 'version-mismatch' || answer === 'unproven') return null;
    if (answer) return answer;
  }
}

/** Whether this process was spawned to BE the detached daemon. */
function daemonInternalSet(): boolean {
  const raw = process.env[DAEMON_INTERNAL_ENV];
  return !!raw && raw !== '0' && raw.toLowerCase() !== 'false';
}

/**
 * Prefix every `process.stderr.write` chunk with an ISO-8601 timestamp. Called
 * once, only when this process becomes the detached daemon — whose stderr is
 * appended to `.codegraph/daemon.log`. Before #1431 no log line carried a
 * timestamp, so watchdog kills and restarts could be counted but never placed
 * in time. (The watchdog child writes its kill notice through its own
 * inherited fd 2, bypassing this wrapper — it stamps that line itself.)
 */
export function timestampStderrLines(): void {
  const orig = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    return (orig as (...args: unknown[]) => boolean)(stampLogChunk(chunk), ...rest);
  }) as typeof process.stderr.write;
}

/** Prepend `[<ISO-8601>] ` to a log chunk; unknown chunk types pass through. */
export function stampLogChunk(chunk: string | Uint8Array): string | Uint8Array {
  try {
    const stamp = `[${new Date().toISOString()}] `;
    if (typeof chunk === 'string') return stamp + chunk;
    if (Buffer.isBuffer(chunk)) return Buffer.concat([Buffer.from(stamp), chunk]);
  } catch { /* stamping is best-effort; never block the write */ }
  return chunk;
}

/**
 * Watchdog `progressPaths` for a server keyed on `root`'s index: the SQLite DB
 * + its WAL. With these, the #850 liveness watchdog only kills on heartbeat
 * silence when the DB files are NOT advancing — the same slow-disk deferral
 * the CLI `index`/`init` path got in #1231. Without it, one >timeout
 * synchronous statement on a big DB (multi-GB index behind Windows Defender)
 * SIGKILLs a perfectly healthy daemon — and a daemon SIGKILL'd at the end of
 * nearly every session is what ratcheted the WAL leak in #1431. A true wedge
 * still dies: a wedged loop writes nothing, so the files stay still.
 */
export function watchdogProgressPaths(root: string | null): { progressPaths?: string[] } {
  if (!root) return {};
  const dbPath = path.join(getCodeGraphDir(root), 'codegraph.db');
  return { progressPaths: [dbPath, `${dbPath}-wal`] };
}

/**
 * Resolve the project root the daemon machinery should key on. Returns
 * `null` when no `.codegraph/` is reachable from the candidate path — in
 * that case the caller must run in direct mode, since the daemon lockfile
 * and socket both live under `.codegraph/`.
 *
 * Uses the same resolution as the engine (#1606): up-walk first, then the
 * bounded workspace down-scan that adopts a SINGLE indexed sub-project. A
 * workspace root above one indexed child therefore gets the shared daemon
 * (one watcher, one writer, keyed on the child) instead of a direct-mode
 * server per host.
 *
 * The result is canonicalized with `realpathSync` so every client converges on
 * the same socket/lock path regardless of how it expressed the path: a client
 * launched with cwd under a symlink (e.g. macOS `/var` → `/private/var`, where
 * spawned `process.cwd()` is already realpath'd) and one that passed a
 * symlinked `rootUri` would otherwise hash to different sockets and silently
 * fail to share the daemon.
 *
 * A root in a sensitive folder (`~/.ssh`, `~/.config`, `/etc`, …) resolves to
 * null like a missing one: the session runs in-process with no default
 * project, and no daemon, lock or socket is set up in that folder.
 */
function resolveDaemonRoot(explicitPath: string | null): string | null {
  const candidate = explicitPath ?? process.cwd();
  const root = resolveServerRoot(candidate).root;
  if (!root) return null;
  try { return fs.realpathSync(root); } catch { return root; }
}

/**
 * Spawn the shared daemon as a fully detached background process: its own
 * session/process group (so a SIGHUP/SIGINT to the launcher's terminal can't
 * reach it) with stdio decoupled from the launcher (logs to
 * `.codegraph/daemon.log`). Re-invokes the *same* CLI faithfully across dev and
 * bundled launches by reusing `process.argv[0]` (the right node), the current
 * `process.execArgv` (carries the runtime flags, so the daemon never re-execs)
 * and `process.argv[1]` (this script); a compiled program is started with
 * neither (see {@link cliArguments}). The spawned process self-arbitrates the
 * O_EXCL lock, so racing launchers may each spawn one — losers exit and every
 * launcher proxies through the single winner. `handover` tells the daemon this
 * launcher holds the writer slot for it (see {@link DAEMON_HANDOVER_ENV}).
 */
export function spawnDetachedDaemon(root: string, handover = false, options: {
  preserveExisting?: boolean; initializeIndex?: boolean; expectedVersion?: string; cliPath?: string; runtimePath?: string;
} = {}): ChildProcess {
  const scriptPath = options.cliPath ?? process.argv[1];
  if (!scriptPath) {
    // No resolvable CLI entry point to re-invoke — let the caller fall back to
    // direct mode rather than spawn something broken.
    throw new Error('cannot resolve CLI script path to spawn the daemon');
  }

  let logFd: number | null = null;
  let stdio: StdioOptions = 'ignore';
  try {
    logFd = fs.openSync(path.join(getCodeGraphDir(root), 'daemon.log'), 'a');
    stdio = ['ignore', logFd, logFd];
  } catch {
    stdio = 'ignore'; // no log file — discard daemon output rather than fail
  }
  try {
    // The daemon has no host: scrub the threaded host pid so it can't leak
    // into the daemon's env (and from there into anything the daemon spawns),
    // where a long-dead session's host pid would trigger spurious shutdowns.
    const env: NodeJS.ProcessEnv = { ...process.env, [DAEMON_INTERNAL_ENV]: '1' };
    if (options.expectedVersion) env[DAEMON_EXPECTED_BUILD_ENV] = options.expectedVersion;
    else delete env[DAEMON_EXPECTED_BUILD_ENV];
    delete env[HOST_PPID_ENV];
    if (handover) env[DAEMON_HANDOVER_ENV] = String(process.pid);
    else delete env[DAEMON_HANDOVER_ENV];
    const child = spawn(
      options.runtimePath ?? process.execPath,
      [...(options.cliPath ? [options.cliPath] : cliArguments(scriptPath)), 'serve', '--mcp', '--path', root,
        ...(options.preserveExisting ? ['--preserve-existing'] : []),
        ...(options.initializeIndex ? ['--initialize-index'] : [])],
      {
        detached: true,
        stdio,
        windowsHide: true,
        env,
      },
    );
    // An upgrade can delete the install this launcher runs from — its daemon
    // then exits (#2335) and a respawn finds no executable. spawn reports that
    // as an asynchronous 'error' event, which would crash this process if
    // nobody listened. No daemon binds either way; the caller's poll gives up
    // and the session is served in-process.
    child.on('error', () => { /* no daemon — see above */ });
    child.unref();
    return child;
  } finally {
    // The child holds its own dup of the log fd now; the launcher doesn't need it.
    if (logFd !== null) {
      try { fs.closeSync(logFd); } catch { /* ignore */ }
    }
  }
}

/**
 * How long a launcher replacing an older daemon waits for one that is partway
 * through its shutdown, past the stop's own 3s wait. Tool calls are held
 * meanwhile, so it is short: a daemon that takes longer leaves the session
 * served in-process until the proxy's next retry (#2277) finds it gone.
 */
const OLDER_DAEMON_SHUTDOWN_GRACE_MS = 5_000;

/**
 * Stop the daemon serving `root` from an older install so the caller can start
 * one from this install (#2335). A daemon keeps the code it started with: one
 * that outlived an upgrade went on loading grammars from the removed install
 * and wrote every file it re-indexed as empty, and as the project's writer it
 * kept every newer session from syncing. {@link stopOlderDaemon} finds it by
 * the project lock, verifies it, and never stops one of the same, a newer or an
 * unknown version. `answered` says an older daemon answered this launcher's
 * own probe. Resolves `stopped` (this launcher now holds the project's writer
 * slot for the daemon it starts next), `none` (no older daemon holds the
 * project), or `kept` (one does, unverified or still shutting down).
 */
async function replaceOlderDaemon(root: string, answered: boolean): Promise<'stopped' | 'none' | 'kept'> {
  const result = await stopOlderDaemon(root, CodeGraphPackageVersion, {
    shutdownGraceMs: OLDER_DAEMON_SHUTDOWN_GRACE_MS,
  });
  // No older daemon in the lock (none, or already replaced), or it had exited.
  if (!result || result.outcome === 'not-running') return 'none';
  const daemon = result.version
    ? `the CodeGraph ${result.version} daemon (pid ${result.pid})`
    : 'an older CodeGraph daemon';
  if (result.outcome === 'term' || result.outcome === 'kill') {
    process.stderr.write(
      `[CodeGraph MCP] Stopped ${daemon} serving this project; starting one from this install (${CodeGraphPackageVersion}).\n`
    );
    return 'stopped';
  }
  if (result.outcome === 'legacy-writer') {
    process.stderr.write(`[CodeGraph MCP] Left ${daemon} running because it lacks coordinated writer handover; serving reads without auto-sync. Stop its old MCP sessions and daemon, then reconnect with this install.\n`);
  } else if (result.outcome === 'still-running') {
    process.stderr.write(`[CodeGraph MCP] Asked ${daemon} serving this project to stop, but it has not exited yet.\n`);
  } else if (answered) {
    process.stderr.write(
      `[CodeGraph MCP] Found ${daemon} serving this project but could not verify it, so left it running; serving this session in-process.\n`
    );
  }
  return 'kept';
}

/**
 * Wait out the daemon candidate `pid` holding the daemon lock while launcher
 * `handoverFrom` holds the writer slot for this daemon (#2335): the candidate
 * cannot get the slot, so it releases the lock and exits. Resolves true once
 * `pid` no longer holds the lock; false at once when no slot is held for this
 * daemon, and false when that stops being so or the wait runs out.
 */
async function outwaitCandidate(root: string, handoverFrom: number | null, pid: number): Promise<boolean> {
  const heldForUs = (): boolean => {
    const writer = readWriterLock(root);
    return handoverFrom !== null && writer?.pid === handoverFrom && writer.mode === 'handover';
  };
  if (!heldForUs()) return false;
  process.stderr.write(`[CodeGraph daemon] Waiting for daemon candidate pid ${pid} to give up the lock; the writer lock is held for this daemon.\n`);
  const deadline = Date.now() + HANDOVER_CANDIDATE_WAIT_MS;
  while (Date.now() < deadline) {
    if (!heldForUs()) return false;
    let holder: number | undefined;
    try { holder = decodeLockInfo(fs.readFileSync(getDaemonPidPath(root), 'utf8'))?.pid; } catch { holder = undefined; }
    if (holder !== pid || !isProcessAlive(pid)) return true;
    await sleep(25);
  }
  return false;
}

/**
 * MCP Server for CodeGraph
 *
 * Implements the Model Context Protocol to expose CodeGraph
 * functionality as tools that can be called by AI assistants.
 *
 * Backwards-compatible constructor and `start()` signature with the
 * pre-issue-#411 implementation: callers continue to do
 * `new MCPServer(path).start()`. Internally we now pick from direct / proxy /
 * daemon at start time.
 */
export class MCPServer {
  private projectPath: string | null;
  // Direct-mode-only state. In daemon mode the per-connection sessions live
  // inside the Daemon class; in proxy mode there is no session at all.
  private session: MCPSession | null = null;
  private engine: MCPEngine | null = null;
  private daemon: Daemon | null = null;
  private ppidWatchdog: ReturnType<typeof setInterval> | null = null;
  // Worker-thread liveness watchdog (#850). Long-lived modes only; SIGKILLs the
  // process if the main thread wedges in a non-yielding sync loop.
  private livenessWatchdog: WatchdogHandle | null = null;
  // Direct mode arms the watchdog when work begins (#3250); set once it has.
  private livenessWatchdogArmed = false;
  // PPID watchdog baseline — from the CLI entry's earliest-possible capture
  // (early-ppid.ts). Capturing here (construction) already lost the race when
  // the launcher was killed during module loading (#1185).
  private originalPpid: number = EARLY_PPID;
  private hostPpid: number | null = parseHostPpid(process.env[HOST_PPID_ENV]);
  // Idempotency guard for stop().
  private stopped = false;
  private mode: 'unstarted' | 'direct' | 'proxy' | 'daemon' = 'unstarted';
  /** Project root whose writer.pid we hold in direct mode (#1740); released on stop. */
  private writerLockRoot: string | null = null;

  constructor(projectPath?: string, private options: { preserveExisting?: boolean; initializeIndex?: boolean } = {}) {
    this.projectPath = projectPath || null;
  }

  /**
   * Start the MCP server.
   *
   * Decision order:
   *   1. `CODEGRAPH_NO_DAEMON=1` → direct mode (unchanged pre-#411 behavior).
   *   2. `CODEGRAPH_DAEMON_INTERNAL=1` → we ARE the detached daemon; listen.
   *   3. No `.codegraph/` reachable → direct mode (the daemon's lockfile and
   *      socket both live under `.codegraph/`).
   *   4. Otherwise connect to (or spawn) the shared daemon and proxy to it.
   *
   * On any unexpected failure in step 4 we transparently fall back to direct
   * mode — a misbehaving daemon must never block a session from starting.
   */
  async start(): Promise<void> {
    if (this.options.initializeIndex && (!this.options.preserveExisting || !this.projectPath)) {
      throw new Error('Index initialization requires preserving startup and an explicit project root.');
    }
    // Long-lived process (direct / proxy / daemon alike): flush buffered
    // telemetry opportunistically. Fire-and-forget + unref'd — adds nothing
    // to the handshake path and never keeps the process alive.
    getTelemetry().startInterval();

    // #1243: the MCP config launches the local binary, so a server left
    // running drifts behind releases with no signal. Refresh the shared
    // update-check cache in the background and log ONE stderr notice when a
    // newer version exists (stderr only — stdout is the protocol channel).
    // The notice also reaches the agent via the initialize instructions and
    // codegraph_status. Fire-and-forget: adds nothing to the handshake path.
    checkForUpdateInBackground();

    // The detached daemon process itself. Checked before the opt-out so the
    // daemon honors the same env it was spawned with (it never sets NO_DAEMON).
    if (daemonInternalSet()) {
      return this.startDaemonProcess();
    }

    // Direct mode if the user opted out. Setting the env var is sufficient to
    // get the pre-#411 single-process behavior.
    if (daemonOptOutSet()) {
      if (this.options.preserveExisting) throw new Error('Preserving startup requires shared daemon mode.');
      return this.startDirect('CODEGRAPH_NO_DAEMON set');
    }

    const root = this.options.initializeIndex ? canonicalProjectRoot(this.projectPath!) : resolveDaemonRoot(this.projectPath);
    if (this.options.preserveExisting && (!this.projectPath || !root ||
        canonicalProjectRoot(root) !== canonicalProjectRoot(this.projectPath) || (!this.options.initializeIndex && !isInitialized(root)))) {
      throw new Error('Preserving startup requires an initialized index at the exact project root.');
    }
    if (this.options.preserveExisting && root) {
      assertUnlinkedIndex(root);
    }
    if (!root) {
      // No initialized project found — daemon mode has nowhere to put its
      // socket. The fresh-checkout / outside-project case; behave as before.
      return this.startDirect('no .codegraph/ root found');
    }

    try {
      // Answer the MCP handshake LOCALLY (instant tool registration — no waiting
      // ~600ms for the daemon to spawn+bind, which produced the cold-start race)
      // and forward tool CALLS to the shared daemon, connected in the background.
      // Runs until the host disconnects; the proxy installs its own watchdog and
      // falls back to an in-process engine if the daemon never comes up.
      this.mode = 'proxy';
      await this.runProxyWithLocalHandshake(root);
      return;
    } catch (err) {
      if (this.options.preserveExisting) throw err;
      // Belt-and-braces: a throw during proxy SETUP (before the client was served)
      // is still safe to recover from with a direct-mode session.
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[CodeGraph MCP] Proxy path failed (${msg}); falling back to direct mode.\n`);
      return this.startDirect('proxy path threw');
    }
  }

  /**
   * Stop the server. In daemon mode this triggers graceful shutdown of every
   * connected session; in direct mode it mirrors the pre-#411 behavior (close
   * cg, exit). Proxy mode never routes through here — the proxy exits itself.
   */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.ppidWatchdog) {
      clearInterval(this.ppidWatchdog);
      this.ppidWatchdog = null;
    }
    if (this.livenessWatchdog) {
      this.livenessWatchdog.stop();
      this.livenessWatchdog = null;
    }
    if (this.daemon) {
      void this.daemon.stop('stop()');
      // Daemon.stop calls process.exit; nothing else to do.
      return;
    }
    if (this.session) {
      this.session.stop();
      this.session = null;
    }
    if (this.engine) {
      await this.engine.stop();
      this.engine = null;
    }
    if (this.writerLockRoot) {
      releaseWriterLock(this.writerLockRoot);
      this.writerLockRoot = null;
    }
    process.exit(0);
  }

  /**
   * Wait for the child this one replaces, or for a full index of the project,
   * to release the writer lock, then take it and start watching. Polling, not a
   * promotion message: the launcher's switch IS the release, so no protocol of
   * its own is needed and a launcher that never switches simply leaves this
   * child read-only.
   */
  private awaitWriterHandover(writerRoot: string): void {
    let deadline = Date.now() + WRITER_HANDOVER_WAIT_MS;
    const poll = (): void => {
      if (this.writerLockRoot || this.stopped) return;
      // The engine sees the full index too; let it come back first, or it would refuse to open the project below.
      if (isRebuildRunning(writerRoot) || this.engine?.isSteppedAside()) {
        deadline = Date.now() + WRITER_HANDOVER_WAIT_MS;
        setTimeout(poll, WRITER_HANDOVER_POLL_MS).unref();
        return;
      }
      // The full index failed and left nothing to serve. Holding the slot would
      // only refuse the next `codegraph init`.
      if (!isInitialized(writerRoot)) return;
      if (tryAcquireWriterLock(writerRoot, 'direct').kind === 'acquired') {
        // Another full index that started since the look above gets the slot back.
        if (isRebuildRunning(writerRoot)) {
          releaseWriterLock(writerRoot);
          setTimeout(poll, WRITER_HANDOVER_POLL_MS).unref();
          return;
        }
        this.writerLockRoot = writerRoot;
        this.engine?.enableWatcherAfterHandover();
        // A full index kept the project closed until now.
        void this.engine?.ensureInitialized(this.projectPath ?? process.cwd());
        return;
      }
      if (Date.now() >= deadline) {
        process.stderr.write(
          '[CodeGraph MCP] Auto-sync stays off: the previous writer still holds the lock. Run `codegraph sync` to refresh the graph.\n'
        );
        return;
      }
      setTimeout(poll, WRITER_HANDOVER_POLL_MS).unref();
    };
    setTimeout(poll, WRITER_HANDOVER_POLL_MS).unref();
  }

  /** Single-process stdio MCP session — the pre-issue-#411 code path. */
  private async startDirect(reason: string): Promise<void> {
    if (reason && process.env.CODEGRAPH_MCP_DEBUG) {
      process.stderr.write(`[CodeGraph MCP] Direct mode: ${reason}.\n`);
    }

    // #1740: refuse a second direct writer on an initialized project. Daemon
    // mode multiplexes clients; direct mode is single-writer-per-project.
    const writerRoot = resolveDaemonRoot(this.projectPath);
    let awaitHandover: string | null = null;
    if (writerRoot) {
      // While the project is being indexed the slot is the indexer's: tool calls
      // say so, and the wait below ends when the index is done.
      const writer = isRebuildInProgress(writerRoot) ? null : tryAcquireWriterLock(writerRoot, 'direct');
      if (writer?.kind !== 'acquired') {
        // A refresh launcher's child finds the lock held by the child it is
        // replacing. Exiting would strand the client on the old build, so it
        // serves without a watcher and takes the lock when the outgoing child
        // releases it — still one writer at a time.
        if (writer && process.env[WRITER_LOCK_DEFER_ENV] !== '1' && !isRebuildInProgress(writerRoot)) {
          const msg = writerLockHeldMessage(writer.existing, writer.pidPath);
          process.stderr.write(`[CodeGraph MCP] ${msg}\n`);
          process.exit(1);
        }
        awaitHandover = writerRoot;
      } else {
        this.writerLockRoot = writerRoot;
      }
    }

    this.engine = new MCPEngine({
      queryPool: true,
      queryPoolDefaultMax: DIRECT_QUERY_POOL_MAX,
      // The liveness watchdog is a process of its own. Start it when this
      // session first opens a project or serves a tool call, not at launch:
      // a client that only lists the tools, which is what most sessions in a
      // folder with no index do, never needs one (#3250).
      onWorkBegins: () => this.armLivenessWatchdog(),
      // This process is the MCP host's own: `codegraph index` cannot stop it as
      // it stops the shared daemon, so it steps aside for the rebuild (closing
      // the index, releasing the writer lock taken above) and comes back after.
      rebuildHandover: { root: writerRoot },
    });
    if (awaitHandover) this.awaitWriterHandover(awaitHandover);
    const transport = new StdioTransport({ exitOnClose: false, onClose: () => { void this.stop(); } });
    this.session = new MCPSession(transport, this.engine, {
      explicitProjectPath: this.projectPath,
    });

    if (this.projectPath) {
      // Background init so the initialize response stays fast (#172).
      void this.engine.ensureInitialized(this.projectPath);
    }

    this.session.start();

    // Detect parent-process death — same logic as pre-refactor. When stdin
    // closes the transport drains the engine through stop(), but
    // SIGKILL of the parent doesn't reliably close stdin on Linux (#277).
    // Also treat a stdin `'error'` (a socket-backed stdin can fail with
    // ECONNRESET/hangup instead of a clean close) as shutdown, and destroy the
    // stream so a hung fd can't busy-spin the event loop (#799).
    treatStdinFailureAsShutdown(() => this.stop());
    // Backstop for a launch abandoned during startup (#1185): launcher killed
    // before EARLY_PPID could see it + host holding our pipes open. A server
    // that never receives a byte of MCP traffic isn't serving anyone. Armed
    // after session.start() attached the real stdin consumer.
    armStartupHandshakeTimeout(() => {
      process.stderr.write(
        '[CodeGraph MCP] No MCP traffic since startup; assuming an abandoned launch and shutting down (#1185). ' +
        'Tune with CODEGRAPH_STARTUP_HANDSHAKE_TIMEOUT_MS (0 disables).\n'
      );
      this.stop();
    });

    this.mode = 'direct';
    this.installSignalHandlers();
    this.installPpidWatchdog();
  }

  /**
   * Arm the direct session's liveness watchdog, the first time its engine
   * starts work (#3250). A launch with `--path` gets here during startup,
   * because its engine opens the project at once; a launch in a folder with
   * no index, on its first tool call or when the client names an indexed
   * project.
   */
  private armLivenessWatchdog(): void {
    if (this.livenessWatchdogArmed || this.stopped) return;
    this.livenessWatchdogArmed = true;
    this.livenessWatchdog = installMainThreadWatchdog(watchdogProgressPaths(resolveDaemonRoot(this.projectPath)));
  }

  /**
   * Run as the detached shared daemon (process spawned with
   * `CODEGRAPH_DAEMON_INTERNAL=1`). Arbitrate the O_EXCL lock, then either
   * become the daemon (bind the socket, serve forever) or — if a live daemon
   * already holds the lock — exit so we don't leak a redundant process.
   *
   * No PPID watchdog and no stdin handlers: the daemon is detached on purpose
   * and reaps itself via client-refcount + idle timeout (see {@link Daemon}).
   */
  private async startDaemonProcess(): Promise<void> {
    const expectedVersion = process.env[DAEMON_EXPECTED_BUILD_ENV];
    delete process.env[DAEMON_EXPECTED_BUILD_ENV];
    if (expectedVersion && expectedVersion !== CodeGraphPackageVersion) {
      throw new Error('Selected daemon CLI does not match the expected build.');
    }
    // In daemon mode stderr IS `.codegraph/daemon.log`; stamp every line so
    // kills/restarts can be placed in time (#1431 — the log was undatable).
    timestampStderrLines();
    // A launcher never starts a daemon for a sensitive folder (see
    // resolveDaemonRoot). One started by hand for such a folder leaves rather
    // than take the folder's locks and serve it.
    const refusal = resolveServerRoot(this.projectPath ?? process.cwd()).refusal;
    if (refusal) {
      process.stderr.write(`[CodeGraph daemon] ${refusal}; exiting.\n`);
      process.exit(0);
    }
    const root = this.options.preserveExisting
      ? canonicalProjectRoot(this.projectPath ?? process.cwd())
      : resolveDaemonRoot(this.projectPath) ?? this.projectPath ?? process.cwd();
    if (this.options.preserveExisting && !this.options.initializeIndex && !isInitialized(root)) {
      throw new Error('Preserving startup requires an initialized index at the exact project root.');
    }
    if (this.options.preserveExisting) {
      assertUnlinkedIndex(root);
    }
    // Read once and dropped, so nothing this daemon spawns inherits it.
    const handoverPid = Number(process.env[DAEMON_HANDOVER_ENV]);
    const handoverFrom = Number.isInteger(handoverPid) && handoverPid > 0 ? handoverPid : null;
    delete process.env[DAEMON_HANDOVER_ENV];
    if (this.options.preserveExisting && handoverFrom !== null) {
      throw new Error('Preserving startup cannot claim a replacement handover.');
    }
    for (let attempt = 0; attempt < TAKEOVER_MAX_RETRIES; attempt++) {
      const lock = tryAcquireDaemonLock(root);

      if (lock.kind === 'acquired') {
        const daemon = new Daemon(root, { handoverFrom, preserveExisting: this.options.preserveExisting,
          initializeIndex: this.options.initializeIndex });
        await daemon.start();
        this.daemon = daemon;
        this.mode = 'daemon';
        // The detached daemon has no PPID watchdog or stdin lifeline, so a
        // wedged main thread would pin a core forever (#850). The liveness
        // watchdog is its only recovery path.
        this.livenessWatchdog = installMainThreadWatchdog(watchdogProgressPaths(root));
        return; // the net.Server keeps the process alive
      }

      // Taken. If the holder is alive, another daemon already serves (or is
      // binding) — we're redundant; exit cleanly so the launcher proxies to it.
      const existing = lock.existing;
      if (this.options.preserveExisting && existing && (!Number.isSafeInteger(existing.pid) || existing.pid <= 0)) {
        throw new Error('Uncertain daemon ownership is preserved; refusing candidate takeover.');
      }
      let disprovedLiveIdentity = false;
      if (existing && existing.pid > 0 && isProcessAlive(existing.pid)) {
        if (this.options.preserveExisting) {
          throw new Error(`Existing daemon pid ${existing.pid} is preserved; refusing candidate takeover.`);
        }
        // Give a newly-elected daemon time to bind, then require its socket hello
        // to match the lock PID/version. PID existence alone accepts an unrelated
        // process after OS PID reuse and permanently wedges startup (#1553).
        const age = Date.now() - existing.startedAt;
        const startupGraceMs = 10_000;
        const stillStarting = existing.startedAt > 0 && age >= 0 && age < startupGraceMs;
        // Legacy plain-PID locks have no socket identity to test. Preserve those
        // live holders: an inconclusive probe is not permission to create a
        // second writer.
        if (
          !canProbeDaemonIdentity(existing) ||
          stillStarting ||
          await probeDaemonIdentity(existing)
        ) {
          // A daemon the writer slot is held for outwaits a candidate still
          // starting in its way, which cannot get the slot and leaves (#2335).
          if (stillStarting && await outwaitCandidate(root, handoverFrom, existing.pid)) continue;
          process.stderr.write(
            `[CodeGraph daemon] Another daemon (pid ${existing.pid}) already holds the lock; exiting.\n`
          );
          process.exit(0);
        }
        disprovedLiveIdentity = true;
      }

      // The holder is dead, the record is unreadable, or a completed socket
      // hello disproved a live PID's identity. Revalidate the exact record and
      // retry the acquire only after cleanup succeeds safely.
      if (disprovedLiveIdentity) {
        // Re-probe and claim writer.pid before cleanup. A daemon that is merely
        // delayed already owns that writer lock, and a paired live-PID record is
        // ambiguous under the legacy lock format, so both cases fail closed.
        await clearStaleDaemonArtifacts(root);
      } else if (lock.lockContents !== null) {
        if (this.options.preserveExisting && !existing) {
          throw new Error('Uncertain daemon ownership is preserved; refusing candidate takeover.');
        }
        clearStaleDaemonLock(lock.pidPath, existing?.pid, {
          expectedLockContents: lock.lockContents,
        });
      }
      await sleep(TAKEOVER_RETRY_DELAY_MS);
    }

    process.stderr.write('[CodeGraph daemon] Could not acquire the daemon lock; exiting.\n');
    process.exit(0);
  }

  /**
   * Proxy mode (the common case). Serve the MCP handshake LOCALLY for instant
   * tool registration, forwarding tool calls to the shared daemon — which is
   * connected in the background (probed, then spawned + polled if absent; one of
   * an older release is stopped first, #2335) so the
   * handshake never waits ~600ms on it. Runs until the host disconnects; the
   * proxy falls back to an in-process engine if the daemon never binds, so this
   * never wedges a session.
   */
  private async runProxyWithLocalHandshake(root: string): Promise<void> {
    // The daemon may relocate its socket past an in-project filesystem that can't
    // host one (ExFAT/FAT volumes, WSL2 DrvFs; #997) to the deterministic tmpdir
    // fallback. We don't read the bound path from the lockfile — both sides walk
    // the SAME ordered candidate list, so we converge on whichever the daemon
    // bound with zero coordination. The in-project candidate is tried first, so a
    // normal repo pays nothing extra (it connects on the very first probe).
    const candidates = getDaemonSocketCandidates(root);
    const connectAnyCandidate = (deadline?: number) => connectAnyDaemonCandidate(candidates, deadline);
    const getDaemonSocket = async () => {
      // Fast path: a daemon may already be listening (on either candidate).
      const probe = await connectAnyCandidate();
      if (probe === 'version-mismatch') return null; // definitive — serve in-process, don't poll for 6s
      // Something of this version answers where the daemon listens but can't
      // prove it runs as this user: no session goes through it, and none is
      // spawned to fight it for the socket. Serve in-process.
      if (probe === 'unproven') return null;
      if (probe && probe !== 'older-version') return probe;
      // A daemon of an older release answered — or none did, while the project
      // lock may still name one on a socket we don't probe (on Windows, daemons
      // before #2278 named their pipe after the root as typed). Either way it
      // makes way for one from this install (#2335).
      const answered = probe === 'older-version';
      if (this.options.preserveExisting) {
        if (probe) return null;
        let existing: ReturnType<typeof decodeLockInfo> = null;
        try {
          existing = decodeLockInfo(fs.readFileSync(getDaemonPidPath(root), 'utf8'));
          if (!existing || isProcessAlive(existing.pid)) return null;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null;
        }
        const writer = readWriterLock(root);
        if (writer && isProcessAlive(writer.pid)) return null;
      }
      const older = this.options.preserveExisting ? 'none' : await replaceOlderDaemon(root, answered);
      if (older === 'kept' && answered) return null;
      // None reachable — spawn one (detached) and poll for its bind. After a
      // replacement this launcher holds the writer slot for it meanwhile.
      try {
        spawnDetachedDaemon(root, older === 'stopped', this.options);
        // Null when nothing answered in time — never bound, or a holder that
        // never says hello: the proxy serves this session in-process.
        return await pollForDaemon(connectAnyCandidate);
      } finally {
        // The new daemon has taken the slot over, or never came; a no-op unless still ours.
        if (older === 'stopped') releaseWriterLock(root);
      }
    };
    await runLocalHandshakeProxy({ getDaemonSocket, makeEngine: () => this.options.preserveExisting
      ? readOnlyFallback(root, 'preserving startup did not verify a shared daemon') : makeFallbackEngine(root), root });
  }

  /** Standard SIGINT/SIGTERM handlers that route to our `stop()` (direct mode). */
  private installSignalHandlers(): void {
    process.on('SIGINT', () => this.stop());
    process.on('SIGTERM', () => this.stop());
  }

  /**
   * PPID watchdog (#277) — direct mode only. Daemon mode is detached on purpose
   * and reaps via idle timeout; proxy mode installs its own watchdog inside
   * {@link runProxy}. So this only ever runs for an in-process direct session.
   */
  private installPpidWatchdog(): void {
    if (this.mode !== 'direct') return;
    const pollMs = parsePpidPollMs(process.env.CODEGRAPH_PPID_POLL_MS);
    if (pollMs <= 0) return;
    this.ppidWatchdog = setInterval(() => {
      const reason = supervisionLostReason({
        originalPpid: this.originalPpid,
        currentPpid: process.ppid,
        hostPpid: this.hostPpid,
        isAlive: isProcessAlive,
      });
      if (reason) {
        process.stderr.write(
          `[CodeGraph MCP] Parent process exited (${reason}); shutting down.\n`
        );
        this.stop();
      }
    }, pollMs);
    this.ppidWatchdog.unref();
  }
}

function sleep(ms: number): Promise<void> {
  // Deliberately NOT unref'd. During the daemon connect/takeover retry loop we
  // may be between processes — no socket bound yet, no transport, no listener
  // pinning the event loop. An unref'd timer would let Node drain the loop and
  // exit silently before we get a chance to try again.
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

// Export for use in CLI
export { StdioTransport } from './transport';
export { tools, ToolHandler } from './tools';
// Surface a few daemon-mode bits for tests + diagnostics.
export { Daemon } from './daemon';
export { CodeGraphPackageVersion } from './version';
