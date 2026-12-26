/**
 * Resolver worker — one member of the parallel-resolution pool.
 *
 * Opens the project database READ-ONLY on its own connection and hosts a full
 * ReferenceResolver over it. The main thread partitions each resolution batch
 * into ordered chunks, fans them across the pool, and ADMITS the results
 * sequentially in chunk order — so edge insertion order (and every cleanup /
 * parking side effect) is identical to the single-threaded loop. Workers only
 * ever read; all writes stay on the main thread.
 *
 * Visibility note: the sequential baseline resolves every ref of a batch
 * against the DB state committed BEFORE that batch (edges persist after the
 * whole batch resolves). Workers read exactly that same committed state, so
 * per-ref inputs match the baseline ref-for-ref.
 */

// Compile cache FIRST — same worker-boot rationale as parse-worker.ts.
import '../compile-cache';

import { parentPort, workerData } from 'worker_threads';
import * as fs from 'fs';
import * as path from 'path';
import { shingles, signatureFromSet, type NearDupBody, type NearDupSignature } from '../graph/near-duplicates';
import { SynthSkips, SYNTH_SKIPS_VERSION } from './synth-skips';
import { createDatabase, SqliteDatabase } from '../db/sqlite-adapter';
import { QueryBuilder } from '../db/queries';
import { ReferenceResolver } from './index';
import { SYNTH_PASSES } from './callback-synthesizer';
import { createYielder } from './cooperative-yield';
import { collectBeforeExit } from '../worker-teardown';
import type { UnresolvedReference } from '../types';

if (!parentPort) {
  throw new Error('resolver-worker must be run as a worker thread');
}
const port = parentPort;
const probe = workerData as { spawnedAt?: number } | null;
// Tell the pool the modules are in before it has a snapshot to open. This is
// also the worker's first message, so a pool destroyed before open can be
// terminated promptly instead of waiting out WORKER_START_SETTLE_MS.
port.postMessage({
  type: 'loaded',
  loadedMs: probe?.spawnedAt ? Date.now() - probe.spawnedAt : undefined,
});

let db: SqliteDatabase | null = null;
let queries: QueryBuilder | null = null;
let resolver: ReferenceResolver | null = null;
/** Settles when the synthesis pass this worker runs has ended. Never rejects. */
let synthDone: Promise<void> = Promise.resolve();
/** Whether the resolver still holds what linking filled its caches with. */
let linked = false;

type InMessage =
  | { type: 'open'; dbPath: string; projectRoot: string; kernelDbPath?: string | null; kernelGeneration?: string; supertypesComplete?: boolean; frameworks?: string[] }
  | { type: 'recycle'; id: number; kernel?: { dbPath: string; generation: string } }
  | { type: 'resolve'; id: number; refs: UnresolvedReference[] }
  | { type: 'synth'; id: number; pass: string; shard?: { index: number; count: number; from?: number; to?: number } }
  | { type: 'near-dup-sign'; id: number; bodies: NearDupBody[]; projectRoot: string }
  | { type: 'close' };

let dbPath: string | null = null;

port.on('message', (msg: InMessage) => {
  try {
    switch (msg.type) {
      case 'open': {
        const tOpen = Date.now();
        dbPath = msg.dbPath;
        const created = createDatabase(msg.dbPath, { readOnly: true });
        db = created.db;
        db.pragma('busy_timeout = 5000');
        db.pragma('cache_size = -16000');
        const tDb = Date.now();
        const openedQueries = new QueryBuilder(db);
        const opened = new ReferenceResolver(msg.projectRoot, openedQueries);
        // First of all: passes may be queued behind this message already.
        opened.withoutKernel = msg.kernelDbPath === null;
        opened.initialize(false, msg.frameworks);
        queries = openedQueries;
        resolver = opened;
        // This worker's own KernelResolver over the pool's checkpointed
        // SNAPSHOT copy — never the live file. The kernel links a second
        // SQLite build whose intra-process wal-index locks can't see
        // node:sqlite's, so a rusqlite conn on the real -shm can rebuild the
        // wal-index under a writer commit (the linux-corpus undo bug: whole
        // cleanup transactions overwritten). The snapshot is a private inode
        // over extraction-static tables, which is all resolveChunk reads.
        // The pool's generation makes every worker of this run share one
        // in-memory node table over the snapshot instead of filling six.
        if (msg.kernelDbPath === null) {
          port.postMessage({ type: 'ready' });
          break;
        }
        if (!msg.kernelDbPath || msg.kernelDbPath === msg.dbPath) {
          throw new Error('resolver-worker: no kernel snapshot to resolve against');
        }
        resolver.initKernelResolver(
          msg.kernelDbPath,
          msg.kernelGeneration,
          msg.supertypesComplete === true,
          true
        );
        if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[pool-timing] worker open: db=${tDb - tOpen}ms init=${Date.now() - tDb}ms`);
        port.postMessage({ type: 'ready' });
        break;
      }
      case 'recycle': {
        // Close and reopen the read-only connection so the WAL checkpoints
        // the writer runs can advance past this reader's mark (see
        // QueryBuilder.rebind). Everything above the connection survives —
        // the resolver keeps its warm caches; prepared statements re-prepare
        // lazily. Runs only at the pool-idle boundary, so no query is in
        // flight on this connection.
        if (!queries || !dbPath) throw new Error('resolver-worker: recycle before open');
        // Acknowledge dequeue BEFORE the rebind: the request may have sat
        // behind posted chunks for seconds, so the pool's timeout starts
        // when the work can actually run, not when it was posted.
        port.postMessage({ type: 'recycling', id: msg.id });
        try {
          db?.close();
        } catch { /* already closed */ }
        const reopened = createDatabase(dbPath, { readOnly: true });
        db = reopened.db;
        db.pragma('busy_timeout = 5000');
        db.pragma('cache_size = -16000');
        queries.rebind(db);
        // A snapshot refreshed after the prerequisite phase: every supertype
        // edge the rest of the run reads is in it, so the kernel walks them.
        if (msg.kernel && resolver) {
          resolver.initKernelResolver(msg.kernel.dbPath, msg.kernel.generation, true, true);
        }
        port.postMessage({ type: 'recycled', id: msg.id });
        break;
      }
      case 'resolve': {
        if (!resolver) throw new Error('resolver-worker: resolve before open');
        linked = true;
        const tRes = Date.now();
        const out = resolver.resolveListForAdmission(msg.refs);
        if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[pool-timing] worker resolve: ${msg.refs.length} refs in ${Date.now() - tRes}ms`);
        port.postMessage({ type: 'result', id: msg.id, ...out });
        break;
      }
      case 'near-dup-sign': {
        const byFile = new Map<string, NearDupBody[]>();
        for (const b of msg.bodies) {
          const list = byFile.get(b.filePath) ?? [];
          list.push(b);
          byFile.set(b.filePath, list);
        }
        const results: NearDupSignature[] = [];
        for (const [file, list] of byFile) {
          let lines: string[] | null = null;
          try { lines = fs.readFileSync(path.join(msg.projectRoot, file), 'utf-8').split(/\r?\n/); } catch { lines = null; }
          for (const b of list) {
            const set = lines ? shingles(lines.slice(b.startLine - 1, b.endLine).join('\n'), b.name) : null;
            const sig = set ? signatureFromSet(set) : null;
            results.push({
              id: b.id,
              sig: sig ? new Uint8Array(sig.buffer, sig.byteOffset, sig.byteLength).slice() : new Uint8Array(0),
              set: set ? Uint32Array.from(set) : new Uint32Array(0),
            });
          }
        }
        port.postMessage({ type: 'near-dup-signed', id: msg.id, results });
        break;
      }
      case 'synth': {
        // Run one synthesis pass against this worker's read-only connection.
        // Passes only READ (graph + source via the resolver's context); their
        // edges are returned for the main thread's ordered merge. Async, with
        // its own error propagation — a throwing pass reports {type:'error'}
        // and the main thread retries it sequentially.
        if (!resolver || !queries) throw new Error('resolver-worker: synth before open');
        const pass = SYNTH_PASSES.find((p) => p.name === msg.pass);
        if (!pass) throw new Error(`resolver-worker: unknown synth pass '${msg.pass}'`);
        if (linked) {
          resolver.releaseLinkingCaches();
          linked = false;
        }
        const q = queries;
        const r = resolver;
        // One after the other: a pass yields as it goes, and two at once would
        // each take as long as both.
        synthDone = synthDone.then(async () => {
          const t0 = Date.now();
          try {
            // Skips read here, written by the main thread: this connection is read-only.
            const skips = new SynthSkips(() => q.loadSynthSkips(SYNTH_SKIPS_VERSION));
            const tagReads = new Set<string>();
            const edges = await pass.run(q, { ...r.getResolutionContext(), synthSkips: skips, tagReads }, createYielder(), undefined, msg.shard);
            port.postMessage({ type: 'synth-result', id: msg.id, edges, ms: Date.now() - t0, skips: skips.take(), tagReads: [...tagReads] });
          } catch (err) {
            port.postMessage({
              type: 'error',
              id: msg.id,
              message: err instanceof Error ? err.message : String(err),
            });
          }
        });
        break;
      }
      case 'close': {
        try {
          db?.close();
        } catch {
          /* already closed */
        }
        // No GC marking in flight when the thread ends (worker-teardown.ts).
        collectBeforeExit();
        process.exit(0);
        break;
      }
    }
  } catch (err) {
    port.postMessage({
      type: 'error',
      id: (msg as { id?: number }).id,
      message: err instanceof Error ? err.message : String(err),
    });
  }
});
