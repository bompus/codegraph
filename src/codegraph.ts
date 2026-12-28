/**
 * CodeGraph
 *
 * A local-first code intelligence system that builds a semantic
 * knowledge graph from any codebase.
 */

import * as fs from 'fs';
import * as path from 'path';
import { readFile } from 'fs/promises';
import { extractReactRouterConfig } from './resolution/frameworks/react-router';
import {
  Node,
  NodeKind,
  Edge,
  EdgeKind,
  FileRecord,
  ExtractionResult,
  Subgraph,
  TraversalOptions,
  SearchOptions,
  SearchResult,
  SegmentMatch,
  Context,
  GraphStats,
  TaskInput,
  TaskContext,
  BuildContextOptions,
  FindRelevantContextOptions,
  UnresolvedReference,
  IndexHealth,
  LanguageCoverage,
  Language,
  ImpactOptions,
} from './types';
import { DatabaseConnection, getDatabasePath, removeDatabaseFiles } from './db';
import { WalCheckpointValve, resolveWalValveMb } from './db/wal-valve';
import { leaveWalForFastInit } from './db/fast-init';
import { isObjectDataMember, withoutObjectDataMembers } from './resolution/object-members';
import { isQualifiedSymbol, lastQualifierPart, matchesSymbol } from './graph/symbol-lookup';
import { listedMemberOwner } from './search/object-member-names';
import { isTestFile } from './search/query-utils';
import { QueryBuilder, type NodeSpan, SYNTH_SKIPS_VERSION_KEY } from './db/queries';
import { importPathKeys, moduleReferenceKeys } from './db/reference-tail';
import {
  isInitialized,
  createDirectory,
  removeDirectory,
  validateDirectory,
} from './directory';
import type {
  ExtractionOrchestrator,
  IndexProgress,
  IndexResult,
  SyncResult,
} from './extraction';
import type { ModuleConfigSnapshot, ReferenceResolver, ResolutionResult } from './resolution';
import { GraphTraverser, GraphQueryManager } from './graph';
import type { CallSiteRow } from './graph';
import { findNamedCopybooks, type NamedCopybook } from './graph/cobol-copybooks';
import { ContextBuilder, createContextBuilder } from './context';
import { Mutex, FileLock, escapesRoot } from './utils';
import { LockUnavailableError } from './sync/lock-unavailable';
import { logWarn } from './errors';
import type { FileWatcher, WatchOptions, PendingFile } from './sync';
import { EXTRACTION_VERSION } from './extraction/extraction-version';
import { isGeneratedFile } from './extraction/generated-detection';
import { fitsRaisedLimit, hasGrammarLoadFailure, isFileLevelOnlyLanguage, isLeftOutForSize, yieldsSymbols } from './extraction/grammars';
import { refreshNearDuplicates, type NearDupSigner } from './graph/near-duplicates';
import { getCodeGraphDir } from './directory';
import { deriveProjectNameTokens } from './search/query-utils';
import { findSeedSource, copySeedIndex, type SeedSource } from './sync/worktree-seed';
import ignore from 'ignore';
import { loadDeprioritizePatterns } from './project-config';
import { CodeGraphPackageVersion } from './mcp/version';
import { extractSegmentSearchWords, segmentLookupVariants, splitIdentifierSegments } from './search/identifier-segments';
import { seedLiteralsInQuery, seedRouteNamesInQuery } from './extraction/literal-capture';
import { createYielder } from './resolution/cooperative-yield';
import { phpWebRootsMoved } from './resolution/php-web-root';
import { createImportReader, reopenNameMatchedImports, reopenReferencesThroughAddedFiles, reopenReferencesThroughBarrels, reopenReferencesThroughChangedDefaults, reopenReferencesThroughDeclaredPackages, reopenReferencesThroughObjectMembers, reopenReferencesThroughRetargetedModules } from './resolution/module-importers';
import { ESM_IMPORT_LANGUAGES } from './resolution/import-resolver';
import { manifestStamp, parseManifestStamp, trustedManifestList, type ManifestEvidence } from './resolution/workspace-packages';
import { minRefsForBulkLoad } from './resolution/resolver-pool';
import { minRefsForPool } from './resolution/resolver-pool';

/** The extraction, resolution and watcher modules, loaded on first use. */
interface Stacks {
  extraction: typeof import('./extraction');
  resolution: typeof import('./resolution');
  sync: typeof import('./sync');
}
let stacks: Stacks | undefined;

/**
 * The public entry (`./index`) hands over the stacks it already imports. A
 * read-only caller that loads this module directly — a query worker, the MCP
 * engine — never parses, resolves or watches until it has to, and skipping
 * those modules saves each worker thread tens of MB.
 */
export function provideStacks(s: Stacks): void {
  stacks = s;
}

const loadStacks = (): Stacks =>
  (stacks ??= { extraction: require('./extraction'), resolution: require('./resolution'), sync: require('./sync') });
const extraction = () => loadStacks().extraction;
const resolution = () => loadStacks().resolution;
const sync = () => loadStacks().sync;


/**
 * Options for initializing a new CodeGraph project
 */
export interface InitOptions {
  /** Whether to run initial indexing after init */
  index?: boolean;

  /** Progress callback for indexing */
  onProgress?: (progress: IndexProgress) => void;
}

/**
 * Options for opening an existing CodeGraph project
 */
export interface OpenOptions {
  /** Whether to run sync if files have changed */
  sync?: boolean;

  /** Whether to run in read-only mode */
  readOnly?: boolean;
}

/**
 * Options for indexing
 */
export interface IndexOptions {
  /** Progress callback */
  onProgress?: (progress: IndexProgress) => void;

  /** Abort signal for cancellation */
  signal?: AbortSignal;

  /** Enable verbose logging (worker lifecycle, memory, timeouts) */
  verbose?: boolean;
  /** Watcher fast path: reconcile ONLY these project-relative paths (see ExtractionOrchestrator.sync). */
  paths?: string[];
  /**
   * Refresh synthesized edges after the sync returns, debounced, instead of
   * inside it (see scheduleSynthesisRefresh). The watcher sets this so a save
   * is searchable as fast as before; one-shot syncs refresh inline.
   */
  deferSynthesis?: boolean;
  /** Sync must finish queued synthesis and reject failed file extraction or incomplete synthesis. */
  requireComplete?: boolean;
}

/**
 * Main CodeGraph class
 *
 * Provides the primary interface for interacting with the code knowledge graph.
 */
/** project_metadata key for the Python package-root digest (see sync). */
const PYTHON_ROOTS_METADATA_KEY = 'python_root_fingerprint';
/** project_metadata key for the PHP web roots the index placed `$_SERVER['DOCUMENT_ROOT']` includes under (#3298, see sync). */
const PHP_WEB_ROOTS_METADATA_KEY = 'php_web_roots';
const WORKSPACE_METADATA_KEY = 'js_workspace_fingerprint';
/** Metadata key: where the walk that read those packages found their manifests (see ManifestStamp); '' for none. */
const WORKSPACE_MANIFESTS_METADATA_KEY = 'js_workspace_manifests';
/** The tsconfig / jsconfig and go.mod files the index was resolved by, with a digest of each (#2977). */
const MODULE_CONFIG_METADATA_KEY = 'module_config_snapshot';
/** Metadata key: the frameworks (sorted JSON names) the last full index extracted every file with. */
const FRAMEWORKS_AT_INDEX_KEY = 'frameworks_at_index';
/**
 * Metadata key: `{ added, removed }` — the frameworks a sync detected since the
 * last full index, against {@link FRAMEWORKS_AT_INDEX_KEY}; '' when none.
 */
const FRAMEWORKS_SINCE_INDEX_KEY = 'frameworks_since_index';
/**
 * Metadata key: the frameworks (sorted JSON names) the resolver had at the last
 * full index. A sync detects again only when it extracts a file, so one that
 * finds just `package.json` changed records nothing in
 * {@link FRAMEWORKS_SINCE_INDEX_KEY}; the resolver detects on every open, so
 * its set is compared against this one as it is now.
 */
const RESOLVER_FRAMEWORKS_AT_INDEX_KEY = 'resolver_frameworks_at_index';

/** A JSON list of names from metadata, or null when absent or unreadable. */
function parseNameList(value: string | null): string[] | null {
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) && parsed.every((n) => typeof n === 'string') ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * CODEGRAPH_SYNTH_MIN_INTERVAL_MS: the least time between two repo-wide
 * synthesis passes a long-lived instance's syncs run (#2911). Whole
 * milliseconds, 1000 to 24 hours; unset, empty or out of range means no hold.
 */
export function parseSynthMinIntervalEnv(raw: string | undefined): number | undefined {
  if (!raw || !raw.trim()) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1000 || n > 86_400_000) return undefined;
  return n;
}

export class CodeGraph {
  private db: DatabaseConnection;
  private queries: QueryBuilder;
  private projectRoot: string;
  // Assigned via wireLayers() from the constructor (and again on reopen) — the
  // `!` tells TS these are definitely set even though the assignment is one
  // method call away from the constructor body.
  private lazyOrchestrator?: ExtractionOrchestrator;
  private lazyResolver?: ReferenceResolver;
  /** Set by the resolver's post-synthesis near-dup hook so indexAll does not repeat it. */
  private nearDuplicatesRan = false;
  private get orchestrator(): ExtractionOrchestrator {
    if (!this.lazyOrchestrator) {
      this.lazyOrchestrator = new (extraction().ExtractionOrchestrator)(this.projectRoot, this.queries);
      // A graph that watches detects again as files change (see watch()).
      if (this.watcher?.isActive()) this.lazyOrchestrator.setKeepDetectionContents(true);
    }
    return this.lazyOrchestrator;
  }
  private get resolver(): ReferenceResolver {
    return (this.lazyResolver ??= resolution().createResolver(this.projectRoot, this.queries));
  }

  /**
   * Detect frameworks against the files as they are now. A resolver created
   * by this call has just detected them, so detecting again would repeat the
   * same work (a full read of every source file for some detectors).
   */
  private redetectFrameworks(): ReferenceResolver {
    if (!this.lazyResolver) return this.resolver;
    this.lazyResolver.initialize();
    return this.lazyResolver;
  }
  private graphManager!: GraphQueryManager;
  private traverser!: GraphTraverser;
  private contextBuilder!: ContextBuilder;

  // Mutex for preventing concurrent indexing operations (in-process)
  private indexMutex = new Mutex();

  // File lock for preventing concurrent writes across processes (CLI, MCP, git hooks)
  private fileLock: FileLock;
  // Only recreate() hands us an acquired lock, for the first write that follows.
  private hasRebuildLock: boolean;
  /** Files whose synthesized edges await a refresh (deferred incremental syncs). */
  private synthesisDirty = new Set<string>();
  private synthesisTimer: ReturnType<typeof setTimeout> | null = null;
  /** How long the last refresh took; the debounce grows with it (see scheduleSynthesisRefresh). */
  private lastSynthesisMs = 0;
  /** When this instance last rebuilt the synthesized edges (#2911). */
  private lastSynthesisAt = 0;
  /** The timer that runs a synthesis a sync put off under CODEGRAPH_SYNTH_MIN_INTERVAL_MS (#2911). */
  private deferredSynthesisTimer: ReturnType<typeof setTimeout> | null = null;

  // File watcher for auto-sync on file changes
  private watcher: FileWatcher | null = null;

  private constructor(
    db: DatabaseConnection,
    queries: QueryBuilder,
    projectRoot: string,
    rebuildLock?: FileLock
  ) {
    this.db = db;
    this.queries = queries;
    this.projectRoot = projectRoot;
    this.fileLock = rebuildLock ?? new FileLock(
      path.join(getCodeGraphDir(projectRoot), 'codegraph.lock')
    );
    this.hasRebuildLock = rebuildLock !== undefined;
    this.wireLayers();
  }

  /**
   * (Re)build the query/extraction/graph layers over the current `this.queries`
   * (which wraps `this.db`). Factored out of the constructor so `reopenIfReplaced`
   * can rebuild them against a fresh connection without duplicating the wiring.
   * The path-based `fileLock` is independent of the DB handle, so it stays put.
   */
  private wireLayers(): void {
    // Down-weight the project name as a query term in search ranking — it names
    // the whole repo, not a symbol, so it has no discriminative value (#720).
    try {
      this.queries.setProjectNameTokens(deriveProjectNameTokens(this.projectRoot));
    } catch {
      // Best-effort: ranking still works without it.
    }
    // Down-weight the peripheral trees the project named in `codegraph.json`
    // `deprioritize` — indexed and findable, but never outranking real code
    // (#982). Ranking-only, so a bad pattern costs relevance, never recall.
    //
    // Read LAZILY, not once here: `wireLayers` runs from the constructor and
    // from `reopenIfReplaced`, so a matcher built here would freeze at whatever
    // the config said when the project opened. The MCP server caches one
    // CodeGraph per root for its whole lifetime, so editing `codegraph.json`
    // would appear to do nothing until the process restarted — `exclude` and
    // `include` do not behave that way. The provider runs once per ranking
    // pass (callers reuse the predicate for every path in it), and
    // `loadDeprioritizePatterns` is mtime-cached, so a pass costs one `stat`;
    // the compiled matcher is memoized on the pattern array's identity, which
    // the cache keeps stable. No patterns yields no predicate at all.
    let cachedPatterns: string[] | undefined;
    let cachedMatcher: ReturnType<typeof ignore> | undefined;
    this.queries.setDeprioritizedPathProvider(() => {
      try {
        const patterns = loadDeprioritizePatterns(this.projectRoot);
        if (patterns.length === 0) return undefined;
        if (patterns !== cachedPatterns) {
          cachedPatterns = patterns;
          cachedMatcher = ignore().add(patterns);
        }
        const matcher = cachedMatcher!;
        return (filePath: string): boolean => {
          try {
            const rel = path.isAbsolute(filePath)
              ? path.relative(this.projectRoot, filePath)
              : filePath;
            if (!rel || escapesRoot(rel)) return false;
            return matcher.ignores(rel.split(path.sep).join('/'));
          } catch {
            // Ranking must never take the search down with it.
            return false;
          }
        };
      } catch {
        return undefined;
      }
    });

    // Built on first use against the current `queries` (see the getters).
    this.lazyOrchestrator = undefined;
    this.lazyResolver = undefined;
    this.graphManager = new GraphQueryManager(this.queries);
    this.traverser = new GraphTraverser(this.queries);
    this.contextBuilder = createContextBuilder(
      this.projectRoot,
      this.queries,
      this.traverser
    );
  }

  /**
   * Set when this instance followed a database replaced on disk (#1902): the
   * next sync that can run reconciles the whole tree, because whatever the old
   * handle absorbed since the rebuild never reached the new file.
   */
  private pendingFullReconcile = false;

  /** How long a recreated, not-yet-indexed database is treated as a rebuild in progress. */
  private static readonly RECREATE_GRACE_MS = 120_000;

  /** The database file at the path was written within the recreate grace window. */
  private isFreshlyRecreated(): boolean {
    try {
      return Date.now() - fs.statSync(getDatabasePath(this.projectRoot)).mtimeMs < CodeGraph.RECREATE_GRACE_MS;
    } catch {
      return false;
    }
  }

  /**
   * Heal a stale database handle in place. If `.codegraph/` was removed and
   * recreated at the SAME path while this instance held the DB open — a git
   * worktree removed and re-added, or `rm -rf .codegraph` + `codegraph init` —
   * our open fd points at the now-unlinked inode and can never see the new
   * index, so every query returns the pre-removal snapshot until the process
   * restarts (#925). When that's detected, open the live file at the same path,
   * rebuild the query layers, and swap them IN PLACE, so every holder of this
   * instance (the MCP daemon's default project, cached projectPath connections)
   * heals without a restart. Returns true iff it reopened.
   *
   * POSIX-only in practice: `isReplacedOnDisk` never fires on Windows (an open
   * file can't be unlinked there, and st_ino is unreliable).
   *
   * Refuses (returns false) while an index/sync holds the index mutex: closing
   * the handle that run is writing through would break it mid-flight. `sync()`
   * performs the same check itself once it holds the mutex (#1902), so the
   * replaced file is still picked up — by that sync, or by the caller's retry.
   */
  reopenIfReplaced(): boolean {
    if (this.indexMutex.isLocked()) return false;
    return this.reopenReplacedDatabase();
  }

  /** The body of {@link reopenIfReplaced}, without the in-flight-sync guard. */
  private reopenReplacedDatabase(): boolean {
    if (!this.db.isReplacedOnDisk()) return false;
    const dbPath = this.db.getPath();
    // Open the live file FIRST — if that throws (e.g. mid-recreate), the old
    // handle stays in place and the caller retries on the next query, rather
    // than leaving this instance with no connection at all.
    const fresh = DatabaseConnection.open(dbPath, { readOnly: this.db.readOnly, compactConnection: this.db.compactConnection });
    const stale = this.db;
    this.db = fresh;
    this.queries = new QueryBuilder(fresh.getDb());
    this.wireLayers();
    // Whoever reopened — a sync, or a tool call's self-heal — the next sync
    // must reconcile the whole tree (#1902).
    this.pendingFullReconcile = true;
    // Releasing the dead handle also frees the leaked db/-wal/-shm fds that were
    // pinning the unlinked inode (#925).
    try { stale.close(); } catch { /* the old inode is gone; closing just frees fds */ }
    return true;
  }

  // ===========================================================================
  // Lifecycle Methods
  // ===========================================================================

  /**
   * Initialize a new CodeGraph project
   *
   * Creates the .CodeGraph directory, database, and configuration.
   *
   * @param projectRoot - Path to the project root directory
   * @param options - Initialization options
   * @returns A new CodeGraph instance
   */
  static async init(projectRoot: string, options: InitOptions = {}): Promise<CodeGraph> {
    await extraction().initGrammars();
    const resolvedRoot = path.resolve(projectRoot);

    // Check if already initialized
    if (isInitialized(resolvedRoot)) {
      throw new Error(`CodeGraph already initialized in ${resolvedRoot}`);
    }

    // Create directory structure
    createDirectory(resolvedRoot);

    // Initialize database
    const dbPath = getDatabasePath(resolvedRoot);
    const db = DatabaseConnection.initialize(dbPath);
    const queries = new QueryBuilder(db.getDb());

    const instance = new CodeGraph(db, queries, resolvedRoot);

    // Run initial indexing if requested
    if (options.index) {
      await instance.indexAll({ onProgress: options.onProgress });
    }

    return instance;
  }

  /**
   * Initialize synchronously (without indexing)
   */
  static initSync(projectRoot: string): CodeGraph {
    const resolvedRoot = path.resolve(projectRoot);

    // Check if already initialized
    if (isInitialized(resolvedRoot)) {
      throw new Error(`CodeGraph already initialized in ${resolvedRoot}`);
    }

    // Create directory structure
    createDirectory(resolvedRoot);

    // Initialize database
    const dbPath = getDatabasePath(resolvedRoot);
    const db = DatabaseConnection.initialize(dbPath);
    const queries = new QueryBuilder(db.getDb());

    return new CodeGraph(db, queries, resolvedRoot);
  }

  /**
   * Initialize a git worktree from a sibling worktree's index: copy the
   * closest compatible one (see `sync/worktree-seed.ts`), then sync it to this
   * tree, which re-parses only the files that differ. Returns null, leaving
   * nothing behind, when no sibling qualifies or the copy or sync fails; the
   * caller then indexes from scratch.
   */
  static async initFromSibling(
    projectRoot: string,
    options: Pick<IndexOptions, 'onProgress'> = {}
  ): Promise<{ codegraph: CodeGraph; source: SeedSource; sync: SyncResult } | null> {
    const resolvedRoot = path.resolve(projectRoot);
    if (isInitialized(resolvedRoot)) {
      throw new Error(`CodeGraph already initialized in ${resolvedRoot}`);
    }
    const source = findSeedSource(resolvedRoot);
    if (!source) return null;
    createDirectory(resolvedRoot);
    let instance: CodeGraph | null = null;
    try {
      copySeedIndex(source, resolvedRoot);
      instance = await CodeGraph.open(resolvedRoot);
      const sync = await instance.sync({ onProgress: options.onProgress });
      return { codegraph: instance, source, sync };
    } catch {
      instance?.close();
      removeDatabaseFiles(getDatabasePath(resolvedRoot));
      return null;
    }
  }

  /**
   * Open an existing CodeGraph project
   *
   * @param projectRoot - Path to the project root directory
   * @param options - Open options
   * @returns A CodeGraph instance
   */
  static async open(projectRoot: string, options: OpenOptions = {}): Promise<CodeGraph> {
    const resolvedRoot = path.resolve(projectRoot);

    // Check if initialized
    if (!isInitialized(resolvedRoot)) {
      throw new Error(`CodeGraph not initialized in ${resolvedRoot}. Run init() first.`);
    }

    // Validate directory structure
    const validation = validateDirectory(resolvedRoot);
    if (!validation.valid) {
      throw new Error(`Invalid CodeGraph directory: ${validation.errors.join(', ')}`);
    }

    // Open database. The secondary indexes an interrupted bulk load dropped are
    // rebuilt off this thread, and finished before the instance is returned
    // (#1887): rebuilt in line on a large index, they blocked the thread longer
    // than the liveness watchdog allows, and every restart was killed the same
    // way.
    const dbPath = getDatabasePath(resolvedRoot);
    const db = DatabaseConnection.open(dbPath, { readOnly: options.readOnly, deferIndexRecovery: true });
    try {
      await db.recoverIndexesOffThread();
    } catch (err) {
      db.close();
      throw err;
    }
    const queries = new QueryBuilder(db.getDb());

    const instance = new CodeGraph(db, queries, resolvedRoot);

    // Sync if requested (a read-only connection cannot write)
    if (options.sync && !options.readOnly) {
      try {
        await instance.sync();
      } catch (err) {
        instance.destroy();
        throw err;
      }
    }

    return instance;
  }

  /**
   * Rebuild the project's database from scratch and return a fresh, empty
   * instance — the "same result as a fresh init" semantics that `codegraph
   * index` documents.
   *
   * Unlike `open()` followed by `clear()`, this DISCARDS the existing
   * `.codegraph/codegraph.db` (and its `-wal`/`-shm` sidecars) before
   * re-initializing, instead of opening the old database and DELETE-ing every
   * row. On a large or pre-fix poisoned index — e.g. an old graph that scanned
   * an ignored gitlink corpus (#1065) into ~1.6M nodes with a multi-GB WAL —
   * the per-row `nodes_fts` delete-trigger churn blocks the main thread long
   * enough to trip the #850 liveness watchdog before indexing even starts, so a
   * full re-index could never recover the bad state (#1067). Discarding the
   * files is O(1) regardless of size, reclaims the disk, and sidesteps opening
   * (and running migrations against) the poisoned database entirely.
   *
   * Takes the write lock before removing any database file. The returned
   * instance holds it until its first indexAll(), indexFiles() or sync()
   * finishes, or it is closed.
   */
  static async recreate(projectRoot: string): Promise<CodeGraph> {
    await extraction().initGrammars();
    const resolvedRoot = path.resolve(projectRoot);

    // Check if initialized — recreate REBUILDS an existing project; it is not a
    // first-time `init`.
    if (!isInitialized(resolvedRoot)) {
      throw new Error(`CodeGraph not initialized in ${resolvedRoot}. Run init() first.`);
    }

    const dbPath = getDatabasePath(resolvedRoot);
    const lock = new FileLock(path.join(path.dirname(dbPath), 'codegraph.lock'));
    try {
      lock.acquire();
    } catch {
      throw new LockUnavailableError('Could not acquire file lock - another process may be indexing');
    }

    try {
      try {
        // On Windows, give a server that holds the project only to read it,
        // and so has no writer lock the rebuild could wait on, time to see the
        // rebuild and close the database (it looks once a second).
        removeDatabaseFiles(dbPath, { heldRetryMs: 10_000 });
      } catch (err) {
        // POSIX unlinks an open file fine; this fires mainly on Windows when a
        // live daemon/MCP server still holds the database. Turn the raw EBUSY into
        // an actionable instruction instead of a generic failure.
        const reason = err instanceof Error ? err.message : String(err);
        throw new Error(
          `Could not rebuild the index — the database file is in use (${reason}). ` +
            `Stop any running CodeGraph MCP server/daemon for this project and retry, ` +
            `or remove the ${path.dirname(dbPath)} directory and run "codegraph init".`
        );
      }

      // Re-create an empty, freshly-schema'd database at the same path.
      const db = DatabaseConnection.initialize(dbPath);
      const queries = new QueryBuilder(db.getDb());

      return new CodeGraph(db, queries, resolvedRoot, lock);
    } catch (err) {
      lock.release();
      throw err;
    }
  }

  /**
   * Open synchronously (without sync).
   *
   * `deferIndexRecovery` leaves the secondary indexes an interrupted bulk load
   * dropped for {@link recoverIndexes} to rebuild off this thread, instead of
   * rebuilding them here (#1887): for a caller on a watched event loop, which
   * then awaits {@link recoverIndexes} before it relies on the project.
   */
  static openSync(projectRoot: string, options: Pick<OpenOptions, 'readOnly'> & { deferIndexRecovery?: boolean; compactConnection?: boolean } = {}): CodeGraph {
    const resolvedRoot = path.resolve(projectRoot);

    // Check if initialized
    if (!isInitialized(resolvedRoot)) {
      throw new Error(`CodeGraph not initialized in ${resolvedRoot}. Run init() first.`);
    }

    // Validate directory structure
    const validation = validateDirectory(resolvedRoot);
    if (!validation.valid) {
      throw new Error(`Invalid CodeGraph directory: ${validation.errors.join(', ')}`);
    }

    // Open database
    const dbPath = getDatabasePath(resolvedRoot);
    const db = DatabaseConnection.open(dbPath, { readOnly: options.readOnly, deferIndexRecovery: options.deferIndexRecovery, compactConnection: options.compactConnection });
    const queries = new QueryBuilder(db.getDb());

    return new CodeGraph(db, queries, resolvedRoot);
  }

  /**
   * Rebuild, on a worker thread, the secondary indexes an interrupted bulk
   * load dropped and `openSync({ deferIndexRecovery: true })` left (#1887).
   * Resolves at once when nothing is left, which is every open but the first
   * after such an interruption; rejects when the rebuild fails, and the next
   * call tries again. Reads stay correct meanwhile, only slower.
   */
  recoverIndexes(): Promise<void> {
    return this.db.recoverIndexesOffThread();
  }

  /** Whether {@link recoverIndexes} still has indexes to rebuild. */
  hasPendingIndexRecovery(): boolean {
    return this.db.hasDeferredIndexRecovery();
  }

  /** The query tokens the index has never seen (no node, edge or file carries them). */
  getUnseenNames(names: readonly string[]): string[] {
    return this.queries.getUnseenNames(names);
  }

  /**
   * Check if a directory has been initialized as a CodeGraph project
   */
  static isInitialized(projectRoot: string): boolean {
    return isInitialized(path.resolve(projectRoot));
  }

  /**
   * Close the CodeGraph instance and release resources
   */
  close(): void {
    if (this.synthesisTimer) { clearTimeout(this.synthesisTimer); this.synthesisTimer = null; }
    if (this.deferredSynthesisTimer) { clearTimeout(this.deferredSynthesisTimer); this.deferredSynthesisTimer = null; }
    this.unwatch();
    // Release file lock if held
    this.hasRebuildLock = false;
    this.fileLock.release();
    this.db.close();
  }

  /**
   * Get the project root directory
   */
  getProjectRoot(): string {
    return this.projectRoot;
  }

  // ===========================================================================
  // Indexing
  // ===========================================================================

  /**
   * Index all files in the project
   *
   * Uses a mutex to prevent concurrent indexing operations.
   */
  async indexAll(options: IndexOptions = {}): Promise<IndexResult> {
    return this.indexMutex.withLock(async () => {
      try {
        this.acquireWriteLock();
      } catch {
        return { success: false, filesIndexed: 0, filesSkipped: 0, filesErrored: 0, nodesCreated: 0, edgesCreated: 0, errors: [{ message: 'Could not acquire file lock - another process may be indexing', severity: 'error' as const }], durationMs: 0 };
      }
      const startedAt = Date.now();
      // Each full index owns its near-duplicate pass: the post-synthesis hook
      // sets this, and a later index on the same instance must run it again
      // even when that hook did not (no refs, no pool, resolver skipped).
      this.nearDuplicatesRan = false;
      // Defer WAL auto-checkpointing for the whole bulk run (#1231): the
      // default 1000-page interval re-writes hot pages into the main DB file
      // over and over — ~95% of all disk I/O during a bulk index, and a
      // 19+min → 45s difference on HDD-class storage. The valve bounds WAL
      // growth by backfilling PASSIVEly on a worker thread (never blocking
      // the writer or the #850 watchdog heartbeat); runMaintenance below does
      // the final fold-up before the interval is restored in the finally.
      // Kill switch: CODEGRAPH_NO_WAL_DEFER=1. Non-WAL journal modes (some
      // network filesystems) have no WAL to defer — skip.
      // Fast-init: on a COMPLETELY fresh DB, trade crash-durability for speed
      // during the bulk build (journal in memory, no fsync). Safe because the
      // DB is disposable until the index completes — index_state stays
      // 'indexing' and a crashed init is re-run from scratch; existing DBs
      // (re-index/sync) never take this path. Kill switch:
      // CODEGRAPH_NO_FAST_INIT=1 (same pattern as CODEGRAPH_NO_WAL_DEFER).
      const freshDb = this.queries.getNodeAndEdgeCount().nodes === 0;
      // False too when SQLite refused because another process has the file open:
      // then this is an ordinary bulk run in WAL, for the store worker as well.
      const fastInit = process.env.CODEGRAPH_NO_FAST_INIT !== '1' && freshDb && leaveWalForFastInit(this.db.getDb());
      const deferWal = !fastInit && process.env.CODEGRAPH_NO_WAL_DEFER !== '1' && this.db.getJournalMode() === 'wal';
      let walValve: WalCheckpointValve | null = null;
      let priorAutocheckpoint = 1000;
      // Set when the fastInit+pool path below defers autocheckpointing, so the
      // finally knows to restore the interval on that path too.
      let restoreAutocheckpoint = false;
      // Set when the parse phase deferred the edge-index rebuild for the
      // resolver's bulk window; the outer finally restores them if the run
      // aborts before that window completes.
      let deferredEdgeIndexes = false;
      if (deferWal) {
        priorAutocheckpoint = this.db.getWalAutocheckpoint();
        this.db.setWalAutocheckpoint(0);
        walValve = new WalCheckpointValve(
          this.db,
          resolveWalValveMb(process.env.CODEGRAPH_WAL_VALVE_MB, this.db.getDbFileSizeBytes()),
          undefined,
          options.verbose ? (m) => console.log(`[wal-valve] ${m}`) : undefined
        );
        walValve.start();
      }
      try {
        const gitState = this.orchestrator.beginGitIndexState(true);
        const before = this.queries.getNodeAndEdgeCount();
        // Mark the index as in-flight BEFORE any writes: a run killed
        // mid-index (OOM, SIGKILL, the #850 liveness watchdog) leaves this
        // marker behind, so `codegraph status` can tell a truncated index
        // from a completed one instead of silently serving partial results.
        try { this.queries.setMetadata('index_state', 'indexing'); } catch { /* metadata is advisory */ }
        // Segment vocabulary. On a fresh database it starts empty, and the node
        // write path fills it as every file indexes below. Over an existing
        // graph the store skips unchanged files, which never write their names
        // again, so clearing here lost them until a rebuild, and a cancelled or
        // failed run left the table empty (#2252). There the table is kept, and
        // the names no symbol carries any more are pruned once the run completes.
        if (freshDb) {
          try { this.queries.clearNameSegmentVocab(); } catch { /* vocab is advisory — never fail an index over it */ }
        }
        try { this.queries.clearLiterals(); } catch { /* literals are repopulated even for unchanged files */ }
        // Bulk FTS mode for the mass-insert phase: drop the per-row FTS sync
        // triggers, rebuild nodes_fts once from the nodes table afterwards.
        // Crash inside the window is healed on the next DatabaseConnection.open.
        this.db.beginBulkNodeLoad();
        // Fresh-init only: also drop the parse-lane secondary indexes for the
        // mass insert (the store-writer's B-tree-maintenance floor, plan §4d)
        // and rebuild each in one scan afterwards. Incremental runs keep them
        // — they delete per-file rows mid-phase through the file_path indexes.
        if (freshDb) this.db.beginBulkParseLoad();
        let result: IndexResult;
        let extractionOk = false;
        try {
          result = await this.orchestrator.indexAll(
            options.onProgress,
            options.signal,
            options.verbose,
            walValve ? () => walValve!.backpressure() : undefined,
            // Store-writer offload is fresh-DB-only: with any pre-existing
            // data the store path must read (existing-file checks, cross-file
            // edge snapshots) and delete, which belongs on one thread.
            freshDb ? { dbPath: this.db.getPath(), fastInit } : null
          );
          extractionOk = true;
        } finally {
          if (freshDb) {
            const tIdx = Date.now();
            // The batched resolver immediately re-drops and then rebuilds the
            // edge indexes when its own bulk window engages; skip the first
            // rebuild only when parsing succeeded and the resolver will run.
            // The outer finally restores them if it never does.
            deferredEdgeIndexes = extractionOk && this.queries.getUnresolvedReferencesCount() >= minRefsForBulkLoad();
            await this.db.endBulkParseLoad(deferredEdgeIndexes);
            if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[phase-timing] parse-index-rebuild: ${Date.now() - tIdx}ms`);
          }
          const tFts = Date.now();
          this.db.endBulkNodeLoad();
          if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[phase-timing] fts-rebuild: ${Date.now() - tFts}ms`);
        }

        // Fold the parse phase's WAL BEFORE the first post-parse reads
        // (resolver re-init and resolution both read on the main thread):
        // paging a bulk-write-sized WAL there is what blew the #850
        // watchdog's 60s window in the #1231 repro. Off-thread + awaited,
        // so the event loop keeps turning.
        if (walValve) await walValve.foldNow();

        // Re-detect frameworks now that the index is populated. The resolver
        // is constructed with createResolver() before any files exist, so
        // framework resolvers whose detect() consults the indexed file list
        // (e.g. UIKit/SwiftUI scanning for imports, swift-objc-bridge looking
        // for both Swift and ObjC files) all return false on that initial pass
        // and silently drop themselves. Re-initializing here gives them a
        // chance to see the actual project before resolution runs.
        if (result.success && result.filesIndexed > 0) {
          const tReinit = Date.now();
          this.redetectFrameworks();
          // Cross-file finalization (e.g. NestJS RouterModule prefixes). Runs
          // before resolution so updated names show up in subsequent reads.
          this.resolver.runPostExtract();
          if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[phase-timing] resolver-reinit: ${Date.now() - tReinit}ms`);
        }

        // Resolve references to create call/import/extends edges
        if (result.success && result.filesIndexed > 0) {
          // Get count without loading all refs into memory
          const unresolvedCount = this.queries.getUnresolvedReferencesCount();

          // Fast-init leaves the DB in memory-journal (rollback) mode, where
          // the parallel resolver pool's read connections would contend with
          // the main writer's exclusive commits. When the pool will actually
          // run (enough pending refs), restore WAL BEFORE resolution so
          // readers never block the writer; otherwise stay in the fast mode
          // until the finally — sequential resolution has no readers, and
          // openPool switches to WAL itself (ensureWalForPool) if needed.
          if (fastInit) {
            try {
              if (unresolvedCount >= minRefsForPool()) {
                this.db.getDb().pragma('synchronous = NORMAL');
                this.db.getDb().pragma('journal_mode = WAL');
              }
              // Defer auto-checkpointing for the resolution phase, same
              // rationale as the deferWal path above: at the default 1000-page
              // interval, the persist loop's edge inserts + ref deletes make
              // SQLite re-write hot B-tree pages into the main DB file inline
              // on the writer over and over (#1231's pathology — measured as
              // ~58% of the resolution phase on a 255k-ref repo). Armed even
              // while still in memory-journal mode, so a later switch to WAL
              // gets the same deferral (the interval and the valve are inert
              // until a WAL exists). The valve bounds WAL growth off-thread;
              // runMaintenance does the final fold and the finally restores
              // the interval.
              priorAutocheckpoint = this.db.getWalAutocheckpoint();
              this.db.setWalAutocheckpoint(0);
              restoreAutocheckpoint = true;
              walValve = new WalCheckpointValve(
                this.db,
                undefined,
                undefined,
                options.verbose ? (m) => console.log(`[wal-valve] ${m}`) : undefined
              );
              walValve.start();
            } catch { /* keep current mode; resolution still works sequentially */ }
          }

          options.onProgress?.({
            phase: 'resolving',
            current: 0,
            total: unresolvedCount,
          });

          const tResolve = Date.now();
          const synthesisRuns = this.resolver.synthesisRuns;
          await this.resolveReferencesBatched(
            (current, total) => {
              options.onProgress?.({
                phase: 'resolving',
                current,
                total,
              });
            },
            (done, totalPasses) => {
              options.onProgress?.({
                phase: 'linking',
                current: done,
                total: totalPasses,
              });
            },
            walValve,
            true,
            true
          );
          if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[phase-timing] resolution: ${Date.now() - tResolve}ms`);
          if (this.resolver.synthesisRuns > synthesisRuns) this.queries.setSynthesisPending(false);
          this.lastSynthesisAt = Date.now();

          // The deferred passes below can lazily re-open a kernel conn —
          // rusqlite's wal-index locks can't see node:sqlite's, so the
          // off-thread checkpointer must be quiesced while any kernel conn
          // could act. Idempotent with the maintenance stop below.
          if (walValve) { walValve.stop(); await walValve.drain(); }

          // Second pass: chained calls whose method lives on a supertype the
          // receiver conforms to (protocol-extension / inherited / default-
          // interface). Needs the implements/extends edges the main pass just
          // built, so it runs after resolution (#750).
          const tChained = Date.now();
          await this.resolver.resolveChainedCallsViaConformance();
          if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[synth-timing] chainedConformance: ${Date.now() - tChained}ms`);
          // Same lifecycle for `this.<member>` callback registrations whose
          // member is inherited from a supertype (#808).
          const tDeferred = Date.now();
          await this.resolver.resolveDeferredThisMemberRefs();
          if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[synth-timing] deferredThisMember: ${Date.now() - tDeferred}ms`);
          await this.resolver.resolveParameterFlows();
        }
        if (result.success && !this.nearDuplicatesRan) await this.refreshNearDuplicates();

        // Over an existing graph the vocabulary was kept (see the top of the
        // run). Every write of this run has landed, so drop the rows of names
        // deleted or renamed since they were written — the orphan cleanup the
        // up-front clear used to do. A cancelled run keeps them all.
        if (!freshDb && result.success && !options.signal?.aborted) {
          const tPrune = Date.now();
          try { this.queries.pruneNameSegmentVocab(); } catch { /* vocab is advisory — never fail an index over it */ }
          if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[phase-timing] vocab-prune: ${Date.now() - tPrune}ms`);
        }

        // Refresh planner stats + checkpoint the WAL after bulk writes.
        // Off-thread (worker connection): on a multi-GB index this is minutes
        // of IO, and inline it starved the #850 watchdog AFTER a fully
        // successful index. Never load-bearing for correctness.
        if (result.success && result.filesIndexed > 0) {
          const tMaint = Date.now();
          // Quiesce the valve first so its in-flight checkpoint and the
          // maintenance checkpoint don't contend for the checkpointer lock
          // (the loser would silently no-op and leave the WAL unfolded).
          if (walValve) { walValve.stop(); await walValve.drain(); }
          await this.db.runMaintenance();
          if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[phase-timing] maintenance: ${Date.now() - tMaint}ms`);
        }

        // The orchestrator only sees extraction-phase counts; resolution and
        // synthesizer edges (often >50% of the graph on JVM repos) come later.
        // Recompute against the DB so the CLI summary reports the true totals.
        if (result.success && result.filesIndexed > 0) {
          const tCount = Date.now();
          const after = this.queries.getNodeAndEdgeCount();
          if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[phase-timing] count-recompute: ${Date.now() - tCount}ms`);
          result.nodesCreated = after.nodes - before.nodes;
          result.edgesCreated = after.edges - before.edges;
        }

        // Stamp the index with the engine that built it, so `codegraph status`
        // and `codegraph upgrade` can recommend a re-index when the running
        // engine produces richer extraction than the one on disk. Only on a
        // real full index — a sync touches a subset, so it must NOT advance the
        // extraction stamp (the bulk would still be stale). See extraction-version.ts.
        if (result.success) this.stampPythonRootFingerprint();
        if (result.success) this.stampPhpWebRoots();
        if (result.success) this.stampWorkspaceFingerprint();
        if (result.success) this.stampWorkspaceManifests(this.orchestrator.takeManifestEvidence());
        if (result.success) this.stampModuleConfigSnapshot();
        if (result.success) this.stampIndexedFrameworks();

        if (result.success && result.filesIndexed > 0) {
          try {
            this.queries.setMetadata('indexed_with_version', CodeGraphPackageVersion);
            this.queries.setMetadata('indexed_with_extraction_version', String(EXTRACTION_VERSION));
            // ...and the commit whose tree it was built from, so change
            // detection can ask git what has been COMMITTED since — the half
            // `git status` structurally cannot answer. (#1829)
            const head = extraction().getGitHeadSha(this.projectRoot);
            if (head) this.queries.setMetadata(extraction().INDEXED_AT_COMMIT_KEY, head);
          } catch { /* metadata is advisory — never fail an index over it */ }
        }

        if (result.success && result.filesErrored === 0 &&
          (result.filesDiscovered === undefined || result.filesIndexed + result.filesSkipped >= result.filesDiscovered)) {
          this.orchestrator.finishGitIndexState(gitState, true);
        }

        // Reconcile the scan's ground truth against what the pipeline
        // accounted for. A shortfall means files were silently dropped
        // (observed in the wild: a run under heavy load came up 37 files
        // short with no error) — record it and tell the user, don't let the
        // index pass as complete.
        try {
          if (!result.success) {
            this.queries.setMetadata('index_state', 'failed');
          } else {
            const accounted = result.filesIndexed + result.filesSkipped + result.filesErrored;
            const discovered = result.filesDiscovered;
            const shortfall = discovered !== undefined ? discovered - accounted : 0;
            if (discovered !== undefined && shortfall > 0) {
              this.queries.setMetadata('index_state', 'partial');
              this.queries.setMetadata('index_files_discovered', String(discovered));
              this.queries.setMetadata('index_files_accounted', String(accounted));
              result.errors.push({
                message: `Index is missing ${shortfall} of ${discovered} discovered files (indexed ${result.filesIndexed}, skipped ${result.filesSkipped}, errored ${result.filesErrored}). The index is PARTIAL — re-run \`codegraph index\`.`,
                severity: 'warning',
                code: 'index_partial',
              });
            } else {
              this.queries.setMetadata('index_state', 'complete');
              if (discovered !== undefined) {
                this.queries.setMetadata('index_files_discovered', String(discovered));
                this.queries.setMetadata('index_files_accounted', String(accounted));
              }
            }
          }
        } catch { /* metadata is advisory — never fail an index over it */ }

        // The orchestrator's duration covers extraction only; report the whole
        // run, resolution and synthesis included.
        result.durationMs = Date.now() - startedAt;
        return result;
      } finally {
        // Restore the auto-checkpoint interval AFTER the fold-up above so the
        // next ordinary write doesn't inherit a giant inline checkpoint. On
        // the error path the WAL may still be large; correctness is unchanged
        // (SQLite replays the WAL on the next open) and the follow-up write
        // that folds it is the known cost of a failed run.
        if (walValve) { walValve.stop(); await walValve.drain(); }
        // The parse phase may have deferred the edge indexes for the resolver's
        // bulk window. If this run aborted before the resolver rebuilt them
        // (or reduced the pending set below the window), restore them here so
        // the live database never keeps them dropped. Rebuilding when the
        // resolver already did is a CREATE IF NOT EXISTS no-op.
        if (deferredEdgeIndexes) {
          try {
            await this.db.endBulkEdgeLoad();
          } catch (err) {
            // Another connection may hold the write lock. Register the missing
            // indexes for the live connection's off-thread recoverer (its own
            // connection, 30s busy timeout) rather than returning with the
            // edge indexes dropped; a failed recovery leaves them registered
            // for the next open.
            this.db.deferIndexRecovery();
            await this.db.recoverIndexesOffThread().catch((recErr) => {
              console.error(
                `[index] edge indexes remain dropped after an aborted index (${recErr instanceof Error ? recErr.message : String(recErr)}); they will rebuild on the next open`
              );
            });
          }
        }
        // Deterministic kernel-conn teardown while the valve is stopped and
        // the pool is gone — a GC-timed rusqlite close could otherwise fire
        // mid-shm-I/O in a LATER run (cross-build wal-index locks can't see
        // each other → SIGBUS / overwritten WAL frames on the linux corpus).
        this.resolver.closeKernel();
        if (deferWal || restoreAutocheckpoint) {
          try { this.db.setWalAutocheckpoint(priorAutocheckpoint); } catch { /* connection may be closing */ }
        }
        if (fastInit) {
          // Back to the durable defaults; journal_mode=WAL folds the MEMORY
          // journal state into a normal WAL-mode database file.
          try {
            this.db.getDb().pragma('synchronous = NORMAL');
            this.db.getDb().pragma('journal_mode = WAL');
          } catch { /* connection may be closing */ }
        }
        this.fileLock.release();
      }
    });
  }

  /** Take the write lock for one operation, which releases it; the one recreate() took counts. */
  private acquireWriteLock(): void {
    if (!this.hasRebuildLock) this.fileLock.acquire();
    this.hasRebuildLock = false;
  }

  /**
   * Index specific files
   *
   * Uses a mutex to prevent concurrent indexing operations.
   */
  async indexFiles(filePaths: string[]): Promise<IndexResult> {
    return this.indexMutex.withLock(async () => {
      try {
        this.acquireWriteLock();
      } catch {
        return { success: false, filesIndexed: 0, filesSkipped: 0, filesErrored: 0, nodesCreated: 0, edgesCreated: 0, errors: [{ message: 'Could not acquire file lock - another process may be indexing', severity: 'error' as const }], durationMs: 0 };
      }
      try {
        // Awaited, so the write lock is held until the files are stored, as
        // indexAll and sync hold it: returned unawaited, the promise left the
        // `try` at once and the `finally` let the lock go as soon as indexing
        // started, so another process could write meanwhile (#2845).
        // Storing a file drops its row in the list of synthesis inputs, and nothing here adds it again.
        this.queries.markSynthesisInputsStale();
        return await this.orchestrator.indexFiles(filePaths);
      } finally {
        this.fileLock.release();
      }
    });
  }

  /**
   * Sync with current file state (incremental update)
   *
   * Uses a mutex to prevent concurrent indexing operations.
   */
  /** Indexed Python file paths — the before/after sets a sync diffs. */
  private pythonFilePaths(): Set<string> {
    return new Set(this.queries.getAllFilePaths().filter((f) => f.endsWith('.py')));
  }

  /** Record the Python package-root digest a later sync compares against. */
  private stampPythonRootFingerprint(fingerprint = this.resolver.getPythonRootFingerprint()): void {
    try {
      this.queries.setMetadata(PYTHON_ROOTS_METADATA_KEY, fingerprint);
    } catch { /* metadata is advisory */ }
  }

  /** Record the PHP web roots the index placed `$_SERVER['DOCUMENT_ROOT']` includes under (#3298), for a later sync to compare against. */
  private stampPhpWebRoots(snapshot = this.resolver.getPhpWebRootSnapshot()): void {
    try {
      this.queries.setMetadata(PHP_WEB_ROOTS_METADATA_KEY, snapshot);
    } catch { /* metadata is advisory */ }
  }

  /** Record the workspace-map digest a later sync compares against. */
  private stampWorkspaceFingerprint(fingerprint = this.resolver.getWorkspaceFingerprint()): void {
    try {
      this.queries.setMetadata(WORKSPACE_METADATA_KEY, fingerprint);
    } catch { /* metadata is advisory */ }
  }

  /**
   * Record where the last walk found the package manifests, with what git's
   * listings said then (see ManifestStamp), so a sync that sees the same can
   * read them without walking the tree. '' when there is nothing to trust.
   */
  private stampWorkspaceManifests(evidence: ManifestEvidence | null): void {
    try {
      const discovery = this.resolver.getWorkspaceDiscovery();
      const stamp = discovery ? manifestStamp(evidence, discovery) : null;
      const value = stamp ? JSON.stringify(stamp) : '';
      if (this.queries.getMetadata(WORKSPACE_MANIFESTS_METADATA_KEY) !== value) this.queries.setMetadata(WORKSPACE_MANIFESTS_METADATA_KEY, value);
    } catch { /* metadata is advisory */ }
  }

  /** Record the module-config files the index was resolved by, for a later sync to compare against (see sync). */
  private stampModuleConfigSnapshot(): void {
    try {
      const stored = this.queries.getMetadata(MODULE_CONFIG_METADATA_KEY);
      this.queries.setMetadata(MODULE_CONFIG_METADATA_KEY, JSON.stringify(this.resolver.getModuleConfigSnapshot(stored, true, true)));
    } catch { /* metadata is advisory */ }
  }

  /**
   * The same, only when the snapshot differs from the stored one: a config
   * changed, or resolution read one the index had not recorded. `checked` is
   * what the sync compared with the index's, and so has acted on: it is stamped
   * as it was then, so that an edit made since is a change to the next sync.
   */
  private stampModuleConfigSnapshotIfMoved(checked: ModuleConfigSnapshot): void {
    try {
      const stored = this.queries.getMetadata(MODULE_CONFIG_METADATA_KEY);
      const known = { ...resolution().parseModuleConfigSnapshot(stored), ...checked };
      const now = JSON.stringify({ ...this.resolver.getModuleConfigSnapshot(JSON.stringify(known)), ...checked });
      if (now !== stored) this.queries.setMetadata(MODULE_CONFIG_METADATA_KEY, now);
    } catch { /* metadata is advisory */ }
  }

  /** Record the frameworks a full index extracted every file with; none has come or gone since. */
  private stampIndexedFrameworks(): void {
    const names = this.orchestrator.getDetectedFrameworkNames();
    if (names === null) return;
    try {
      this.queries.setMetadata(FRAMEWORKS_AT_INDEX_KEY, JSON.stringify([...names].sort()));
      this.queries.setMetadata(FRAMEWORKS_SINCE_INDEX_KEY, '');
      this.queries.setMetadata(RESOLVER_FRAMEWORKS_AT_INDEX_KEY, JSON.stringify([...this.resolver.getDetectedFrameworks()].sort()));
    } catch { /* metadata is advisory */ }
  }

  /**
   * A sync detected frameworks again because what detection read had changed
   * (#2516): a framework arrived mid-session, like Express in a new
   * `package.json`, or one left. Files the sync extracted were read with the
   * new set already. The resolver detects again when its set differs, so
   * resolution and the passes after it use the new one too. Files indexed
   * before the change were extracted without it, so the change against the
   * last full index is recorded for `codegraph status`, which recommends a
   * re-index: re-extracting every file a framework can touch would mean
   * re-parsing most of the project inside a watcher's sync.
   */
  private followDetectedFrameworks(detected: string[]): void {
    const now = [...detected].sort();
    const resolverNow = [...this.resolver.getDetectedFrameworks()].sort();
    if (now.join('\0') !== resolverNow.join('\0')) this.resolver.initialize();
    try {
      const atIndex = parseNameList(this.queries.getMetadata(FRAMEWORKS_AT_INDEX_KEY));
      if (!atIndex) return; // indexed before this was recorded: nothing to compare with
      const added = now.filter((name) => !atIndex.includes(name));
      const removed = atIndex.filter((name) => !now.includes(name));
      const value = added.length > 0 || removed.length > 0 ? JSON.stringify({ added, removed }) : '';
      if ((this.queries.getMetadata(FRAMEWORKS_SINCE_INDEX_KEY) ?? '') !== value) {
        this.queries.setMetadata(FRAMEWORKS_SINCE_INDEX_KEY, value);
      }
    } catch { /* metadata is advisory */ }
  }

  /**
   * The frameworks that came or went since the last full index (#2516): files
   * indexed before the change were read without the frameworks added, and with
   * the ones removed, so a full re-index brings them in line. Null when nothing
   * changed; an index built before a half of this was recorded gives nothing
   * for that half.
   *
   * The first half is what a sync detected against the frameworks the index
   * extracted every file with.
   *
   * A sync that only finds a manifest changed (`express` or `@sveltejs/kit`
   * added to `package.json`, no source file edited) extracts nothing, so it
   * never detects again and records nothing: the files indexed before it still
   * lack the framework. The resolver's set as detected on open, against the
   * one the last full index had, covers that.
   */
  getFrameworkChangesSinceIndex(): { added: string[]; removed: string[] } | null {
    const names = (list: unknown): string[] => (Array.isArray(list) ? list.filter((n): n is string => typeof n === 'string') : []);
    const added = new Set<string>();
    const removed = new Set<string>();
    try {
      const value = this.queries.getMetadata(FRAMEWORKS_SINCE_INDEX_KEY);
      if (value) {
        const parsed = JSON.parse(value) as { added?: unknown; removed?: unknown };
        for (const name of names(parsed.added)) added.add(name);
        for (const name of names(parsed.removed)) removed.add(name);
      }
    } catch { /* metadata is advisory */ }
    try {
      const atIndex = parseNameList(this.queries.getMetadata(RESOLVER_FRAMEWORKS_AT_INDEX_KEY));
      if (atIndex) {
        const now = this.resolver.getDetectedFrameworks();
        for (const name of now) if (!atIndex.includes(name)) added.add(name);
        for (const name of atIndex) if (!now.includes(name)) removed.add(name);
      }
    } catch { /* metadata is advisory */ }
    return added.size > 0 || removed.size > 0 ? { added: [...added].sort(), removed: [...removed].sort() } : null;
  }

  async sync(options: IndexOptions = {}): Promise<SyncResult> {
    if (options.requireComplete && process.env.CODEGRAPH_SYNC_RESYNTHESIS === '0') {
      throw new Error('Complete reconciliation requires synthesized-edge refresh to be enabled.');
    }
    return this.indexMutex.withLock(async () => {
      try {
        this.acquireWriteLock();
      } catch (err) {
        throw new (sync().LockUnavailableError)(
          `Sync could not acquire the file lock; retry when the index is available. ${err instanceof Error ? err.message : String(err)}`
        );
      }
      const startedAt = Date.now();
      // A full rebuild in another process (`codegraph index` → recreate)
      // unlinks the database and creates a new file at the same path. A
      // long-lived instance — the MCP daemon's watcher — would otherwise keep
      // "syncing" into the dead inode, and nothing it wrote there is visible
      // to anyone (#1902). Follow the path before writing (one stat), and
      // widen a scoped sync to a full one: whatever the old handle absorbed
      // since the rebuild is gone, so the new file has to be reconciled whole.
      // If the reopen fails (the rebuild is mid-way), report lock contention
      // so the watcher keeps its pending files and retries.
      try {
        this.reopenReplacedDatabase();
      } catch (err) {
        this.fileLock.release();
        throw new (sync().LockUnavailableError)(
          `Sync could not open the rebuilt index yet; retry when the rebuild finishes. ${err instanceof Error ? err.message : String(err)}`
        );
      }
      if (this.pendingFullReconcile) {
        // The lock above keeps sync out of a live rebuild. If the rebuild
        // stopped before indexAll set index_state, give the fresh empty file
        // a bounded grace period before reconciling it.
        if (this.getIndexState() === null && this.isFreshlyRecreated()) {
          this.fileLock.release();
          throw new (sync().LockUnavailableError)('A rebuild of this index is in progress; retry when it finishes.');
        }
        // Cleared only once this run completes (below): a sync that throws
        // must leave the full catch-up for the next one.
        options = { ...options, paths: undefined };
      }
      // Defer WAL auto-checkpointing for the whole incremental run, exactly
      // as indexAll does for the bulk path (#1231): sync's store loop and its
      // resolution passes churn the same FTS + secondary-index hot pages, and
      // at the default 1000-page cadence the inline checkpoints re-write them
      // over and over — on HDD-class storage a 7-file sync took 2 minutes at
      // 0-2% CPU (#1248). The cost scales with the EXISTING database size,
      // not the change size, so small syncs on big indexes hurt most. The
      // valve bounds WAL growth off-thread; runMaintenance at the end does
      // the final fold-up before the interval is restored in the finally.
      // Same kill switch as indexAll: CODEGRAPH_NO_WAL_DEFER=1. Idle valve
      // cost is one timer, so watcher-frequency syncs stay cheap.
      const deferWal = process.env.CODEGRAPH_NO_WAL_DEFER !== '1' && this.db.getJournalMode() === 'wal';
      let walValve: WalCheckpointValve | null = null;
      let priorAutocheckpoint = 1000;
      if (deferWal) {
        priorAutocheckpoint = this.db.getWalAutocheckpoint();
        this.db.setWalAutocheckpoint(0);
        walValve = new WalCheckpointValve(
          this.db,
          resolveWalValveMb(process.env.CODEGRAPH_WAL_VALVE_MB, this.db.getDbFileSizeBytes()),
          undefined,
          options.verbose ? (m) => console.log(`[wal-valve] ${m}`) : undefined
        );
        walValve.start();
      }
      try {
        // Captured BEFORE the sync runs: the sync's own incremental writes
        // populate vocab rows for the files it touches, so an end-of-sync
        // emptiness check would see "non-empty" and skip the backfill forever,
        // leaving every unchanged file's names unsegmented.
        const vocabWasEmpty = (() => {
          try { return this.queries.isNameSegmentVocabEmpty(); } catch { return false; }
        })();

        // Writer-side backstop for deferred WAL checkpointing (#1539): sync
        // previously armed the valve but never called backpressure(), so the
        // hard/file caps were never enforced during daemon catch-up — only
        // timer-driven PASSIVE checkpoints ran, and a query-pool reader could
        // pin frames while the WAL grew without a bound.
        const backpressure = walValve ? () => walValve!.backpressure() : undefined;
        const fullReconcile = !options.paths || options.paths.length === 0;
        const gitState = this.orchestrator.beginGitIndexState(fullReconcile);

        const pythonFilesBefore = this.pythonFilePaths();
        const watchRoutes = this.resolver.hasNavigationRouters();
        let routesBefore: Node[] | null = null;
        // Files touching synthesized edges: per-file indexed probes while few
        // files are checked, one memoized bulk set past that — a one-file
        // watch sync should not pay even a narrowed scan of the synthesized
        // edge set.
        let touchedBySynthesis: Set<string> | null = null;
        let synthChecks = 0;
        const touchesSynthesis = (p: string) =>
          touchedBySynthesis === null && ++synthChecks <= 64
            ? this.queries.hasSynthesizedEdgesTouchingFile(p)
            : (touchedBySynthesis ??= this.queries.filesTouchingSynthesizedEdges()).has(p);
        const flowChange = this.resolver.trackParameterFlows();
        if (this.queries.getMetadata(SYNTH_SKIPS_VERSION_KEY) !== resolution().SYNTH_SKIPS_VERSION) this.queries.markSynthesisInputsStale();
        const inputs = new Map<string, boolean>();
        const result = await this.orchestrator.sync(options.onProgress, options.paths, backpressure, (filePath, content) => {
          flowChange.before(filePath);
          if (watchRoutes && routesBefore === null) routesBefore = this.queries.getNodesByKind('route');
          // A changed file only dirties synthesis when it carried synthesized
          // wiring (read BEFORE replacement cascades its edges), its last-seen
          // content fed a pass (the input row is still here pre-delete; edges
          // may already be gone, e.g. a channel dropped over the fan-out cap),
          // or its new content still feeds a pass — the unconditional mark cost
          // a full resynthesis on every save. Removed files get the same check.
          const feeds = content !== undefined && resolution().mayFeedSynthesis(filePath, content);
          inputs.set(filePath, feeds);
          if (process.env.CODEGRAPH_SYNC_RESYNTHESIS !== '0' &&
            (feeds || touchesSynthesis(filePath) || this.queries.wasSynthesisInput(filePath))) {
            this.markSynthesisDirty(filePath);
          }
        });
        // Storing a file dropped its input row. A route file stored again for
        // its framework's sake never came through the callback above.
        this.queries.addSynthesisInputs((result.changedFilePaths ?? []).filter((file) => {
          const known = inputs.get(file);
          if (known !== undefined) return known;
          const content = this.resolver.getResolutionContext().readFile(file);
          return content !== null && resolution().mayFeedSynthesis(file, content);
        }));

        // Frameworks detected again because what detection read changed: the
        // passes below use the new set (#2516).
        if (result.detectedFrameworks) this.followDetectedFrameworks(result.detectedFrameworks);

        // Fold the store phase's WAL BEFORE the post-store reads below
        // (resolution reads on the main thread) — same rationale as
        // indexAll's fold between store and resolution.
        if (walValve) await walValve.foldNow();

        // Cross-file finalization (e.g. NestJS RouterModule prefixes). Run on
        // every sync that touched files so edits to `app.module.ts` propagate
        // to controllers in unchanged files. The pass is idempotent and cheap
        // (regex over *.module.ts only).
        if (result.filesAdded > 0 || result.filesModified > 0 || result.filesRemoved > 0) {
          this.redetectFrameworks();
          this.resolver.runPostExtract();
        }

        // Finding the package manifests takes a walk of the tree. Git's
        // listings, which this sync's scan made anyway, tell whether a walk
        // could find any but those the last one found; when not, the resolver
        // reads them where they are, each one again, so an edit to one is still
        // seen. Told before anything resolves: opening the kernel reads them.
        const manifestEvidence = this.orchestrator.takeManifestEvidence();
        const knownManifests = fullReconcile && this.queries.getMetadata(WORKSPACE_METADATA_KEY) !== null
          ? trustedManifestList(this.projectRoot, parseManifestStamp(this.queries.getMetadata(WORKSPACE_MANIFESTS_METADATA_KEY)), manifestEvidence)
          : null;
        this.resolver.readManifestsAt(knownManifests);

        if (routesBefore) {
          const routes = resolution().changedRoutes(routesBefore, this.queries.getNodesByKind('route'));
          this.resolver.reopenNavigationsFor(routes, result.changedFilePaths ?? []);
          for (const route of routes) this.markSynthesisDirty(route.filePath);
        }

        // Resolve references if files were updated
        const filesChanged = result.filesAdded > 0 || result.filesModified > 0;
        // The last edge before the failed-ref retry below: the rebind's
        // per-name ceiling counts only edges up to it (see
        // resurrectStaleResolutionEdges).
        let edgesBeforeRetry: number | undefined;
        // And the last edge before this sync resolved anything: an importer's
        // edge up to it was bound before a module this sync adds was there.
        const edgesBeforeResolution = this.queries.getMaxEdgeId();
        if (filesChanged) {
          if (result.changedFilePaths) {
            // Scope resolution to changed files (git fast path — bounded set)
            const tRefLoad = Date.now();
            const unresolvedRefs = this.queries.getUnresolvedReferencesByFiles(result.changedFilePaths);
            if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[phase-timing] sync-ref-load: ${Date.now() - tRefLoad}ms (${unresolvedRefs.length} refs)`);

            options.onProgress?.({
              phase: 'resolving',
              current: 0,
              total: unresolvedRefs.length,
            });

            const tResolve = Date.now();
            await this.resolver.resolveAndPersistListYielding(unresolvedRefs, {
              onProgress: (current, total) => {
                options.onProgress?.({
                  phase: 'resolving',
                  current,
                  total,
                });
              },
              walValve,
            });
            if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[phase-timing] sync-resolve: ${Date.now() - tResolve}ms (${unresolvedRefs.length} refs)`);

            // Retry previously-failed refs the changed files may now satisfy
            // (#1240). Scoped resolution above only re-resolves refs FROM the
            // changed files — but when a changed file gains an export/symbol,
            // refs in UNCHANGED files that failed against the old graph can
            // now resolve, and nothing else ever revisits them (their rows
            // were parked as status='failed' by an earlier completed pass).
            // Look them up by the symbol names the changed files now carry
            // and module keys for renamed/default imports and for a direct
            // member reference through any binding (`LIST.includes(x)` after
            // `import { LIST } from './constants'`), then re-resolve that set.
            // On a sync where no failed ref matches, this is a few indexed
            // lookups. The keys are the names whose bindings actually changed
            // (the definition delta) plus the changed files' module keys: a
            // failed ref keyed by a name whose repo-wide node set is untouched
            // resolves exactly as before, so retrying it can only redo the
            // miss. On a settings-style file with hundreds of untouched names,
            // keying by every name the file carries made this hundreds of
            // pointless re-resolutions per sync.
            const tRetry = Date.now();
            edgesBeforeRetry = this.queries.getMaxEdgeId();
            const retryNames = result.definitionDelta ?? [];
            const retryKeys = retryNames.length > 0 || (result.addedFilePaths?.length ?? 0) > 0
              ? [...new Set([
                ...retryNames,
                ...result.changedFilePaths.flatMap(moduleReferenceKeys),
              ])]
              : [];
            const retryable = retryKeys.length > 0
              ? this.queries.getRetryableFailedReferences(retryKeys)
              : [];
            // A scoped package that a `tsconfig` path or a workspace package maps
            // to an added file (`@excalidraw/common` to `packages/common/src/
            // index.ts`) waits under its last segment, which that file's keys
            // never give: look its failed imports up by the specifier itself.
            // An import of the importer's own folder or one above it (`.`,
            // `..`, `../..`) waits under no key at all, so each is tried
            // where written.
            const addedFiles = new Set(result.addedFilePaths ?? []);
            const resolvesToAdded = (specifier: string, fromFile: string, language: Language): boolean => {
              const file = this.resolver.resolveModuleFile(specifier, fromFile, language);
              return file !== null && addedFiles.has(file);
            };
            const resolvedModules = addedFiles.size === 0 ? [] : this.queries.getFailedScopedImports()
              .filter((s) => resolvesToAdded(s.name, s.filePath, s.language))
              .map((s) => s.name);
            const folderImports = addedFiles.size === 0 ? [] : this.queries.getFailedFolderImports()
              .filter((ref) => ref.filePath !== undefined && ref.language !== undefined &&
                resolvesToAdded(ref.referenceName, ref.filePath, ref.language));
            const retryRows = new Set(retryable.map(ref => ref.rowId));
            // A key a popular import shares (`utils`, `react`, `assert`) is
            // past the ceiling, and is still looked through for the imports
            // that could name an added file.
            const importRetry = this.queries.getRetryableFailedImports(
              (result.addedFilePaths ?? []).flatMap(importPathKeys),
              this.queries.getNodeNamesByFiles(result.changedFilePaths, ['namespace', 'module']),
              undefined,
              resolvedModules,
              undefined,
              this.resolver.couldNameAnyOf([...addedFiles])
            );
            for (const ref of [...importRetry, ...folderImports]) {
              if (!retryRows.has(ref.rowId)) { retryable.push(ref); retryRows.add(ref.rowId); }
            }
            retryable.sort((a, b) => (a.rowId ?? 0) - (b.rowId ?? 0));
            if (retryable.length > 0) {
              options.onProgress?.({
                phase: 'resolving',
                current: 0,
                total: retryable.length,
              });
              await this.resolver.resolveAndPersistListYielding(retryable, { walValve });
              options.onProgress?.({
                phase: 'resolving',
                current: retryable.length,
                total: retryable.length,
              });
            }
            if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[phase-timing] sync-failed-ref-retry: ${Date.now() - tRetry}ms (${retryable.length} refs)`);

            // A module that appeared, such as a package `__init__.py` or an
            // `index.ts` re-exporting what it imports: what the files importing
            // it bound by name in its absence, or failed, goes back to pending
            // for the sweep below, which binds it through the module as a fresh
            // index does. (The removal half runs before removed files are deleted.)
            const importReader = createImportReader(this.projectRoot, this.queries);
            const added = (result.addedFilePaths ?? []).flatMap((filePath) => {
              const file = this.queries.getFileByPath(filePath);
              return file ? [{ path: filePath, language: file.language }] : [];
            });
            if (added.length > 0) {
              const tAdded = Date.now();
              const reopened = reopenReferencesThroughAddedFiles(
                this.queries, importReader, added, edgesBeforeResolution,
                (specifier, fromFile, language) => this.resolver.resolveModuleFile(specifier, fromFile, language),
                (file) => this.resolver.workspacePackageDirOf(file)
              );
              if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[phase-timing] sync-added-module-importers: ${Date.now() - tAdded}ms (${reopened} refs re-opened)`);
            }

            // A reference that reaches a module through a barrel waits for a
            // file below it: React Router's `import:@/pages#HomePage`, parked
            // under `module:pages`, for `pages/Home/index.tsx`, whose own keys
            // name its folder and stem; `import { MatxLoading } from
            // './components'` for the `MatxLoading.jsx` the barrel passes on
            // as `default as MatxLoading`, a name that file never declares.
            // Those that reach a file this sync adds, or one whose definitions
            // it changed, go back to pending for the sweep: the failed ones,
            // and the edges bound before this sync resolved anything, which a
            // name match may have taken elsewhere while the file lacked the
            // name. A body-only edit satisfies none.
            const tBarrels = Date.now();
            const delta = new Set(result.definitionDelta ?? []);
            const seeds = new Map<string, Language>(added.map((file) => [file.path, file.language]));
            const modified = (result.changedFilePaths ?? []).filter((filePath) => !seeds.has(filePath));
            if (delta.size > 0 && modified.length > 0) {
              for (const node of withoutObjectDataMembers(this.queries.getNodesByFiles(modified))) {
                if (delta.has(node.name)) seeds.set(node.filePath, node.language);
              }
            }
            const throughBarrels = reopenReferencesThroughBarrels(
              this.queries, importReader, [...seeds].map(([path, language]) => ({ path, language })), edgesBeforeResolution
            );
            if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[phase-timing] sync-barrel-modules: ${Date.now() - tBarrels}ms (${throughBarrels} refs re-opened)`);

            // A declaration file that declares a package itself (`declare
            // module 'mammoth' { … }`): the files importing the package bound
            // nothing through it while it was missing or lacked a name.
            const declared = reopenReferencesThroughDeclaredPackages(
              this.queries, importReader, this.projectRoot, result.changedFilePaths, edgesBeforeResolution
            );
            if (process.env.CODEGRAPH_SYNTH_TIMINGS && declared > 0) console.error(`[phase-timing] sync-declared-packages: ${declared} refs re-opened`);

            // An edited module whose default export moved to another
            // declaration, or went away, while the old one stayed declared:
            // `new Y()` after `import Y from './x'` kept the old one, the node
            // that replaced its target, and no name this sync's files carry
            // changed. Read off the edges into the edited modules; an edit
            // that leaves the default alone re-opens nothing.
            if (walValve) { walValve.stop(); await walValve.drain(); }
            try {
              const tDefaults = Date.now();
              const movedDefaults = this.resolver.changedDefaultExports(modified, result.changedFilePaths, edgesBeforeResolution);
              const throughDefaults = movedDefaults.length === 0 ? 0
                : reopenReferencesThroughChangedDefaults(this.queries, importReader, movedDefaults, edgesBeforeResolution);
              if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[phase-timing] sync-default-exports: ${Date.now() - tDefaults}ms (${movedDefaults.length} defaults moved, ${throughDefaults} refs re-opened)`);

              // An import a name match took while its module did not export the
              // name, once the binding resolves another way: `import {
              // EmptyState } from './layouts/shared'` kept a namesake after the
              // barrel's edit gave it the re-export, which declares nothing. And
              // a name match into the edited module itself, which the edit can
              // undo.
              const tNamed = Date.now();
              const editedModules = modified.flatMap((filePath) => {
                const file = this.queries.getFileByPath(filePath);
                return file ? [{ path: filePath, language: file.language }] : [];
              });
              // A body-only edit leaves the module's exported names untouched,
              // so no name match into it can change — and a non-exported node
              // delta (the benchmark's top-level probe marker) cannot affect
              // importers either. Run the scan only for files whose exported
              // names changed: adds, drops, renames, re-exports and default
              // moves all appear in exportDelta. Skipping otherwise is what
              // keeps a save in a widely imported barrel from parsing every
              // importer (38s and 20GB on n8n for one comment line).
              const exportsChanged = new Set(result.exportDelta ?? []);
              const modulesToScan = editedModules.filter((m) => exportsChanged.has(m.path));
              const nameMatched = modulesToScan.length === 0 ? 0 : this.resolver.holdKernel(() => reopenNameMatchedImports(
                this.queries, importReader, modulesToScan, edgesBeforeResolution,
                (specifier, fromFile, language) => this.resolver.resolveModuleFile(specifier, fromFile, language),
                (ref) => this.resolver.resolveNow(ref)
              ));
              if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[phase-timing] sync-name-matched-imports: ${Date.now() - tNamed}ms (${nameMatched} refs re-opened)`);

              // A module whose `export … from` points elsewhere now, or passes
              // a name on no longer: `export { foo } from './a'` made `'./b'`
              // keeps `import { foo } from './index'` on `a.ts` (#2978). The
              // barrel declares nothing of `foo`, so no delta names it, and the
              // walks above read files below a barrel, not the barrel's own
              // importers, and the name-matched pass only bindings a name match
              // took. What they bind through it goes back for the sweep, after
              // that pass has read the bindings it is about.
              const tRetargeted = Date.now();
              const retargeted = (result.reExportsChangedFilePaths ?? []).flatMap((filePath) => {
                const file = this.queries.getFileByPath(filePath);
                return file ? [{ path: filePath, language: file.language }] : [];
              });
              const throughRetargeted = retargeted.length === 0 ? 0
                : reopenReferencesThroughRetargetedModules(this.queries, importReader, retargeted);
              if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[phase-timing] sync-retargeted-modules: ${Date.now() - tRetargeted}ms (${throughRetargeted} refs re-opened)`);

              // A call through an object literal another module exports,
              // `api.bar()` with `export const api = { foo, bar }`, binds to the
              // member the literal names, or to the object when it names none.
              // An edit that adds, drops or rebinds a member declares no name
              // (`{ foo }` to `{ foo, bar }`), so nothing above re-opens the
              // caller's unchanged file (#3015): send back what its importers'
              // references through it no longer land on.
              const tMembers = Date.now();
              const throughMembers = editedModules.length === 0 || process.env.CODEGRAPH_NO_REBIND === '1' ? 0
                : this.resolver.holdKernel(() => reopenReferencesThroughObjectMembers(
                  this.queries, importReader, editedModules, (ref) => this.resolver.resolveNow(ref)));
              if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[phase-timing] sync-object-members: ${Date.now() - tMembers}ms (${throughMembers} refs re-opened)`);
            } finally {
              this.resolver.closeKernel();
              walValve?.start();
            }
          } else {
            // No git info — use batched resolution to avoid OOM
            const unresolvedCount = this.queries.getUnresolvedReferencesCount();

            options.onProgress?.({
              phase: 'resolving',
              current: 0,
              total: unresolvedCount,
            });

            await this.resolveReferencesBatched(
              (current, total) => {
                options.onProgress?.({
                  phase: 'resolving',
                  current,
                  total,
                });
              },
              (done, totalPasses) => {
                options.onProgress?.({
                  phase: 'linking',
                  current: done,
                  total: totalPasses,
                });
              },
              walValve
            );
          }
        }

        // Re-open resolution edges this sync may have invalidated ELSEWHERE in
        // the repo (CG-33). Everything above re-resolves references in the
        // changed files; this covers the opposite direction — references in
        // files the sync never touched whose answer depended on a definition
        // that just appeared or disappeared. Without it a synced index never
        // converges to a full rebuild: measured at 4.3% of distinct edges wrong
        // on codegraph's own index, in both directions, mostly `calls`. The
        // resurrected refs are pending rows, so the orphan sweep immediately
        // below is what resolves them — batched, yielding, multi-pass, exactly
        // as a full index resolves.
        //
        // `definitionDelta` is empty for a body-only edit, so the overwhelmingly
        // common sync pays one branch. CODEGRAPH_NO_REBIND=1 disables it, and
        // the failed-ref re-open that follows the rebind with it.
        if (result.definitionDelta && process.env.CODEGRAPH_NO_REBIND !== '1') {
          const tRebind = Date.now();
          const rebound = this.orchestrator.resurrectStaleResolutionEdges(
            result.definitionDelta,
            result.changedFilePaths ?? [],
            edgesBeforeRetry
          );
          // And the failed refs under those names: a call that failed only
          // because two definitions shared its name (`x.go()` with `go` in two
          // classes) resolves once one of them is gone. The retry above looks
          // failed refs up by the names the changed files carry now, which a
          // deleted file or a name renamed away no longer has, and a sync that
          // only deletes files skips it. The sweep below resolves what this
          // re-opens.
          const reopenedFailed = this.queries.reopenFailedReferences(
            this.queries.getRetryableFailedReferences(result.definitionDelta).flatMap((ref) => (ref.rowId === undefined ? [] : [ref.rowId]))
          );
          if (process.env.CODEGRAPH_SYNTH_TIMINGS) {
            console.error(
              `[phase-timing] sync-rebind: ${Date.now() - tRebind}ms (${result.definitionDelta.length} changed names, ${rebound} edges and ${reopenedFailed} failed refs re-opened)`
            );
          }
        }

        // Config module refs name files, not symbols, so symbol-name retries cannot
        // recover them when a missing/default-less page later gains its export.
        if (filesChanged) {
          const configFiles = new Set(
            this.queries
              .getNodesByKind('route')
              .filter((n) => n.id.startsWith('route:react-router:') && /(?:^|\/)app\/routes\.[jt]s$/.test(n.filePath))
              .map((n) => n.filePath),
          );
          for (const file of configFiles) {
            const source = await readFile(path.join(this.projectRoot, file), 'utf8').catch((error) => {
              if (error.code === 'ENOENT') return null;
              throw error;
            });
            if (source === null) continue;
            const refs = extractReactRouterConfig(file, source).references;
            for (const ref of refs) this.queries.deleteEdgesBySource(ref.fromNodeId);
            await this.resolver.resolveAndPersistListYielding(refs, { walValve });
          }
        }

        // The same for a route whose answer is read from a module: one that
        // renders `const Docs = lazy(() => import('./pages/Docs'))` binds to
        // the component the module exports, so it moves when the module is
        // added or edited, though no name it carries changes.
        if (filesChanged && result.changedFilePaths) {
          const tModules = Date.now();
          const reopened = this.resolver.reopenRouteModuleReaders(result.changedFilePaths);
          if (process.env.CODEGRAPH_SYNTH_TIMINGS) {
            console.error(`[phase-timing] sync-route-modules: ${Date.now() - tModules}ms (${reopened} refs re-opened)`);
          }
          }

        // Python module answers this sync may have moved in files it never
        // touched. If the root set changed (a top-level package appeared, a
        // build config was edited) any import anywhere may bind differently:
        // re-open them all. Otherwise only modules or packages appeared or
        // vanished below the roots, and only the edges into those module
        // names, out of a changed package, and the failures naming them can
        // move. The orphan sweep below re-resolves whatever is re-opened
        // exactly as a full index would. An index stamped by an older engine
        // has no fingerprint — record one rather than re-resolving on upgrade.
        {
          if (walValve) { walValve.stop(); await walValve.drain(); }
          try {
            const before = this.queries.getMetadata(PYTHON_ROOTS_METADATA_KEY);
            const now = this.resolver.getPythonRootFingerprint();
            if (before !== null && before !== now) {
              this.resolver.clearCaches();
              this.orchestrator.resurrectResolutionEdgesForLanguage('python');
              // Any Python edge may move, so any synthesis built on one may too.
              this.queries.setSynthesisPending(true);
            } else if (before !== null) {
              const after = this.pythonFilePaths();
              const moved = [...after].filter((f) => !pythonFilesBefore.has(f));
              for (const f of pythonFilesBefore) if (!after.has(f)) moved.push(f);
              const reopened = new Set<string>();
              if (moved.length > 0) {
                this.resolver.clearCaches();
                for (const f of this.orchestrator.resurrectResolutionEdgesTouching('python', this.resolver.getPythonReopenScope(moved))) reopened.add(f);
              }
              // An edited `__init__.py` can add, drop or repoint what its
              // package binds, which moves what its importers' names resolve to.
              const editedInits = (result.changedFilePaths ?? []).filter(
                (f) => pythonFilesBefore.has(f) && after.has(f) && /(?:^|[\\/])__init__\.py$/.test(f)
              );
              if (editedInits.length > 0) {
                this.resolver.clearCaches();
                for (const f of this.orchestrator.resurrectPythonPackageImporters(this.resolver.getPythonPackageImporters(editedInits))) reopened.add(f);
              }
              // An edit can give a module above a script the names its importers
              // take from it, or take them away.
              const scriptModules = this.resolver.getPythonScriptModuleScope(
                (result.changedFilePaths ?? []).filter((f) => pythonFilesBefore.has(f) && after.has(f))
              );
              if (scriptModules.targetFiles.length > 0) {
                this.resolver.clearCaches();
                for (const f of this.orchestrator.resurrectResolutionEdgesTouching('python', scriptModules)) reopened.add(f);
              }
              // Resolve the narrow set now, the way the changed files' own
              // references were resolved above, rather than leaving a handful of
              // refs to the orphan sweep and its whole-graph synthesis pass.
              if (reopened.size > 0) {
                this.resolver.resolveAndPersist(this.queries.getUnresolvedReferencesByFiles([...reopened]));
                // Reopened files can change synthesis inputs outside this sync's
                // extraction set. Retain them in the fork's refresh queue.
                for (const file of reopened) this.markSynthesisDirty(file);
              }
            }
            if (before !== now) this.stampPythonRootFingerprint(now);
          } finally {
            this.resolver.closeKernel();
            walValve?.start();
          }
        }

        // PHP's web root, which an include of `$_SERVER['DOCUMENT_ROOT'] .
        // '/x.php'` goes under when codegraph.json names none, is read from
        // every such include in the project and the files their paths name
        // (#3298). Files that come or go, or an include edited, can move it
        // for a folder whose files this sync never touched: then re-open PHP's
        // references for the sweep below, as a moved Python root set re-opens
        // Python's. A folder that only appears or goes holds files this sync
        // resolves anyway, and a `webRoot`'s own edits are the module-config
        // snapshot's. An index stamped by an older engine has no snapshot:
        // record one rather than re-resolving on upgrade.
        {
          const before = this.queries.getMetadata(PHP_WEB_ROOTS_METADATA_KEY);
          const now = this.resolver.getPhpWebRootSnapshot();
          if (before !== null && phpWebRootsMoved(before, now)) {
            if (walValve) { walValve.stop(); await walValve.drain(); }
            try {
              this.resolver.clearCaches();
              // The kernel resolver takes the web roots at construction.
              this.resolver.closeKernel();
              this.orchestrator.resurrectResolutionEdgesForLanguage('php');
              this.queries.setSynthesisPending(true);
            } finally {
              walValve?.start();
            }
          }
          if (before !== now) this.stampPhpWebRoots(now);
        }

        // tsconfig / jsconfig `paths` and `baseUrl`, and go.mod's module path
        // (#2977). The resolver reads them once and keeps the maps for its
        // lifetime, and the watcher follows source files only, so an edit to
        // one kept resolving imports by the old mapping: in this process, and
        // in later ones too, since a sync re-resolves only the changed files.
        // The index carries a digest of every config file resolution read
        // (`extends` chains included) plus the root's candidates; when one
        // differs, the maps are dropped and every import the file governs is
        // re-opened for the sweep below, as a moved workspace map re-opens
        // the ES-module imports. A handful of small files, read on every sync.
        // An index stamped by an older engine has no snapshot: record one.
        let checkedConfigs: ModuleConfigSnapshot = {};
        {
          const tConfig = Date.now();
          if (walValve) { walValve.stop(); await walValve.drain(); }
          try {
            const stored = this.queries.getMetadata(MODULE_CONFIG_METADATA_KEY);
            const snapshot = this.resolver.getModuleConfigSnapshot(stored, result.filesAdded > 0 || result.filesRemoved > 0, fullReconcile);
            checkedConfigs = snapshot;
            const changed = stored === null ? [] : resolution().changedModuleConfigs(resolution().parseModuleConfigSnapshot(stored), snapshot);
            if (changed.length > 0) {
              this.resolver.resetModuleConfig();
              let reopened = 0;
              const languages = resolution().moduleConfigLanguages(changed);
              for (const language of languages) reopened += this.orchestrator.resurrectResolutionEdgesForLanguage(language);
              this.queries.setSynthesisPending(true);
              if (process.env.CODEGRAPH_SYNTH_TIMINGS) {
                console.error(`[phase-timing] sync-module-config: ${Date.now() - tConfig}ms (${changed.join(', ')} changed, ${reopened} refs re-opened)`);
              }
              // Every script is resolved again below, by every folder's manifest as it is now.
              if (!fullReconcile && languages.has('typescript')) checkedConfigs = this.resolver.getModuleConfigSnapshot(JSON.stringify(snapshot), false, true);
            } else if (!fullReconcile) {
              // The manifests the synced scripts met, read here and not when the
              // sync ends: one edited in between is a change to the next sync.
              const scripts = (result.changedFilePaths ?? []).filter(resolution().isModuleScript);
              if (scripts.length > 0) checkedConfigs = this.resolver.withPartlyFollowedManifests(snapshot, scripts);
            }
          } finally {
            this.resolver.closeKernel();
            walValve?.start();
          }
        }

        // Workspace packages and path dependencies (#2456, #2502). A
        // package.json edit — a member's name, its `main` or `exports`, a
        // `file:` dependency — moves what an import of the package resolves to
        // in files it never touched, and no indexed file changes with it. A
        // full reconcile (`codegraph sync`, a git hook, the watcher's catch-up)
        // reads the manifests again; when what they declare moved, every
        // JavaScript-family reference is re-opened, as a moved Python root set
        // re-opens Python's above, and the orphan sweep below resolves them by
        // the new map exactly as a fresh index would. Package.json edits that
        // leave the map alone (a version bump, a new registry dependency) cost
        // one read. The watcher's scoped syncs follow source files only and
        // skip the read: a monorepo's manifests take a walk of the tree to
        // find. An index stamped by an older engine has no digest: record one.
        if (fullReconcile) {
          const tWorkspace = Date.now();
          if (walValve) { walValve.stop(); await walValve.drain(); }
          try {
            const before = this.queries.getMetadata(WORKSPACE_METADATA_KEY);
            const now = this.resolver.refreshWorkspacePackages();
            this.resolver.readManifestsAt(null);
            if (!knownManifests) this.stampWorkspaceManifests(manifestEvidence);
            if (process.env.CODEGRAPH_SYNTH_TIMINGS) {
              console.error(`[phase-timing] sync-workspace-manifests: ${Date.now() - tWorkspace}ms (${knownManifests ? `${knownManifests.length} read where the last walk found them` : 'walked'})`);
            }
            if (before !== null && before !== now) {
              let reopened = 0;
              for (const language of ESM_IMPORT_LANGUAGES) reopened += this.orchestrator.resurrectResolutionEdgesForLanguage(language);
              this.queries.setSynthesisPending(true);
              if (process.env.CODEGRAPH_SYNTH_TIMINGS) {
                console.error(`[phase-timing] sync-workspace-packages: ${Date.now() - tWorkspace}ms (${reopened} refs re-opened)`);
              }
            }
            if (before !== now) this.stampWorkspaceFingerprint(now);
          } finally {
            this.resolver.closeKernel();
            walValve?.start();
          }
        }

        // Orphan sweep (#1187). A resolution pass that dies mid-run — the #850
        // daemon liveness watchdog's SIGKILL (#1122), Ctrl-C, a crash — leaves
        // the refs it never reached in unresolved_refs, and the git-scoped fast
        // path above never revisits them (it reads only the changed files'
        // rows). Those files' call edges were then missing PERMANENTLY, with
        // nothing to see except a too-small blast radius, until a full
        // re-index. A completed pass takes every row it processed out of the
        // PENDING set (resolved rows are deleted, unresolvable ones parked as
        // status='failed' for the #1240 retry above), so any pending row now
        // is such an orphan — or a row from an older engine's scoped pass.
        // Grind them down with the batched resolver; this also makes a bare
        // `codegraph sync` the recovery command for a wedged index. On a
        // healthy index this is one COUNT query.
        // The scoped path above resolves only the changed files and, unlike the
        // batched path, never runs synthesis: without a refresh every
        // synthesized edge a changed file wired up (callbacks, React renders,
        // cross-tier HTTP, external endpoints) stayed missing until a full
        // index. A pure-removal sync resolves nothing either, and a removed
        // file may have held the registration behind an edge between two
        // other files.
        const scopedChange = filesChanged && result.changedFilePaths;
        const pureRemoval = !filesChanged && result.filesRemoved > 0;
        const resynthesis = (scopedChange || pureRemoval) && process.env.CODEGRAPH_SYNC_RESYNTHESIS !== '0';
        if (resynthesis) {
          // A removed file's endpoint nodes are gone by now, but registrations
          // it held still name it in edge metadata until reconcile — that is
          // #138/#197's case exactly, and hasSynthesizedEdgesTouchingFile's
          // registeredAt leg still answers it.
          for (const p of result.removedFilePaths ?? []) {
            if (touchesSynthesis(p)) this.markSynthesisDirty(p);
          }
          // A component a tag in an unchanged file may render: `<Team />` links
          // to the `Team` this sync adds. A component with no markup of its own
          // (`return null`, a wrapper) matches none of the input patterns; the
          // definition delta gates it instead. Removing one needs no check: a
          // component a tag rendered had synthesized edges into its file. A
          // function a const in an unchanged file names is the same: `const late
          // = fns.join` links to the `join` this sync adds.
          if (result.definitionDelta && result.changedFilePaths) {
            const delta = new Set(result.definitionDelta);
            const defined = withoutObjectDataMembers(this.queries.getNodesByFiles(result.changedFilePaths)).filter((n) => delta.has(n.name));
            if (defined.some((n) => resolution().isJsxChildCandidate(n)) || resolution().aliasMayName(this.queries, defined)) {
              for (const p of result.changedFilePaths) this.markSynthesisDirty(p);
            }
          }
        }

        // Refs the scoped path deferred to the passes below are still pending
        // but not orphans; counting them ran the whole batched resolver and a
        // full synthesis on every sync of a file with a deferred ref.
        result.pendingRefsProcessed = 0;
        result.pendingRefsResolved = 0;
        result.pendingRefsUnresolved = 0;
        const orphanCount = this.resolver.countOrphanedReferences();
        if (orphanCount > 0) {
          // The sweep ends in a full synthesis pass. Dropping the stale edges
          // first makes that pass the refresh, instead of synthesizing twice.
          const synthesisRuns = this.resolver.synthesisRuns;
          options.onProgress?.({
            phase: 'resolving',
            current: 0,
            total: orphanCount,
          });

          const recovery = await this.resolveReferencesBatched(
            (current, total) => {
              options.onProgress?.({
                phase: 'resolving',
                current,
                total,
              });
            },
            (done, totalPasses) => {
              options.onProgress?.({
                phase: 'linking',
                current: done,
                total: totalPasses,
              });
            },
            walValve
          );
          result.pendingRefsProcessed = recovery.stats.total;
          result.pendingRefsResolved = recovery.stats.resolved;
          result.pendingRefsUnresolved = recovery.stats.unresolved;
          if (this.resolver.synthesisRuns > synthesisRuns) {
            this.queries.reconcileSynthesizedEdges(this.resolver.lastSynthesizedEdges);
            this.queries.setSynthesisPending(false);
            this.resolver.lastSynthesizedEdges = [];
            this.synthesisDirty.clear();
          } else if (this.synthesisDirty.size > 0) {
            // Refresh attempted and failed: drop the stale synthesized edges,
            // the same end-state deleting them up front produced — readers
            // see missing edges, never wrong ones, until the retry lands.
            this.queries.deleteAllSynthesizedEdges();
          }
        }

        // Types read from OTHER files — a Python factory's return, a base
        // class's `__init__`, what a TS/JS function returns or gives its
        // callback — change with a body-only edit the definition delta above
        // cannot see. Re-open the edges whose answer was read from a touched
        // file, and retry the failed Python attribute calls in files that
        // import one; both resolve right here. After the orphan sweep, so the
        // import edges this sync created (a caller whose `from f import make`
        // only now resolves) are there to find the importers by.
        if (process.env.CODEGRAPH_NO_REBIND !== '1') {
          const touched = [...(result.changedFilePaths ?? []), ...(result.removedFilePaths ?? [])];
          const touchedPy = touched.filter((p) => /\.pyi?$/.test(p));
          if (touched.length > 0) {
            const tTypes = Date.now();
            const reopenedFiles = this.orchestrator.resurrectTypeDependentEdges(touched, result.changedFilePaths ?? []);
            // CODEGRAPH_PY_ATTR_RETRY_CEILING overrides the candidate ceiling (tests).
            const ceiling = Number(process.env.CODEGRAPH_PY_ATTR_RETRY_CEILING ?? '') || 2000;
            if (walValve) { walValve.stop(); await walValve.drain(); }
            try {
              const failed = touchedPy.length > 0 ? this.resolver.pythonAttrRetryCandidates(touchedPy, ceiling) : [];
              const retry = [...this.queries.getUnresolvedReferencesByFiles(reopenedFiles), ...(failed ?? [])];
              if (retry.length > 0) await this.resolver.resolveAndPersistListYielding(retry, { walValve });
              if (process.env.CODEGRAPH_SYNTH_TIMINGS) {
                console.error(
                  `[phase-timing] sync-type-rebind: ${Date.now() - tTypes}ms (${retry.length} refs${failed ? '' : ', failed-ref fan-in over ceiling'})`
                );
              }
            } finally {
              this.resolver.closeKernel();
              walValve?.start();
            }
          }
        }

        if (filesChanged || orphanCount > 0) {
          // The deferred passes can lazily re-open a kernel conn — rusqlite's
          // wal-index locks can't see node:sqlite's, so quiesce the
          // off-thread checkpointer first. Idempotent with the finally's.
          if (walValve) { walValve.stop(); await walValve.drain(); }
          // Second pass: chained calls whose method lives on a supertype the
          // receiver conforms to (protocol-extension / inherited). Needs the
          // implements/extends edges built above (#750).
          await this.resolver.resolveChainedCallsViaConformance();
          // Same lifecycle for `this.<member>` callback registrations whose
          // member is inherited from a supertype (#808).
          await this.resolver.resolveDeferredThisMemberRefs();
        }
        // A refresh that failed or was killed left the graph without its
        // synthesized edges; retry it on any sync, a no-op one included.
        const retrySynthesis = process.env.CODEGRAPH_SYNC_RESYNTHESIS !== '0' && this.queries.isSynthesisPending();
        if ((resynthesis && this.synthesisDirty.size > 0) || retrySynthesis ||
            (options.requireComplete && this.synthesisDirty.size > 0)) {
          if (options.deferSynthesis && !options.requireComplete) {
            this.scheduleSynthesisRefresh();
          } else {
            // The synthesis passes read the whole graph, whatever this sync
            // changed, so on a large repo almost every edit paid for a
            // whole-repo synthesis (#2911). With CODEGRAPH_SYNTH_MIN_INTERVAL_MS
            // set, a synthesis within that long of the last one is put off,
            // not dropped: `synthesis_pending` stays set, so a later sync runs
            // it, and a timer runs it when the interval is up even if no edit
            // follows. A full index is never held.
            const hold = this.synthesisHoldMs();
            if (hold > 0) {
              this.queries.setSynthesisPending(true);
              this.armDeferredSynthesis(hold);
            } else {
              await this.refreshSynthesis(options.onProgress, options.requireComplete);
            }
          }
        }
        if (options.requireComplete && this.queries.isSynthesisPending()) {
          throw new Error('Reconciliation did not complete synthesized-edge refresh.');
        }
        if (filesChanged || result.filesRemoved > 0) {
          await this.refreshNearDuplicates(result.changedFilePaths, result.filesRemoved > 0);
        }

        // A call in one file types a parameter in another, so an edit of the
        // caller can move the callee's edges. Last, as in a full index.
        if (filesChanged || result.filesRemoved > 0 || orphanCount > 0) {
          await this.resolver.resolveParameterFlows(flowChange);
        }

        // Refresh planner stats + checkpoint the WAL after bulk writes.
        // Off-thread — see indexAll's call site.
        if (filesChanged || result.filesRemoved > 0 || orphanCount > 0) {
          await this.db.runMaintenance();
        }

        // Heal the segment vocabulary on indexes built before the table
        // existed (upgrade path): incremental writes above only cover changed
        // files, so a vocab that was empty when this sync STARTED means the
        // bulk was never segmented — backfill it (INSERT OR IGNORE, so the
        // rows the sync just wrote are fine). Batched + yielding — sync can
        // run on the daemon's liveness-watchdog thread (#850/#1091).
        try {
          if (vocabWasEmpty && this.queries.getNodeAndEdgeCount().nodes > 0) {
            await this.rebuildNameSegmentVocab();
          }
        } catch { /* vocab is advisory — never fail a sync over it */ }

        // A killed full index leaves this marker at `indexing`. Sync repairs
        // missing files, pending refs, and (on open) dropped indexes, so a
        // successful recovery must also close the metadata state (#1556).
        if (fullReconcile && this.getIndexState() === 'indexing') {
          try { this.queries.setMetadata('index_state', 'complete'); } catch { /* advisory */ }
        }

        this.orchestrator.finishGitIndexState(gitState, fullReconcile, result.failedFilePaths);

        if (options.requireComplete && result.failedFilePaths?.length) {
          throw new Error(`Reconciliation failed to index ${result.failedFilePaths.length} file(s).`);
        }

        if (fullReconcile && result.filesChecked > 0) this.pendingFullReconcile = false;
        // The config files this sync's resolution read join the snapshot, and
        // a changed one is recorded as it is now (#2977).
        this.stampModuleConfigSnapshotIfMoved(checkedConfigs);
        result.durationMs = Date.now() - startedAt;
        return result;
      } finally {
        // Mirror indexAll's teardown: stop the valve, then restore the
        // auto-checkpoint interval (runMaintenance above already folded the
        // WAL on the success path; on the error path SQLite replays it on
        // the next open).
        if (walValve) { walValve.stop(); await walValve.drain(); }
        // Same kernel-conn teardown as indexAll's finally — never let a live
        // rusqlite conn's GC-timed close outlive the valve's quiesce window.
        this.resolver.closeKernel();
        if (deferWal) {
          try { this.db.setWalAutocheckpoint(priorAutocheckpoint); } catch { /* connection may be closing */ }
        }
        this.fileLock.release();
      }
    });
  }

  /**
   * Check if an indexing operation is currently in progress
   */
  isIndexing(): boolean {
    return this.indexMutex.isLocked();
  }

  // ===========================================================================
  // File Watching
  // ===========================================================================

  /**
   * Whether an OS watcher event points at a file whose index metadata is still
   * current. Used on Windows to discard NTFS last-access notifications, which
   * libuv reports through fs.watch as ordinary change events (#1451).
   */
  private isIndexedFileStateCurrent(filePath: string): boolean {
    const tracked = this.queries.getFileByPath(filePath);
    if (!tracked) return false;

    try {
      const stat = fs.statSync(path.join(this.projectRoot, filePath));
      return (
        stat.size === tracked.size &&
        Math.floor(stat.mtimeMs) === Math.floor(tracked.modifiedAt)
      );
    } catch {
      // Missing/inaccessible files must still reach sync so removals and
      // transient filesystem failures are reconciled rather than hidden.
      return false;
    }
  }

  /**
   * Start watching for file changes and auto-syncing.
   *
   * Uses native OS file events (FSEvents on macOS, inotify on Linux 19+,
   * ReadDirectoryChangesW on Windows) with debouncing to avoid thrashing.
   *
   * @param options - Watch options (debounce delay, callbacks)
   * @returns true if watching started successfully
   */
  watch(options: WatchOptions = {}): boolean {
    if (this.watcher?.isActive()) return true;

    this.watcher = new (sync().FileWatcher)(
      this.projectRoot,
      async (paths?: string[]) => {
        // A held lock throws LockUnavailableError, so the watcher keeps
        // pendingFiles and reschedules instead of clearing them (#449).
        const result = await this.sync({ paths, deferSynthesis: true });
        const filesChanged = result.filesAdded + result.filesModified + result.filesRemoved;
        return { filesChanged, durationMs: result.durationMs };
      },
      options,
      process.platform === 'win32'
        ? (filePath) => this.isIndexedFileStateCurrent(filePath)
        : undefined
    );

    const started = this.watcher.start();
    // A watching graph detects frameworks again as files change: keep what
    // detection reads, so that reads only what changed (#2516). An extraction
    // layer built later asks the watcher itself.
    this.lazyOrchestrator?.setKeepDetectionContents(started);
    return started;
  }

  /**
   * Stop watching for file changes.
   */
  unwatch(): void {
    if (this.watcher) {
      this.watcher.stop();
      this.watcher = null;
    }
    this.lazyOrchestrator?.setKeepDetectionContents(false);
  }

  /**
   * Check if the file watcher is active.
   */
  isWatching(): boolean {
    return this.watcher?.isActive() ?? false;
  }

  /**
   * True once live watching has permanently degraded (OS watch-resource
   * exhaustion, or a write lock held past the retry budget) and auto-sync is
   * disabled until the next {@link watch} call. Distinct from `!isWatching()`:
   * a stopped/never-started watcher is inactive but NOT degraded. MCP tools use
   * this to surface a whole-index "results may be stale" notice, since
   * `getPendingFiles()` goes empty once watching stops (#876).
   */
  isWatcherDegraded(): boolean {
    return this.watcher?.isDegraded() ?? false;
  }

  /** True while the watcher is retrying a sync that lost the write lock. */
  isWatcherRecovering(): boolean {
    return this.watcher?.isRecoveringFromLock() ?? false;
  }

  /** Re-arm a watcher that degraded on lock contention; false if there is none to re-arm. */
  rearmWatcherAfterLockContention(): boolean {
    return this.watcher?.rearmAfterLockContention() ?? false;
  }

  /** The reason live watching degraded, or null if it is healthy (#876). */
  getWatcherDegradedReason(): string | null {
    return this.watcher?.getDegradedReason() ?? null;
  }

  /**
   * Files seen by the file watcher since the last successful sync —
   * the per-file "stale" signal MCP tools attach to responses so an agent
   * can fall back to {@link Read} for just the affected file without
   * waiting for a debounced sync to complete (issue #403).
   *
   * Returns an empty list when the watcher isn't active, or no events have
   * arrived. Each entry includes `firstSeenMs` and `lastSeenMs` (wall-clock
   * `Date.now()` values) so callers can render "edited Nms ago", plus an
   * `indexing` flag indicating whether the in-flight sync (if any) will
   * absorb that file.
   */
  getPendingFiles(): PendingFile[] {
    return this.watcher?.getPendingFiles() ?? [];
  }

  /**
   * Resolves once the file watcher has installed its watch set. Useful for
   * tests that need a deterministic boundary before asserting on
   * `getPendingFiles()`. Resolves immediately when no watcher is active.
   */
  waitUntilWatcherReady(timeoutMs?: number): Promise<void> {
    return this.watcher ? this.watcher.waitUntilReady(timeoutMs) : Promise.resolve();
  }

  /**
   * Get files that have changed since last index
   */
  getChangedFiles(): { added: string[]; modified: string[]; removed: string[] } {
    return this.orchestrator.getChangedFiles();
  }

  /**
   * Most recent index timestamp (ms since epoch) across all tracked files, or
   * null when nothing is indexed yet. Lets library consumers check index
   * freshness without shelling out to `codegraph status --json`. (#329)
   */
  getLastIndexedAt(): number | null {
    return this.queries.getLastIndexedAt();
  }

  /**
   * How far the last sync got and how many files it left behind — the cheapest
   * marker of "has this index moved". One query; safe to call on every
   * filesystem event a live viewer sees.
   */
  getIndexRevision(): { lastIndexedAt: number | null; fileCount: number } {
    return this.queries.getIndexRevision();
  }

  /**
   * Files re-indexed strictly after `since`, newest first — what a sync just
   * picked up. `total` is the real count, `paths` is capped at `limit`.
   */
  getFilesIndexedSince(since: number, limit: number): { paths: string[]; total: number } {
    return this.queries.getFilesIndexedSince(since, limit);
  }

  /**
   * Forget everything held in memory about rows another process may have
   * changed.
   *
   * The query layer keeps an LRU of nodes by id, invalidated by writes made
   * through THIS instance — which is exactly right for a process that owns the
   * index, and wrong for one that is only reading a database somebody else is
   * writing. A long-lived reader (the `codegraph ui` server, a daemon holding a
   * graph open across an agent's edits) will otherwise answer `getNode(id)`
   * with a row a sync deleted minutes ago, while every SQL-backed query beside
   * it reports the truth — a disagreement that reads as a bug in whichever
   * screen shows both.
   *
   * Cheap (clearing a bounded Map) and safe to call whenever the database file
   * looks like it moved.
   */
  dropReadCaches(): void {
    this.queries.clearCache();
  }

  /**
   * Completeness of the last full index run. `'complete'` is the only good
   * state. `'indexing'` after the fact means a run was killed mid-index (OOM,
   * SIGKILL, liveness watchdog) and the on-disk index is truncated;
   * `'partial'` means the run finished but silently dropped files
   * (discovered > indexed+skipped+errored); `'failed'` means it reported
   * failure. `null` = index predates this marker. Surfaced by
   * `codegraph status`.
   */
  getIndexState(): 'indexing' | 'complete' | 'partial' | 'failed' | null {
    const raw = this.queries.getMetadata('index_state');
    return raw === 'indexing' || raw === 'complete' || raw === 'partial' || raw === 'failed'
      ? raw
      : null;
  }

  /**
   * Which engine built the current index: the package version + extraction
   * version stamped at the last full `indexAll`. Either field is null for an
   * index built before stamping existed (treated as stale). See
   * `extraction-version.ts` and `isIndexStale()`.
   */
  getIndexBuildInfo(): { version: string | null; extractionVersion: number | null } {
    const version = this.queries.getMetadata('indexed_with_version');
    const ev = this.queries.getMetadata('indexed_with_extraction_version');
    const parsed = ev != null ? parseInt(ev, 10) : NaN;
    return { version, extractionVersion: Number.isFinite(parsed) ? parsed : null };
  }

  /**
   * True when the on-disk index was built by an engine whose extraction is
   * older than the one now running — i.e. a re-index would add data a migration
   * can't backfill. False when there's no index yet (nothing to refresh) or the
   * stamp is current. This is the signal behind `codegraph status`'s re-index
   * hint and `codegraph upgrade`'s reminder.
   */
  isIndexStale(): boolean {
    if (this.queries.getLastIndexedAt() == null) return false;
    const { extractionVersion } = this.getIndexBuildInfo();
    return extractionVersion == null || extractionVersion < EXTRACTION_VERSION;
  }

  /**
   * Extract nodes and edges from source code (without storing)
   */
  extractFromSource(filePath: string, source: string): ExtractionResult {
    return extraction().extractFromSource(filePath, source, extraction().detectLanguage(filePath, source, undefined, this.projectRoot));
  }

  // ===========================================================================
  // Reference Resolution
  // ===========================================================================

  /**
   * Resolve unresolved references and create edges
   *
   * This method takes unresolved references from extraction and attempts
   * to resolve them using multiple strategies:
   * - Framework-specific patterns (React, Express, Laravel)
   * - Import-based resolution
   * - Name-based symbol matching
   */
  resolveReferences(onProgress?: (current: number, total: number) => void): ResolutionResult {
    // Get all unresolved references from the database
    const unresolvedRefs = this.queries.getUnresolvedReferences();
    return this.resolver.resolveAndPersist(unresolvedRefs, onProgress);
  }

  /**
   * Resolve references in batches to keep memory bounded on large codebases.
   * Processes chunks of unresolved refs, persisting results after each batch.
   */
  /**
   * Recompute synthesized edges after files changed: drop every synthesized
   * edge, then re-run synthesis over the whole graph, so the result is exactly
   * what a fresh index would hold. A pass's edges can depend on files other
   * than the ones they name (a function-pointer edge records its dispatch
   * site, not the registration that moved), and the Go passes read the
   * contains/implements edges they synthesized earlier in the run, so stale
   * edges must be gone first. Until the refresh finishes, readers see fewer
   * synthesized edges, never wrong ones. Caller holds the index mutex and
   * file lock.
   */
  private async refreshSynthesis(
    onProgress?: IndexOptions['onProgress'],
    requireComplete = false,
    backpressure?: () => Promise<void> | null
  ): Promise<void> {
    if (this.synthesisDirty.size === 0 && !this.queries.isSynthesisPending()) return;
    const files = [...this.synthesisDirty];
    this.synthesisDirty.clear();
    const t = Date.now();
    try {
      // Cleared once the stale edges are gone too. Until then the next sync,
      // in this process or after a restart, retries the rebuild.
      this.queries.setSynthesisPending(true);
      const edges = await this.resolver.resynthesize(
        (current, total) => onProgress?.({ phase: 'linking', current, total }),
        backpressure
      );
      const { deleted, updated } = this.queries.reconcileSynthesizedEdges(this.resolver.lastSynthesizedEdges);
      this.queries.setSynthesisPending(false);
      // The emitted set and the warm caches a daemon's pass just filled are
      // dead weight until the next rebuild — drop them rather than let the
      // daemon's heap hold a whole-graph working set at idle.
      this.resolver.lastSynthesizedEdges = [];
      this.resolver.clearCaches();
      this.lastSynthesisMs = Date.now() - t;
      this.lastSynthesisAt = Date.now();
      if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[synth-timing] sync-resynthesis: ${Date.now() - t}ms (${files.length} files, ${deleted} pruned, ${updated} updated, ${edges} synthesized)`);
    } catch (error) {
      // A mid-run failure leaves stored edges stale and newly-inserted ones
      // partial — drop them all, the same end-state delete-then-rebuild left
      // behind on failure: readers see missing edges, never wrong ones.
      this.queries.deleteAllSynthesizedEdges();
      for (const file of files) this.synthesisDirty.add(file);
      if (requireComplete) throw new Error('Reconciliation did not complete synthesized-edge refresh.', { cause: error });
      logWarn('Synthesized-edge refresh failed; the next sync retries it', { error: String(error) });
    }
  }

  /**
   * Refresh synthesized edges once edits pause. A synthesis pass after a sync
   * takes 3-5 s on large repositories (ledger 5.53): run inside every watcher
   * sync it would delay each save's index by that much. Each sync pushes the
   * refresh back; it takes the same mutex and file lock as a sync and retries
   * later when another writer holds the lock. The wait is at least 3 s and
   * four times the last refresh, so a repository where synthesis is slow
   * spends at most about a fifth of its time holding the mutex for it.
   */
  /**
   * How much longer a sync must wait before it may rebuild the synthesized
   * edges: the rest of CODEGRAPH_SYNTH_MIN_INTERVAL_MS since this instance last
   * did (#2911). Zero when the variable is unset or invalid, or the interval
   * has passed.
   */
  private synthesisHoldMs(): number {
    const interval = parseSynthMinIntervalEnv(process.env.CODEGRAPH_SYNTH_MIN_INTERVAL_MS);
    if (!interval || this.lastSynthesisAt === 0) return 0;
    return Math.max(0, this.lastSynthesisAt + interval - Date.now());
  }

  /**
   * Queue a refresh for `file`, stored first: once the file itself is stored,
   * nothing else tells a later process that the links around it are outdated.
   */
  private markSynthesisDirty(file: string): void {
    if (this.synthesisDirty.size === 0) this.queries.setSynthesisPending(true);
    this.synthesisDirty.add(file);
  }

  /** Run the synthesis a sync put off once the interval is up, unless a sync runs it first. */
  private armDeferredSynthesis(delayMs: number): void {
    if (this.deferredSynthesisTimer) return;
    this.deferredSynthesisTimer = setTimeout(() => {
      this.deferredSynthesisTimer = null;
      void this.runDeferredSynthesis();
    }, delayMs);
    this.deferredSynthesisTimer.unref?.();
  }

  /**
   * The put-off synthesis, under the locks a sync holds. Nothing to do when a
   * sync ran it meanwhile. When the file lock is taken by another process,
   * try again after the interval; `synthesis_pending` stays set throughout.
   *
   * It runs from a timer, so nothing above it catches a failure, and an
   * unhandled rejection ends the process (`installFatalHandlers`): that would
   * be the daemon every session shares, over a `database is locked`. A failure
   * here is logged and tried again after the interval, as lock contention is.
   */
  private async runDeferredSynthesis(): Promise<void> {
    const retryLater = (): void => {
      if (!this.db.isOpen()) return;
      this.armDeferredSynthesis(parseSynthMinIntervalEnv(process.env.CODEGRAPH_SYNTH_MIN_INTERVAL_MS) ?? 1000);
    };
    try {
      await this.indexMutex.withLock(async () => {
        if (this.synthesisDirty.size === 0 && !this.queries.isSynthesisPending()) return;
        try {
          this.fileLock.acquire();
        } catch {
          retryLater();
          return;
        }
        try {
          // A rebuild may have replaced the file meanwhile, as sync checks.
          this.reopenReplacedDatabase();
          if (this.synthesisDirty.size === 0 && !this.queries.isSynthesisPending()) return;
          await this.synthesizeWithWalDeferred();
          // A refresh that failed leaves the flag set (refreshSynthesis logs
          // and keeps it); try again after the interval, as lock contention is.
          if (this.queries.isSynthesisPending()) retryLater();
        } finally {
          this.resolver.closeKernel();
          this.fileLock.release();
        }
      });
    } catch (err) {
      logWarn(`Put-off synthesis failed, trying again after the interval: ${err instanceof Error ? err.message : String(err)}`);
      retryLater();
    }
  }

  /**
   * The rebuild, with the WAL handling a sync gives it (#1231, #1248): a whole
   * graph's edges rewritten must not be checkpointed inline on this thread by
   * the next commit on this connection, so the valve bounds the WAL off-thread
   * and runMaintenance folds it up.
   */
  private async synthesizeWithWalDeferred(): Promise<void> {
    const deferWal = process.env.CODEGRAPH_NO_WAL_DEFER !== '1' && this.db.getJournalMode() === 'wal';
    let walValve: WalCheckpointValve | null = null;
    let priorAutocheckpoint = 1000;
    if (deferWal) {
      priorAutocheckpoint = this.db.getWalAutocheckpoint();
      this.db.setWalAutocheckpoint(0);
      walValve = new WalCheckpointValve(
        this.db,
        resolveWalValveMb(process.env.CODEGRAPH_WAL_VALVE_MB, this.db.getDbFileSizeBytes())
      );
      walValve.start();
    }
    try {
      await this.refreshSynthesis(undefined, false, walValve ? () => walValve!.backpressure() : undefined);
      await this.db.runMaintenance();
    } finally {
      if (walValve) { walValve.stop(); await walValve.drain(); }
      if (deferWal) {
        try { this.db.setWalAutocheckpoint(priorAutocheckpoint); } catch { /* connection may be closing */ }
      }
    }
  }

  private scheduleSynthesisRefresh(): void {
    if (this.synthesisTimer) clearTimeout(this.synthesisTimer);
    const configured = process.env.CODEGRAPH_SYNTH_REFRESH_MS;
    const delay = configured !== undefined
      ? Number(configured)
      : Math.min(5 * 60_000, Math.max(3000, 4 * this.lastSynthesisMs));
    this.synthesisTimer = setTimeout(() => {
      this.synthesisTimer = null;
      void this.indexMutex.withLock(async () => {
        // Closed while this waited for the mutex.
        if (!this.db.isOpen()) return;
        if (this.synthesisDirty.size === 0 && !this.queries.isSynthesisPending()) return;
        try {
          this.fileLock.acquire();
        } catch {
          this.scheduleSynthesisRefresh();
          return;
        }
        try {
          await this.refreshSynthesis();
        } finally {
          this.resolver.closeKernel();
          this.fileLock.release();
        }
      }).catch((err) => {
        // Nothing above a timer catches this, and unhandled it ends the daemon.
        logWarn(`Synthesized-edge refresh failed; the next sync retries it: ${err instanceof Error ? err.message : String(err)}`);
      });
    }, delay);
    this.synthesisTimer.unref?.();
  }

  /**
   * Bring near-duplicate signatures and pairs up to date (src/graph/near-duplicates.ts).
   * Only changed bodies are re-signed, so a sync that touched no function costs
   * one query. Never fails an index: the pairs are an annotation.
   */
  private async refreshNearDuplicates(changedFiles?: readonly string[], force = false, sign?: NearDupSigner): Promise<void> {
    const t = Date.now();
    try {
      const deprioritized = this.queries.getDeprioritizedPathMatcher();
      // The index's content-based generated flag, not just the path check.
      const generated = this.queries.generatedPredicateFor(this.queries.getAllFiles().map((f) => f.path));
      const r = await refreshNearDuplicates({
        queries: this.queries,
        readFile: (p) => {
          try { return fs.readFileSync(path.join(this.projectRoot, p), 'utf-8'); } catch { return null; }
        },
        isExcluded: (p) => generated(p) || isGeneratedFile(p) || (deprioritized?.(p) ?? false),
        changedFiles,
        force,
        sign,
      });
      if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[synth-timing] nearDuplicates: ${Date.now() - t}ms (${r.signed} signed, ${r.rescored} pairs re-scored, ${r.pairs ?? 'unchanged'} pairs)`);
    } catch (error) {
      if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[synth-timing] nearDuplicates failed: ${String(error)}`);
    }
  }

  async resolveReferencesBatched(
    onProgress?: (current: number, total: number) => void,
    onSynthesisProgress?: (done: number, total: number) => void,
    // The WAL checkpoint valve — threaded into the batch loop for two jobs:
    // its writer-side backstop runs at pool-idle boundaries (without it the
    // valve's only lever during resolution is timer-driven passive
    // checkpoints, which the pool's continuous reads keep perpetually
    // partial — the WAL then accretes the whole phase's write volume, 22GB
    // on a 4.6GB DB at kernel scale), and the resolver PAUSES it while a
    // kernel conn is live on the db (the rusqlite build's wal-index locks
    // can't see node:sqlite's — an off-thread checkpoint could rewrite the
    // -shm header under a writer commit). Structural so tests can fake it.
    walValve?: { stop(): void; start(): void; drain(): Promise<void>; backpressure(): Promise<void> | null } | null,
    /** Run the near-duplicate refresh inside the resolver's pool lifetime. */
    withNearDuplicates = false,
    // The caller has just re-detected the frameworks on this index, so the
    // resolver pool's workers needn't each read the project again to do it.
    frameworksCurrent = false
  ): Promise<ResolutionResult> {
    return this.resolver.resolveAndPersistBatched(onProgress, undefined, onSynthesisProgress, {
      dbPath: this.db.getPath(),
      shareFrameworks: frameworksCurrent,
      nearDuplicates: withNearDuplicates
        ? (pool) => {
            const sign: NearDupSigner | undefined = pool
              ? (bodies) => pool.signNearDuplicates(bodies, this.projectRoot)
              : undefined;
            return this.refreshNearDuplicates(undefined, false, sign).finally(() => {
              this.nearDuplicatesRan = true;
            });
          }
        : undefined,
      // Bulk-edge-load hooks: on big runs the resolver drops the non-unique
      // edge indexes for the batch loop and recreates them before synthesis
      // (which reads kind-keyed). Concurrent readers (a daemon serving this
      // project mid-index) stay CORRECT during the window — target/kind reads
      // just degrade to scans until the recreate.
      bulkEdgeLoad: {
        begin: () => this.db.beginBulkEdgeLoad(),
        end: () => this.db.endBulkEdgeLoad(),
      },
      refIndexLoad: {
        begin: () => this.db.beginBulkRefLoad(),
        end: () => this.db.endBulkRefLoad(),
      },
      backpressure: walValve ? () => walValve.backpressure() : undefined,
      walValve,
      // Full fold for the worker-kernel snapshot copy: off-thread (a multi-GB
      // backfill must not stall the #850 watchdog), true only when every WAL
      // frame reached the dbfile — a partial fold would hand workers a stale
      // graph, so the resolver declines to snapshot instead. The valve is
      // drained first: its timer pass holding the checkpoint lock is what
      // made the fold report busy and cost the whole pool.
      foldWalForSnapshot: () => this.db.foldWalForCopy(async () => { await walValve?.drain(); }),
      // Workers need WAL so their read-only connections never block the
      // writer's commits. indexAll has already turned auto-checkpointing off
      // and armed the valve for this phase, so switching here does not bring
      // inline checkpoints into the batch commits.
      ensureWalForPool: () => {
        try {
          if (this.db.getJournalMode() !== 'wal') {
            this.db.getDb().pragma('synchronous = NORMAL');
            this.db.getDb().pragma('journal_mode = WAL');
          }
          return this.db.getJournalMode() === 'wal';
        } catch {
          return false;
        }
      },
    });
  }

  /**
   * References extracted but never attempted by a resolution pass. Zero on a
   * healthy index — a completed pass consumes every pending row (resolving it
   * or parking it as failed, #1240). Non-zero at rest means a pass was
   * interrupted mid-run (killed indexer, crash — #1187), so some files' call
   * edges are missing; the next `sync` sweeps them.
   */
  getPendingReferenceCount(): number {
    return this.queries.getUnresolvedReferencesCount();
  }

  /**
   * Get detected frameworks in the project
   */
  getDetectedFrameworks(): string[] {
    return this.resolver.getDetectedFrameworks();
  }

  /**
   * Re-initialize the resolver (useful after adding new files)
   */
  reinitializeResolver(): void {
    this.resolver.initialize();
  }

  // ===========================================================================
  // Graph Statistics
  // ===========================================================================

  /**
   * Node and file counts plus files per language, without getStats' per-kind
   * grouping of every node and edge. Budget sizing reads only these.
   */
  getSizeStats(): Pick<GraphStats, 'nodeCount' | 'fileCount' | 'filesByLanguage'> {
    return this.queries.getSizeStats();
  }

  /**
   * Get statistics about the knowledge graph
   */
  getStats(): GraphStats {
    const stats = this.queries.getStats();
    stats.dbSizeBytes = this.db.getSize();
    stats.walSizeBytes = this.db.getWalSizeBytes();
    return stats;
  }

  /**
   * Active SQLite backend for this project's connection (`node-sqlite` — Node's
   * built-in real-SQLite module). Surfaced via `codegraph status` and the
   * `codegraph_status` MCP tool alongside the effective journal mode.
   */
  getBackend(): import('./db').SqliteBackend {
    return this.db.getBackend();
  }

  /**
   * The journal mode actually in effect ('wal', 'delete', …). 'wal' means
   * readers never block on a concurrent writer; anything else means they can,
   * which is the precondition for the "database is locked" failures in issue
   * #238. Surfaced via `codegraph status` and the `codegraph_status` MCP tool.
   */
  getJournalMode(): string {
    return this.db.getJournalMode();
  }

  // ===========================================================================
  // Node Operations
  // ===========================================================================

  /**
   * Get a node by ID
   */
  getNode(id: string): Node | null {
    return this.queries.getNodeById(id);
  }

  /**
   * Get many nodes by id in ONE round-trip (LRU-cache aware).
   *
   * The batch form of {@link getNode}. Anything resolving a list of edges to
   * their endpoints — a caller list, a callee rail, an impact set — must use
   * this rather than a `getNode` per edge: a symbol with 500 callers is 500
   * queries otherwise. Ids that name nothing are simply absent from the map.
   */
  getNodesByIds(ids: readonly string[]): Map<string, Node> {
    return this.queries.getNodesByIds(ids);
  }

  /**
   * Every symbol carrying an exact qualified name.
   *
   * The identity that survives a re-index. A node's id contains its start line,
   * so any edit ABOVE a symbol gives it a different id — anything that has to
   * name the same symbol across two indexes (a saved trail, a bookmark, a
   * review comment) has to key on this instead, and then disambiguate the
   * result by kind and file. Index-backed; unlike
   * {@link GraphQueryManager.findByQualifiedName} it takes no pattern and scans
   * nothing.
   */
  getNodesByQualifiedName(qualifiedName: string): Node[] {
    return this.queries.getNodesByQualifiedNameExact(qualifiedName);
  }

  /**
   * Outgoing edges for many source nodes at once — the batch form of
   * {@link getOutgoingEdges}. See {@link QueryBuilder.getOutgoingEdgesFrom}.
   */
  getOutgoingEdgesFrom(nodeIds: readonly string[], kinds?: Edge['kind'][]): Edge[] {
    return this.queries.getOutgoingEdgesFrom(nodeIds, kinds);
  }

  /**
   * Fan-in (incoming edge count) for many nodes at once — the "hub" signal,
   * without a query per node. See {@link QueryBuilder.countIncomingEdges}.
   */
  getFanIn(ids: readonly string[]): Map<string, number> {
    return this.queries.countIncomingEdges(ids);
  }

  /**
   * Incoming edges for many target nodes at once — the mirror of
   * {@link getOutgoingEdgesFrom}. See {@link QueryBuilder.getIncomingEdgesTo}.
   */
  getIncomingEdgesTo(nodeIds: readonly string[], kinds?: Edge['kind'][]): Edge[] {
    return this.queries.getIncomingEdgesTo(nodeIds, kinds);
  }

  /**
   * Fan-out (outgoing edge count) for many nodes at once — the mirror of
   * {@link getFanIn}. See {@link QueryBuilder.countOutgoingEdges}.
   */
  getFanOut(ids: readonly string[]): Map<string, number> {
    return this.queries.countOutgoingEdges(ids);
  }

  /**
   * Symbols nothing in the index points at, by kind — the candidate set the
   * dead code report (`src/graph/dead-code.ts`) applies its exclusions to.
   *
   * Every edge kind except `contains` counts as a reference, so a method is
   * not "reached" by the class that holds it. An unreferenced symbol is not
   * yet a dead one: see {@link buildDeadCodeReport}.
   */
  getUnreferencedNodes(
    kinds: readonly Node['kind'][],
    limit: number
  ): Array<{ node: Node; generated: boolean }> {
    return this.queries.getUnreferencedNodes(kinds, limit);
  }

  /**
   * Which of the given names are carried by more than one symbol, at least one
   * of which something references — the names a "nothing reaches this" claim
   * must not be made about, because the resolver may have picked the twin.
   */
  getAmbiguousReferencedNames(names: Iterable<string>): Set<string> {
    return this.queries.getAmbiguousReferencedNames(names);
  }

  /**
   * Which of the given languages this index records an export marker for. A
   * language with none has no "reachable from outside" signal at all.
   */
  getLanguagesWithExports(languages: Iterable<string>): Set<string> {
    return this.queries.getLanguagesWithExports(languages);
  }

  /**
   * Which of the given names the index holds an unresolved reference to — the
   * resolver saw the name and could not decide what it meant. A symbol with
   * such a name can never be called unreferenced.
   */
  getUnresolvedNamesAmong(names: Iterable<string>): Set<string> {
    return this.queries.getUnresolvedNamesAmong(names);
  }

  /** Lexical evidence for an empty explore result; does not alter retrieval. */
  getExploreMissDiagnostics(query: string) {
    return this.queries.getExploreMissDiagnostics(query);
  }

  /**
   * Which of the given symbols extend or implement a type outside the index —
   * an ancestor the resolver could not follow, so it has no edge (#1973).
   */
  getUnresolvedSupertypeSourcesAmong(nodeIds: Iterable<string>): Set<string> {
    return this.queries.getUnresolvedSupertypeSourcesAmong(nodeIds);
  }

  /**
   * The names each of the given symbols refers to, by reference kind, where
   * the resolver could not follow the reference — a decorator or an interface
   * from outside the index, which leaves no edge. Ids with none are absent.
   */
  getUnresolvedReferenceNamesFrom(nodeIds: Iterable<string>, kinds: readonly Edge['kind'][]): Map<string, string[]> {
    return this.queries.getUnresolvedReferenceNamesFrom(nodeIds, kinds);
  }

  /** See {@link QueryBuilder.getUnresolvedSites}. */
  getUnresolvedSites(name: string): Array<{ id: string; line: number }> {
    return this.queries.getUnresolvedSites(name);
  }

  /**
   * Every symbol that refers to each of the given names, by reference kind,
   * where the resolver could not follow it: for `implements`, every class that
   * names a given interface from outside the index.
   */
  getUnresolvedReferenceSourcesNamed(names: Iterable<string>, kinds: readonly Edge['kind'][]): Map<string, Set<string>> {
    return this.queries.getUnresolvedReferenceSourcesNamed(names, kinds);
  }

  /**
   * The symbols with the most distinct dependents, most first — the index's
   * hubs. Distinct dependents, not edges: a helper called forty times from one
   * function has one dependent, and it is dependents a blast radius grows from.
   */
  getTopDependedOn(limit: number): Array<{ nodeId: string; dependents: number }> {
    return this.queries.getTopDependedOn(limit);
  }

  /**
   * The graph's executable roots — files that run something at module level (a
   * CLI, a worker entry, a script), ranked by calls x the number of other files
   * they reach. A statement at the top level of a file is recorded as an edge
   * out of the *file* node, which is what makes these visible at all.
   */
  getTopCallingFiles(
    limit: number
  ): Array<{ nodeId: string; filePath: string; calls: number; reaches: number; score: number }> {
    return this.queries.getTopCallingFiles(limit);
  }

  /**
   * How many other files depend on each of the given files, counted through
   * their symbols (an `imports` edge points at the symbol, not the file).
   * A zero means nothing else in the index reaches into that file.
   */
  getFileDependentCounts(filePaths: string[]): Map<string, number> {
    return new Map(
      this.queries.getFileDependentCounts(filePaths).map((row) => [row.filePath, row.dependents])
    );
  }

  /**
   * How far each of the given files reaches out: distinct other files their
   * symbols touch, and how many references that is. The mirror of
   * {@link getFileDependentCounts}; a test file's reach is what it exercises.
   */
  getFileReachCounts(filePaths: string[]): Map<string, { reaches: number; refs: number }> {
    return new Map(
      this.queries
        .getFileReachCounts(filePaths)
        .map((row) => [row.filePath, { reaches: row.reaches, refs: row.refs }])
    );
  }

  /** The `file` nodes for the given paths, in one query. */
  getFileNodes(filePaths: string[]): Node[] {
    return this.queries.getFileNodes(filePaths);
  }

  /**
   * Roll the edge table up to module granularity, for a file → module
   * assignment the caller decides.
   *
   * The architecture map's single query: cross-module edge counts by kind,
   * the `declared` subset of each (see {@link QueryBuilder.aggregateModuleGraph}),
   * and the busiest symbol pairs behind each link. Read-only, and bounded by
   * the number of modules rather than the number of edges.
   */
  getModuleAggregation(
    assignments: ReadonlyArray<{ filePath: string; module: string }>,
    options: {
      kinds: readonly Edge['kind'][];
      minConfidence: number;
      topPairsPerLink: number;
      pairKinds: readonly Edge['kind'][];
    }
  ): ReturnType<QueryBuilder['aggregateModuleGraph']> {
    return this.queries.aggregateModuleGraph(assignments, options);
  }

  /**
   * Every ordered pair of files where one reaches into the other — the edge
   * list a cycle finder runs on. See {@link QueryBuilder.getCrossFileDependencyPairs}.
   */
  getFileDependencyPairs(minConfidence = 0): Array<{ source: string; target: string }> {
    return this.queries.getCrossFileDependencyPairs(minConfidence);
  }

  /**
   * Every ordered pair of files where one imports the other — the edge list
   * circular imports are found on. See {@link QueryBuilder.getFileImportPairs}.
   */
  getFileImportPairs(): Array<{ source: string; target: string }> {
    return this.queries.getFileImportPairs();
  }

  /**
   * References from a symbol that never resolved to an indexed node — the
   * calls and type mentions that leave the index. Lets a reader account for
   * the call sites that have no callee row instead of implying there are none.
   */
  getUnresolvedReferencesFrom(nodeId: string): UnresolvedReference[] {
    return this.queries.getUnresolvedReferencesFrom(nodeId);
  }

  /**
   * The same, for every symbol in a FILE at once, in line order.
   *
   * One indexed lookup instead of one per symbol — the whole-file reader needs
   * it for every line it draws. See
   * {@link QueryBuilder.getUnresolvedReferencesInFile}.
   */
  getUnresolvedReferencesInFile(filePath: string, limit?: number): UnresolvedReference[] {
    return this.queries.getUnresolvedReferencesInFile(filePath, limit);
  }

  /**
   * Get all nodes in a file
   */
  /**
   * Function and method bodies nearly identical to this one, best first
   * (src/graph/near-duplicates.ts). Empty on an index built before the table
   * existed.
   */
  getNearDuplicates(nodeId: string, limit = 5): Array<{ node: Node; score: number }> {
    try {
      return this.queries.getNearDuplicates(nodeId, limit);
    } catch {
      return [];
    }
  }

  getNodesInFile(filePath: string): Node[] {
    return this.queries.getNodesByFile(filePath);
  }

  /** The name, kind and line span of every node in a file, without the rest of each row. */
  getNodeSpansInFile(filePath: string): NodeSpan[] {
    return this.queries.getNodeSpansByFile(filePath);
  }

  /**
   * Get all nodes in several files, in one batched query.
   */
  getNodesInFiles(filePaths: readonly string[]): Node[] {
    return this.queries.getNodesByFiles(filePaths);
  }

  /**
   * Get all nodes of a specific kind
   */
  getNodesByKind(kind: Node['kind']): Node[] {
    return this.queries.getNodesByKind(kind);
  }

  /**
   * Get ALL nodes with an exact name (direct index lookup, not FTS-ranked/capped).
   * Used to enumerate every overload of a heavily-overloaded name so the specific
   * definition the caller wants is never dropped below a search cut.
   */
  getNodesByName(name: string): Node[] {
    return this.queries.getNodesByName(name);
  }

  /** Nodes whose name starts with `prefix` (index range scan, capped). */
  getNodesByNamePrefix(prefix: string, limit = 20): Node[] {
    return this.queries.getNodesByNamePrefix(prefix, limit);
  }

  /**
   * Nodes whose name CONTAINS `substring` (LIKE scan, ASCII-case-insensitive,
   * shortest-first). The camel-infix lookup FTS can't do — `profileInfo`
   * inside `getProfileInfoV2` is one FTS token (#1196).
   */
  getNodesByNameSubstring(
    substring: string,
    options: { kinds?: NodeKind[]; limit?: number; excludePrefix?: boolean } = {}
  ): Node[] {
    return this.queries
      .findNodesByNameSubstring(substring, options)
      .map((r) => r.node);
  }

  /**
   * Every member of an object literal of exactly this name, alone or with its
   * owner (`SETTINGS.billing.graceDays`), that has no node, tests' left out:
   * each a `field` made from its owner's list.
   */
  getMembersNamed(symbol: string): Node[] {
    const last = isQualifiedSymbol(symbol) ? lastQualifierPart(symbol) : symbol;
    const found = this.queries.findObjectMembers(last, Infinity, { wanted: (name, file) => name === last && !isTestFile(file) }).map((r) => r.node);
    return last === symbol ? found : found.filter((n) => matchesSymbol(n, symbol));
  }

  /** The declaration that holds an object literal's member, listed or a node; null for any other node. */
  getMemberHolder(node: Node): Node | null {
    const listed = listedMemberOwner(node.id);
    if (listed) return this.getNode(listed);
    let holder: Node | null = null;
    for (let held: Node | null = node; held && isObjectDataMember(held); held = holder) {
      const above: Edge | undefined = this.getIncomingEdges(held.id, ['contains'])[0];
      holder = above ? this.getNode(above.source) : null;
    }
    return holder;
  }

  /**
   * Search nodes by text
   */
  searchNodes(query: string, options?: SearchOptions): SearchResult[] {
    return this.queries.searchNodes(query, options);
  }

  /**
   * Graph-derived prompt matching for the front-load hook's MEDIUM tier:
   * which indexed symbols do these prose words name? "state machine des
   * commandes" → `OrderStateMachine`, in any human language whose technical
   * nouns are Latin script — no keyword list involved.
   *
   * Precision comes from the repo's own naming statistics, not vocabulary:
   * - CO-OCCURRENCE: ≥2 words that are segments of the SAME name ("state" +
   *   "machine" → OrderStateMachine) is strong evidence and always qualifies.
   * - RARITY: a single matched word qualifies only when its segment is
   *   discriminative here (≤ {@link SEGMENT_RARITY_CEILING} distinct names) —
   *   "checkout" in a shop backend yes, "state" in a react app no.
   * Every candidate is re-verified against `nodes` before being returned
   * (vocab rows are proposals; deletions leave orphans by design), so a
   * returned symbol is guaranteed to exist right now.
   */
  getSegmentMatches(words: string[], limit: number = 6): SegmentMatch[] {
    if (words.length === 0) return [];
    // Variant → original word (plural folding), for coverage accounting.
    const variantToWord = new Map<string, string>();
    for (const word of words) {
      for (const variant of segmentLookupVariants(word)) {
        if (!variantToWord.has(variant)) variantToWord.set(variant, word);
      }
    }
    const variants = [...variantToWord.keys()];

    // Tier A: co-occurrence. The SQL folds variants back to their original
    // word (#1146), so minWords=2 means two distinct PROMPT WORDS — a name
    // matching both `service` and `services` can't tie with (or crowd past
    // the LIMIT) a genuine two-word match. The JS re-check below recomputes
    // the fold from live segments as the honesty layer.
    const variantPairs = [...variantToWord.entries()].map(([segment, word]) => ({ segment, word }));
    const candidates: Array<{ name: string; matchedWords: Set<string> }> = [];
    for (const hit of this.queries.getSegmentCoOccurrence(variantPairs, 2, 24)) {
      const matched = this.wordsMatchingName(hit.name, variantToWord);
      if (matched.size >= 2) candidates.push({ name: hit.name, matchedWords: matched });
    }

    // Tier B: single rare word. Only when co-occurrence found nothing — a
    // co-occurring name is categorically stronger evidence — and under
    // stricter rules, because one word is thin: the word must be ≥5 chars
    // (measured FPs: "this", "typo"); the segment must appear in AT LEAST TWO
    // names (a concept the codebase is about clusters across names —
    // CheckoutService/CheckoutController — while a prose coincidence is a
    // singleton: measured FP "deploy to PRODUCTION" → the one name
    // matchesNonProductionDir); and the candidate name must have ≥2 segments
    // (a bare common verb matching a bare function name — "write" → `write` —
    // is prose coincidence, not the user naming a symbol).
    if (candidates.length === 0) {
      const singleWordVariants = variants.filter((v) => variantToWord.get(v)!.length >= 5);
      const counts = this.queries.getSegmentNameCounts(singleWordVariants);
      const rare = [...counts.entries()]
        .filter(([, n]) => n >= 2 && n <= CodeGraph.SEGMENT_RARITY_CEILING)
        .sort((a, b) => a[1] - b[1])
        .slice(0, 2);
      for (const [variant] of rare) {
        const word = variantToWord.get(variant)!;
        for (const name of this.queries.getNamesForSegment(variant, 12)) {
          if (splitIdentifierSegments(name).length < 2) continue;
          candidates.push({ name, matchedWords: new Set([word]) });
        }
      }
    }

    // Verify against nodes (the honesty gate) and pick a representative
    // definition per name. A name whose only nodes are file/import kind has
    // no real definition to point at — surfacing the import statement instead
    // reads as a matched symbol but isn't one (#1144) — so it's skipped, the
    // same way an orphaned vocab row is. (Import names no longer enter the
    // vocab at write time, but rows written before that exclusion persist
    // until the next full index.)
    const out: SegmentMatch[] = [];
    const seen = new Set<string>();
    candidates.sort((a, b) => b.matchedWords.size - a.matchedWords.size || a.name.length - b.name.length);
    for (const candidate of candidates) {
      if (out.length >= limit) break;
      if (seen.has(candidate.name)) continue;
      seen.add(candidate.name);
      const nodes = this.queries.getNodesByName(candidate.name);
      if (nodes.length === 0) continue; // orphaned vocab row — name no longer exists
      const rep = nodes.find((n) => n.kind !== 'file' && n.kind !== 'import');
      if (!rep) continue; // no real definition — don't surface an import/file as one
      out.push({
        name: candidate.name,
        kind: rep.kind,
        filePath: rep.filePath,
        startLine: rep.startLine ?? 0,
        matchedWords: [...candidate.matchedWords].sort(),
      });
    }
    return out;
  }

  /** A single word ("state") can match hundreds of names in a big repo — that
   *  is noise, not signal. Ceiling for the single-word tier; co-occurrence is
   *  exempt because two words on one name is already discriminative. */
  private static readonly SEGMENT_RARITY_CEILING = 25;

  /** Which of the prompt's original words match `name`'s segments (via
   *  variants). Segments are recomputed in JS — a name-keyed vocab lookup
   *  would scan the (segment, name) primary key. */
  private wordsMatchingName(name: string, variantToWord: Map<string, string>): Set<string> {
    const segments = new Set(splitIdentifierSegments(name));
    const matched = new Set<string>();
    for (const [variant, word] of variantToWord) {
      if (segments.has(variant)) matched.add(word);
    }
    return matched;
  }

  /**
   * One-shot upgrade heal for callers that open the graph WITHOUT syncing —
   * concretely the prompt hook, whose MEDIUM tier reads the segment
   * vocabulary: a database migrated from before the vocab table existed
   * starts with it empty, and the only other backfill lives inside `sync()`,
   * which such callers never run (#1142). Returns true when the vocab is
   * usable (already populated — the overwhelmingly common one-SELECT case —
   * or healed here); false when it isn't (empty graph, or another process
   * holds the index lock — that process's own sync heals it).
   *
   * A read-only instance, as the hook opens since #2913, writes through a
   * connection of its own, opened only once it holds the index lock. Every
   * index and sync holds that lock while it writes, so the repairs a writer's
   * open runs, and the migration an index from before the table needs, cannot
   * disturb a bulk load in progress.
   */
  async healSegmentVocabIfEmpty(): Promise<boolean> {
    const empty = (() => {
      try { return this.queries.isNameSegmentVocabEmpty(); } catch { return false; }
    })();
    if (!empty) return true;
    if (this.queries.getNodeAndEdgeCount().nodes === 0) return false;
    return this.indexMutex.withLock(async () => {
      try {
        this.fileLock.acquire();
      } catch {
        return false; // an index/sync is running — it backfills the vocab itself
      }
      try {
        if (!this.queries.isNameSegmentVocabEmpty()) return true; // raced: healed meanwhile
        if (!this.db.readOnly) {
          await this.rebuildNameSegmentVocab();
          return true;
        }
        const writer = DatabaseConnection.open(this.db.getPath());
        try {
          await this.rebuildNameSegmentVocab(new QueryBuilder(writer.getDb()));
        } finally {
          writer.close();
        }
        return true;
      } finally {
        this.fileLock.release();
      }
    });
  }

  /**
   * Rebuild the segment vocabulary from the current graph, batched and
   * yielding — the upgrade-heal path for indexes built before the vocab table
   * existed. Runs inside the index mutex/lock (sync and
   * healSegmentVocabIfEmpty hold them), through `queries`.
   */
  private async rebuildNameSegmentVocab(queries: QueryBuilder = this.queries): Promise<void> {
    const maybeYield = createYielder();
    const BATCH = 2000;
    for (let offset = 0; ; offset += BATCH) {
      const names = queries.getDistinctNodeNames(BATCH, offset);
      if (names.length === 0) break;
      queries.insertNameSegmentsBatch(names);
      await maybeYield();
    }
  }

  /**
   * Normalized project-name tokens (go.mod / package.json / repo dir) used to
   * down-weight the non-discriminative project name in search ranking (#720).
   * Exposed so explore can exclude it from the PascalCase type-disambiguation
   * bias, which would otherwise pull overloaded tokens toward whichever stack
   * embeds the project name.
   */
  getProjectNameTokens(): Set<string> {
    return this.queries.getProjectNameTokens();
  }

  /**
   * Find the project's "primary route file" — the file with the densest
   * concentration of framework-emitted `route` nodes (≥3 routes, ≥30%
   * of all non-test routes). Used to inline the routing config in
   * `codegraph_explore` responses on small realworld template repos
   * (rails-realworld, laravel-realworld, drupal-admintoolbar, …) where
   * Glob+Read of `routes.rb`/`urls.py`/etc. otherwise beats codegraph.
   */
  getTopRouteFile(): { filePath: string; routeCount: number; totalRoutes: number } | null {
    return this.queries.getTopRouteFile();
  }

  /**
   * Build a URL → handler routing manifest from the index. Each entry
   * pairs a route node (URL + method) with its handler function/method
   * via the `references` edge that framework resolvers emit. Returns
   * null when fewer than 3 valid (non-test) routes exist.
   */
  getRoutingManifest(limit?: number, perRoute?: boolean): {
    entries: Array<{
      url: string;
      handler: string;
      handlerFile: string;
      handlerLine: number;
      handlerKind: string;
      routeId: string;
      routeFile: string;
      routeLine: number;
    }>;
    topHandlerFile: string | null;
    topHandlerFileCount: number;
    totalRoutes: number;
  } | null {
    return this.queries.getRoutingManifest(limit, perRoute);
  }

  // ===========================================================================
  // Edge Operations
  // ===========================================================================

  /**
   * Get outgoing edges from a node
   */
  getOutgoingEdges(nodeId: string): Edge[] {
    return this.queries.getOutgoingEdges(nodeId);
  }

  /**
   * Get incoming edges to a node, only those of `kinds` when given. Filtering
   * here rather than in the caller reads fewer rows from a hub's edge list.
   */
  getIncomingEdges(nodeId: string, kinds?: EdgeKind[]): Edge[] {
    return this.queries.getIncomingEdges(nodeId, kinds);
  }

  // ===========================================================================
  // File Operations
  // ===========================================================================

  /**
   * Get a file record by path
   */
  getFile(filePath: string): FileRecord | null {
    return this.queries.getFileByPath(filePath);
  }

  /**
   * Whether the index holds any file under `dir`, a project-relative POSIX
   * directory (e.g. `packages/api`).
   */
  hasFilesUnder(dir: string): boolean {
    return this.queries.hasFilesUnder(dir);
  }

  /**
   * Get all tracked files
   */
  getFiles(): FileRecord[] {
    return this.queries.getAllFiles();
  }

  /**
   * The files whose text a source scan reads: neither generated nor markdown,
   * with the size and language recorded at index time.
   */
  getTextScanFiles(): Array<{ path: string; size: number; language: string }> {
    return this.queries.getTextScanFiles();
  }

  /**
   * Whether any file binds `name` — an import, parameter, local or declaration
   * the node table does not hold. False on a database without bindings.
   */
  hasBindingNamed(name: string): boolean {
    try { return this.queries.hasBindingNamed(name); } catch { return false; }
  }

  /** Every tracked file path, sorted; reads one column instead of whole file records. */
  getFilePaths(): string[] {
    return this.queries.getAllFilePaths();
  }

  /** Every tracked file path with its generated flag, sorted by path. */
  getFilePathsWithGenerated(): Array<{ path: string; generated: boolean }> {
    return this.queries.getAllFilePathsWithGenerated();
  }

  /**
   * A `(path) => boolean` generated-file test over a BOUNDED candidate list,
   * unioning the index-time content-banner flag with the filename convention
   * (#1500). One query up front, O(1) per call after — built for use inside a
   * ranking comparator, where re-querying per comparison would be quadratic.
   *
   * Pass every path you might ask about; a path outside the list falls back to
   * the filename check alone.
   */
  generatedFilePredicate(filePaths: Iterable<string>): (filePath: string) => boolean {
    return this.queries.generatedPredicateFor(filePaths);
  }

  /**
   * A `(path) => boolean` ambient-declaration test over a BOUNDED candidate
   * list: true for a file that declares nothing but types, originates no call
   * edge, and that nothing in the index depends on — an ambient `.d.ts` of
   * global shims, vendored typings, module augmentation (CG-28). Structural
   * rather than extension-based, and deliberately narrow: see
   * `QueryBuilder.getAmbientDeclarationPathsAmong` for why each condition is
   * there, in particular why a `types.ts` the codebase imports is NOT flagged.
   */
  ambientDeclarationFilePredicate(filePaths: Iterable<string>): (filePath: string) => boolean {
    return this.queries.ambientDeclarationPredicateFor(filePaths);
  }

  /** How many indexed files are flagged tool-generated. Reported by `status`. */
  getGeneratedFileCount(): number {
    return this.queries.countGeneratedFiles();
  }

  /** Files needing retry or carrying deterministic parse errors, for status. */
  getIndexHealth(): IndexHealth {
    const needsReindex: string[] = [];
    const parseErrors: string[] = [];
    const oversize: IndexHealth['oversize'] = [];
    for (const file of this.queries.getFilesWithoutNodesOrWithErrors()) {
      const errors = file.errors ?? [];
      if (hasGrammarLoadFailure(errors)) {
        // Stored without being parsed — its grammar could not load (#2335).
        needsReindex.push(file.path);
      } else if (file.nodeCount === 0) {
        // Every parse stores at least the file node, so zero nodes means a
        // wiped row (#1541) or a recorded failure — except file-level-only
        // languages and files over the size limit, which are empty on purpose.
        if (isLeftOutForSize(file)) {
          oversize.push({ path: file.path, size: file.size });
          continue;
        }
        if (isFileLevelOnlyLanguage(file.language)) continue;
        // (One an engine with a lower size limit left out is read by the next sync.)
        if (errors.length === 0 || fitsRaisedLimit(file)) needsReindex.push(file.path);
        else if (errors.some((e) => e.severity === 'error' || e.code === 'parse_error')) parseErrors.push(file.path);
      } else if (errors.some((e) => e.code === 'parse_error')) {
        // Parsed, but the tree had errors and no symbols survived.
        parseErrors.push(file.path);
      }
    }
    return { needsReindex, parseErrors, oversize };
  }


  /**
   * Files found against files that yielded symbols, by language. Reported by
   * `status`, whose `--strict` fails on a language that yielded none.
   */
  getLanguageCoverage(): LanguageCoverage {
    const parsedFilesByLanguage: LanguageCoverage['parsedFilesByLanguage'] = {};
    const unparsedLanguages: Language[] = [];
    for (const { language, parsed } of this.queries.getParsedFileCounts()) {
      if (!yieldsSymbols(language)) continue;
      parsedFilesByLanguage[language] = parsed;
      if (parsed === 0) unparsedLanguages.push(language);
    }
    return { parsedFilesByLanguage, unparsedLanguages };
  }

  // ===========================================================================
  // Graph Query Methods
  // ===========================================================================

  /**
   * Get the context for a node (ancestors, children, references)
   *
   * Returns comprehensive context about a node including its containment
   * hierarchy, children, incoming/outgoing references, type information,
   * and relevant imports.
   *
   * @param nodeId - ID of the focal node
   * @returns Context object with all related information
   */
  getContext(nodeId: string): Context {
    return this.graphManager.getContext(nodeId);
  }

  /**
   * Traverse the graph from a starting node
   *
   * Uses breadth-first search by default. Supports filtering by edge types,
   * node types, and traversal direction.
   *
   * @param startId - Starting node ID
   * @param options - Traversal options
   * @returns Subgraph containing traversed nodes and edges
   */
  traverse(startId: string, options?: TraversalOptions): Subgraph {
    return this.traverser.traverseBFS(startId, options);
  }

  /**
   * Get the call graph for a function
   *
   * Returns both callers (functions that call this function) and
   * callees (functions called by this function) up to the specified depth.
   *
   * @param nodeId - ID of the function/method node
   * @param depth - Maximum depth in each direction (default: 2)
   * @returns Subgraph containing the call graph
   */
  getCallGraph(nodeId: string, depth: number = 2): Subgraph {
    return this.traverser.getCallGraph(nodeId, depth);
  }

  /**
   * Get the type hierarchy for a class/interface
   *
   * Returns both ancestors (types this extends/implements) and
   * descendants (types that extend/implement this).
   *
   * @param nodeId - ID of the class/interface node
   * @returns Subgraph containing the type hierarchy
   */
  getTypeHierarchy(nodeId: string): Subgraph {
    return this.traverser.getTypeHierarchy(nodeId);
  }

  /**
   * Find all usages of a symbol
   *
   * Returns all nodes that reference the specified symbol through
   * any edge type (calls, references, type_of, etc.).
   *
   * @param nodeId - ID of the symbol node
   * @returns Array of nodes and edges that reference this symbol
   */
  findUsages(nodeId: string): Array<{ node: Node; edge: Edge }> {
    return this.traverser.findUsages(nodeId);
  }

  /**
   * Get callers of a function/method
   *
   * @param nodeId - ID of the function/method node
   * @param maxDepth - Maximum depth to traverse (default: 1)
   * @returns Array of nodes that call this function
   */
  getCallers(nodeId: string, maxDepth: number = 1): Array<{ node: Node; edge: Edge }> {
    return this.traverser.getCallers(nodeId, maxDepth);
  }

  /**
   * Depth-1 callers for many targets in two queries — the batch form of
   * getCallers(id, 1), for bounded fan-in walks like callerTests.
   */
  getCallersMany(nodeIds: readonly string[]): Array<{ node: Node; edge: Edge }> {
    return this.traverser.getCallersMany(nodeIds);
  }

  /**
   * Get callees of a function/method
   *
   * @param nodeId - ID of the function/method node
   * @param maxDepth - Maximum depth to traverse (default: 1)
   * @returns Array of nodes called by this function
   */
  getCallees(nodeId: string, maxDepth: number = 1): Array<{ node: Node; edge: Edge }> {
    return this.traverser.getCallees(nodeId, maxDepth);
  }

  /**
   * Direct callers or callees of a function/method, each with every site that
   * joins them, the symbol itself included when it calls itself
   *
   * @param nodeId - ID of the function/method node
   * @param direction - `'callers'` or `'callees'`
   * @returns One row per neighbour, in the order getCallers / getCallees list them
   */
  getCallSites(nodeId: string, direction: 'callers' | 'callees'): CallSiteRow[] {
    return this.traverser.getCallSites(nodeId, direction);
  }

  /**
   * Calculate the impact radius of a node
   *
   * Returns all nodes that could be affected by changes to this node.
   *
   * @param nodeId - ID of the node
   * @param maxDepth - Maximum depth to traverse (default: 3)
   * @param options - Node and edge safety budgets
   * @returns Subgraph containing potentially impacted nodes
   */
  getImpactRadius(nodeId: string, maxDepth: number = 3, options: ImpactOptions = {}): Subgraph {
    return this.traverser.getImpactRadius(nodeId, maxDepth, options);
  }

  /**
   * Find the shortest path between two nodes
   *
   * @param fromId - Starting node ID
   * @param toId - Target node ID
   * @param edgeKinds - Edge types to consider (all if empty)
   * @returns Array of nodes and edges forming the path, or null if no path exists
   */
  findPath(
    fromId: string,
    toId: string,
    edgeKinds?: Edge['kind'][]
  ): Array<{ node: Node; edge: Edge | null }> | null {
    return this.traverser.findPath(fromId, toId, edgeKinds);
  }

  /**
   * Get ancestors of a node in the containment hierarchy
   *
   * @param nodeId - ID of the node
   * @returns Array of ancestor nodes from immediate parent to root
   */
  getAncestors(nodeId: string): Node[] {
    return this.traverser.getAncestors(nodeId);
  }

  /**
   * Get immediate children of a node
   *
   * @param nodeId - ID of the node
   * @returns Array of child nodes
   */
  getChildren(nodeId: string): Node[] {
    return this.traverser.getChildren(nodeId);
  }

  /**
   * Get dependencies of a file
   *
   * @param filePath - Path to the file
   * @returns Array of file paths this file depends on
   */
  getFileDependencies(filePath: string): string[] {
    return this.graphManager.getFileDependencies(filePath);
  }

  /**
   * Get dependents of a file
   *
   * @param filePath - Path to the file
   * @param opts - `skipTiers`: leave out links between a client and its server (an
   *   HTTP call onto a route, a socket event onto its handler), as `codegraph
   *   affected` does by default (#3320)
   * @returns Array of file paths that depend on this file
   */
  getFileDependents(filePath: string, opts: { skipTiers?: boolean } = {}): string[] {
    return this.graphManager.getFileDependents(filePath, opts);
  }

  /**
   * Find circular dependencies in the codebase
   *
   * @returns Array of cycles, each cycle is an array of file paths
   */
  findCircularDependencies(): string[][] {
    return this.graphManager.findCircularDependencies();
  }

  /**
   * Find unreferenced symbols — the RAW candidate set.
   *
   * Non-exported symbols of the given kinds with no incoming edge but
   * `contains`. That is a fact, not a claim: on this engine's own index it
   * returns ~2 500 symbols, of which about 20 are actually unreachable. The
   * rest are overrides, framework registrations, mis-resolved twins and
   * references the extractor never recorded.
   *
   * For a list anybody should act on, use `buildDeadCodeReport` from
   * `src/graph/dead-code.ts`, which applies the exclusions and counts every one
   * of them. This method is kept as-is because it is a published API.
   *
   * @param kinds - Node kinds to check (default: functions, methods, classes)
   * @returns Array of unreferenced nodes
   */
  findDeadCode(kinds?: Node['kind'][]): Node[] {
    return this.graphManager.findDeadCode(kinds);
  }

  /**
   * Get complexity metrics for a node
   *
   * @param nodeId - ID of the node
   * @returns Object containing various complexity metrics
   */
  getNodeMetrics(nodeId: string): {
    incomingEdgeCount: number;
    outgoingEdgeCount: number;
    callCount: number;
    callerCount: number;
    childCount: number;
    depth: number;
  } {
    return this.graphManager.getNodeMetrics(nodeId);
  }

  // ===========================================================================
  // Context Building
  // ===========================================================================

  /**
   * Get the source code for a node
   *
   * Reads the file and extracts the code between startLine and endLine.
   *
   * @param nodeId - ID of the node
   * @returns Code string or null if not found
   */
  async getCode(node: string | Node): Promise<string | null> {
    return this.contextBuilder.getCode(node);
  }

  /** Indexed source and include sites for copybooks named in the query. */
  findNamedCopybooks(query: string): NamedCopybook[] {
    return findNamedCopybooks(this.queries, query);
  }

  /**
   * Find relevant subgraph for a query
   *
   * Combines semantic search with graph traversal to find the most
   * relevant nodes and their relationships for a given query.
   *
   * @param query - Natural language query describing the task
   * @param options - Search and traversal options
   * @returns Subgraph of relevant nodes and edges
   */
  async findRelevantContext(
    query: string,
    options?: FindRelevantContextOptions
  ): Promise<Subgraph> {
    // Segment-vocab supplement: FTS keeps camelCase names as single tokens,
    // so a word-level query ("auto-scroll to bottom") can never reach
    // `pinFeedIfNearBottom` through search alone. Resolve the query's words
    // against name_segment_vocab (same precision rules as the prompt hook:
    // co-occurrence, else rare singles, verified against live nodes) and hand
    // the names down as dampened exact-name seeds. Callers that pass their
    // own seedNames keep them; failures degrade to no supplement.
    let seedNames = options?.seedNames;
    if (seedNames === undefined) {
      try {
        seedNames = this.getSegmentMatches(extractSegmentSearchWords(query), 8)
          .map((m) => m.name);
      } catch {
        seedNames = [];
      }
    }
    const seedNodeIds = options?.seedNodeIds ?? this.findLiteralSeedIds(query);
    return this.contextBuilder.findRelevantContext(query, { ...options, seedNames, seedNodeIds });
  }

  /**
   * Literal seeds: a storage key, flag, or event name quoted in the query is
   * never a symbol name, so resolve it through the literals table to the
   * symbols whose bodies hold it. `CODEGRAPH_LITERAL_SEEDS=0` is the ablation
   * switch; failures (pre-v10 database) degrade to no seeds. Explore's file
   * sort calls this too, so a holder file ranks as a named file. A route the
   * query spells out (`GET /api/tasks/:id`) seeds its route node the same way.
   */
  findLiteralSeedIds(query: string): string[] {
    if (process.env.CODEGRAPH_LITERAL_SEEDS === '0') return [];
    try {
      const routeIds = this.queries.findRouteNodeIdsByName(seedRouteNamesInQuery(query));
      const literalIds = this.queries.findNodeIdsByLiteral(seedLiteralsInQuery(query));
      return [...new Set([...routeIds, ...literalIds])];
    } catch {
      return [];
    }
  }

  /**
   * Build context for a task
   *
   * Creates comprehensive context by:
   * 1. Running FTS search to find entry points
   * 2. Expanding the graph around entry points
   * 3. Extracting code blocks for key nodes
   * 4. Formatting output for Claude
   *
   * @param input - Task description (string or {title, description})
   * @param options - Build options (maxNodes, includeCode, format, etc.)
   * @returns TaskContext object or formatted string (markdown/JSON)
   */
  async buildContext(
    input: TaskInput,
    options?: BuildContextOptions
  ): Promise<TaskContext | string> {
    return this.contextBuilder.buildContext(input, options);
  }

  // ===========================================================================
  // Database Management
  // ===========================================================================

  /**
   * Optimize the database (vacuum and analyze)
   */
  optimize(): void {
    this.db.optimize();
  }

  /**
   * Clear all data from the graph
   */
  clear(): void {
    this.queries.clear();
  }

  /**
   * Alias for close() for backwards compatibility.
   * @deprecated Use close() instead
   */
  destroy(): void {
    this.close();
  }

  /**
   * Completely remove CodeGraph from the project.
   * This closes the database and deletes the .CodeGraph directory.
   *
   * WARNING: This permanently deletes all CodeGraph data for the project.
   */
  uninitialize(): void {
    this.close();
    removeDirectory(this.projectRoot);
  }
}

// Default export
export default CodeGraph;
