/**
 * Reference Resolution Orchestrator
 *
 * Coordinates all reference resolution strategies.
 */

import { loadWebRoot, PROJECT_CONFIG_FILENAME } from '../project-config';
import { inferPhpWebRoots, phpWebRootSnapshot } from './php-web-root';
import { PHP_DOCUMENT_ROOT } from '../extraction/languages/php';
import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'node:crypto';
import { stripCommentsForRegex } from './strip-comments';
import { Binding, Language, Node, UnresolvedReference, Edge } from '../types';
import { QueryBuilder } from '../db/queries';
import {
  UnresolvedRef,
  ResolvedRef,
  ResolutionResult,
  KernelResolveStats,
  ResolutionContext,
  FrameworkResolver,
  CrossFileNodes,
  ImportMapping,
  isSupertypeTarget,
  isInheritanceRef,
  isImportableKind,
  CPP_DEFINE_SIGNATURE,
} from './types';
import { isBindingReceiverCall,  crossesKnownFamily, crossesCodeBoundary, resolveAmbiguousNameCeiling, sameLanguageFamily} from './gates';
import { isExternalImport, resolveImportPath, packageJsonMain, importMappingsFromBindings, CPP_COMPILE_DB_FILES, loadCppIncludeDirsFromCompileDB, loadCppIncludeDirsHeuristic, readCompileDbIncludeDirs, isBoundToOutOfRepoImport, importBindingTail, clearImportResolverMemos, ESM_IMPORT_LANGUAGES, jsModuleFile } from './import-resolver';
import { gateSwiftTypeTarget, clearSwiftTypeVisibility } from './swift-type-visibility';
import { gateTypeParameter, clearTypeParameterMemos } from './type-parameters';
import { gateRustScope, clearRustScopeMemos } from './rust-scope';
import { gateSuperSelfCall } from './super-self';
import { gatePascalCall } from './pascal-scope';
import { resurrectRefFromDroppedEdge } from './resurrect-ref';
import { GO_TYPE_KINDS, isGoBareName, isGoUnknownQualified, goTypePositionTarget, goDotImportedSupertype } from './go-type-visibility';
import { POOL_START_WAIT_MS, ResolverPool, minRefsForBulkLoad, minRefsForPool, poolStartSettled } from './resolver-pool';
import { resolveAliasBinding } from './alias-binding';
import { cargoManifestFields, readCargoWorkspaceCrateMap } from './frameworks/cargo-workspace';
import { detectFrameworksWithSkips, getAllFrameworkResolvers, getResolvingFrameworks } from './frameworks';
import { clearDeclaredDependencies } from './frameworks/package-deps';
import { collectSynthesisInputs, MAIN_RETRY_MAX_NODES, synthesizeCallbackEdges, type SynthesisOutput } from './callback-synthesizer';
import { createYielder, type MaybeYield } from './cooperative-yield';
import { FlowChange, planParameterFlows } from './parameter-flow';
import { MAX_SOURCE_FILE_SIZE_BYTES, readRegularFileSync, readSourceText, withoutLongRuns } from '../file-limits';
import { aliasConfigFields, loadProjectAliases, loadScopedAliases, scopedAliasesForFile, type AliasMap, type AliasScope } from './path-aliases';
import { findGoModuleForImport, goModulePackageDir, loadGoModule, type GoModule } from './go-module';
import { loadWorkspacePackagesAndManifests, workspaceFingerprint, workspacePackageDirOf, type ManifestDiscovery, type WorkspacePackages } from './workspace-packages';
import { logDebug } from '../errors';
import { escapesRoot, lexicalPathWithinRoot, safeJsonParse } from '../utils';
import { builtinModules } from 'module';
import { parse as parseJsonc } from 'jsonc-parser';
const NODE_BUILTINS = new Set(builtinModules);
import { getKernel, type KernelResolverLike, type ResolveRefIn, type ResolveOutcome } from '../extraction/kernel/loader';
import { iterateWithoutObjectDataMembers, withoutObjectDataMembers } from './object-members';
import { LRUCache } from './lru-cache';
import { SynthSkips, SYNTH_SKIPS_VERSION } from './synth-skips';
import { readDirEntries } from '../directory';
import { clearRubyFlowScopeMemos } from './ruby-flow-scope';

// SUPERTYPE_TARGET_KINDS (the kinds an extends/implements edge may TARGET)
// lives in ./types — the name-matcher needs the same set to restrict its
// candidate pool before ranking. It is deliberately wider than
// SUPERTYPE_BEARING_KINDS above, which is about the DECLARING side.

/** Below this many refs a sync's kernel looks nodes up by query instead of
 *  loading the whole node table: the load is a fixed cost that per-name
 *  queries only overtake near 16k refs (measured on ktor, ledger §5.74). */
const SYNC_NODE_TABLE_MIN_REFS = 15_000;
/** The load costs per node and the queries per ref, so the crossover scales
 *  with the graph: ktor's 49.7k nodes cross near 16k refs (0.32 refs per
 *  node). A small project's full index (gin: 3k nodes, 13.6k refs) is far
 *  past it and loads the table. */
const SYNC_NODE_TABLE_REFS_PER_NODE = 0.3;
/** Refs per kernel `resolveChunk` call on the list paths. */
const KERNEL_CHUNK = 500;

type KernelStats = Required<KernelResolveStats>;

/**
 * Cache size limits. Each per-resolver cache is bounded so memory
 * stays flat on large codebases (20k+ files). Sizes were chosen to
 * cover the working set for typical resolution batches without
 * exceeding a few hundred MB worst-case. Override via the env var
 * `CODEGRAPH_RESOLVER_CACHE_SIZE` (single integer applied to all
 * caches) when tuning for very large or very small projects.
 */
const DEFAULT_CACHE_LIMIT = 5_000;
function resolveCacheLimit(): number {
  const raw = process.env.CODEGRAPH_RESOLVER_CACHE_SIZE;
  if (!raw) return DEFAULT_CACHE_LIMIT;
  const parsed = Number.parseInt(raw, 10);
  if (Number.isFinite(parsed) && parsed > 0) return parsed;
  return DEFAULT_CACHE_LIMIT;
}

/** C/C++ `Type(...)` that resolved to the class: keep `calls` on a constructor. */
function cppConstructorForType(type: Node, queries: QueryBuilder): Node | null {
  if (type.language !== 'cpp' && type.language !== 'c') return null;
  const suffix = `::${type.name}::${type.name}`;
  const exact = `${type.qualifiedName}::${type.name}`;
  const ctors = queries.getNodesByName(type.name).filter((n) =>
    n.kind === 'method' &&
    n.filePath === type.filePath &&
    n.language === type.language &&
    (n.qualifiedName === exact || n.qualifiedName.endsWith(suffix) || n.qualifiedName === `${type.name}::${type.name}`)
  );
  return ctors[0] ?? null;
}

// Re-export types
export * from './types';
export { hasSynthesisPattern, isJsxChildCandidate, mayFeedSynthesis } from './callback-synthesizer';
export { aliasMayName } from './const-alias-synthesizer';
export { SYNTH_SKIPS_VERSION } from './synth-skips';

/**
 * The module-config files at the project root a resolver reads, present or not
 * (#2977): `codegraph.json` for its PHP `webRoot` (#3298).
 */
const MODULE_CONFIG_ROOT_FILES = ['tsconfig.json', 'jsconfig.json', 'tsconfig.base.json', 'go.mod', 'Cargo.toml', 'package.json', ...CPP_COMPILE_DB_FILES, PROJECT_CONFIG_FILENAME] as const;

/**
 * Project-relative config path → `<digest>@<stamp>`: a digest of what
 * resolution reads from it (see `moduleConfigDigest`) and the stamp of the file
 * it was read from (see `moduleConfigEntry`), 'absent' for one not there. An
 * older engine wrote the digest alone. A leading PARTLY_FOLLOWED marks a
 * folder's package.json that only some of the folder's importers were resolved by.
 */
export type ModuleConfigSnapshot = Record<string, string>;

/**
 * Before the digest of a package.json a scoped sync met first. The files that
 * sync read follow its `main`, and an edit to it re-opens them. The folder's
 * other importers were resolved without it, so a full sync, which looks for
 * every manifest, takes it for one it had not seen and re-opens those too.
 */
const PARTLY_FOLLOWED = '?';

/** A stored snapshot's files (see `getModuleConfigSnapshot`); an index without one, or one an older engine wrote, has none. */
export function parseModuleConfigSnapshot(stored: string | null): ModuleConfigSnapshot {
  if (!stored) return {};
  try {
    const parsed = JSON.parse(stored) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed as Record<string, unknown>).filter(([, v]) => typeof v === 'string')) as ModuleConfigSnapshot;
  } catch {
    return {};
  }
}

/** Whether a file's imports can load a folder by its package.json's `main`. */
export function isModuleScript(file: string): boolean {
  return /\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/i.test(file);
}

/** Each of `files` (absolute) as the project sees it now, keyed by its project-relative path. */
function moduleConfigSnapshot(projectRoot: string, files: Iterable<string>, previous: ModuleConfigSnapshot): ModuleConfigSnapshot {
  const snapshot: ModuleConfigSnapshot = {};
  for (const abs of files) {
    const rel = path.relative(projectRoot, abs).replace(/\\/g, '/');
    // A config outside the project (an `extends` into node_modules or a parent
    // folder) is read where it is; the key stays relative so the index moves.
    snapshot[rel] = moduleConfigEntry(abs, previous[rel], projectRoot);
  }
  return snapshot;
}

/**
 * One file's snapshot entry. Every sync looks at these files, so one whose
 * modified time and size haven't moved keeps the digest it has and isn't read:
 * a compile database runs to megabytes, and a Cargo workspace to a manifest per
 * crate.
 */
function moduleConfigEntry(abs: string, previous: string | undefined, projectRoot: string): string {
  let stat: fs.Stats | undefined;
  try {
    stat = fs.statSync(abs, { throwIfNoEntry: false });
  } catch { /* a file that can't be looked at is not there */ }
  // (A FIFO under one of these names would park the read.)
  if (!stat?.isFile()) return 'absent';
  const stamp = `${stat.mtimeMs}:${stat.size}`;
  return previous?.endsWith(`@${stamp}`) ? previous : `${moduleConfigDigest(abs, projectRoot)}@${stamp}`;
}

/**
 * A digest of what resolution reads from one config file, 'absent' for one not
 * there: a go.mod's module path, a tsconfig / jsconfig's `extends`, `baseUrl`
 * and `paths`, what a Cargo manifest declares (see cargoManifestFields), the
 * include directories a compile database names, a package.json's `main`, which
 * an import of its folder loads. Not of its bytes: a dependency
 * bump, a `strict` flag or a build that writes its database again moves no
 * import, and would re-open every one.
 */
function moduleConfigDigest(abs: string, projectRoot: string): string {
  if (!fs.existsSync(abs)) return 'absent';
  const file = path.basename(abs);
  // A codegraph.json counts for its `webRoot` alone. One that sets none reads
  // as no file, so writing one to `exclude` a folder, or a snapshot from before
  // it counted, re-opens nothing.
  if (file === PROJECT_CONFIG_FILENAME) {
    const webRoot = loadWebRoot(path.dirname(abs));
    return webRoot === null ? 'absent' : createHash('sha256').update(`webRoot=${webRoot}`).digest('hex').slice(0, 16);
  }
  // A manifest without a `main` says no more than one that is not there.
  const main = file === 'package.json' ? packageJsonMain(readText(abs)) : null;
  if (file === 'package.json' && !main) return 'absent';
  const read = main ?? (file === 'go.mod'
    ? loadGoModule(path.dirname(abs))?.modulePath ?? ''
    : file === 'Cargo.toml' ? cargoManifestFields(readText(abs))
    : file === 'compile_commands.json' ? (readCompileDbIncludeDirs(abs, projectRoot) ?? []).join('\n')
    : aliasConfigFields(abs) ?? '');
  return createHash('sha256').update(read).digest('hex').slice(0, 16);
}

/** A config file's text, '' for one that can't be read or is over the source size limit. */
function readText(abs: string): string {
  try {
    return readSourceText(abs) ?? '';
  } catch {
    return '';
  }
}

/** The files of `now` whose digest differs from `was`'s; a stamp alone moved nothing. */
export function changedModuleConfigs(was: ModuleConfigSnapshot, now: ModuleConfigSnapshot): string[] {
  const digest = (entry: string): string => entry.split('@')[0]!;
  // A snapshot from before manifests and compile databases counted says nothing about them.
  const buildFilesKnown = 'Cargo.toml' in was;
  return Object.keys(now).filter((rel) =>
    (buildFilesKnown || !/(?:^|\/)(?:Cargo\.toml|compile_commands\.json)$/.test(rel)) &&
    digest(was[rel] ?? 'absent') !== digest(now[rel]!));
}

/**
 * The languages whose imports a changed config file governs: the ES-module
 * family for a tsconfig / jsconfig or a package.json, Go for a go.mod, Rust for a Cargo manifest,
 * C and C++ for a compile database.
 */
export function moduleConfigLanguages(changed: readonly string[]): Set<Language> {
  const languages = new Set<Language>();
  for (const rel of changed) {
    if (/(?:^|\/)go\.mod$/.test(rel)) languages.add('go');
    else if (rel === PROJECT_CONFIG_FILENAME) languages.add('php');
    else if (/(?:^|\/)Cargo\.toml$/.test(rel)) languages.add('rust');
    else if (/(?:^|\/)compile_commands\.json$/.test(rel)) for (const language of ['c', 'cpp'] as const) languages.add(language);
    else for (const language of ESM_IMPORT_LANGUAGES) languages.add(language);
  }
  return languages;
}

/**
 * Reference Resolver
 *
 * Orchestrates reference resolution using multiple strategies.
 */
/** Kinds whose `extends`/`implements` edges name a supertype (read by getSupertypes). */
const SUPERTYPE_DECLARING_KINDS = new Set<Node['kind']>([
  'class', 'struct', 'interface', 'trait', 'protocol', 'enum',
]);

/** What a Pascal typecast's name resolves to: `TFoo(x)` casts, it doesn't call (see createEdges). */
const PASCAL_CAST_TARGET_KINDS: ReadonlySet<string> = new Set(['class', 'struct', 'interface', 'enum', 'type_alias']);

/** Worker threads a sync's synthesis passes run on, beside the main thread. */
const SYNTHESIS_WORKERS = 2;

/**
 * Indexed files from which a sync starts them. On supabase (10,700 files) they
 * take a tenth off the passes for 190 MB, on n8n (24,000) two fifths.
 */
const MIN_FILES_FOR_SYNTHESIS_WORKERS = 10_000;

/** The values a TypeScript type may share its name with in its file, which a call or `new` of the name means. */
const TYPE_COMPANION_VALUE_KINDS: ReadonlySet<string> = new Set(['function', 'class', 'component', 'constant', 'variable']);

export class ReferenceResolver {
  private projectRoot: string;
  private queries: QueryBuilder;
  private context: ResolutionContext;
  private frameworks: FrameworkResolver[] = [];
  /** `frameworks` narrowed to those that resolve each reference language (see getResolvingFrameworks). */
  private frameworksByLanguage = new Map<Language, FrameworkResolver[]>();
  // Chained static-factory/fluent call refs the first pass couldn't resolve,
  // collected in-memory and left pending in the DB until the post-pass
  // finishes, so a restart can recover the queue (#1577). Drained by
  // resolveChainedCallsViaConformance
  // once implements/extends edges exist, to resolve methods on a supertype the
  // receiver conforms to (#750).
  private deferredChainRefs: UnresolvedRef[] = [];
  // `this.<member>` function-as-value refs whose member is NOT on the
  // enclosing class itself — possibly inherited. Collected in-memory for the
  // same reason as deferredChainRefs and drained by
  // resolveDeferredThisMemberRefs once implements/extends edges exist (#808).
  private deferredThisMemberRefs: UnresolvedRef[] = [];
  private deferredRowIds = new Set<number>();
  // All per-resolver caches are LRU-bounded. Previously these were
  // unbounded Maps that grew with every distinct lookup and OOM'd on
  // codebases with 20k+ files (see issue: unbounded cache growth).
  private nodeCache: LRUCache<string, Node[]>; // per-file node cache
  private fileCache: LRUCache<string, string | null>; // per-file content cache
  private importMappingCache: LRUCache<string, ImportMapping[]>;
  private bindingsCache: LRUCache<string, Binding[]>; // file → bindings rows
  private nameCache: LRUCache<string, Node[]>; // name → nodes cache
  private qualifiedNameCache: LRUCache<string, Node[]>; // qualified_name → nodes cache
  private fileLinesCache: LRUCache<string, string[] | null>; // file → split lines cache
  // id → node for the resolver's own point reads. Every resolved reference
  // re-reads its target a few times (kind gate, language gate, alias
  // following, edge creation) and targets recur ~5× on large repos; the query
  // layer's cache is too small for that working set. Same stable window as the
  // name caches above; absent ids are not cached.
  private nodeByIdCache: LRUCache<string, Node>;
  // Node kinds are a small fixed set (~24), so this is a plain Map, not an LRU.
  // getNodesByKind returns the FULL node list for a kind; it was previously
  // uncached — a per-ref `SELECT * FROM nodes WHERE kind=?` + row-mapping. Called
  // for every dotted call ref by the Spring resolver (constants) and every
  // `hook_` ref by the Drupal resolver (functions), that scan dominated
  // resolution on large repos (#1180). The node set is stable within a
  // resolution pass (same lifetime assumption as nameCache); clearCaches() resets
  // it between passes. Callers must treat the returned array as read-only.
  private nodesByKindCache = new Map<Node['kind'], Node[]>();
  // Filesystem existence probes behind context.fileExists (paths not in knownFiles).
  private fileExistsMemo = new Map<string, boolean>();
  private knownFiles: Set<string> | null = null;
  // Node names, the exact match getNodesByName makes; warmCaches loads it,
  // isAbsentName answers from it. Unloaded, no name is absent.
  private knownNames: Set<string> | null = null;
  // name.toLowerCase() → nodes, for the case-insensitive name lookups the
  // Pascal/VB.NET receivers make. Same stable window as nameCache.
  private lowerNameCache: LRUCache<string, Node[]>;
  // lang Type::method → matching method nodes, behind context.getMethodMatches.
  private methodMatchCache: LRUCache<string, Node[]>;
  // Per-(language, methodName) owner index for getMethodMatches: buckets a
  // method name's candidates by their qualifiedName's last two segments so a
  // (type, method) query is a lookup instead of an O(candidates) filter per
  // methodMatchCache miss. Derived purely from node rows (stable through the
  // resolution loop, same window nameCache relies on); dropped in clearCaches.
  private methodOwnerIndexCache = new Map<string, Map<string, Node[]>>();
  // `getAllFiles` for the context: the framework detectors and synthesis
  // passes call it dozens of times per sync, each a full `files` read. Same
  // lifetime as nodesByKindCache; callers get a copy, so they may sort it.
  private allFilesCache: string[] | null = null;
  private cachesWarmed = false;
  // tsconfig/jsconfig path-alias map. `undefined` = not yet computed,
  // `null` = computed and absent. Treated as immutable for the
  // resolver's lifetime; callers re-create the resolver if config changes.
  private projectAliases: AliasMap | null | undefined = undefined;
  private aliasScopes: AliasScope[] | undefined = undefined;
  // go.mod module path. Same lazy/immutable convention as projectAliases.
  private goModuleByDir = new Map<string, GoModule | null>();
  private goModules: GoModule[] | null = null;
  /**
   * Per folder holding a `$_SERVER['DOCUMENT_ROOT']` include: the PHP web root the
   * project's includes agree on, or null. Read from the graph, so it lives for
   * one pass: clearCaches drops it.
   */
  private phpWebRoots: Map<string, string | null> | null = null;
  private goPackageDirs = new Map<string, string | null>();
  // Monorepo workspace member packages. Same lazy/immutable convention.
  private workspacePackages: WorkspacePackages | null | undefined = undefined;
  // The walk that found the manifests the map above was read from, or null
  // when it was read from a list a sync knew (see readManifestsAt).
  private workspaceDiscovery: ManifestDiscovery | null = null;
  // Where the manifests are while a sync knows it (see readManifestsAt), else null.
  private knownManifests: readonly string[] | null = null;
  // The Cargo workspace's crates and the include directories a compile
  // database names (null: the project has none). Same lazy convention: read
  // once, whatever the size of the workspace or the database, and dropped by
  // resetModuleConfig when the module-config snapshot says they moved.
  private cargoCrates: Map<string, string> | undefined = undefined;
  private compileDbIncludeDirs: string[] | null | undefined = undefined;
  // The include directories of a project with no compile database, found by
  // listing its top folders: read again when files come or go (getModuleConfigSnapshot).
  private layoutIncludeDirs: string[] | undefined = undefined;
  // The tsconfig / jsconfig files (their `extends` chains included) and go.mod
  // files the maps above were read from, as absolute paths. A sync compares
  // what they say now with what the index was resolved by (#2977).
  private moduleConfigFiles = new Set<string>();

  constructor(projectRoot: string, queries: QueryBuilder) {
    this.projectRoot = projectRoot;
    this.queries = queries;

    const limit = resolveCacheLimit();
    // The content cache is heavier (full file text), so we give it a
    // smaller budget than the metadata caches.
    const contentLimit = Math.max(64, Math.floor(limit / 5));
    this.nodeCache = new LRUCache(limit);
    this.fileCache = new LRUCache(contentLimit);
    this.importMappingCache = new LRUCache(limit);
    this.bindingsCache = new LRUCache(limit);
    this.nameCache = new LRUCache(limit);
    this.qualifiedNameCache = new LRUCache(limit);
    // Split-lines arrays are heavier than content strings; refs arrive
    // file-ordered, so a small cache still hits nearly always.
    this.fileLinesCache = new LRUCache(contentLimit);
    this.nodeByIdCache = new LRUCache(Math.max(limit * 4, 20_000));
    this.lowerNameCache = new LRUCache(limit);
    this.methodMatchCache = new LRUCache(limit);

    this.context = this.createContext();
  }

  /**
   * Initialize the resolver (detect frameworks, etc.)
   */
  /**
   * `persist: false` on a read-only connection: reuse detection skips without writing them.
   * `frameworks` are the names detection gave in this process's main thread, for
   * a worker starting on the same index: a detector may read every source file
   * (Spring, in a project with none of it), and each worker doing that again
   * added up.
   */
  initialize(persist = true, frameworks?: readonly string[]): void {
    // A full index resolves by the package.json files on disk now, as the
    // fingerprint it stamps says, even in a process that read them earlier.
    this.workspacePackages = undefined;
    this.workspaceDiscovery = null;
    this.knownManifests = null;
    this.cargoCrates = undefined;
    this.compileDbIncludeDirs = undefined;
    this.layoutIncludeDirs = undefined;
    // Detection reads through the caches (file contents, existence probes,
    // declared dependencies): clear them first, or a process that read the
    // manifests earlier detects by what they said then (#2519).
    this.clearCaches();
    this.frameworksByLanguage.clear();
    this.frameworks = frameworks
      ? getAllFrameworkResolvers().filter((f) => frameworks.includes(f.name))
      : detectFrameworksWithSkips(this.context, this.queries, { persist });
  }

  /** The detected frameworks whose `resolve()` reads a reference written in `language`. */
  private frameworksFor(language: Language): FrameworkResolver[] {
    let frameworks = this.frameworksByLanguage.get(language);
    if (!frameworks) {
      frameworks = getResolvingFrameworks(this.frameworks, language);
      this.frameworksByLanguage.set(language, frameworks);
    }
    return frameworks;
  }

  /**
   * Run each framework resolver's cross-file finalization pass and persist
   * the returned node updates. Idempotent — safe to call after every indexAll
   * and every incremental sync. Returns the number of nodes updated.
   *
   * Caches are cleared before/after so the post-extract pass sees fresh DB
   * state and downstream queries see the updated names.
   */
  runPostExtract(): number {
    let updated = 0;
    this.clearCaches();
    // A pass that opens the kernel through resolveImport must not leave its
    // small-lookup mode behind for the resolution run that follows.
    const kernelWasOpen = !!this.kernelResolver;
    // Content-only skips let a pass that scans every file for a registration
    // re-read only the files that changed since it last found none there.
    const skips = new SynthSkips(() => this.queries.loadSynthSkips(SYNTH_SKIPS_VERSION));
    const context = { ...this.context, synthSkips: skips };
    for (const fw of this.frameworks) {
      if (!fw.postExtract) continue;
      try {
        const nodes = fw.postExtract(context);
        for (const node of nodes) {
          this.queries.updateNode(node);
          updated++;
        }
      } catch (err) {
        logDebug(`Framework '${fw.name}' postExtract failed`, {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    for (const fw of this.frameworks) {
      if (!fw.crossFileNodes) continue;
      try {
        const result = fw.crossFileNodes(this.context);
        updated += this.queries.runInTransaction(() => this.reconcileCrossFileNodes(result));
      } catch (err) {
        logDebug(`Framework '${fw.name}' crossFileNodes failed`, {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    const rows = skips.take();
    if (rows.length > 0) {
      try {
        this.queries.saveSynthSkips(SYNTH_SKIPS_VERSION, rows);
      } catch {
        // Skips are an optimization; never fail the pass over them.
      }
    }
    if (!kernelWasOpen) this.closeKernel();
    if (updated > 0) this.clearCaches();
    return updated;
  }

  /**
   * Bring a framework's cross-file nodes in line with what it wants now:
   * insert the new ones with their references (pending, for the resolution
   * that follows), rename the ones whose name changed, and remove the ones it
   * no longer wants. A removed node's incoming resolution edges go back to
   * being the references that made them, exactly as when a file is deleted,
   * so they rebind elsewhere or park as failed. Unchanged nodes are not
   * touched, so their edges survive. Returns the number of nodes changed.
   */
  private reconcileCrossFileNodes(result: CrossFileNodes): number {
    const wanted = new Map<string, Node>();
    for (const node of result.nodes) if (result.owns(node)) wanted.set(node.id, node);
    const existing = new Map<string, Node>();
    for (const node of this.queries.getNodesByKind(result.kind)) if (result.owns(node)) existing.set(node.id, node);
    let changed = 0;
    for (const [id, old] of existing) {
      if (wanted.has(id)) continue;
      const refs = this.queries.getCrossFileIncomingEdgesWithTarget(old.filePath, true)
        .filter((e) => e.target === id)
        .map((e) => resurrectRefFromDroppedEdge(e))
        .filter((r): r is UnresolvedReference => r !== null);
      if (refs.length > 0) this.queries.insertUnresolvedRefsBatch(refs);
      this.queries.deleteNode(id);
      changed++;
    }
    const added: Node[] = [];
    for (const [id, node] of wanted) {
      const old = existing.get(id);
      if (!old) added.push(node);
      else if (old.name !== node.name || old.qualifiedName !== node.qualifiedName) {
        this.queries.updateNode(node);
        changed++;
      }
    }
    if (added.length > 0) {
      this.queries.insertNodes(added);
      const ids = new Set(added.map((n) => n.id));
      this.queries.insertUnresolvedRefsBatch(result.references.filter((r) => ids.has(r.fromNodeId)));
      changed += added.length;
    }
    return changed;
  }

  /**
   * Put back in the pending set the route references whose answer reads a
   * module in `changedFilePaths` (`FrameworkResolver.lazyModules`), for a
   * sync's resolution sweep. Returns the number put back.
   *
   * A route that renders a same-file `const Docs = lazy(() =>
   * import('./pages/Docs'))` binds to the declaration while the module is
   * missing, and nothing revisited it once the module was added: the
   * reference had resolved, so it was never parked for the failed-ref retry,
   * and the rebind of the names a sync defines (CG-33) reaches it only when
   * the module's component is named like the declaration. An edit that gives
   * the module its default export, or moves it to another component, changes
   * the answer the same way: a route's edge follows its old target through
   * the module's re-index. So does a page behind a barrel the module
   * forwards. References written in a changed file were resolved against the
   * new files already.
   */
  reopenRouteModuleReaders(changedFilePaths: readonly string[]): number {
    const readers = this.frameworks.filter((f) => f.lazyModules);
    if (readers.length === 0 || changedFilePaths.length === 0) return 0;
    const changed = new Set(changedFilePaths);
    const edgeIds: number[] = [];
    const refs: UnresolvedReference[] = [];
    for (const edge of this.queries.getRouteEdgesMovedBy(changedFilePaths)) {
      const ref = resurrectRefFromDroppedEdge(edge);
      if (!ref) continue;
      const asked: UnresolvedRef = { ...ref, filePath: edge.sourceFilePath, language: edge.sourceLanguage };
      const reads = readers.some((f) => f.lazyModules!(asked, this.context).some((file) => changed.has(file)));
      if (!reads) continue;
      edgeIds.push(edge.edgeId);
      refs.push(ref);
    }
    if (refs.length > 0) this.queries.replaceResolutionEdgesWithUnresolvedRefs(edgeIds, refs);
    return refs.length;
  }

  /**
   * Pre-build lightweight caches for resolution.
   * Node lookups are now handled by indexed SQLite queries instead of
   * loading all nodes into memory (which caused OOM on large codebases).
   * We cache the set of known symbol names for fast pre-filtering.
   */
  warmCaches(): void {
    if (this.cachesWarmed) return;
    this.knownFiles = new Set(this.queries.getAllFilePaths());
    this.knownNames = new Set(this.queries.getAllNodeNames());
    this.cachesWarmed = true;
  }

  /**
   * Re-run dynamic-edge synthesis over the current graph. The full index runs
   * it at the end of resolution; an incremental sync resolves only the changed
   * files and calls this afterwards, so the edges a changed file wires up come
   * back. Inserts are idempotent (INSERT OR IGNORE on the edge identity).
   */
  /**
   * Completed synthesis passes at the end of {@link resolveAndPersistBatched}.
   * A sync compares it across its orphan sweep to tell whether that pass
   * already refreshed the synthesized edges.
   */
  synthesisRuns = 0;

  /** Edges the last completed synthesis emitted; sync reconciles stored
   * synthesized rows against it instead of deleting them all first. */
  lastSynthesizedEdges: Edge[] = [];

  /**
   * The two worker threads {@link resynthesize} hands passes to. Null on a small
   * project, where a thread takes longer to start than the passes do, and where
   * {@link ResolverPool.preflight} finds no room for them.
   */
  private startSynthesisWorkers(): ResolverPool | null {
    if (this.context.getAllFiles().length < MIN_FILES_FOR_SYNTHESIS_WORKERS) return null;
    // Past this a pass that runs out of memory must not run on two threads in turn.
    if (this.queries.getNodeCount() > MAIN_RETRY_MAX_NODES) return null;
    const dbPath = this.queries.getDatabasePath();
    const room = dbPath ? ResolverPool.preflight(dbPath) : null;
    if (!dbPath || room === null) return null;
    const workers = ResolverPool.spawn(Math.min(SYNTHESIS_WORKERS, room));
    workers?.open(dbPath, this.projectRoot, null, false, this.getDetectedFrameworks());
    return workers;
  }

  async resynthesize(onProgress?: (done: number, total: number) => void, backpressure?: () => Promise<void> | null): Promise<number> {
    // Before the workers start: their reads would keep a checkpoint from ending.
    await backpressure?.();
    this.clearCaches();
    const tagReads = new Set<string>();
    const emitted: SynthesisOutput = { tagReads };
    const workers = this.startSynthesisWorkers();
    let edges: number;
    try {
      edges = await synthesizeCallbackEdges(this.queries, this.context, onProgress, workers, undefined, emitted);
    } finally {
      await workers?.destroy();
    }
    this.synthesisRuns++;
    this.lastSynthesizedEdges = emitted.edges ?? [];
    // Each sync lists the files it stores that feed a pass, so only the files
    // tags are read through can be new here.
    if (this.queries.synthesisInputsStale()) this.queries.replaceSynthesisInputs(collectSynthesisInputs(this.context));
    else this.queries.addSynthesisInputs([...tagReads]);
    this.queries.setSynthesisPending(false);
    return edges;
  }

  /** `queries.getNodeById` through the resolver's own id → node cache. */
  private nodeById(id: string): Node | null {
    const cached = this.nodeByIdCache.get(id);
    if (cached !== undefined) return cached;
    const node = this.queries.getNodeById(id);
    if (node) this.nodeByIdCache.set(id, node);
    return node;
  }

  /**
   * Clear internal caches
   */
  clearCaches(): void {
    this.phpWebRoots = null;
    this.kernelResolver?.clearPythonModuleCaches();
    this.nodeCache.clear();
    this.fileCache.clear();
    this.importMappingCache.clear();
    this.bindingsCache.clear();
    this.nameCache.clear();
    this.qualifiedNameCache.clear();
    this.fileLinesCache.clear();
    this.nodeByIdCache.clear();
    this.nodesByKindCache.clear();
    this.fileExistsMemo.clear();
    this.knownFiles = null;
    this.knownNames = null;
    this.lowerNameCache.clear();
    this.methodMatchCache.clear();
    this.methodOwnerIndexCache.clear();
    this.goModules = null;
    this.goPackageDirs.clear();
    this.goModuleByDir.clear();
    this.allFilesCache = null;
    this.manifestScopes.clear();
    this.cachesWarmed = false;
    // The import-resolver's per-context memos assume the
    // same stable window as the caches above — drop them together.
    if (this.context) {
      clearImportResolverMemos(this.context);
      clearSwiftTypeVisibility(this.context);
      clearTypeParameterMemos(this.context);
      clearRustScopeMemos(this.context);
      clearRubyFlowScopeMemos(this.context);
      clearDeclaredDependencies(this.context);
    }
  }

  private nearestGoModule(dir: string): GoModule | null {
    const walked: string[] = [];
    let found: GoModule | null | undefined;
    for (;;) {
      found = this.goModuleByDir.get(dir);
      if (found !== undefined) break;
      walked.push(dir);
      found = loadGoModule(path.join(this.projectRoot, dir));
      if (found) this.moduleConfigFiles.add(path.join(this.projectRoot, dir, 'go.mod'));
      if (found || dir === '') break;
      dir = goDirOf(dir);
    }
    for (const d of walked) this.goModuleByDir.set(d, found);
    return found;
  }

  /**
   * The project's Go modules: the root `go.mod`'s, and the nearest `go.mod`
   * of every directory holding an indexed `.go` file — so an ignored or
   * vendored tree, which holds no indexed file, adds none, and nothing walks
   * the disk. The go tool ignores `testdata/` and `_`/`.`-prefixed
   * directories, so a module there serves only its own files (#2322).
   */
  private getGoModules(): GoModule[] {
    if (this.goModules) return this.goModules;
    const dirs = new Set<string>(['']);
    for (const file of this.knownFiles ?? this.queries.getAllFilePaths()) {
      if (file.endsWith('.go')) dirs.add(goDirOf(file));
    }
    const modules = new Set<GoModule>();
    for (const dir of dirs) {
      const mod = this.nearestGoModule(dir);
      if (mod) modules.add(mod);
    }
    this.goModules = [...modules];
    return this.goModules;
  }

  /** `readFile` through the LRU content cache (null = read failed, also cached). */
  private readFileCached(filePath: string): string | null {
    if (this.fileCache.has(filePath)) {
      return this.fileCache.get(filePath)!;
    }
    const fullPath = path.join(this.projectRoot, filePath);
    try {
      // Import resolvers may follow package metadata to an archive (`file:*.har`,
      // for example). Reject anything extraction would not accept before UTF-8
      // decoding can multiply a large binary blob into gigabytes of V8 heap.
      // Read for names, never for a megabyte of hex (see withoutLongRuns).
      const source = readSourceText(fullPath);
      const content = source === null ? null : withoutLongRuns(source);
      this.fileCache.set(filePath, content);
      return content;
    } catch (error) {
      logDebug('Failed to read file for resolution', { filePath, error: String(error) });
      this.fileCache.set(filePath, null);
      return null;
    }
  }

  /**
   * `readFileCached(filePath)?.includes(needle)` for an ASCII needle, searched
   * in the raw bytes: an ASCII byte sequence survives UTF-8 decoding
   * unchanged, and decoding is most of reading a file nobody keeps.
   */
  private fileContains(filePath: string, needle: string): boolean {
    if (this.fileCache.has(filePath)) return this.fileCache.get(filePath)?.includes(needle) ?? false;
    const fullPath = path.join(this.projectRoot, filePath);
    try {
      const stats = fs.statSync(fullPath);
      if (!stats.isFile() || stats.size > MAX_SOURCE_FILE_SIZE_BYTES) return false;
      return fs.readFileSync(fullPath).includes(needle);
    } catch {
      return false;
    }
  }

  private isIndexedFile(filePath: string): boolean {
    const normalized = filePath.replace(/\\/g, '/');
    return this.knownFiles ? this.knownFiles.has(normalized) : this.queries.getFileByPath(normalized) !== null;
  }

  /** The repository's own package name, from its root package.json; null without one. */
  /** Per directory: the package names its package.json and every enclosing one own and depend on. */
  private manifestScopes = new Map<string, { own: Set<string>; deps: Set<string> }>();

  /**
   * Is `source` a package from outside the repository? Only when the importing
   * file's package.json (or an enclosing one) declares it, or it is a Node
   * built-in or a runtime's virtual module. A specifier nothing declares is
   * an alias this resolver does not know — SvelteKit's `$lib/…`, Nuxt's
   * `~/…`, a nested app's own `@/…` — and stays the project's.
   */
  private isDeclaredOutsidePackage(source: string, fromFile: string): boolean {
    // Deno's standard library is `@std/…` from JSR.
    if (/^(?:node|bun|jsr|npm|https?):/.test(source) || source.startsWith('@std/') || NODE_BUILTINS.has(source)) return true;
    const name = source.startsWith('@') ? source.split('/').slice(0, 2).join('/') : source.split('/')[0]!;
    const normalized = fromFile.replace(/\\/g, '/');
    const scope = this.manifestScope(normalized.includes('/') ? normalized.slice(0, normalized.lastIndexOf('/')) : '');
    if (scope.own.has(name)) return false;
    if (scope.deps.has(name)) return true;
    // SvelteKit's `$app/…` and Astro's `astro:…` belong to the framework —
    // unless this repository is that framework.
    const provider = source.startsWith('astro:') ? 'astro' : /^\$(?:app|env|service-worker)(?:\/|$)/.test(source) ? '@sveltejs/kit' : null;
    return provider !== null && !scope.own.has(provider) && !this.context.getWorkspacePackages?.()?.byName.has(provider);
  }

  private manifestScope(dir: string): { own: Set<string>; deps: Set<string> } {
    const memo = this.manifestScopes.get(dir);
    if (memo) return memo;
    const parent = dir === '' ? null : this.manifestScope(dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : '');
    let scope = parent ?? { own: new Set<string>(), deps: new Set<string>() };
    try {
      const json = JSON.parse(this.context.readFile(dir ? `${dir}/package.json` : 'package.json') ?? 'null') as Record<string, unknown> | null;
      if (json && typeof json === 'object') {
        scope = { own: new Set(scope.own), deps: new Set(scope.deps) };
        if (typeof json.name === 'string' && json.name.length > 0) scope.own.add(json.name);
        for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
          const deps = json[field];
          if (!deps || typeof deps !== 'object') continue;
          for (const [dep, version] of Object.entries(deps)) {
            // `workspace:*`, `file:../shared`, `link:…`: a package in this repository.
            if (typeof version === 'string' && /^(?:workspace|file|link|portal):/.test(version)) scope.own.add(dep);
            else scope.deps.add(dep);
          }
        }
      }
    } catch { /* no or unreadable package.json */ }
    // A Deno import map names packages the same way — an entry that maps to a
    // registry or a URL, not one that maps to a path in the repository.
    for (const file of ['deno.json', 'deno.jsonc']) {
      const raw = this.context.readFile(dir ? `${dir}/${file}` : file);
      if (!raw) continue;
      const json = parseJsonc(raw) as { imports?: Record<string, unknown> } | undefined;
      const imports = json && typeof json === 'object' ? json.imports : undefined;
      if (!imports || typeof imports !== 'object') continue;
      for (const [key, target] of Object.entries(imports)) {
        if (typeof target !== 'string' || !/^(?:jsr|npm|https?):/.test(target)) continue;
        if (scope === parent) scope = { own: new Set(scope.own), deps: new Set(scope.deps) };
        scope.deps.add(key.replace(/\/$/, ''));
      }
    }
    this.manifestScopes.set(dir, scope);
    return scope;
  }

  /** The kernel's C++ lookups, as the template pass asks them (see ResolutionContext.cppTemplates). */
  private cppTemplateLookups(): NonNullable<ResolutionContext['cppTemplates']> {
    const kernel = (): KernelResolverLike => this.kernelResolver ?? this.liveKernel(1);
    const node = (id: string | null | undefined): Node | null => (id ? this.queries.getNodeById(id) : null);
    const at = (ref: UnresolvedRef): ResolveRefIn => ({
      fromNodeId: ref.fromNodeId, referenceName: ref.referenceName, referenceKind: ref.referenceKind,
      line: ref.line, column: ref.column, filePath: ref.filePath, language: ref.language,
    });
    const written = (hit: { text: string; nodeId: string } | null): { text: string; node: Node } | null => {
      const by = node(hit?.nodeId);
      return hit && by ? { text: hit.text, node: by } : null;
    };
    return {
      classWritten: (written, place, declared = false) => {
        const hit = kernel().cppClassWritten(written, place, declared);
        const cls = node(hit?.nodeId);
        return hit && cls ? { node: cls, exact: hit.exact } : null;
      },
      classMethod: (cls, name, ref) => node(kernel().cppClassMethod(cls.id, name, at(ref))),
      writtenArguments: (ref) => kernel().cppWrittenArguments(at(ref)),
      argumentTypes: (name, ref) => kernel().cppArgumentTypes(name, at(ref)),
      valueType: (name, ref) => written(kernel().cppValueType(name, at(ref))),
      aliasWritten: (name, ref) => written(kernel().cppAliasWritten(name, at(ref))),
      memberType: (cls, path, asClass, ref) => node(kernel().cppMemberType(cls.id, [...path], asClass, at(ref))),
      constructorOf: (cls, arity, ref) => node(kernel().cppConstructor(cls.id, arity, at(ref))),
      namespaceFrames: (filePath) => kernel().cppNamespaceFrames(filePath),
    };
  }

  /**
   * Create the resolution context
   */
  private createContext(): ResolutionContext {
    return {
      isNameCandidateVisible: (nodeId, ref) => {
        const kernel = this.kernelResolver ?? this.liveKernel(1);
        return kernel.isNameCandidateVisible(nodeId, {
          rowId: ref.rowId, fromNodeId: ref.fromNodeId,
          referenceName: ref.referenceName, referenceKind: ref.referenceKind,
          line: ref.line, column: ref.column, filePath: ref.filePath, language: ref.language,
        });
      },
      // The kernel's import arm; open whenever frameworks resolve refs.
      resolveImport: (ref) => {
        // postExtract runs before resolution opens a kernel; open the live one
        // (runPostExtract closes it again).
        const kernel = this.kernelResolver ?? this.liveKernel(1);
        return this.kernelVerdict(ref, kernel.resolveViaImportRef({
          rowId: ref.rowId,
          fromNodeId: ref.fromNodeId,
          referenceName: ref.referenceName,
          referenceKind: ref.referenceKind,
          line: ref.line,
          column: ref.column,
          filePath: ref.filePath,
          language: ref.language,
        }));
      },
      // The kernel's object-literal member arm, for the const-alias
      // synthesizer's `const api = { load }; const f = api.load`.
      resolveNodeMember: (nodeId, member, ref) => {
        const kernel = this.kernelResolver ?? this.liveKernel(1);
        return this.kernelVerdict(ref, kernel.resolveNodeMember(nodeId, member, {
          rowId: ref.rowId,
          fromNodeId: ref.fromNodeId,
          referenceName: ref.referenceName,
          referenceKind: ref.referenceKind,
          line: ref.line,
          column: ref.column,
          filePath: ref.filePath,
          language: ref.language,
        }));
      },
      scanFile: (filePath) => {
        if (this.fileCache.has(filePath)) return this.fileCache.get(filePath) ?? null;
        try { return readSourceText(path.join(this.projectRoot, filePath), 'latin1'); } catch { return null; }
      },
      cppTemplates: this.cppTemplateLookups(),
      // A path alias makes an import the project's only when it maps the
      // import to a file the index holds. Matching its prefix is not enough:
      // a catch-all `"*": ["./typings/*"]` matches every package, and a path
      // that exists on disk may lie in `node_modules`.
      isOutOfRepoImport: (source, fromFile, language) => {
        if (!isExternalImport(source, language, this.context, fromFile, { aliasPrefixes: false })) return false;
        const resolved = resolveImportPath(source, fromFile, language, this.context);
        if (resolved !== null && this.isIndexedFile(resolved)) return false;
        return this.isDeclaredOutsidePackage(source, fromFile);
      },
      isDeclaredPackage: (source, fromFile) => this.isDeclaredOutsidePackage(source, fromFile),
      isIndexedFile: (filePath) => this.isIndexedFile(filePath),
      getNodesInFile: (filePath: string) => {
        if (!this.nodeCache.has(filePath)) {
          this.nodeCache.set(filePath, withoutObjectDataMembers(this.queries.getNodesByFile(filePath)));
        }
        return this.nodeCache.get(filePath)!;
      },

      getNodesByName: (name: string) => {
        const cached = this.nameCache.get(name);
        if (cached !== undefined) return cached;
        const result = withoutObjectDataMembers(this.queries.getNodesByName(name));
        this.nameCache.set(name, result);
        return result;
      },

      getNodesByQualifiedName: (qualifiedName: string) => {
        const cached = this.qualifiedNameCache.get(qualifiedName);
        if (cached !== undefined) return cached;
        const result = withoutObjectDataMembers(this.queries.getNodesByQualifiedNameExact(qualifiedName));
        this.qualifiedNameCache.set(qualifiedName, result);
        return result;
      },

      // The set warmCaches loads (`SELECT DISTINCT name` via getAllNodeNames,
      // the exact match getNodesByName makes); unloaded, no name is absent.
      isAbsentName: (name: string) => this.knownNames !== null && !this.knownNames.has(name),

      getMethodMatches: (typeName: string, methodName: string, language: Language) => {
        const key = `${language} ${typeName}::${methodName}`;
        const cached = this.methodMatchCache.get(key);
        if (cached !== undefined) return cached;
        let candidates = this.nameCache.get(methodName);
        if (candidates === undefined) {
          candidates = withoutObjectDataMembers(this.queries.getNodesByName(methodName));
          this.nameCache.set(methodName, candidates);
        }
        const want = `${typeName}::${methodName}`;
        let matches: Node[];
        if (typeName.includes('::') || methodName.includes(':')) {
          // Legacy linear filter for the shapes the owner index below can't
          // key exactly: a multi-segment typeName (the endsWith test then
          // spans more than two `::` segments) and ObjC selectors (whose
          // single/empty-keyword colons defeat the segment split). Tiny
          // populations; the per-key memo above still amortizes them.
          matches = [];
          for (const m of candidates) {
            if (m.kind !== 'method') continue;
            if (!sameLanguageFamily(m.language, language)) continue;
            const qn = m.qualifiedName;
            if (qn === want || qn.endsWith(`::${want}`)) matches.push(m);
          }
        } else {
          // Owner index: the linear filter above is O(all same-named methods)
          // per CACHE MISS, and on overload-heavy landscapes the distinct
          // (type, method) key space is so large the per-key memo never
          // amortizes — Swift's `init` has tens of thousands of candidates
          // and the compiler repo measured 732µs per failing call, most of it
          // this scan (re-entered once per supertype recursion level, too).
          // Bucket each (language, methodName)'s candidates ONCE by the
          // qualifiedName's last two `::` segments — exactly the span the
          // `qn === want || qn.endsWith('::' + want)` predicate tests for a
          // segment-clean typeName — then every query is a map lookup.
          // Bucket insertion follows candidate order, so each bucket is
          // byte-identical to what the linear filter produced.
          const idxKey = `${language} ${methodName}`;
          let ownerIndex = this.methodOwnerIndexCache.get(idxKey);
          if (!ownerIndex) {
            ownerIndex = new Map<string, Node[]>();
            for (const m of candidates) {
              if (m.kind !== 'method') continue;
              if (!sameLanguageFamily(m.language, language)) continue;
              const qn = m.qualifiedName;
              const i2 = qn.lastIndexOf('::');
              if (i2 < 0) continue; // single-segment qn can never match `T::m`
              const i1 = qn.lastIndexOf('::', i2 - 1);
              const bucketKey = i1 < 0 ? qn : qn.slice(i1 + 2);
              const bucket = ownerIndex.get(bucketKey);
              if (bucket) bucket.push(m);
              else ownerIndex.set(bucketKey, [m]);
            }
            this.methodOwnerIndexCache.set(idxKey, ownerIndex);
          }
          matches = ownerIndex.get(want) ?? [];
        }
        this.methodMatchCache.set(key, matches);
        return matches;
      },

      getNodesByLowerName: (lowerName: string) => {
        const cached = this.lowerNameCache.get(lowerName);
        if (cached !== undefined) return cached;
        const result = withoutObjectDataMembers(this.queries.getNodesByLowerName(lowerName));
        this.lowerNameCache.set(lowerName, result);
        return result;
      },

      getNodeNamesOfKinds: (language, kinds) => this.queries.getNodeNamesOfKinds(language, kinds),

      rememberNode: (node: Node) => {
        if (!this.nodeByIdCache.has(node.id)) this.nodeByIdCache.set(node.id, node);
      },

      getSupertypeNodes: (id: string) => {
        const nodes: Node[] = [];
        for (const edge of this.queries.getOutgoingEdges(id, ['extends', 'implements'])) {
          const target = this.nodeById(edge.target);
          if (target) nodes.push(target);
        }
        return nodes;
      },

      getSuperclassNodes: (id: string) => {
        const nodes: Node[] = [];
        for (const edge of this.queries.getOutgoingEdges(id, ['extends'])) {
          const target = this.nodeById(edge.target);
          if (target) nodes.push(target);
        }
        return nodes;
      },

      getNodesByKind: (kind: Node['kind']) => {
        const cached = this.nodesByKindCache.get(kind);
        if (cached !== undefined) return cached;
        const result = withoutObjectDataMembers(this.queries.getNodesByKind(kind));
        this.nodesByKindCache.set(kind, result);
        return result;
      },

      // Streamed, uncached — synthesizers scan-and-filter whole kinds, and
      // both the materialized array AND the per-kind cache retention are
      // O(nodes) memory (#1212). Per-ref resolvers keep the cached array
      // variant above.
      iterateNodesByKind: (kind: Node['kind']) =>
        kind === 'field' ? iterateWithoutObjectDataMembers(this.queries.iterateNodesByKind(kind)) : this.queries.iterateNodesByKind(kind),

      fileExists: (filePath: string) => {
        // Check pre-built known files set first (O(1))
        if (this.knownFiles) {
          const normalized = filePath.replace(/\\/g, '/');
          if (this.knownFiles.has(filePath) || this.knownFiles.has(normalized)) {
            return true;
          }
        }
        // Fall back to filesystem for files not yet indexed. `path.join` does
        // not clamp, and relative-import resolution hands us paths carrying
        // `../` segments, so the probe has to be contained (#1631): a path
        // outside the root can never be an indexed project file, and the
        // `knownFiles` check above already answered for everything that is.
        // Lexical containment only: this is a per-candidate hot path, and the
        // symlink half of `validatePathWithinRoot` costs two `realpathSync`
        // calls per probe (~70x slower here). It would also be wrong to apply
        // — indexing deliberately follows in-root symlinks whose targets live
        // outside the root (#935), so only the `../` escape is refused.
        // Memoized: import resolution probes the same candidate paths (every
        // extension of a specifier) from every file that imports it, and the
        // tree does not change within a resolution pass (same window as the
        // file-content cache; dropped by clearCaches).
        const probed = this.fileExistsMemo.get(filePath);
        if (probed !== undefined) return probed;
        const fullPath = lexicalPathWithinRoot(this.projectRoot, filePath);
        let exists = false;
        if (fullPath !== null) {
          try {
            exists = fs.existsSync(fullPath);
          } catch (error) {
            logDebug('Error checking file existence', { filePath, error: String(error) });
          }
        }
        if (this.fileExistsMemo.size >= 200_000) this.fileExistsMemo.clear();
        this.fileExistsMemo.set(filePath, exists);
        return exists;
      },

      readFile: (filePath: string) => this.readFileCached(filePath),

      fileContains: (filePath: string, needle: string) => this.fileContains(filePath, needle),

      getFileLines: (filePath: string) => {
        const cached = this.fileLinesCache.get(filePath);
        if (cached !== undefined) return cached;
        const source = this.readFileCached(filePath);
        const lines = source === null ? null : source.split(/\r?\n/);
        this.fileLinesCache.set(filePath, lines);
        return lines;
      },

      getProjectRoot: () => this.projectRoot,
      withGoLocalDeclarations: async (run) => {
        const Scope = getKernel()?.GoSourceScope;
        if (!Scope) throw new Error('Go synthesis requires native source scope lookup.');
        const scopes = new LRUCache<string, import('../extraction/kernel/loader').GoSourceScopeLike | null>(32);
        return run((name, site) => {
          if (!scopes.has(site.filePath)) {
            const source = this.readFileCached(site.filePath);
            scopes.set(site.filePath, source === null ? null : new Scope(source));
          }
          const declaration = scopes.get(site.filePath)?.declarationAt(name, site.line, site.column);
          return declaration ? { line: declaration.line, column: declaration.column, type: declaration.declaredType } : null;
        });
      },

      getAllFiles: () => (this.allFilesCache ??= this.queries.getAllFilePaths()).slice(),

      listDirectories: (relativePath: string) => {
        const target = relativePath === '.' || relativePath === ''
          ? this.projectRoot
          : path.join(this.projectRoot, relativePath);
        try {
          return readDirEntries(target)
            .filter((entry) => entry.isDirectory())
            .map((entry) => entry.name);
        } catch (error) {
          logDebug('Failed to list directory for resolution', {
            relativePath,
            error: String(error),
          });
          return [];
        }
      },

      getNodeById: (id: string) => {
        return this.nodeById(id);
      },

      getSupertypes: (typeName: string, language) => {
        const supers = new Set<string>();
        for (const tn of this.context.getNodesByName(typeName)) {
          if (tn.language !== language) continue;
          // Scala singletons inherit members though they cannot be parents.
          if (!SUPERTYPE_DECLARING_KINDS.has(tn.kind) && !(language === 'scala' && tn.kind === 'module')) continue;
          for (const edge of this.queries.getOutgoingEdges(tn.id, ['extends', 'implements'])) {
            const target = this.nodeById(edge.target);
            if (target?.name && target.name !== typeName) supers.add(target.name);
          }
        }
        return [...supers];
      },

      getBindings: (filePath: string) => {
        const cached = this.bindingsCache.get(filePath);
        if (cached) return cached;
        const rows = this.queries.getBindingsByFile(filePath);
        this.bindingsCache.set(filePath, rows);
        return rows;
      },

      getImportMappings: (filePath: string) => {
        const cacheKey = filePath;
        const cached = this.importMappingCache.get(cacheKey);
        if (cached) return cached;

        // One `import` row per local name, ESM and `require` alike, from the
        // AST. Only those rows are read: the file's other bindings would be
        // built and cached here only to be dropped.
        const mappings = importMappingsFromBindings(this.queries.getImportBindingsByFile(filePath)) ?? [];
        this.importMappingCache.set(cacheKey, mappings);
        return mappings;
      },

      getProjectAliases: () => {
        if (this.projectAliases === undefined) {
          this.projectAliases = loadProjectAliases(this.projectRoot, this.moduleConfigFiles);
        }
        return this.projectAliases;
      },

      getAliasScopes: () => {
        this.aliasScopes ??= loadScopedAliases(this.projectRoot, this.context.getAllFiles(), this.moduleConfigFiles);
        return this.aliasScopes;
      },

      getScopedAliasesFor: (filePath: string) => scopedAliasesForFile(filePath, this.context.getAliasScopes!()),

      getNearestAliases: (filePath: string) =>
        scopedAliasesForFile(filePath, this.context.getAliasScopes!()) ?? this.context.getProjectAliases!() ?? null,

      getGoPackageDir: (importPath: string, fromFile?: string) => {
        const own = fromFile === undefined ? null : this.nearestGoModule(goDirOf(fromFile));
        const key = `${importPath}\0${own?.rootDir ?? ''}`;
        const hit = this.goPackageDirs.get(key);
        if (hit !== undefined) return hit;
        const mod = findGoModuleForImport(importPath, this.getGoModules().filter(m => !/(?:^|\/)(?:testdata|[_.][^/]*)(?:\/|$)/.test(path.relative(this.projectRoot, m.rootDir).split(path.sep).join('/'))), own);
        const dir = mod ? goModulePackageDir(importPath, mod, this.projectRoot) : null;
        this.goPackageDirs.set(key, dir);
        return dir;
      },

      getWorkspacePackages: () => {
        if (this.workspacePackages === undefined) {
          const { packages, discovery } = loadWorkspacePackagesAndManifests(this.projectRoot, this.knownManifests);
          this.workspacePackages = packages;
          this.workspaceDiscovery = discovery;
        }
        return this.workspacePackages;
      },

      getCppIncludeDirs: () => {
        if (this.compileDbIncludeDirs === undefined) this.compileDbIncludeDirs = loadCppIncludeDirsFromCompileDB(this.projectRoot);
        return this.compileDbIncludeDirs ?? (this.layoutIncludeDirs ??= loadCppIncludeDirsHeuristic(this.projectRoot));
      },

      getCargoCrates: () => this.readCargoCrates(),

    };
  }

  /** Find unchanged importers whose existing default-import targets moved. */
  changedDefaultExports(
    modifiedFilePaths: readonly string[],
    changedFilePaths: readonly string[],
    resolvedUpToEdgeId: number,
  ): Array<{ path: string; language: Language; was: string[] }> {
    const fresh = new Set(changedFilePaths);
    const moved: Array<{ path: string; language: Language; was: string[] }> = [];
    for (const filePath of modifiedFilePaths) {
      if (!/\.(?:[cm]?[jt]sx?)$/.test(filePath)) continue;
      const bindings = new Map<string, Set<string>>();
      for (const imp of this.queries.getImportsInto(`file:${filePath}`, filePath)) {
        if (fresh.has(imp.filePath)) continue;
        const names = bindings.get(imp.filePath) ?? new Set<string>();
        for (const binding of this.context.getImportMappings(imp.filePath, imp.language)) {
          if (binding.isDefault && this.resolveModuleFile(binding.source, imp.filePath, imp.language) === filePath) {
            names.add(binding.localName);
          }
        }
        if (names.size > 0) bindings.set(imp.filePath, names);
      }
      if (bindings.size === 0) continue;
      const language = this.queries.getFileByPath(filePath)?.language;
      if (!language) continue;
      const readsDefault = (edge: Edge & { edgeId: number; sourceFilePath: string }): boolean => {
        const name = edge.metadata?.refName;
        return typeof name === 'string' && edge.metadata?.resolvedBy === 'import' && edge.edgeId <= resolvedUpToEdgeId &&
          !edge.target.startsWith('file:') && bindings.get(edge.sourceFilePath)?.has(name) === true;
      };
      let readers: Array<Edge & { edgeId: number; sourceFilePath: string; sourceLanguage: Language }> =
        this.queries.getCrossFileIncomingEdgesWithTarget(filePath).filter(readsDefault);
      if (readers.length === 0) {
        // A forwarded default's target lives elsewhere, so sample its importers.
        readers = [...bindings].slice(0, 8)
          .flatMap(([file, names]) => this.queries.getResolutionEdgesThrough(file, [...names]))
          .filter(readsDefault);
      }
      const was = new Set<string>();
      this.holdKernel(() => {
        for (const edge of readers) {
          const ref = resurrectRefFromDroppedEdge(edge);
          if (ref && this.resolveNow(ref)?.targetNodeId !== edge.target) was.add(edge.target);
        }
      });
      if (was.size > 0) moved.push({ path: filePath, language, was: [...was] });
    }
    return moved;
  }

  /**
   * Run `work` with the live kernel open, so a loop of {@link resolveNow}
   * calls shares one native resolver. Each call otherwise opens and closes its
   * own, and the process keeps about 2.5 MB per call: 17 GB over the 7,600
   * import edges one barrel edit rescans on n8n.
   */
  holdKernel<T>(work: () => T): T {
    const opened = !this.kernelResolver;
    this.liveKernel(1);
    try { return work(); }
    finally { if (opened) this.closeKernel(); }
  }

  private withPythonKernel<T>(read: (kernel: KernelResolverLike) => T): T {
    const opened = !this.kernelResolver;
    const kernel = this.liveKernel(1);
    try { return read(kernel); }
    finally { if (opened) this.closeKernel(); }
  }

  private pythonKernelRef(ref: UnresolvedReference): ResolveRefIn {
    return {
      fromNodeId: ref.fromNodeId, referenceName: ref.referenceName,
      referenceKind: ref.referenceKind, line: ref.line, column: ref.column,
      filePath: ref.filePath ?? '', language: ref.language ?? '',
      candidates: ref.candidates ? JSON.stringify(ref.candidates) : undefined,
    };
  }

  getPythonRootFingerprint(): string {
    return this.withPythonKernel((kernel) => {
      const roots = kernel.pythonPackageRoots();
      return roots === '' ? '' : createHash('sha1').update(roots).digest('hex');
    });
  }

  /** Every folder holding a `$_SERVER['DOCUMENT_ROOT']` include → the web root inferred for it (php-web-root.ts), read once a pass. */
  private inferredPhpWebRoots(): Map<string, string | null> {
    if (this.phpWebRoots === null) {
      const prefix = `${PHP_DOCUMENT_ROOT}/`;
      const includes = this.queries.getPhpDocumentRootIncludes(prefix)
        .map((row) => ({ filePath: row.filePath, written: row.name.slice(prefix.length) }));
      this.phpWebRoots = includes.length === 0
        ? new Map()
        : inferPhpWebRoots(includes, (relPath) => this.context.fileExists(relPath));
    }
    return this.phpWebRoots;
  }

  /**
   * The web roots PHP's `$_SERVER['DOCUMENT_ROOT']` includes go under now,
   * for a sync to compare with the index's (#3298; see phpWebRootSnapshot).
   * Read again: `indexFiles` can have stored files since the last reading.
   */
  getPhpWebRootSnapshot(): string {
    this.phpWebRoots = null;
    this.fileExistsMemo.clear();
    return phpWebRootSnapshot(loadWebRoot(this.projectRoot), this.inferredPhpWebRoots());
  }

  /**
   * The module-config files the index was resolved by, with a digest of each
   * (see `moduleConfigSnapshot`): every tsconfig / jsconfig this resolver read
   * (`extends` chains included), every go.mod, and the root's candidates
   * whether present or not, so one that appears is seen too. `previous` is the
   * snapshot the index was stamped with; its files are read again, so a config
   * this process never loaded still counts. `treeMoved` says files came or went
   * since this resolver last looked: a crate under a `crates/*` member names no
   * file the snapshot holds, and a new top folder of headers can be an include
   * directory, so what is read from the tree's layout is read again. A
   * snapshot from before manifests counted has its members to learn too.
   * `folderManifests` adds each package.json beside or above an indexed script,
   * for a caller that acts on one it had not seen, or only partly followed.
   */
  getModuleConfigSnapshot(previous: string | null, treeMoved = false, folderManifests = false): ModuleConfigSnapshot {
    const was = parseModuleConfigSnapshot(previous);
    if (treeMoved || !('Cargo.toml' in was)) {
      this.cargoCrates = undefined;
      this.layoutIncludeDirs = undefined;
      this.readCargoCrates();
    }
    const files = new Set<string>(this.moduleConfigFiles);
    for (const name of MODULE_CONFIG_ROOT_FILES) files.add(path.join(this.projectRoot, name));
    if (folderManifests) for (const manifest of this.sourceFolderManifests()) files.add(manifest);
    for (const rel of Object.keys(was)) files.add(path.join(this.projectRoot, rel));
    const now = moduleConfigSnapshot(this.projectRoot, files, was);
    if (folderManifests) for (const [rel, entry] of Object.entries(now)) if (entry.startsWith(PARTLY_FOLLOWED)) now[rel] = entry.slice(1);
    return now;
  }

  /**
   * `snapshot` with the manifests it doesn't have of the folders `scripts`, the
   * files a scoped sync read, import from. One with a `main` is marked as only
   * partly followed; without one it says to every importer what no manifest does.
   */
  withPartlyFollowedManifests(snapshot: ModuleConfigSnapshot, scripts: readonly string[]): ModuleConfigSnapshot {
    const folders = new Set<string>();
    for (const { file, specifier, target } of this.queries.getImportsOfFiles(scripts)) {
      if (specifier?.startsWith('.')) folders.add(path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier)));
      // `await import('./lib')` binds no name, and is known by the file it reaches, which can be below the folder.
      if (target) for (let dir = path.posix.dirname(target); dir !== '.' && !folders.has(dir); dir = path.posix.dirname(dir)) folders.add(dir);
    }
    const added = [...folders].map((dir) => path.posix.join(dir, 'package.json')).filter((rel) => !escapesRoot(rel) && !(rel in snapshot));
    const met = moduleConfigSnapshot(this.projectRoot, added.map((rel) => path.join(this.projectRoot, rel)), {});
    const found = Object.entries(met).filter(([, entry]) => entry !== 'absent');
    return { ...snapshot, ...Object.fromEntries(found.map(([rel, entry]) => [rel, entry.startsWith('absent') ? entry : PARTLY_FOLLOWED + entry])) };
  }

  /** Every package.json in a folder at or above an indexed script, which an import of the folder can load by its `main`. */
  private sourceFolderManifests(): string[] {
    const folders = new Set<string>();
    for (const file of this.queries.getAllFilePaths()) {
      if (!isModuleScript(file)) continue;
      for (let dir = path.posix.dirname(file); dir !== '.' && !folders.has(dir); dir = path.posix.dirname(dir)) folders.add(dir);
    }
    return [...folders].map((dir) => path.join(this.projectRoot, dir, 'package.json')).filter((manifest) => fs.existsSync(manifest));
  }

  /** The Cargo workspace's crates, read from disk the first time; every member's manifest joins the snapshot. */
  private readCargoCrates(): Map<string, string> {
    if (!this.cargoCrates) {
      this.cargoCrates = readCargoWorkspaceCrateMap(this.diskContext());
      for (const dir of this.cargoCrates.values()) this.moduleConfigFiles.add(path.join(this.projectRoot, dir, 'Cargo.toml'));
    }
    return this.cargoCrates;
  }

  /** A minimal context that reads the project as it is on disk now, past every cache. */
  private diskContext(): ResolutionContext {
    const root = this.projectRoot;
    return {
      readFile: (rel: string) => {
        try { return readRegularFileSync(path.join(root, rel), 'utf-8'); } catch { return null; }
      },
      listDirectories: (rel: string) => {
        try {
          return fs.readdirSync(path.join(root, rel === '.' ? '' : rel), { withFileTypes: true })
            .filter((e) => e.isDirectory())
            .map((e) => e.name);
        } catch { return []; }
      },
    } as unknown as ResolutionContext;
  }

  /**
   * Forget the tsconfig / jsconfig alias maps and the go.mod modules this
   * resolver read, and every memo resolved through them, so the next reference
   * reads the files as they are now (#2977). The caller re-opens the imports
   * the old maps resolved.
   */
  resetModuleConfig(): void {
    this.projectAliases = undefined;
    this.aliasScopes = undefined;
    this.cargoCrates = undefined;
    this.compileDbIncludeDirs = undefined;
    this.moduleConfigFiles.clear();
    this.clearCaches();
    // Its manifests stay in the snapshot, whatever this sync resolves.
    this.readCargoCrates();
    // The kernel resolver takes the alias maps and go modules at construction:
    // a moved config must reach a new instance, not just a cleared memo.
    this.closeKernel();
  }

  /**
   * The workspace packages and path dependencies as package.json files
   * declare them now, read again from disk, and their fingerprint (see
   * `workspaceFingerprint`). The resolver keeps the map for its lifetime, so
   * a sync calls this to see a manifest edit; when the map moved, the
   * resolver takes the new one and drops every memo resolved through the old
   * one, and the caller re-opens what was linked by it.
   */
  refreshWorkspacePackages(): string {
    const { packages: fresh, discovery } = loadWorkspacePackagesAndManifests(this.projectRoot, this.knownManifests);
    if (discovery) this.workspaceDiscovery = discovery;
    const fingerprint = workspaceFingerprint(fresh);
    if (this.workspacePackages === undefined || workspaceFingerprint(this.workspacePackages) !== fingerprint) {
      this.workspacePackages = fresh;
      this.clearCaches();
      // The kernel resolver takes the workspace map at construction: a moved
      // map must reach a new instance, not just a cleared memo.
      this.closeKernel();
    }
    return fingerprint;
  }

  /**
   * Read the package manifests at `manifests` instead of walking for them, for
   * a sync that can tell a walk would find those the last one found (see
   * trustedManifestList); null walks again. Each is still read from disk.
   */
  readManifestsAt(manifests: readonly string[] | null): void {
    this.knownManifests = manifests;
  }

  /** The walk the workspace map was last read by (see ManifestDiscovery), or null before any. */
  getWorkspaceDiscovery(): ManifestDiscovery | null {
    return this.workspaceDiscovery;
  }

  /** The fingerprint of the workspace map this resolver resolves by (see `workspaceFingerprint`). */
  getWorkspaceFingerprint(): string {
    return workspaceFingerprint(this.context.getWorkspacePackages?.() ?? null);
  }

  /** The folder of the workspace package or path dependency `file` is in (see `workspacePackageDirOf`), or null. */
  workspacePackageDirOf(file: string): string | null {
    const ws = this.context.getWorkspacePackages?.();
    return ws ? workspacePackageDirOf(ws, file) : null;
  }

  getPythonReopenScope(changedFiles: string[]) {
    return this.withPythonKernel((kernel) => kernel.pythonPackageReopenScope(changedFiles));
  }

  /** What a sync must re-open after these Python files were edited (see `pythonScriptModuleScope`). */
  getPythonScriptModuleScope(editedFiles: string[]) {
    return this.withPythonKernel((kernel) => kernel.pythonScriptModuleScope(editedFiles));
  }

  getPythonPackageImporters(initFiles: string[]): Map<string, Map<string, string | null>> {
    return this.withPythonKernel((kernel) => {
      const result = new Map<string, Map<string, string | null>>();
      for (const item of kernel.pythonPackageImportBindings(initFiles)) {
        let names = result.get(item.filePath);
        if (!names) result.set(item.filePath, names = new Map());
        names.set(item.localName, item.binding ?? null);
      }
      return result;
    });
  }

  pythonAttrRetryCandidates(touched: string[], ceiling: number = 2000): UnresolvedReference[] | null {
    return this.withPythonKernel((kernel) => {
    const touchedSet = new Set(touched);
    const closure = this.queries.getPythonImporterClosure(touched).filter((f) => !touchedSet.has(f));
    // One answer per (calling symbol, name): the same call written twice in
    // one function resolves the same way, so it is asked — and counted — once.
    const keyOf = (ref: { fromNodeId: string; referenceName: string }) => `${ref.fromNodeId}\0${ref.referenceName}`;
    const resolvable = (refs: UnresolvedReference[]) => {
      const answers = new Map<string, boolean>();
      return refs.filter((ref) => {
        if (!ref.filePath || !ref.language) return false;
        const key = keyOf(ref);
        let ok = answers.get(key);
        if (ok === undefined) answers.set(key, (ok = kernel.resolvePythonAttribute(this.pythonKernelRef(ref)).targetNodeId != null));
        return ok;
      });
    };
    const candidates = this.queries.getFailedPythonAttrRefKeys(closure);
    const load = (keys: typeof candidates) => this.queries.getUnresolvedReferencesByIds(keys.map((k) => k.id));
    if (new Set(candidates.map(keyOf)).size <= ceiling) return resolvable(load(candidates));

    const assigned = new Set<string>();
    const defined = new Set<string>();
    const subclassing = new Set<string>();
    const calling = new Set<string>();
    for (const file of touched) {
      const source = this.context.readFile(file);
      if (source) {
        const text = stripCommentsForRegex(source, 'python');
        for (const m of text.matchAll(/\b(?:self|cls)\.(\w+)\s*(?::[^=\n]*)?=(?!=)|^[ \t]+(\w+)\s*(?::[^=\n]*)?=(?!=)/gm)) {
          assigned.add((m[1] ?? m[2])!);
        }
      }
      for (const n of this.context.getNodesInFile(file)) {
        if (n.kind === 'class' || n.kind === 'function' || n.kind === 'method') defined.add(n.name);
      }
      for (const f of this.queries.getPythonFilesWithEdgesInto(file, ['extends'], ['class'])) subclassing.add(f);
      for (const f of this.queries.getPythonFilesWithEdgesInto(file, ['calls', 'instantiates'], ['function', 'method', 'class'])) {
        calling.add(f);
      }
    }

    const callees = new Map<string, Map<string, Set<string>>>(); // file → attr → callee names
    const assignedCallees = (file: string, attr: string): Set<string> => {
      let byAttr = callees.get(file);
      if (!byAttr) {
        byAttr = new Map();
        const source = this.context.readFile(file);
        const text = source ? stripCommentsForRegex(source, 'python') : '';
        for (const m of text.matchAll(/\b(\w+)\s*(?::[^=\n]*)?=(?!=)\s*(?:await\s+)?(?:[\w.]*\.)?(\w+)\s*\(/g)) {
          let set = byAttr.get(m[1]!);
          if (!set) byAttr.set(m[1]!, (set = new Set()));
          set.add(m[2]!);
        }
        callees.set(file, byAttr);
      }
      return byAttr.get(attr) ?? new Set();
    };

    const kept = candidates.filter((ref) => {
      const name = ref.referenceName;
      if (name.includes('().')) return defined.has(name.split('().')[0]!.split('.').pop()!);
      const segs = name.split('.');
      if (segs.length !== 3 || !segs.every((seg) => /^[A-Za-z_]\w*$/.test(seg))) return false;
      const attr = segs[1]!;
      if (assigned.has(attr)) return true;
      if (subclassing.has(ref.filePath) && (segs[0] === 'self' || segs[0] === 'cls')) return true;
      return calling.has(ref.filePath) && [...assignedCallees(ref.filePath, attr)].some((c) => defined.has(c));
    });
    return new Set(kept.map(keyOf)).size <= ceiling ? resolvable(load(kept)) : null;
    });
  }

  /** Resolve against the current graph without persisting the result. */
  resolveNow(ref: UnresolvedReference): { targetNodeId: string; resolvedBy: string } | null {
    if (!ref.filePath || !ref.language) return null;
    const resolved = this.resolveAll([ref]).resolved[0];
    return resolved ? { targetNodeId: resolved.targetNodeId, resolvedBy: resolved.resolvedBy } : null;
  }

  /**
   * Resolve all unresolved references through the kernel. Opens the live
   * db's kernel conn when none is open and closes it again afterwards.
   */
  resolveAll(
    unresolvedRefs: UnresolvedReference[],
    onProgress?: (current: number, total: number) => void
  ): ResolutionResult {
    this.warmCaches();
    const opened = !this.kernelResolver;
    const kernel = this.liveKernel(unresolvedRefs.length);
    const resolved: ResolvedRef[] = [];
    const unresolved: UnresolvedRef[] = [];
    const byMethod: Record<string, number> = {};
    const stats = ReferenceResolver.emptyKernelStats();
    const total = unresolvedRefs.length;
    let lastReportedPercent = -1;
    try {
      for (let i = 0; i < total; i += KERNEL_CHUNK) {
        const chunk = unresolvedRefs.slice(i, i + KERNEL_CHUNK);
        const outcomes = this.resolveChunkWithKernel(kernel, chunk);
        for (let k = 0; k < chunk.length; k++) {
          const { ref, result } = this.settleKernelRef(chunk[k]!, outcomes[k]!, stats);
          if (result) {
            resolved.push(result);
            byMethod[result.resolvedBy] = (byMethod[result.resolvedBy] || 0) + 1;
          } else {
            unresolved.push(ref);
          }
        }
        // Report progress every 1% to avoid too many updates
        const done = Math.min(total, i + KERNEL_CHUNK);
        const currentPercent = Math.floor((done / total) * 100);
        if (onProgress && currentPercent > lastReportedPercent) {
          lastReportedPercent = currentPercent;
          onProgress(done, total);
        }
      }
    } finally {
      if (opened) this.closeKernel();
    }
    return {
      resolved,
      unresolved,
      stats: { total, resolved: resolved.length, unresolved: unresolved.length, byMethod },
    };
  }

  /**
   * The tail of every settled ref: unknown-receiver marking plus the `calls`
   * alias-binding forward, applied to the framework merge's winner.
   */
  private applyResolveTail(resolved: ResolvedRef | null, ref: UnresolvedRef): ResolvedRef | null {
    if (!resolved && isBindingReceiverCall(ref)) ref.failureReason = 'unknown-receiver';
    if (!resolved || ref.referenceKind !== 'calls') return resolved;
    // A Pascal call to data runs only a routine the data holds, in scope, and
    // one to a routine nested in another comes only from inside that one (see
    // gatePascalCall).
    const call = ref.language === 'pascal' ? gatePascalCall(resolved, ref, this.context) : resolved;
    if (!call) return null;

    const target = this.nodeById(call.targetNodeId);
    if (!target) return call;

    const dot = ref.referenceName.lastIndexOf('.');
    const memberName = dot >= 0 ? ref.referenceName.slice(dot + 1) : null;
    const forwarded = resolveAliasBinding(target, memberName, this.context);
    if (!forwarded || forwarded.id === call.targetNodeId) return call;

    return {
      ...resolved,
      targetNodeId: forwarded.id,
      confidence: Math.min(resolved.confidence, 0.85),
    };
  }

  // ------------------------------------------------------------------
  // The kernel resolves every ref (resolution-binding-model-plan.md §4 and
  // Phase 6): it reads bindings/nodes/unresolved_refs natively and returns a
  // verdict or a candidate list, and settleKernelOutcome runs the framework
  // merge over it.
  // ------------------------------------------------------------------

  /**
   * KernelResolver held per resolver instance — the main thread's batch loop
   * uses it when no pool runs, and each resolver-pool worker holds its own
   * (its 'open' handler calls initKernelResolver) so refs resolve natively
   * across cores. Construction is the expensive step (the kernel warms
   * its own tables); per-batch work is then a read + a settle call.
   */
  private kernelResolver: KernelResolverLike | null = null;
  /** Opens another kernel resolver like the last one {@link initKernelResolver} opened. */
  private reopenKernel: (() => KernelResolverLike) | null = null;
  /**
   * Checkpointed copy of the db file handed to resolver-pool workers' kernel
   * conns — see ensureKernelReaderSnapshot for why it exists. `undefined` =
   * not yet attempted this run; `null` = unavailable (fold/copy failed).
   */
  private kernelReaderSnapshot: string | null | undefined;

  /**
   * Open this instance's kernel resolver, replacing any open one. `dbPath`
   * undefined means the live db. Workers pass the pool's snapshot copy and
   * must never open the LIVE file: a rusqlite conn on the real -shm races
   * node:sqlite's wal-index state (the two SQLite builds' intra-process locks
   * can't see each other). Throws when the kernel can't open.
   */
  initKernelResolver(
    dbPath?: string,
    generation?: string,
    supertypesComplete = false,
    snapshot = false,
    queryLookups = false,
  ): void {
    this.closeKernel();
    this.reopenKernel = () => this.openKernelResolver(dbPath, generation, supertypesComplete, snapshot, queryLookups);
    this.kernelResolver = this.reopenKernel();
  }

  /**
   * Drop what linking kept: the caches here and those inside the kernel, whose
   * resolver starts again on the same db file. A pool worker calls this before
   * its first synthesis pass, which loads its own data and reads few of them.
   * When the new resolver can't open, the old one stays: with none, the next
   * lookup would open the live database (see {@link liveKernel}).
   */
  releaseLinkingCaches(): void {
    this.clearCaches();
    if (!this.kernelResolver || !this.reopenKernel) return;
    const next = this.reopenKernel();
    this.closeKernel();
    this.kernelResolver = next;
  }

  /**
   * Set in a pool worker that has no snapshot of the index for its kernel: it
   * must never open the live file (see {@link initKernelResolver}), so a pass
   * that asks the kernel fails there and runs on the main thread.
   */
  withoutKernel = false;

  /** Whether a kernel over the live db answers node lookups by query rather
   *  than loading the node table, for `refCount` pending refs. */
  private shouldQueryLookups(refCount: number): boolean {
    return refCount < SYNC_NODE_TABLE_MIN_REFS
      && refCount < this.queries.getNodeCount() * SYNC_NODE_TABLE_REFS_PER_NODE;
  }

  /** The open kernel resolver, or the live db's opened on demand. */
  private liveKernel(refCount: number): KernelResolverLike {
    if (this.withoutKernel) throw new Error('This synthesis pass needs the native resolver, which its worker thread must not open on the live index.');
    if (!this.kernelResolver) {
      // The live db: prerequisites persist before the rest resolves, so every
      // supertype edge the walks read is already written. A small list looks
      // nodes up by query: loading the whole node table costs more than it.
      this.initKernelResolver(undefined, undefined, true, false, this.shouldQueryLookups(refCount));
    }
    return this.kernelResolver!;
  }

  /**
   * Release the kernel resolver at a known point (index teardown, valve
   * stopped, pool destroyed) rather than at GC time. A conn on the live db
   * is parked inside the kernel, not closed: closing any descriptor on the
   * db drops this process's POSIX locks, node:sqlite's included. A later pass
   * re-opens lazily and reuses it.
   */
  closeKernel(): void {
    const kr = this.kernelResolver;
    this.kernelResolver = null;
    try { kr?.close(); } catch { /* best-effort teardown */ }
  }

  /**
   * Fold the live WAL into the db file (off-thread) and copy the file once
   * per run; resolver-pool workers open THEIR KernelResolver connections on
   * the copy, never the live file. Why a copy rather than the live path:
   * the kernel links a second SQLite build, and the two builds' intra-process
   * wal-index locks (unixShmNode.aLock[]) are invisible to each other —
   * POSIX fcntl is per-process — so a worker kernel conn's walIndexRecover
   * can rebuild the shared -shm index while the node:sqlite writer commits,
   * and the writer then appends frames over committed ones (measured on the
   * linux corpus: whole cleanup transactions vanished from a checksum-clean
   * WAL). The copy is a separate inode with a private -shm over
   * extraction-static tables — resolveChunk reads no edges/unresolved_refs —
   * so worker kernel conns do zero shm I/O on the live db. Returns null on
   * any failure: the run then resolves on the main-thread kernel, no pool.
   */
  private async ensureKernelReaderSnapshot(fold?: () => Promise<boolean>): Promise<string | null> {
    if (process.env.CODEGRAPH_NO_KERNEL_SNAPSHOT === '1') return null;
    if (this.kernelReaderSnapshot !== undefined) return this.kernelReaderSnapshot;
    this.kernelReaderSnapshot = null;
    const dbPath = this.queries.getDatabasePath();
    if (!dbPath || !fold) return null;
    try {
      // The copy is only complete once every WAL frame is backfilled into
      // the dbfile; a partial fold would hand workers a stale graph. The
      // fold runs off-thread — a multi-GB backfill inline could starve the
      // #850 watchdog on slow storage.
      if (!(await fold())) return null;
      const snap = `${dbPath}.kr-snapshot`;
      fs.rmSync(`${snap}-wal`, { force: true });
      fs.rmSync(`${snap}-shm`, { force: true });
      await fs.promises.copyFile(dbPath, snap);
      this.kernelReaderSnapshot = snap;
    } catch { /* non-WAL / un-copyable — workers run without a kernel conn */ }
    return this.kernelReaderSnapshot;
  }

  private kernelSnapshotSeq = 0;

  /**
   * A second snapshot for the same run, taken after the prerequisite phase so
   * it holds every implements/extends edge the calls phase reads. The workers
   * still have the first copy open, so this is a new inode (its own -shm)
   * rather than an overwrite; the caller recycles the workers onto it. Returns
   * null on any failure (the caller then destroys the pool and resolves on the
   * main thread).
   */
  private async refreshKernelReaderSnapshot(fold: () => Promise<boolean>): Promise<string | null> {
    const dbPath = this.queries.getDatabasePath();
    if (!dbPath || !(await fold())) return null;
    const snap = `${dbPath}.kr-snapshot-${++this.kernelSnapshotSeq}`;
    try {
      fs.rmSync(`${snap}-wal`, { force: true });
      fs.rmSync(`${snap}-shm`, { force: true });
      await fs.promises.copyFile(dbPath, snap);
    } catch {
      return null;
    }
    this.kernelReaderSnapshot = snap;
    return snap;
  }

  private openKernelResolver(
    parallelDbPath: string | undefined,
    generation?: string,
    supertypesComplete = false,
    snapshot = false,
    queryLookups = false,
  ): KernelResolverLike {
    const kernelModule = getKernel();
    if (!kernelModule?.KernelResolver) {
      throw new Error('The native kernel is unavailable on this platform; reference resolution needs it.');
    }
    const dbPath = parallelDbPath ?? this.queries.getDatabasePath();
    if (!dbPath) throw new Error('Reference resolution needs a file-backed database.');
    if (!snapshot) this.queries.mapWalIndex();
    const aliases = this.context.getProjectAliases?.() ?? null;
    const workspaces = this.context.getWorkspacePackages?.() ?? null;

    const toKv = (m: Map<string, string> | undefined): { key: string; value: string }[] =>
      m ? [...m].map(([key, value]) => ({ key, value })) : [];
    return new kernelModule.KernelResolver({
      dbPath,
      projectRoot: this.projectRoot,
      aliases: aliases
        ? { baseUrl: aliases.baseUrl, declaresBaseUrl: aliases.declaresBaseUrl, patterns: aliases.patterns }
        : undefined,
      scopedAliases: this.context.getAliasScopes!().map(({ dir, map }) => ({
        dir,
        map: { baseUrl: map.baseUrl, declaresBaseUrl: map.declaresBaseUrl, patterns: map.patterns },
      })),
      workspaces: workspaces
        ? {
            sourceEntries: toKv(workspaces.sourceEntries),
            byName: toKv(workspaces.byName),
            entryByName: workspaces.entryByName ? toKv(workspaces.entryByName) : undefined,
            localLinkNames: workspaces.localLinkNames ? [...workspaces.localLinkNames] : undefined,
            entriesByDir: workspaces.entriesByDir
              ? [...workspaces.entriesByDir.entries()].map(([dir, e]) => ({
                  dir,
                  exports: e.exports ? [...e.exports.entries()].map(([key, values]) => ({ key, values })) : [],
                  browser: e.browser ? [...e.browser.entries()].map(([key, values]) => ({ key, values })) : undefined,
                  main: e.main ?? [],
                }))
              : undefined,
            scopedByName: workspaces.scopedByName
              ? [...workspaces.scopedByName.entries()].map(([dir, names]) => ({ dir, names: toKv(names) }))
              : undefined,
            nestedRoots: workspaces.nestedRoots,
          }
        : undefined,
      goModules: this.getGoModules().map(m => ({ modulePath: m.modulePath, dir: path.relative(this.projectRoot, m.rootDir).split(path.sep).join('/') })),
      phpWebRoot: loadWebRoot(this.projectRoot) ?? undefined,
      phpWebRoots: [...this.inferredPhpWebRoots()].flatMap(([folder, root]) => (root === null ? [] : [{ folder, root }])),
      cppIncludeDirs: this.context.getCppIncludeDirs?.() ?? [],
      nodeBuiltinSpecifiers: [...builtinModules],
      frameworksActive: this.frameworks.length > 0,
      frameworkNames: this.frameworks.map((f) => f.name),
      ambiguousNameCeiling: resolveAmbiguousNameCeiling(),
      generation,
      supertypesComplete,
      snapshot,
      // CODEGRAPH_KERNEL_QUERY_LOOKUPS=1 forces query mode everywhere — a
      // dev switch for gating it against the table on full indexes.
      queryLookups: queryLookups || process.env.CODEGRAPH_KERNEL_QUERY_LOOKUPS === '1',
    });
  }

  /** Kernel row → the UnresolvedReference the batch machinery carries. */
  private static kernelRowToUnresolved(kr: ResolveRefIn): UnresolvedReference {
    return {
      fromNodeId: kr.fromNodeId,
      referenceName: kr.referenceName,
      referenceKind: kr.referenceKind as UnresolvedReference['referenceKind'],
      line: kr.line,
      column: kr.column,
      candidates: kr.candidates ? safeJsonParse<string[] | undefined>(kr.candidates, undefined) : undefined,
      filePath: kr.filePath || undefined,
      language: (kr.language || undefined) as Language | undefined,
      rowId: kr.rowId ?? undefined,
      failureReason: kr.failureReason as UnresolvedReference['failureReason'],
    };
  }

  private kernelVerdict(ref: UnresolvedRef, outcome: ResolveOutcome): ResolvedRef | null {
    if (outcome.status !== 'resolved' || !outcome.targetNodeId) return null;
    return {
      original: ref,
      targetNodeId: outcome.targetNodeId,
      edgeKind: outcome.edgeKind as ResolvedRef['edgeKind'],
      alsoTargets: outcome.alsoTargetNodeIds?.map(targetNodeId => ({ targetNodeId })),
      ...(outcome.typeFrom?.length || outcome.fnRef
        ? { metadata: { ...(outcome.typeFrom?.length ? { typeFrom: outcome.typeFrom } : {}), ...(outcome.fnRef ? { fnRef: true } : {}) } }
        : {}),
      confidence: outcome.confidence ?? 0,
      resolvedBy: (outcome.resolvedBy ?? 'exact-match') as ResolvedRef['resolvedBy'],
    };
  }

  /**
   * Turn one kernel outcome into the ResolvedRef the persist paths expect.
   * Without frameworks the verdict stands on its own (the kernel already
   * applied gateTargetKind and the calls alias-forward). With frameworks the
   * framework loop runs here — resolveOneInner's Strategy 1 unchanged — and
   * the kernel's raw candidate list joins the merged first-max.
   */
  private settleKernelOutcome(ref: UnresolvedRef, outcome: ResolveOutcome): ResolvedRef | null {
    const verdict = this.kernelVerdict(ref, outcome);
    // Kernel `unresolved` without a candidate list is terminal — it means the
    // ref died at the builtin or prefilter gate, both of which sit BEFORE the
    // framework loop in resolveOneInner. Running frameworks here would
    // fabricate edges the sequential path never emits (e.g. react's resolver
    // claiming the REACT_HOOKS builtin `useState`). An exhausted ref that
    // should still see frameworks arrives with `candidates: []` (the kernel's
    // no_candidates marker), which falls through to the merge below.
    // The tail still runs: bound-receiver refusals stamp failureReason.
    if (outcome.status === 'unresolved' && !outcome.candidates) {
      // resolveThisMemberFnRef's deferral: the member may be inherited.
      if (outcome.reason === 'defer-this') this.deferReference(ref, this.deferredThisMemberRefs);
      return this.applyResolveTail(verdict, ref);
    }
    // An arm that runs before the framework loop in resolveOneInner (function
    // refs, JVM imports, Razor, PHP static calls, …): no framework may
    // overturn its verdict.
    if (outcome.preFramework && verdict) return verdict;
    if (this.frameworks.length === 0) {
      // A kernel verdict already passed gateTargetKind + the alias forward
      // inside finish — re-running the tail on it would double-forward alias
      // chains. Only a null verdict needs the tail's unknown-receiver stamp.
      if (verdict) return verdict;
      if (outcome.reason === 'defer') this.deferReference(ref, this.deferredChainRefs);
      return this.applyResolveTail(null, ref);
    }
    const candidates: ResolvedRef[] = [];
    for (const framework of this.frameworksFor(ref.language)) {
      const resolved = this.gateFrameworkLanguage(framework.resolve(ref, this.context), ref);
      // Name the resolver on the edge (`metadata.framework`): a Swift→ObjC or
      // React Native bridge hop says how it got into the graph, as a
      // synthesized edge's `synthesizedBy` does.
      const result = resolved ? { ...resolved, metadata: { ...resolved.metadata, framework: framework.name } } : null;
      if (result) {
        if (result.confidence >= 0.9) {
          // Same early-win as resolveOneInner — still passes the tail gates.
          return this.applyResolveTail(this.gateTargetKind(result, ref), ref);
        }
        candidates.push(result);
      }
    }
    // A reference a framework answers alone ends with the frameworks' answer
    // (see FrameworkResolver.ownsReference): Nuxt's `navigateTo(x)` with a
    // destination no route serves is no namesake's call.
    if (this.frameworksFor(ref.language).some((f) => f.ownsReference?.(ref, this.context))) {
      if (candidates.length === 0) return this.applyResolveTail(null, ref);
      const owned = candidates.reduce((best, curr) => (curr.confidence > best.confidence ? curr : best));
      return this.applyResolveTail(this.gateTargetKind(owned, ref), ref);
    }
    // The kernel's ≥0.9 import verdict outranks <0.9 framework candidates —
    // resolveOneInner early-returns it and discards them. A verdict reported
    // without a candidate list is likewise already the merged winner.
    // A final miss (the chain branch) keeps only a ≥0.9 framework hit.
    if (outcome.isFinal) return verdict ?? this.applyResolveTail(null, ref);
    if (!outcome.candidates && verdict) return verdict;
    const frameworkCount = candidates.length;
    for (const kc of outcome.candidates ?? []) {
      candidates.push({
        original: ref,
        targetNodeId: kc.targetNodeId,
        confidence: kc.confidence,
        resolvedBy: kc.resolvedBy as ResolvedRef['resolvedBy'],
      });
    }
    if (candidates.length === 0) {
      // No framework took the chain call either: resolveOneInner defers it.
      if (outcome.reason === 'defer') this.deferReference(ref, this.deferredChainRefs);
      return this.applyResolveTail(null, ref);
    }
    const winner = candidates.reduce((best, curr) => (curr.confidence > best.confidence ? curr : best));
    // The kernel's own winner already took (or declined) the alias forward
    // under the object-literal rules; the tail's regex hop would overrule it.
    // One it refused at a gate of its own stays refused: nothing here repeats
    // the kernel's language rules (a Python `import time` names no function).
    if (candidates.indexOf(winner) >= frameworkCount) return verdict ?? this.applyResolveTail(null, ref);
    return this.applyResolveTail(this.gateTargetKind(winner, ref), ref);
  }

  /**
   * Create edges from resolved references
   */
  createEdges(resolved: ResolvedRef[]): Edge[] {
    return resolved.flatMap((ref) => {
      // `function_ref` (#756) is internal-only: it persists as a `references`
      // edge (the registration site depends on the callback), distinguishable
      // by metadata.resolvedBy === 'function-ref'. callers/impact already
      // traverse `references`, so registration sites surface with no
      // graph-layer changes.
      let kind: Edge['kind'] =
        ref.edgeKind ??
        (ref.original.referenceKind === 'function_ref' ? 'references' : ref.original.referenceKind);

      // Promote "extends" to "implements" when a class/struct targets an interface
      if (kind === 'extends') {
        const targetNode = this.nodeById(ref.targetNodeId);
        if (targetNode && (targetNode.kind === 'interface' || targetNode.kind === 'protocol')) {
          const sourceNode = this.nodeById(ref.original.fromNodeId);
          if (sourceNode && sourceNode.kind !== 'interface' && sourceNode.kind !== 'protocol') {
            kind = 'implements';
          }
        }
      }

      // A Go call whose callee is a type is a conversion — `Category(s)`,
      // `(*Pair)(p)`, `model.Kind(3)` — which uses the type, and calls or
      // instantiates nothing (#2581).
      if (kind === 'calls' && ref.original.language === 'go') {
        const targetNode = this.nodeById(ref.targetNodeId);
        if (targetNode && GO_TYPE_KINDS.has(targetNode.kind)) kind = 'references';
      }

      // A Pascal call written with a bare name that resolves to a type is a
      // typecast: `TButton(Sender).Caption`, `PInt64Rec(P)^.Lo`, `F :=
      // TFoo(Obj)`. Delphi builds an object only through a constructor
      // (`TFoo.Create`), so the code refers to the type and creates nothing.
      if (
        kind === 'calls' &&
        ref.original.language === 'pascal' &&
        !ref.original.referenceName.includes('.') &&
        PASCAL_CAST_TARGET_KINDS.has(this.nodeById(ref.targetNodeId)?.kind ?? '')
      ) {
        kind = 'references';
      }

      // Promote "calls" to "instantiates" when the resolved target is a
      // class/struct/union. Languages without a `new` keyword (Python, Ruby)
      // express instantiation as `Foo()` — extraction can't tell that
      // apart from a function call without symbol info, but resolution
      // can: if `Foo` resolves to a class, the call IS an instantiation.
      // C/C++ `Type(...)` is the same shape, but when the type has a
      // constructor node the call is that constructor (nlohmann `items()`
      // → `iteration_proxy::iteration_proxy`). Keep `calls` then; only
      // promote when no constructor was extracted.
      if (kind === 'calls') {
        const targetNode = this.nodeById(ref.targetNodeId);
        if (
          targetNode &&
          (targetNode.kind === 'class' || targetNode.kind === 'struct' || targetNode.kind === 'union')
        ) {
          const ctor = cppConstructorForType(targetNode, this.queries);
          if (ctor) {
            ref = { ...ref, targetNodeId: ctor.id };
          } else {
            kind = 'instantiates';
          }
        }
      }

      // One reference can name several targets — a navigation whose
      // destination is a conditional reaches every arm. Each becomes its own
      // edge, sharing this resolution's kind and confidence.
      const targets = [
        { targetNodeId: ref.targetNodeId, metadata: ref.metadata },
        ...(ref.alsoTargets ?? []),
      ];
      return targets.map((t) => ({
        source: ref.original.fromNodeId,
        target: t.targetNodeId,
        kind,
        line: ref.original.line,
        column: ref.original.column,
        metadata: {
          ...(t.metadata ?? {}),
          confidence: ref.confidence,
          resolvedBy: ref.resolvedBy,
          // The ORIGINAL reference text (and kind, when edge-kind promotion
          // rewrote it — calls→instantiates, extends→implements,
          // function_ref→references). If this edge's target is later removed
          // by a re-index, the edge is resurrected as exactly this ref and
          // re-resolved (#1240 removal case) — a faithful resurrection, so
          // re-resolution can never bind anywhere a full re-index wouldn't.
          // Reconstruction from the target node's name instead would strip
          // receiver/qualifier context (`h.greet` → `greet`) and risk a
          // wrong rebind; edges without refName (pre-#1240, synthesized) are
          // deliberately NOT resurrected for the same reason.
          refName: ref.original.referenceName,
          ...(ref.original.referenceKind !== kind ? { refKind: ref.original.referenceKind } : {}),
          // Uniform marker for function-as-value edges (#756), regardless of
          // which strategy resolved them (import vs matchFunctionRef) — lets
          // tooling label "callback registration" and lets validation diff
          // exactly the edges this feature added.
          ...(ref.original.referenceKind === 'function_ref' ? { fnRef: true } : {}),
        },
      }));
    });
  }

  /**
   * Split resolved refs into rows deletable by id and hand-built refs that
   * must fall back to the key-tuple delete. Rows loaded from the database
   * carry their row id and are deleted by exactly that id; the key tuple
   * omits line/col, so it also removes SIBLING rows — the same caller calling
   * the same callee at other lines — that a later batch hadn't attempted yet:
   * when a batch boundary split a caller's same-named call sites, the later
   * sites' edges were silently never created (#1269).
   */
  private static partitionResolvedCleanup(resolved: ResolvedRef[]): {
    rowIds: number[];
    legacyKeys: Array<{ fromNodeId: string; referenceName: string; referenceKind: string }>;
  } {
    const rowIds: number[] = [];
    const legacyKeys: Array<{ fromNodeId: string; referenceName: string; referenceKind: string }> = [];
    for (const r of resolved) {
      if (r.original.rowId != null) rowIds.push(r.original.rowId);
      else legacyKeys.push({
        fromNodeId: r.original.fromNodeId,
        referenceName: r.original.referenceName,
        referenceKind: r.original.referenceKind,
      });
    }
    return { rowIds, legacyKeys };
  }

  /**
   * Same row-id precision for parking unresolvable refs as status='failed'
   * (#1240): the key-tuple fallback would flip same-key sibling rows in later
   * batches to 'failed' before they were ever attempted, and resolution
   * outcome can differ per call site (receiver-type inference reads the
   * ref's line), so a sibling must not inherit this row's failure (#1269).
   */
  private static partitionFailedCleanup(unresolved: UnresolvedRef[]): {
    byRowId: Array<{ rowId: number; referenceName: string; referenceKind: string; failureReason?: UnresolvedRef['failureReason']; nameTail?: string }>;
    legacyKeys: Array<{ fromNodeId: string; referenceName: string; referenceKind: string; failureReason?: UnresolvedRef['failureReason']; nameTail?: string }>;
  } {
    const byRowId: Array<{ rowId: number; referenceName: string; referenceKind: string; failureReason?: UnresolvedRef['failureReason']; nameTail?: string }> = [];
    const legacyKeys: Array<{ fromNodeId: string; referenceName: string; referenceKind: string; failureReason?: UnresolvedRef['failureReason']; nameTail?: string }> = [];
    for (const r of unresolved) {
      if (r.rowId != null) byRowId.push({ rowId: r.rowId, referenceName: r.referenceName, referenceKind: r.referenceKind, failureReason: r.failureReason, nameTail: r.nameTail });
      else legacyKeys.push({
        fromNodeId: r.fromNodeId,
        referenceName: r.referenceName,
        referenceKind: r.referenceKind,
        failureReason: r.failureReason,
        nameTail: r.nameTail,
      });
    }
    return { byRowId, legacyKeys };
  }

  /** A deferred attempt is unfinished work, not a final failure (#1577). */
  private nonDeferredFailures(unresolved: UnresolvedRef[]): UnresolvedRef[] {
    return unresolved.filter((ref) => ref.rowId == null || !this.deferredRowIds.has(ref.rowId));
  }

  /**
   * Pending refs no pass will settle: the pending count less the rows this
   * resolver deferred to resolveChainedCallsViaConformance and
   * resolveDeferredThisMemberRefs, which stay pending until those run.
   */
  countOrphanedReferences(): number {
    return this.queries.getUnresolvedReferencesCountExcluding(this.deferredRowIds);
  }

  private deferReference(ref: UnresolvedRef, queue: UnresolvedRef[]): void {
    queue.push(ref);
    if (ref.rowId != null) this.deferredRowIds.add(ref.rowId);
  }

  /**
   * Resolve and persist edges to database
   */
  resolveAndPersist(
    unresolvedRefs: UnresolvedReference[],
    onProgress?: (current: number, total: number) => void
  ): ResolutionResult {
    const prerequisites = unresolvedRefs.filter(ReferenceResolver.isPrerequisite);
    if (prerequisites.length > 0 && prerequisites.length < unresolvedRefs.length) {
      const first = this.resolveAndPersist(prerequisites, (current) => onProgress?.(current, unresolvedRefs.length));
      const rest = this.resolveAndPersist(
        unresolvedRefs.filter((ref) => !ReferenceResolver.isPrerequisite(ref)),
        (current) => onProgress?.(prerequisites.length + current, unresolvedRefs.length)
      );
      return ReferenceResolver.mergeResults(first, rest);
    }
    const result = this.resolveAll(unresolvedRefs, onProgress);

    // Create edges from resolved references
    const edges = this.createEdges(result.resolved);

    // Insert edges into database
    if (edges.length > 0) {
      this.queries.insertEdges(edges);
    }

    // Clean up resolved refs from unresolved_refs table so metrics are accurate
    if (result.resolved.length > 0) {
      const { rowIds, legacyKeys } = ReferenceResolver.partitionResolvedCleanup(result.resolved);
      this.queries.deleteReferencesByRowIds(rowIds);
      this.queries.deleteSpecificResolvedReferences(legacyKeys);
    }

    // Park unresolvable refs as status='failed' — parity with
    // resolveAndPersistBatched. Deleting them was wrong (#1240): a ref whose
    // own file never changes is otherwise gone forever, so when a DIFFERENT
    // file later gains the export/symbol that would satisfy it, no sync can
    // recreate the edge — only a full re-index. Failed rows are excluded from
    // the pending readers, which preserves the #1187 orphan sweep's
    // invariant in status form: after a COMPLETED pass nothing it processed
    // is still 'pending', so any pending row at rest belongs to an
    // interrupted run and the sweep can key off the pending count.
    if (result.unresolved.length > 0) {
      const { byRowId, legacyKeys } = ReferenceResolver.partitionFailedCleanup(this.nonDeferredFailures(result.unresolved));
      this.queries.markReferencesFailedByRowIds(byRowId);
      this.queries.markReferencesFailed(legacyKeys);
    }

    return result;
  }

  /**
   * Yielding counterpart of {@link resolveAndPersist} for a caller-supplied
   * ref list — used by sync's failed-ref retry pass (#1240). Same persistence
   * semantics: resolved refs become edges and their rows are deleted;
   * still-unresolvable refs are (re-)marked failed (a no-op for rows already
   * in that status). Yields per-ref because sync can run on the daemon's
   * liveness-watchdog thread (#850/#1091) and a retry set is unbounded when
   * a large edit lands many popular symbol names at once.
   */
  async resolveAndPersistListYielding(
    refs: UnresolvedReference[],
    options: {
      onProgress?: (current: number, total: number) => void;
      /** The caller's WAL valve: stopped while the kernel conn is open (see
       *  resolveAndPersistBatched's quiesceValveForKernel), restarted after. */
      walValve?: { stop(): void; start(): void; drain(): Promise<void> } | null;
    } = {},
  ): Promise<ResolutionResult> {
    const valve = options.walValve ?? null;
    if (valve) {
      valve.stop();
      await valve.drain();
    }
    this.liveKernel(refs.length);
    try {
      return await this.resolveAndPersistListInner(refs, options.onProgress);
    } finally {
      this.closeKernel();
      valve?.start();
    }
  }

  private async resolveAndPersistListInner(
    refs: UnresolvedReference[],
    onProgress?: (current: number, total: number) => void,
    done = 0,
    total = refs.length,
  ): Promise<ResolutionResult> {
    const prerequisites = refs.filter(ReferenceResolver.isPrerequisite);
    if (prerequisites.length > 0 && prerequisites.length < refs.length) {
      const first = await this.resolveAndPersistListInner(prerequisites, onProgress, done, total);
      const rest = await this.resolveAndPersistListInner(
        refs.filter((ref) => !ReferenceResolver.isPrerequisite(ref)),
        onProgress,
        done + prerequisites.length,
        total,
      );
      return ReferenceResolver.mergeResults(first, rest);
    }
    const maybeYield = createYielder();
    const result = await this.resolveBatchKernelFirst(refs, maybeYield);
    await this.persistResolutionResult(result, maybeYield);
    onProgress?.(done + refs.length, total);
    return result;
  }

  private async persistResolutionResult(result: ResolutionResult, maybeYield: MaybeYield): Promise<number> {
    const PERSIST_CHUNK = 1000;
    const edges = this.createEdges(result.resolved);
    for (let i = 0; i < edges.length; i += PERSIST_CHUNK) {
      this.queries.insertEdges(edges.slice(i, i + PERSIST_CHUNK));
      await maybeYield();
    }

    const resolvedCleanup = ReferenceResolver.partitionResolvedCleanup(result.resolved);
    for (let i = 0; i < resolvedCleanup.rowIds.length; i += PERSIST_CHUNK) {
      this.queries.deleteReferencesByRowIds(resolvedCleanup.rowIds.slice(i, i + PERSIST_CHUNK));
      await maybeYield();
    }
    for (let i = 0; i < resolvedCleanup.legacyKeys.length; i += PERSIST_CHUNK) {
      this.queries.deleteSpecificResolvedReferences(resolvedCleanup.legacyKeys.slice(i, i + PERSIST_CHUNK));
      await maybeYield();
    }

    const failedCleanup = ReferenceResolver.partitionFailedCleanup(this.nonDeferredFailures(result.unresolved));
    for (let i = 0; i < failedCleanup.byRowId.length; i += PERSIST_CHUNK) {
      this.queries.markReferencesFailedByRowIds(failedCleanup.byRowId.slice(i, i + PERSIST_CHUNK));
      await maybeYield();
    }
    for (let i = 0; i < failedCleanup.legacyKeys.length; i += PERSIST_CHUNK) {
      this.queries.markReferencesFailed(failedCleanup.legacyKeys.slice(i, i + PERSIST_CHUNK));
      await maybeYield();
    }

    return edges.length;
  }

  /** Finalize the durable queue only AFTER its edges have been inserted. */
  private async persistDeferredReferences(deferred: UnresolvedRef[], resolved: ResolvedRef[]): Promise<number> {
    for (const ref of deferred) if (ref.rowId != null) this.deferredRowIds.delete(ref.rowId);
    const matched = new Set(resolved.map((ref) => ref.original));
    const unresolved = deferred.filter((ref) => !matched.has(ref));
    const count = await this.persistResolutionResult({
      resolved,
      unresolved,
      stats: { total: deferred.length, resolved: resolved.length, unresolved: unresolved.length, byMethod: {} },
    }, createYielder());
    if (count > 0) this.clearCaches();
    return count;
  }

  /** Same two phases as the bounded DB reader: persist wiring before calls. */
  private static isPrerequisite(ref: UnresolvedReference): boolean {
    return ref.referenceKind === 'imports' || ref.referenceKind === 'extends' || ref.referenceKind === 'implements';
  }

  private static mergeResults(first: ResolutionResult, rest: ResolutionResult): ResolutionResult {
    const byMethod = { ...first.stats.byMethod };
    for (const [method, count] of Object.entries(rest.stats.byMethod)) {
      byMethod[method] = (byMethod[method] ?? 0) + count;
    }
    return {
      resolved: first.resolved.concat(rest.resolved),
      unresolved: first.unresolved.concat(rest.unresolved),
      stats: {
        total: first.stats.total + rest.stats.total,
        resolved: first.stats.resolved + rest.stats.resolved,
        unresolved: first.stats.unresolved + rest.stats.unresolved,
        byMethod,
      },
    };
  }

  /**
   * Second resolution pass for chained static-factory / fluent calls whose
   * chained method is defined on a SUPERTYPE the receiver's type conforms to —
   * a protocol-extension / inherited / default-interface method (#750). The
   * first pass can't resolve these because `implements`/`extends` edges aren't
   * built yet; this runs AFTER edges are persisted, so the kernel's
   * conformance walk can follow them.
   *
   * Operates only on the leftover unresolved refs that have the `inner().method`
   * chain shape, for the dotted-chain languages — a small set — and is idempotent
   * (re-resolving an already-resolved ref is a no-op since it's been deleted).
   * Returns the number of newly-created edges.
   */
  async resolveChainedCallsViaConformance(): Promise<number> {
    const deferred = this.deferredChainRefs;
    this.deferredChainRefs = [];
    if (deferred.length === 0) return 0;

    // Read fresh edges (the main pass built the implements/extends edges after
    // these refs were deferred).
    this.clearCaches();
    // This post-pass runs synchronously on the indexer's main thread; yield
    // periodically so the #850 liveness watchdog heartbeat can fire on a repo
    // with many deferred chained calls (#1091).
    const maybeYield = createYielder();
    const resolved: ResolvedRef[] = [];
    // The kernel runs the chain arms over the live db, which now holds every
    // supertype edge.
    const native = this.resolveDeferredNatively(deferred, (k, rows) => k.resolveDeferredChains(rows));
    for (let i = 0; i < deferred.length; i++) {
      const verdict = this.kernelVerdict(deferred[i]!, native[i]!);
      if (verdict) resolved.push(verdict);
      await maybeYield();
    }
    return this.persistDeferredReferences(deferred, resolved);
  }

  /** One kernel pass over a deferred queue. The caller has quiesced the WAL
   *  valve; teardown closes the conn. */
  private resolveDeferredNatively(
    deferred: UnresolvedRef[],
    run: (kernel: KernelResolverLike, rows: ResolveRefIn[]) => ResolveOutcome[],
  ): ResolveOutcome[] {
    const kernel = this.liveKernel(deferred.length);
    const rows: ResolveRefIn[] = deferred.map((ref) => ({
      rowId: ref.rowId,
      fromNodeId: ref.fromNodeId,
      referenceName: ref.referenceName,
      referenceKind: ref.referenceKind,
      line: ref.line,
      column: ref.column,
      filePath: ref.filePath,
      language: ref.language,
    }));
    const outcomes = run(kernel, rows);
    if (outcomes.length !== deferred.length) {
      throw new Error(`kernel deferred pass returned ${outcomes.length} outcomes for ${deferred.length} refs`);
    }
    return outcomes;
  }

  /** One kernel `resolveChunk` over `refs`, in order. Throws on any native failure. */
  private resolveChunkWithKernel(kernel: KernelResolverLike, refs: UnresolvedReference[]): ResolveOutcome[] {
    // generatedPredicateFor unions the indexed flag with the path convention —
    // the kernel applies its bounded name-match only to generated sources
    // (minified bundles' same-name pools cost ~10x a normal ref to scan).
    const filePaths: string[] = refs.map((raw) => raw.filePath || this.getFilePathFromNodeId(raw.fromNodeId) || '');
    const isGenerated = this.queries.generatedPredicateFor(filePaths);
    const kernelRows: ResolveRefIn[] = refs.map((raw, i) => {
      const filePath = filePaths[i] ?? '';
      return {
        rowId: raw.rowId,
        fromNodeId: raw.fromNodeId,
        referenceName: raw.referenceName,
        referenceKind: raw.referenceKind,
        line: raw.line,
        column: raw.column,
        candidates: raw.candidates ? JSON.stringify(raw.candidates) : undefined,
        filePath,
        language: raw.language || this.getLanguageFromNodeId(raw.fromNodeId) || '',
        failureReason: raw.failureReason,
        generated: isGenerated(filePath),
      };
    });
    const outcomes = kernel.resolveChunk(kernelRows);
    if (outcomes.length !== refs.length) {
      throw new Error(`kernel resolveChunk returned ${outcomes.length} outcomes for ${refs.length} refs`);
    }
    return outcomes;
  }

  private static emptyKernelStats(): KernelStats {
    return { handled: 0, frameworkMerge: 0, frameworkMergeWithCands: 0 };
  }

  /** Settle one ref from its kernel outcome through the framework merge. */
  private settleKernelRef(
    raw: UnresolvedReference,
    outcome: ResolveOutcome,
    stats: KernelStats,
  ): { ref: UnresolvedRef; result: ResolvedRef | null } {
    const ref: UnresolvedRef = {
      fromNodeId: raw.fromNodeId,
      referenceName: raw.referenceName,
      referenceKind: raw.referenceKind,
      line: raw.line,
      column: raw.column,
      filePath: raw.filePath || this.getFilePathFromNodeId(raw.fromNodeId),
      language: raw.language || this.getLanguageFromNodeId(raw.fromNodeId),
      rowId: raw.rowId,
    };
    stats.handled++;
    // unresolved + a kernel candidate list = the no_candidates marker;
    // settleKernelOutcome still runs the framework merge over it.
    // candidates=[] merges can only produce framework candidates —
    // candidates=[…] is a real first-max over kernel + framework hits.
    if (outcome.candidates && this.frameworks.length > 0) {
      if (outcome.candidates.length === 0) stats.frameworkMerge++;
      else stats.frameworkMergeWithCands++;
    }
    // Applied to the settled winner, so kernel verdicts and framework hits
    // obey them alike: a Swift type reference never lands on an
    // `extension X {}` node, nor on a nested type it cannot name bare
    // (./swift-type-visibility); a name a declaration around the reference
    // declares as a type parameter is that parameter (./type-parameters); a
    // bare Rust name reaches only what is in scope (./rust-scope); a call
    // through `super` is never the method making it (./super-self).
    const settled = gateSwiftTypeTarget(this.settleKernelOutcome(ref, outcome), ref, this.context);
    const scoped = gateRustScope(gateTypeParameter(settled, ref, this.context), ref, this.context);
    const result = gateSuperSelfCall(scoped, ref, this.context);
    if (result && outcome.typeFrom?.length) result.metadata = { ...result.metadata, typeFrom: outcome.typeFrom };
    if (!result) ref.nameTail = importBindingTail(ref, this.context, outcome.typeHead, outcome.typeFrom?.[0]);
    return { ref, result };
  }

  /**
   * Resolve one batch through the open kernel conn, a chunk at a time, with
   * a yield checkpoint between every ref so the #850 liveness heartbeat can
   * fire on a slow or dense batch (#1091, #1122).
   */
  private async resolveBatchKernelFirst(
    batch: UnresolvedReference[],
    maybeYield: MaybeYield,
  ): Promise<ResolutionResult> {
    const kernel = this.liveKernel(batch.length);
    this.warmCaches();
    const resolved: ResolvedRef[] = [];
    const unresolved: UnresolvedRef[] = [];
    const byMethod: Record<string, number> = {};
    const stats = ReferenceResolver.emptyKernelStats();
    for (let i = 0; i < batch.length; i += KERNEL_CHUNK) {
      const chunk = batch.slice(i, i + KERNEL_CHUNK);
      const outcomes = this.resolveChunkWithKernel(kernel, chunk);
      for (let k = 0; k < chunk.length; k++) {
        const { ref, result } = this.settleKernelRef(chunk[k]!, outcomes[k]!, stats);
        if (result) {
          resolved.push(result);
          byMethod[result.resolvedBy] = (byMethod[result.resolvedBy] || 0) + 1;
        } else {
          unresolved.push(ref);
        }
        const y = maybeYield();
        if (y) await y;
      }
    }
    return {
      resolved,
      unresolved,
      stats: { total: batch.length, resolved: resolved.length, unresolved: unresolved.length, byMethod },
    };
  }

  /**
   * Resolve a list of refs and return everything the ADMISSION side needs to
   * persist the outcome: resolutions, failures, the deferred post-pass refs
   * this run produced (drained, so the caller owns routing them), and stats.
   * The resolver-worker entry point; results are in input order.
   */
  resolveListForAdmission(refs: UnresolvedReference[]): {
    resolved: ResolvedRef[];
    unresolved: UnresolvedRef[];
    deferredChain: UnresolvedRef[];
    deferredThisMember: UnresolvedRef[];
    byMethod: Record<string, number>;
    kernel?: KernelResolveStats;
  } {
    // Each pool worker holds a KernelResolver over its own snapshot copy
    // (opened at 'open'), so refs resolve natively across cores; the
    // framework merge runs here too (the worker's resolver detected them).
    const kernel = this.kernelResolver;
    if (!kernel) throw new Error('resolveListForAdmission: no kernel resolver is open');
    this.warmCaches();
    const resolved: ResolvedRef[] = [];
    const unresolved: UnresolvedRef[] = [];
    const byMethod: Record<string, number> = {};
    const kernelStats = ReferenceResolver.emptyKernelStats();
    const outcomes = this.resolveChunkWithKernel(kernel, refs);
    for (let i = 0; i < refs.length; i++) {
      const { ref, result } = this.settleKernelRef(refs[i]!, outcomes[i]!, kernelStats);
      if (result) {
        resolved.push(result);
        byMethod[result.resolvedBy] = (byMethod[result.resolvedBy] || 0) + 1;
      } else {
        unresolved.push(ref);
      }
    }
    this.deferredRowIds.clear(); // the admission side now owns both queues
    return {
      resolved,
      unresolved,
      deferredChain: this.deferredChainRefs.splice(0),
      deferredThisMember: this.deferredThisMemberRefs.splice(0),
      byMethod,
      kernel: kernelStats,
    };
  }

  /**
   * The resolver's live ResolutionContext — resolver-pool workers use it to
   * run synthesis passes against their own read-only connection.
   */
  getResolutionContext(): ResolutionContext {
    return this.context;
  }

  /** What a sync has to tell the parameter-flow pass of the files it changes. */
  trackParameterFlows(): FlowChange {
    return new FlowChange(this.queries);
  }

  /**
   * Move each call on a parameter whose class its call sites settle to that
   * class's method, and put back through resolution a call whose flow is gone
   * (see ./parameter-flow). The last pass on `calls` edges, once every call has
   * an answer and the resolver pool is gone: what it holds is off the index's
   * peak. A sync hands in what it changed, and the pass goes only as far as
   * that reaches.
   */
  async resolveParameterFlows(change?: FlowChange): Promise<number> {
    const t0 = Date.now();
    let changed = 0;
    try {
      const flows = this.queries.parameterFlows;
      for (const { retarget, drop, restore, stats, language, record } of await planParameterFlows(this.queries, this.context, change)) {
        flows.retargetCalls(
          retarget.flatMap((r) => (r.edgeId === undefined ? [] : [r.edgeId])),
          retarget.flatMap((r) => (r.rowId === undefined ? [] : [r.rowId])),
          this.createEdges(retarget.map((r) => r.resolved)),
        );
        flows.replaceEdgesWithFlowMarkedRefs(drop.map((d) => d.edgeId), drop.map((d) => d.reference));
        if (retarget.length + drop.length > 0) flows.noteParameterFlows();
        if (restore.length > 0) {
          flows.restoreCalls(
            restore.flatMap((r) => (r.edgeId === undefined ? [] : [r.edgeId])),
            restore.flatMap((r) => (r.rowId === undefined ? [] : [r.rowId])),
            restore.map((r) => r.reference),
          );
          const files = new Set(restore.flatMap((r) => (r.reference.filePath === undefined ? [] : [r.reference.filePath])));
          await this.resolveAndPersistListYielding(this.queries.getUnresolvedReferencesByFiles([...files]));
        }
        flows.setRecord(language, record);
        changed += retarget.length + drop.length + restore.length;
        if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[phase-timing] parameter-flow: ${Date.now() - t0}ms ${JSON.stringify(stats)}`);
      }
    } catch (error) {
      logDebug('Parameter flows failed', { error: String(error) });
    }
    return changed;
  }

  /**
   * Re-queue deferred post-pass refs produced by resolver workers, preserving
   * their admission order so resolveChainedCallsViaConformance /
   * resolveDeferredThisMemberRefs process them exactly as the sequential path
   * would have.
   */
  appendDeferredFromWorkers(deferredChain: UnresolvedRef[], deferredThisMember: UnresolvedRef[]): void {
    for (const ref of deferredChain) this.deferReference(ref, this.deferredChainRefs);
    for (const ref of deferredThisMember) this.deferReference(ref, this.deferredThisMemberRefs);
  }

  /**
   * Resolve and persist in batches to keep memory bounded.
   * Processes unresolved references in chunks, persisting edges and cleaning
   * up resolved refs after each batch to avoid accumulating large arrays.
   */
  async resolveAndPersistBatched(
    onProgress?: (current: number, total: number) => void,
    // Pages of pending refs. Resolution semantics are batch-boundary
    // semantics (a batch's own edges are never visible to its refs), so a
    // bigger page changes nothing — but each boundary is a full pipeline
    // drain: workers wait for ordered admission, the main thread waits for
    // the batch's slowest chunk. 40k shrunk the supabase corpus's exposed
    // wait ~55% (settle 8.1s→3.7s, index 19.6s→16.0s); 100k regressed
    // (persist spans got heavier than the saved boundaries). Override:
    // CODEGRAPH_RESOLVE_BATCH=<refs>.
    batchSize: number = (() => {
      const v = Number(process.env.CODEGRAPH_RESOLVE_BATCH);
      const n = Math.floor(v);
      return Number.isFinite(v) && n > 0 ? n : 40_000;
    })(),
    onSynthesisProgress?: (done: number, total: number) => void,
    // When provided, big batches fan out across a read-only resolver-worker
    // pool with results admitted in canonical order (see resolver-pool.ts).
    // Main-thread fallback on any pool failure. CODEGRAPH_NO_PARALLEL_RESOLVE=1
    // disables entirely. bulkEdgeLoad hooks (when provided) bracket the batch
    // loop with drop/recreate of the non-unique edge indexes on big runs —
    // see DatabaseConnection.beginBulkEdgeLoad. backpressure (when provided)
    // is the WAL valve's writer-side backstop (WalCheckpointValve.backpressure):
    // called at pool-idle boundaries so a full backfill can actually complete —
    // the valve's timer-driven passive passes stay perpetually partial against
    // the pool's continuous reads, which is how a kernel-scale resolution grew
    // a 22GB WAL on a 4.6GB DB (migration plan §7a.1).
    parallel?: {
      dbPath: string;
      /** A full index: the workers may take this resolver's frameworks,
       *  detected on this same index. */
      shareFrameworks?: boolean;
      /** Full index: sign near-duplicate bodies after synthesis, while the
       *  pool is still alive; null pool means the in-process path. */
      nearDuplicates?: (pool: ResolverPool | null) => Promise<void> | void;
      bulkEdgeLoad?: { begin: () => void; end: () => void | Promise<void> };
      /** unresolved_refs index window for the batched loop — the loop only
       *  reads the status index + PK; dropping the sync-path ref indexes cuts
       *  each per-batch DELETE's B-tree work (DatabaseConnection.beginBulkRefLoad). */
      refIndexLoad?: { begin: () => void; end: () => void | Promise<void> };
      backpressure?: () => Promise<void> | null;
      /** The off-thread checkpoint valve — while any kernel (rusqlite) conn
       *  shares the live -shm its SQLite build's wal-index locks are
       *  invisible to node:sqlite's (fcntl is per-process), so the valve's
       *  worker-thread checkpoints must not run. The loop stops it before
       *  kernel init and restarts it once no kernel conn is live. */
      walValve?: { stop(): void; start(): void; drain(): Promise<void> } | null;
      /** Off-thread full-WAL fold for the worker-kernel snapshot copy —
       *  resolves true only when every WAL frame is backfilled into the db
       *  file. See ensureKernelReaderSnapshot. */
      foldWalForSnapshot?: () => Promise<boolean>;
      /** Puts the db in WAL mode before workers attach; false when it cannot
       *  (the pool is then not created). A no-op when already in WAL. */
      ensureWalForPool?: () => boolean;
    }
  ): Promise<ResolutionResult> {
    // Resolution runs on the indexer's MAIN thread, and the #850 liveness
    // watchdog SIGKILLs a process whose event loop stalls past its window (60s
    // by default). A single dense batch's resolveAll — or the synthesis pass
    // below — can exceed that on a large repo, killing a VALID in-progress index
    // (#1091). A shared yielder lets both give the watchdog heartbeat a regular
    // window to fire; see ./cooperative-yield.
    const maybeYield = createYielder();

    if (process.env.CODEGRAPH_SYNTH_TIMINGS) {
      console.error(`[pool-timing] backpressure hook: ${parallel?.backpressure ? 'present' : 'absent'}`);
    }

    // CODEGRAPH_RESOLVE_PROFILE loop-stage attribution: the §7a.2 kernel-scale
    // histogram showed resolveOne owns only ~93s of the ~436s batch loop —
    // these counters name where the other ~340s goes (reads, edge build+insert,
    // deletes/marks, the per-batch count guard).
    const loopProf: Record<string, number> | null = process.env.CODEGRAPH_RESOLVE_PROFILE
      ? { read: 0, settle: 0, backpressure: 0, recycle: 0, createEdges: 0, insertEdges: 0, deletes: 0, marks: 0, countGuard: 0 }
      : null;
    const lp = (k: string, t0: number): void => { if (loopProf) loopProf[k] = (loopProf[k] ?? 0) + (Date.now() - t0); };
    let tLp = 0;

    this.warmCaches();

    // The main thread resolves through its own kernel conn whenever no pool
    // runs; with a pool, the workers' kernels do (see preparePool/openPool).
    //
    // While a kernel (rusqlite) conn shares the live -shm, no other-build
    // shm writer may run: the bundled SQLite's wal-index locks can't see
    // node:sqlite's (POSIX fcntl is per-process), so an off-thread
    // checkpoint could rewrite the wal-index header under a writer commit →
    // frames appended over committed ones (the linux-corpus undo signature).
    // Quiesce the valve BEFORE the conn opens — open runs walIndexRecover —
    // and keep it stopped while any kernel conn is live; dropKernel
    // restarts it.
    const quiesceValveForKernel = async (): Promise<void> => {
      parallel?.walValve?.stop();
      await parallel?.walValve?.drain();
    };
    let kernel = this.kernelResolver;
    if (kernel) {
      // Covers a conn opened by an earlier call while the valve was running.
      await quiesceValveForKernel();
    } else {
      parallel?.walValve?.start(); // no kernel conn → off-thread checkpoints safe
    }
    // Open the main-thread kernel on the live db. Only while no pool is up:
    // once workers attach, no rusqlite conn may share the live -shm.
    const openMainKernel = async (): Promise<KernelResolverLike> => {
      if (kernel) return kernel;
      await quiesceValveForKernel();
      // A sync's few pending refs look nodes up by query, as in liveKernel.
      this.initKernelResolver(parallel?.dbPath, undefined, true, false, this.shouldQueryLookups(total));
      kernel = this.kernelResolver!;
      return kernel;
    };
    // Drop the kernel conn and re-arm the valve in one step (pool engage).
    // The close() is deliberate: a GC-timed destructor could fire while
    // workers or the valve are mid-shm I/O (cross-build locks can't see each
    // other), so the conn must tear down HERE, while the valve is stopped and
    // no worker has attached.
    const dropKernel = (): void => {
      kernel = null;
      this.closeKernel();
      parallel?.walValve?.start();
    };

    const total = this.queries.getUnresolvedReferencesCount();
    let processed = 0;
    const aggregateStats = {
      total: 0,
      resolved: 0,
      unresolved: 0,
      byMethod: {} as Record<string, number>,
      kernel: undefined as KernelResolveStats | undefined,
    };

    // Parallel pool, started before the loop. The first fan-out waits for
    // the workers to boot (module load + readonly DB open + framework detect
    // + cache warm + the snapshot kernel's node table). A pool failure
    // downgrades to the main-thread kernel permanently.
    let pool: ResolverPool | null = null;
    let poolReady = false;
    // Supertype walks read implements/extends edges, which only the
    // prerequisite phase writes. Workers open a snapshot BEFORE that phase so
    // its refs resolve in parallel with every other batch; once the phase is
    // persisted the pool is recycled onto a second snapshot that carries the
    // supertype edges (refreshSnapshotIfDue).
    let inPrereqPhase = true;
    // Prerequisite batches read whose supertype edges are not inserted yet.
    // The prefetch reads the first calls page (ending the phase) while the
    // last prerequisite batch is still in flight, so the phase flag alone
    // says nothing about what the db holds.
    let prereqUnpersisted = 0;
    let prereqBatchesPersisted = 0;
    const supertypesPersisted = (): boolean => !inPrereqPhase && prereqUnpersisted === 0;
    let snapshotComplete = false;
    const destroyPool = async (): Promise<void> => {
      const p = pool;
      pool = null;
      poolReady = false;
      if (p) await p.destroy().catch(() => undefined);
    };
    // Spawn the workers as soon as the pool is gated in. Their ~60ms module
    // load overlaps the kernel-reader snapshot copy and the prerequisite
    // batches, which resolve in the pool like every other batch.
    const preparePool = async (): Promise<ResolverPool | null> => {
      if (!parallel) return null;
      const poolSize = ResolverPool.preflight(parallel.dbPath, total);
      if (poolSize === null) return null;
      const p = ResolverPool.spawn(poolSize);
      if (process.env.CODEGRAPH_SYNTH_TIMINGS) {
        console.error(`[pool-timing] workers spawned (${poolSize})`);
      }
      return p;
    };
    // Open the workers over the snapshot as it stands. Called before the
    // first batch (the prerequisite phase included — those refs resolve in
    // the pool), with `supertypesComplete` telling the kernel whether the
    // implements/extends edges are all in yet.
    const openPool = async (supertypesComplete: boolean): Promise<boolean> => {
      if (!pool) return false;
      if (poolReady) return true;
      const t0 = Date.now();
      // Once workers attach, NO rusqlite conn may share the live -shm — not
      // even the main-thread kernel conn (only same-thread conns are
      // serialized). Close it BEFORE the snapshot fold: the fold is
      // off-thread shm work (its wal-index reset can leave the idle conn's
      // mapping stale → its later close SIGBUSes), and dropping the JS ref
      // alone leaves teardown to GC time.
      dropKernel();
      // Workers open the snapshot read-only; in rollback-journal mode (fast
      // init below the fixed gate) their reads would contend with the writer's
      // commits, so the pool needs WAL first. Declining keeps the run sequential.
      if (parallel!.ensureWalForPool && !parallel!.ensureWalForPool()) {
        await destroyPool();
        return false;
      }
      const tSnap = Date.now();
      const kernelDbPath = await this.ensureKernelReaderSnapshot(parallel!.foldWalForSnapshot);
      if (process.env.CODEGRAPH_SYNTH_TIMINGS) {
        console.error(`[pool-timing] kernel-reader snapshot: ${kernelDbPath ?? 'unavailable — no pool'} (snapshot ${Date.now() - tSnap}ms)`);
      }
      if (kernelDbPath === null) {
        await destroyPool();
        return false;
      }
      pool.open(
        parallel!.dbPath,
        this.projectRoot,
        kernelDbPath,
        supertypesComplete,
        parallel!.shareFrameworks ? this.getDetectedFrameworks() : undefined
      );
      // An open over a snapshot that already carries every supertype edge
      // needs no post-prerequisite refresh.
      if (supertypesComplete) snapshotComplete = true;
      try {
        // A bounded wait: a pool that doesn't come up leaves the run on its
        // own thread, as it would with no pool (upstream 4e96d759).
        let started = false;
        const start = pool.ready().then(
          () => { started = true; },
          (err: unknown) => { throw err; },
        );
        await poolStartSettled(start);
        if (!started) throw new Error(`resolver pool did not start within ${POOL_START_WAIT_MS}ms`);
        poolReady = true;
        if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[pool-timing] pool ready after ${Date.now() - t0}ms`);
      } catch (err) {
        logDebug('Resolver pool failed to start; resolving on the main thread', {
          error: err instanceof Error ? err.message : String(err),
        });
        await destroyPool();
      }
      return poolReady;
    };
    // The prerequisite→calls boundary: every implements/extends edge the walks
    // read is persisted, so hand the workers a snapshot that has them (a fresh
    // copy only if a prerequisite batch wrote any) before the first calls
    // batch fans out. A failed refresh destroys the pool; the calls batches
    // then resolve on the main thread.
    const refreshSnapshotIfDue = async (): Promise<void> => {
      if (!pool || snapshotComplete || !supertypesPersisted() || !this.kernelReaderSnapshot || !parallel?.foldWalForSnapshot) return;
      snapshotComplete = true;
      const tLp = Date.now();
      try {
        const stale = this.kernelReaderSnapshot;
        const fresh = prereqBatchesPersisted > 0
          ? await this.refreshKernelReaderSnapshot(parallel.foldWalForSnapshot)
          : stale;
        if (!fresh) throw new Error('snapshot copy failed');
        await pool.recycleWorkers(fresh);
        refsSinceRecycle = 0;
        if (process.env.CODEGRAPH_SYNTH_TIMINGS) {
          console.error(`[pool-timing] kernel snapshot refreshed after the prerequisite phase: ${fresh} (${Date.now() - tLp}ms)`);
        }
        if (fresh !== stale) {
          for (const suf of ['', '-wal', '-shm']) {
            try { fs.rmSync(stale + suf, { force: true }); } catch { /* best-effort scratch cleanup */ }
          }
        }
      } catch (err) {
        if (process.env.CODEGRAPH_SYNTH_TIMINGS) {
          console.error(`[pool-timing] kernel snapshot refresh failed, resolving on the main thread: ${err instanceof Error ? err.message : String(err)}`);
        }
        logDebug('Kernel snapshot refresh failed; resolving on the main thread', {
          error: err instanceof Error ? err.message : String(err),
        });
        await destroyPool();
      }
      lp('recycle', tLp);
    };
    if (parallel && total >= minRefsForPool()) {
      pool = await preparePool();
    }

    // Process in PIPELINED batches (double-buffer). The enumeration is the
    // head of the pending set in rowid order; every ref a persisted batch
    // processed leaves the pending set (resolved rows are deleted,
    // unresolvable ones flip to status='failed'), shifting the remaining
    // pending rows forward.
    let prevRemaining = Number.POSITIVE_INFINITY;

    // Cadence for the worker connection recycling below — ~40k refs between
    // recycles keeps the WAL shallow at kernel scale while a small sync
    // never recycles at all. (25 batches recovered only half the write tax —
    // the WAL re-deepened between recycles; reopens are sub-millisecond so
    // the shorter cadence is ~free.) Counted in refs, not batches: the
    // batch-page default grew to 40k and batch-counting would stretch the
    // cadence 8×. CODEGRAPH_POOL_RECYCLE_EVERY still reads as "batches" of
    // 5000 refs for back-compat.
    const RECYCLE_EVERY_REFS = (() => {
      const v = Number(process.env.CODEGRAPH_POOL_RECYCLE_EVERY);
      return (Number.isFinite(v) && v > 0 ? Math.floor(v) : 8) * 5_000;
    })();
    let refsSinceRecycle = 0;

    // Fan-out result of ResolverPool.resolveBatch, settled (never rejecting)
    // so a fan-out begun before the previous batch's persist can't produce an
    // unhandled rejection while it waits to be awaited.
    type PoolSettled =
      | { ok: true; out: Awaited<ReturnType<ResolverPool['resolveBatch']>> }
      | { ok: false; err: unknown };
    /** One page of pending refs: the loop's UnresolvedReference rows plus,
     *  when the kernel did the read, the native rows resolveChunk consumes. */
    type BatchPage = { refs: UnresolvedReference[]; kernelRefs: ResolveRefIn[] | null; prereq: boolean };
    type InFlight =
      | { mode: 'pool'; settled: Promise<PoolSettled> }
      | { mode: 'kernel'; outcomes: ResolveOutcome[] };

    // Resolve a page on the main-thread kernel. Only while no pool is up.
    const resolveOnMainKernel = async (batch: BatchPage): Promise<ResolveOutcome[]> => {
      const tOpen = Date.now();
      const k = await openMainKernel();
      if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[pool-timing] main kernel open: ${Date.now() - tOpen}ms`);
      let outcomes: ResolveOutcome[];
      if (!batch.kernelRefs) {
        outcomes = this.resolveChunkWithKernel(k, batch.refs);
      } else {
        outcomes = k.resolveChunk(batch.kernelRefs);
        if (outcomes.length !== batch.kernelRefs.length) {
          throw new Error(`kernel resolveChunk returned ${outcomes.length} outcomes for ${batch.kernelRefs.length} refs`);
        }
      }
      return outcomes;
    };

    // Begin one batch. With a pool, the workers resolve batch k+1 WHILE the
    // main thread persists batch k (persist measured at ~58% of resolution
    // wall on a 255k-ref repo). Each worker holds its own KernelResolver, so
    // the batch resolves natively across cores. Without a pool the main
    // kernel resolves eagerly here — it reads only nodes/bindings/files and
    // the supertype edges already persisted, so begin-time sees the same
    // state as settle-time.
    const beginBatch = async (batch: BatchPage): Promise<InFlight> => {
      // Open the pool on the pre-prerequisite snapshot so the prerequisite
      // refs resolve across the workers too; the calls phase refreshes it
      // once their supertype edges are persisted.
      if (pool && !poolReady) await openPool(supertypesPersisted());
      if (!batch.prereq) await refreshSnapshotIfDue();
      if (pool && poolReady) {
        return {
          mode: 'pool',
          settled: pool.resolveBatch(batch.refs).then(
            (out) => ({ ok: true as const, out }),
            (err: unknown) => ({ ok: false as const, err })
          ),
        };
      }
      return { mode: 'kernel', outcomes: await resolveOnMainKernel(batch) };
    };

    // Settle an in-flight batch to a ResolutionResult. Deferred post-pass refs
    // are appended HERE, in loop order — never inside the fan-out promise — so
    // admission order stays exactly the sequential order even while a later
    // batch resolves concurrently. A pool failure downgrades to the main
    // kernel permanently and re-resolves this batch there.
    const settleBatch = async (
      inFlight: InFlight,
      batch: BatchPage
    ): Promise<ResolutionResult> => {
      if (inFlight.mode === 'pool') {
        const settled = await inFlight.settled;
        if (settled.ok) {
          this.appendDeferredFromWorkers(settled.out.deferredChain, settled.out.deferredThisMember);
          return {
            resolved: settled.out.resolved,
            unresolved: settled.out.unresolved,
            stats: {
              total: batch.refs.length,
              resolved: settled.out.resolved.length,
              unresolved: settled.out.unresolved.length,
              byMethod: settled.out.byMethod,
              kernel: settled.out.kernel,
            },
          };
        }
        logDebug('Parallel resolution failed; resolving on the main thread', {
          error: settled.err instanceof Error ? settled.err.message : String(settled.err),
        });
        await destroyPool();
        inFlight = { mode: 'kernel', outcomes: await resolveOnMainKernel(batch) };
      }
      const byMethod: Record<string, number> = {};
      const kernelStats = ReferenceResolver.emptyKernelStats();
      const resolved: ResolvedRef[] = [];
      const unresolved: UnresolvedRef[] = [];
      for (let i = 0; i < batch.refs.length; i++) {
        const { ref, result } = this.settleKernelRef(batch.refs[i]!, inFlight.outcomes[i]!, kernelStats);
        if (result) {
          resolved.push(result);
          byMethod[result.resolvedBy] = (byMethod[result.resolvedBy] || 0) + 1;
        } else {
          unresolved.push(ref);
        }
        const y = maybeYield();
        if (y) await y;
      }
      return {
        resolved,
        unresolved,
        stats: {
          total: batch.refs.length,
          resolved: resolved.length,
          unresolved: unresolved.length,
          byMethod,
          kernel: kernelStats,
        },
      };
    };

    // Bulk edge load: on big runs, drop the non-unique edge indexes for the
    // duration of the batch loop (the identity index stays — OR IGNORE dedup
    // and the source-keyed supertype-walk reads both live on it). Recreated in
    // the inner finally BEFORE synthesis, whose passes read kind-keyed.
    // Measured on a 224k-edge resolution set: insert 2.8s → 1.1s + 0.3s
    // recreate. Gated at minRefsForBulkLoad(), NOT the pool floor: this window
    // scans and rebuilds whole-table indexes, so it must stay on large runs.
    let bulkEdgesActive = false;
    if (parallel?.bulkEdgeLoad && total >= minRefsForBulkLoad()) {
      try {
        parallel.bulkEdgeLoad.begin();
        bulkEdgesActive = true;
      } catch { /* keep the indexes; inserts just pay the per-row maintenance */ }
    }
    // Same gate for the ref-index window: the loop's deletes stop maintaining
    // the five sync-path unresolved_refs indexes, and the end-of-loop rebuild
    // is near-free (only failed refs survive the loop).
    let bulkRefsActive = false;
    if (parallel?.refIndexLoad && total >= minRefsForBulkLoad()) {
      try {
        parallel.refIndexLoad.begin();
        bulkRefsActive = true;
      } catch { /* keep the indexes; deletes just pay the per-row maintenance */ }
    }

    try {
    try {
    // Orphans retain interruption/re-extraction order, not clean-index order.
    // A caller can precede its imports or supertypes by many batches (#1577).
    // Drain those prerequisites first, then start a fresh keyset cursor over
    // the remaining kinds. The disjoint filters let us prefetch across the
    // phase boundary before cleanup without re-reading the current batch.
    let prerequisites = true;
    let afterRowId = 0;
    // One page of the keyset scan — kernel read when the main kernel is open
    // (identical predicate + ordering), TypeScript read otherwise.
    const readPage = (after: number, prereq: boolean): BatchPage => {
      if (kernel) {
        const kernelRefs = kernel.readPendingBatch(after, batchSize, prereq);
        return { refs: kernelRefs.map(ReferenceResolver.kernelRowToUnresolved), kernelRefs, prereq };
      }
      return {
        refs: this.queries.getUnresolvedReferencesBatchAfter(after, batchSize, prereq),
        kernelRefs: null,
        prereq,
      };
    };
    const readNextBatch = (): BatchPage => {
      let next = readPage(afterRowId, prerequisites);
      if (next.refs.length === 0 && prerequisites) {
        prerequisites = false;
        inPrereqPhase = false;
        afterRowId = 0;
        next = readPage(afterRowId, prerequisites);
      }
      if (next.refs.length > 0) afterRowId = next.refs[next.refs.length - 1]!.rowId!;
      if (next.refs.length > 0 && next.prereq) prereqUnpersisted++;
      return next;
    };
    tLp = Date.now();
    let batch = readNextBatch();
    lp('read', tLp);
    let inFlight: InFlight | null = batch.refs.length > 0 ? await beginBatch(batch) : null;
    while (batch.refs.length > 0 && inFlight) {
      // Prefetch the NEXT batch before this one persists: this batch's rows
      // are still pending (nothing has mutated the table since they were
      // read), so seeking past this batch's last row id in the same rowid
      // enumeration yields the following batch (keyset — OFFSET re-walked the
      // accumulated failed prefix every read, 54.6s at kernel scale, §7a.2).
      tLp = Date.now();
      const nextBatch = readNextBatch();
      lp('read', tLp);

      // Fan the next batch out BEFORE settling this one when every guard is
      // met, so its chunks sit in the workers' queues while this batch's
      // straggler chunks finish — the workers never idle at the batch tail.
      // Safe only under the pool + calls phase: workers resolve against the
      // fixed kernel-reader snapshot, so nothing they read can be affected by
      // this batch's unpersisted edges (the supertype ordering below is for
      // the main-kernel path). The prerequisite→calls transition and any
      // kernel-mode batch keep the old order: the snapshot refresh must land
      // before the first calls batch fans out, and a main-kernel batch reads
      // live edges at fan-out time. Admission still settles in batch order —
      // only fan-out timing moves.
      let nextInFlight: InFlight | null = null;
      if (nextBatch.refs.length > 0 && pool && poolReady && !batch.prereq && !nextBatch.prereq) {
        nextInFlight = await beginBatch(nextBatch);
      }

      const tBatch = Date.now();
      const result = await settleBatch(inFlight, batch);
      if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[pool-timing] batch ${inFlight.mode}: ${batch.refs.length} refs in ${Date.now() - tBatch}ms`);
      if (process.env.CODEGRAPH_RESOLVE_DEBUG) {
        const accounted = result.resolved.length + result.unresolved.length;
        const first = batch.refs[0]?.rowId ?? -1;
        const last = batch.refs[batch.refs.length - 1]?.rowId ?? -1;
        const seen = new Set<number>();
        for (const r of result.resolved) if (r.original.rowId != null) seen.add(r.original.rowId);
        for (const u of result.unresolved) if (u.rowId != null) seen.add(u.rowId);
        const missing = batch.refs.filter((r) => r.rowId != null && !seen.has(r.rowId)).length;
        if (missing > 0 || accounted !== batch.refs.length) {
          console.error(`[resolve-debug] batch [${first}..${last}] mode=${inFlight.mode} refs=${batch.refs.length} resolved=${result.resolved.length} unresolved=${result.unresolved.length} missingRowIds=${missing}`);
        }
      }
      lp('settle', tBatch);

      // WAL-valve backstop at the ONE pool-idle boundary of the double-buffer
      // (this batch settled, the next not yet fanned out): past the hard cap
      // the writer parks for a full backfill here, where the pool's readers
      // are all between statements — so the backfill completes, readers
      // re-enter at SQLite's backfilled mark, and the next persist commit
      // WRAPS the WAL instead of growing it. No-op (one fstat) under the cap.
      tLp = Date.now();
      // Skipped while a kernel conn is live — the valve is stopped then, and
      // a parked-barrier backfill is still an off-thread shm writer.
      const bp = kernel ? null : parallel?.backpressure?.();
      if (bp) {
        // Hold chunk dispatch while the valve checkpoints: in-flight reads
        // drain and release their WAL marks, and no new ones start — a
        // continuous reader stream would pin the checkpoint indefinitely.
        pool?.pauseDispatch();
        try {
          await bp;
        } finally {
          pool?.resumeDispatch();
        }
      }
      lp('backpressure', tLp);

      // Recycle the workers' read connections periodically at this same
      // worker-idle boundary (batch k settled, batch k+1 not yet fanned
      // out): a long-lived reader pins WAL checkpoint progress, and the
      // deep WAL that accumulates behind it taxes the writer's OWN page
      // operations — the §7a.6 writes-under-readers finding (deletes
      // 42.6s → 118.8s from 0 to 4 attached readers; an aggressive valve
      // recovered the writes but paid +129s in full-park folds). Releasing
      // the read marks every ~40k resolved refs lets the existing checkpoints
      // advance instead, at ~milliseconds of reopen cost. A failed recycle
      // downgrades to the main-thread kernel permanently, as a failed fan-out
      // does.
      refsSinceRecycle += batch.refs.length;
      if (pool && poolReady && refsSinceRecycle >= RECYCLE_EVERY_REFS) {
        refsSinceRecycle = 0;
        tLp = Date.now();
        // Fire WITHOUT awaiting: 'recycle' queues per-worker FIFO behind any
        // in-flight and already-fanned chunks, so awaiting here drains the
        // whole overlapped pipeline — measured ~4s parked on pretix once the
        // next batch fans out early. Ordering still holds (FIFO), and a
        // failure still downgrades: the worker-side error sets pool.failed,
        // rejecting the next fan-out, and the ack-timeout path lands here.
        const p = pool;
        p.recycleWorkers().catch((err) => {
          logDebug('Worker connection recycle failed; resolving on the main thread', {
            error: err instanceof Error ? err.message : String(err),
          });
          if (pool === p) void destroyPool();
        });
        lp('recycle', tLp);
      }

      // Persist in bounded sub-transactions with yields between: a whole
      // batch's edge insert / keyed deletes are otherwise one solid
      // synchronous span each on a multi-GB index, sitting BETWEEN the
      // per-ref yields — the last unyielded stretch of the resolution loop.
      // Crash semantics are unchanged (already several transactions): edges
      // land before their refs are deleted, so a kill mid-way re-resolves
      // the remainder idempotently on the next run/sweep (#1187).
      const PERSIST_CHUNK = 1000;
      const tPersist = Date.now();

      // Persist SUPERTYPE edges before fanning out the next batch: later
      // batches read this batch's edges — resolveMethodOnType walks
      // supertype chains over `extends`/`implements` edges that earlier
      // batches resolved, so a receiver typed as a subclass only reaches a
      // method declared on its base class if those edges are visible.
      // (Validated on dubbo: fanning out first downgraded exactly those
      // supertype-method resolutions from the 0.9 typed-receiver path to the
      // 0.65 word-overlap fallback.) Every OTHER edge kind has no mid-loop
      // reader — the only loop-time edge lookups are supertype/`contains`
      // walks, and `contains` edges all come from extraction — so they
      // persist AFTER fan-out, overlapped with the next batch's resolution
      // like the ref cleanup below. The extends→implements promotion in
      // createEdges stays inside the supertype set, so partitioning on the
      // ref's effective edge kind is exact; the identity index keys on kind
      // too, so dedup can't collide across the partition.
      tLp = Date.now();
      const supertypeRefs: ResolvedRef[] = [];
      const otherRefs: ResolvedRef[] = [];
      for (const r of result.resolved) {
        const k = r.edgeKind ?? r.original.referenceKind;
        (k === 'extends' || k === 'implements' ? supertypeRefs : otherRefs).push(r);
      }
      const supertypeEdges = this.createEdges(supertypeRefs);
      lp('createEdges', tLp);
      tLp = Date.now();
      for (let i = 0; i < supertypeEdges.length; i += PERSIST_CHUNK) {
        this.queries.insertEdges(supertypeEdges.slice(i, i + PERSIST_CHUNK));
        await maybeYield();
      }
      if (batch.prereq) {
        prereqUnpersisted--;
        prereqBatchesPersisted++;
      }
      lp('insertEdges', tLp);

      // NOW fan the next batch out — workers see the supertype edge state
      // the sequential baseline would, while the main thread spends the
      // REST of the persist (all other edges + ref deletes + failed parking
      // below) overlapped with their resolution — the double-buffer.
      // Under the pool+calls fast path it already fanned out above.
      if (!nextInFlight) {
        nextInFlight = nextBatch.refs.length > 0 ? await beginBatch(nextBatch) : null;
      }

      tLp = Date.now();
      const otherEdges = this.createEdges(otherRefs);
      lp('createEdges', tLp);
      tLp = Date.now();
      for (let i = 0; i < otherEdges.length; i += PERSIST_CHUNK) {
        this.queries.insertEdges(otherEdges.slice(i, i + PERSIST_CHUNK));
        await maybeYield();
      }
      lp('insertEdges', tLp);

      // Clean up resolved refs so they don't appear in the next batch —
      // by row id, so a same-key sibling ref in a LATER batch (same caller
      // calling the same callee at another line) is left pending for its own
      // attempt instead of being swept out with this batch's rows (#1269).
      tLp = Date.now();
      let removedThisBatch = 0;
      const resolvedCleanup = ReferenceResolver.partitionResolvedCleanup(result.resolved);
      for (let i = 0; i < resolvedCleanup.rowIds.length; i += PERSIST_CHUNK) {
        removedThisBatch += this.queries.deleteReferencesByRowIds(resolvedCleanup.rowIds.slice(i, i + PERSIST_CHUNK));
        await maybeYield();
      }
      for (let i = 0; i < resolvedCleanup.legacyKeys.length; i += PERSIST_CHUNK) {
        removedThisBatch += this.queries.deleteSpecificResolvedReferences(resolvedCleanup.legacyKeys.slice(i, i + PERSIST_CHUNK));
        await maybeYield();
      }
      lp('deletes', tLp);

      // Park unresolvable refs from this batch as status='failed' so they
      // leave the pending set (the batch reader and non-progress guard below
      // only see pending rows) but stay retryable when a later sync adds a
      // symbol that could satisfy them (#1240).
      tLp = Date.now();
      const failures = this.nonDeferredFailures(result.unresolved);
      const deferredCount = result.unresolved.length - failures.length;
      const failedCleanup = ReferenceResolver.partitionFailedCleanup(failures);
      for (let i = 0; i < failedCleanup.byRowId.length; i += PERSIST_CHUNK) {
        removedThisBatch += this.queries.markReferencesFailedByRowIds(failedCleanup.byRowId.slice(i, i + PERSIST_CHUNK));
        await maybeYield();
      }
      for (let i = 0; i < failedCleanup.legacyKeys.length; i += PERSIST_CHUNK) {
        removedThisBatch += this.queries.markReferencesFailed(failedCleanup.legacyKeys.slice(i, i + PERSIST_CHUNK));
        await maybeYield();
      }
      lp('marks', tLp);
      if (process.env.CODEGRAPH_RESOLVE_DEBUG) {
        const first = batch.refs[0]?.rowId ?? -1;
        const last = batch.refs[batch.refs.length - 1]?.rowId ?? -1;
        console.error(`[resolve-debug] batch [${first}..${last}] mode=${inFlight.mode} refs=${batch.refs.length} res=${result.resolved.length} unres=${result.unresolved.length} deferred=${deferredCount} removed=${removedThisBatch}`);
      }
      if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[pool-timing] batch persist: ${Date.now() - tPersist}ms`);

      // Aggregate stats
      aggregateStats.total += result.stats.total;
      aggregateStats.resolved += result.stats.resolved;
      aggregateStats.unresolved += result.stats.unresolved;
      for (const [method, count] of Object.entries(result.stats.byMethod)) {
        aggregateStats.byMethod[method] = (aggregateStats.byMethod[method] || 0) + count;
      }
      if (result.stats.kernel) {
        aggregateStats.kernel ??= { handled: 0 };
        aggregateStats.kernel.handled += result.stats.kernel.handled;
        aggregateStats.kernel.frameworkMerge =
          (aggregateStats.kernel.frameworkMerge ?? 0) + (result.stats.kernel.frameworkMerge ?? 0);
        aggregateStats.kernel.frameworkMergeWithCands =
          (aggregateStats.kernel.frameworkMergeWithCands ?? 0) +
          (result.stats.kernel.frameworkMergeWithCands ?? 0);
      }

      processed += batch.refs.length;
      onProgress?.(processed, total);

      // Yield so progress UI can render between batches
      await new Promise(resolve => setImmediate(resolve));

      // NOTE: there used to be an extra early break here when a batch resolved
      // nothing (`result.unresolved.length === batch.length`). That was wrong:
      // an all-unresolvable batch still DELETES its rows (progress), yet the
      // break abandoned every batch after it in the same run — on a repo whose
      // first 5000 refs are all external/stdlib calls, resolution stopped at
      // batch one and left the rest of the table as permanent orphans (#1187).
      // The count-based guard below catches the true no-progress case.

      // Non-progress guard (defense-in-depth). Ordinary attempts must leave
      // the pending set; a mismatched original reference can make legacy-key
      // cleanup a no-op. Keep the guard against that broken persistence even
      // though keyset pagination now advances independently of row cleanup.
      // An abandoned prefetched batch has no side effects until settleBatch.
      // Non-progress signal, now O(1): `changes` summed across this batch's
      // deletes + failed-parks is the DIRECT evidence the guard's old count
      // diff inferred — a resolver returning a mismatched name makes the keyed
      // cleanup no-op, which shows up here as zero removals. The per-batch
      // COUNT(*) it replaces walked every remaining pending row — O(N²/batch)
      // over a run, 93.9s of the kernel-scale batch loop (§7a.2). A REAL count
      // runs only on the suspicious path (claimed-work batch removed nothing —
      // e.g. every row was a sibling a legacy-key sweep already consumed),
      // where it arbitrates stop-vs-continue exactly as before.
      // Deferred refs legitimately remain pending for the post-pass. The
      // keyset cursor advances past them; they must not trigger this guard.
      if (removedThisBatch + deferredCount <= 0 && batch.refs.length > 0) {
        tLp = Date.now();
        const remaining = this.queries.getUnresolvedReferencesCount();
        lp('countGuard', tLp);
        if (remaining >= prevRemaining) break;
        prevRemaining = remaining;
      }

      // Advance the pipeline: the prefetched batch (already fanned out when
      // the pool is on) becomes the current one.
      batch = nextBatch;
      inFlight = nextInFlight;
    }
    } finally {
      // The kernel's settle work ended with the loop — close the conn now.
      // The index-recreate fold and synthesis both invoke backpressure,
      // which runs an OFF-THREAD checkpoint even while the valve's timer is
      // stopped: that must never coexist with a live rusqlite conn on the
      // same -shm (cross-build wal-index locks can't see each other).
      // Deferred passes lazily re-open it below.
      if (kernel) dropKernel();
      // Recreate the edge indexes BEFORE synthesis (kind-keyed reads) and on
      // any error path. A crash before this line is healed by the next
      // DatabaseConnection open (schema.sql re-applies IF NOT EXISTS).
      if (bulkRefsActive) {
        const tRef = Date.now();
        await parallel!.refIndexLoad!.end();
        if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[phase-timing] ref-index-recreate: ${Date.now() - tRef}ms`);
      }
      if (bulkEdgesActive) {
        const tIdx = Date.now();
        await parallel!.bulkEdgeLoad!.end();
        if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[phase-timing] edge-index-recreate: ${Date.now() - tIdx}ms`);
        // The recreate just wrote every non-unique edge index into the WAL
        // (multi-GB at kernel scale) with the pool idle — fold before the
        // synthesis passes pin readers against it for minutes.
        const bp = parallel?.backpressure?.();
        if (bp) await bp;
      }
    }

    // A sweep whose refs are all prerequisites (imports/extends/implements)
    // never enters a calls batch, so the post-prerequisite refresh never ran.
    // Refresh now so synthesis reads the supertype edges the loop just
    // persisted, then keep the pool for its passes (or discard it and let
    // synthesis take the sequential path).
    if (pool && poolReady) {
      await refreshSnapshotIfDue();
    } else if (pool && !poolReady) {
      if (!(await openPool(supertypesPersisted()))) await destroyPool();
    }

    // Dynamic-edge synthesis: now that all base `calls` edges are persisted,
    // synthesize observer/callback dispatch edges (dispatcher → registered
    // callbacks) that static parsing leaves out. Best-effort — never fail the
    // index on it. The pool (when it survived resolution) is REUSED to fan the
    // independent passes across its read-only workers — that's why its destroy
    // lives in the finally below, after synthesis, not at the end of the batch
    // loop. See docs/design/callback-edge-synthesis.md.
    const tSynth = Date.now();
    try {
      const emitted: { edges?: Edge[] } = {};
      aggregateStats.byMethod['callback-synthesis'] = await synthesizeCallbackEdges(
        this.queries,
        this.context,
        onSynthesisProgress,
        pool,
        parallel?.backpressure,
        emitted
      );
      this.synthesisRuns++;
      this.lastSynthesizedEdges = emitted.edges ?? [];
      this.queries.replaceSynthesisInputs(collectSynthesisInputs(this.context));
      this.queries.setSynthesisPending(false);
    } catch {
      // synthesis is additive and optional; ignore failures
    }
    if (process.env.CODEGRAPH_SYNTH_TIMINGS) console.error(`[phase-timing] callback-synthesis: ${Date.now() - tSynth}ms`);
    // Full index: sign near-duplicate bodies now, while the pool is still
    // open and idle. The callback falls back to the in-process path when no
    // pool engaged; it never fails the index.
    if (parallel?.nearDuplicates) {
      try {
        await parallel.nearDuplicates(pool);
      } catch (err) {
        logDebug('Near-duplicate refresh failed; the index stands', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    } finally {
      if (pool) await pool.destroy().catch(() => undefined);
      // The workers' kernel-reader snapshot is per-run scratch — remove it.
      // The pool is gone now, so a later pass (deferred/chained resolution,
      // a subsequent resolveAndPersistBatched) may lazily re-init the main
      // kernel conn on the live db: no cross-build concurrency remains.
      if (this.kernelReaderSnapshot !== undefined) {
        const snap = this.kernelReaderSnapshot;
        this.kernelReaderSnapshot = undefined;
        if (snap) {
          for (const suf of ['', '-wal', '-shm']) {
            try { fs.rmSync(snap + suf, { force: true }); } catch { /* best-effort scratch cleanup */ }
          }
        }
      }
    }

    if (process.env.CODEGRAPH_RESOLVE_DEBUG) {
      const pending = this.queries.getUnresolvedReferencesCount();
      console.error(`[resolve-debug] loop end: pending=${pending} deferredRowIds=${this.deferredRowIds.size} deferredChain=${this.deferredChainRefs.length} deferredThis=${this.deferredThisMemberRefs.length}`);
      if (pending > 0) {
        const rows = this.queries.getUnresolvedReferencesBatchAfter(0, 4000, undefined);
        const inDeferred = rows.filter((r) => r.rowId != null && this.deferredRowIds.has(r.rowId)).length;
        console.error(`[resolve-debug] pending sample(${rows.length}): deferredRowIds∩pending=${inDeferred} ${rows.slice(0, 10).map((r) => `${r.rowId}:${r.referenceKind}:${r.referenceName}`).join(' ')}`);
      }
    }
    if (aggregateStats.kernel && process.env.CODEGRAPH_RESOLVE_PROFILE) {
      const { handled, frameworkMerge, frameworkMergeWithCands } = aggregateStats.kernel;
      console.error(`[resolve-profile] kernel: handled=${handled}`);
      if (frameworkMerge || frameworkMergeWithCands) {
        console.error(
          `[resolve-profile] kernel framework-merge refs: no_candidates=${frameworkMerge ?? 0} with_candidates=${frameworkMergeWithCands ?? 0}`
        );
      }
    }
    if (loopProf) {
      const parts = Object.entries(loopProf).map(([k, v]) => `${k}=${(v / 1000).toFixed(1)}s`).join(' ');
      console.error(`[resolve-profile] loop-stages ${parts}`);
    }

    return {
      resolved: [],
      unresolved: [],
      stats: aggregateStats,
    };
  }

  /**
   * Get detected frameworks
   */
  getDetectedFrameworks(): string[] {
    return this.frameworks.map((f) => f.name);
  }

  /** The project file a module specifier written in `fromFile` names, as its import resolves it; null when none. */
  resolveModuleFile(specifier: string, fromFile: string, language: Language): string | null {
    return resolveImportPath(specifier, fromFile, language, this.context);
  }

  /**
   * Whether a failed import could name one of `files`, the files a sync just
   * added: the test the import retry puts a crowded key's imports to
   * (`QueryBuilder.getRetryableFailedImports`). `utils` is the path stem of a
   * project's own `./utils` and of every `jotai/utils` and `@scope/pkg/utils`
   * import alike, and `assert` the name of every binding of `import * as
   * assert from 'assert'`, so past the retry's ceiling a key holds the few
   * imports an added `utils.ts` or `assert.ts` is for among hundreds that no
   * file of the project is.
   *
   * A JavaScript or TypeScript import reaches a file by the module it is
   * written as (a path, a tsconfig alias or a workspace package, an `index`
   * file and the emitted `.js` of a `.ts` included), by a framework's alias
   * (SvelteKit's `$lib/…`) or by the file's own name (`…/utils.js`). One that
   * none of those lead to an added file — a package, an import binding, a
   * workspace package's subpath only its `exports` map resolves — names none
   * of them. Of an import written in another language this knows nothing, so
   * a crowded key skips it, as it always has.
   */
  couldNameAnyOf(files: readonly string[]): (reference: UnresolvedReference) => boolean {
    const added = new Set(files);
    const names = new Set(files.map((file) => file.slice(file.lastIndexOf('/') + 1)));
    return (reference) => {
      const language = reference.language || this.getLanguageFromNodeId(reference.fromNodeId);
      if (!ESM_IMPORT_LANGUAGES.has(language)) return false;
      const ref: UnresolvedRef = {
        fromNodeId: reference.fromNodeId,
        referenceName: reference.referenceName,
        referenceKind: reference.referenceKind,
        line: reference.line,
        column: reference.column,
        filePath: reference.filePath || this.getFilePathFromNodeId(reference.fromNodeId),
        language,
        rowId: reference.rowId,
      };
      const name = ref.referenceName;
      if (names.has(name.slice(name.lastIndexOf('/') + 1))) return true;
      // Where the specifier leads first: a package's leads nowhere, and only
      // then is it worth asking whether the resolver reads the reference as a
      // module, which for a bare name means reading the file's imports.
      const target = resolveImportPath(name, ref.filePath, language, this.context);
      if (target !== null && added.has(target) && jsModuleFile(ref, this.context) === target) return true;
      // A framework's alias is a path (`$lib/x`, `~/x`); a bare name, which
      // every binding is, is no alias, and asking reads the file.
      return name.includes('/') && this.frameworksFor(language).some((framework) => {
        const result = framework.resolve(ref, this.context);
        return result !== null && added.has(this.nodeById(result.targetNodeId)?.filePath ?? '');
      });
    };
  }

  /** True when a detected router binds navigation calls to its routes (see {@link reopenNavigationsFor}). */
  hasNavigationRouters(): boolean {
    return this.frameworks.some((f) => f.navigation !== undefined);
  }

  /**
   * Put back in the pending set the navigation calls `routes` — route nodes a
   * sync added, removed or renamed ({@link changedRoutes}) — may now resolve
   * differently, for the sync's resolution sweep: the calls parked as failed,
   * and the calls whose `navigates` edges a router's resolver made. Calls in
   * `changedFilePaths` are left alone; the sync resolved them against the new
   * routes already. Returns the number of references put back.
   *
   * A navigation call names its route by path (`navigate('/login')`) and its
   * reference by the router's method (`navigate`, `history.push`), so a route
   * table that changed in another file is invisible to the rest of sync. A
   * call parked as failed while its route was missing is keyed on `push`,
   * which no synced file defines, and a resolved call keeps the route it bound
   * to while a better one was missing (a catch-all, a parameter route, one arm
   * of a conditional) or a route renamed under it. A full index resolves every
   * call against the final table. Each router says which calls a route of its
   * own can answer (`FrameworkResolver.navigation`): the method tails, and the
   * apps whose files match against that route's table. A name more of those
   * calls share than `perNameCeiling` is skipped, as the symbol retry skips a
   * common tail.
   */
  reopenNavigationsFor(routes: readonly Node[], changedFilePaths: readonly string[] = [], perNameCeiling: number = 500): number {
    if (routes.length === 0) return 0;
    const plans: Array<{ router: FrameworkResolver; scopes: string[] }> = [];
    const tails = new Set<string>();
    for (const router of this.frameworks) {
      if (!router.navigation) continue;
      const scopes = new Set<string>();
      for (const route of routes) {
        for (const scope of router.navigation.scope(route, this.context) ?? []) scopes.add(scope);
      }
      if (scopes.size === 0) continue;
      plans.push({ router, scopes: [...scopes] });
      for (const tail of router.navigation.tails) tails.add(tail);
    }
    if (plans.length === 0) return 0;
    const claimed = (name: string, filePath: string): boolean =>
      plans.some(({ router, scopes }) => scopes.some((scope) => filePath.startsWith(scope)) && router.claimsReference?.(name) === true);

    const fresh = new Set(changedFilePaths);
    const failed = new Map<string, number[]>();
    for (const ref of this.queries.getFailedCallsByTail([...tails])) {
      if (fresh.has(ref.filePath) || !claimed(ref.referenceName, ref.filePath)) continue;
      const rowIds = failed.get(ref.referenceName);
      if (rowIds) rowIds.push(ref.rowId);
      else failed.set(ref.referenceName, [ref.rowId]);
    }
    const resolved = new Map<string, Array<Edge & { edgeId: number; sourceFilePath: string; sourceLanguage: Language }>>();
    for (const edge of this.queries.getResolvedNavigations()) {
      const name = edge.metadata?.refName;
      if (typeof name !== 'string' || fresh.has(edge.sourceFilePath) || !claimed(name, edge.sourceFilePath)) continue;
      const edges = resolved.get(name);
      if (edges) edges.push(edge);
      else resolved.set(name, [edge]);
    }

    const rowIds: number[] = [];
    const edgeIds: number[] = [];
    const refs: UnresolvedReference[] = [];
    // A conditional's arms are edges of one call: it goes back as one reference.
    const sites = new Set<string>();
    for (const name of new Set([...failed.keys(), ...resolved.keys()])) {
      const rows = failed.get(name) ?? [];
      const edges = resolved.get(name) ?? [];
      if (rows.length + edges.length > perNameCeiling) continue;
      for (const rowId of rows) rowIds.push(rowId);
      for (const edge of edges) {
        const ref = resurrectRefFromDroppedEdge(edge);
        if (!ref) continue;
        edgeIds.push(edge.edgeId);
        const site = `${ref.fromNodeId}\0${ref.referenceName}\0${ref.line}\0${ref.column}`;
        if (sites.has(site)) continue;
        sites.add(site);
        refs.push(ref);
      }
    }
    if (edgeIds.length > 0) this.queries.replaceResolutionEdgesWithUnresolvedRefs(edgeIds, refs);
    return this.queries.reopenFailedReferences(rowIds) + refs.length;
  }

  /**
   * Get file path from node ID
   */
  private getFilePathFromNodeId(nodeId: string): string {
    const node = this.nodeById(nodeId);
    return node?.filePath || '';
  }

  /**
   * Get language from node ID
   */
  private getLanguageFromNodeId(nodeId: string): UnresolvedRef['language'] {
    const node = this.nodeById(nodeId);
    return node?.language || 'unknown';
  }

  /**
   * Second pass for `this.<member>` refs whose member wasn't on the enclosing
   * class itself (#808): once implements/extends edges exist, walk the
   * class's supertypes (transitively, depth-capped) and resolve the member on
   * the nearest one that declares it — `this.handleSubmit` registered in a
   * subclass resolves to `FormBase::handleSubmit`. Validated targets only
   * (function/method kind, same language family); no match → no edge.
   * Mirrors resolveChainedCallsViaConformance's lifecycle. Returns the number
   * of newly-created edges.
   */
  async resolveDeferredThisMemberRefs(): Promise<number> {
    const deferred = this.deferredThisMemberRefs;
    this.deferredThisMemberRefs = [];
    if (deferred.length === 0) return 0;

    this.clearCaches();
    // Synchronous main-thread post-pass with a per-ref supertype BFS — yield
    // periodically so the #850 liveness watchdog heartbeat can fire (#1091).
    const maybeYield = createYielder();
    const resolved: ResolvedRef[] = [];
    const native = this.resolveDeferredNatively(deferred, (k, rows) => k.resolveDeferredThisMembers(rows));
    for (let i = 0; i < deferred.length; i++) {
      const verdict = this.kernelVerdict(deferred[i]!, native[i]!);
      if (verdict) resolved.push(verdict);
      await maybeYield();
    }
    return this.persistDeferredReferences(deferred, resolved);
  }

  /**
   * Drop a resolution whose target cannot be what the reference names.
   * Applied at the `resolveOne` seam so it covers every strategy uniformly —
   * framework, import, name-match, chain, CFML component path.
   *
   * For `imports`: the target must be importable. A member that only exists
   * inside a type never is.
   *
   * For a Go type position: the target is a type of the package Go reads the
   * name from, moved there when a strategy found a method, a function or
   * another package's type (see goTypePositionTarget).
   *
   * For `extends`/`implements`, it cannot be describing a real supertype when:
   *
   *  1. The target's kind can never be a supertype (an enum member, a method,
   *     a variable). `matchByExactName` additionally narrows its candidate
   *     pool by the same set, so a legitimate supertype outranks a same-named
   *     non-type rather than merely losing its edge.
   *  2. The name is imported from outside the repo, so NO local node is the
   *     referent. Without this, filtering by kind alone just relocates the
   *     false edge onto the next same-named local type.
   *
   * One exception to (1): a TypeScript VALUE that shares its name with a type
   * in the same file. `export const IFoo = createDecorator<IFoo>('foo')` beside
   * `export interface IFoo` is how VS Code declares every service, and an
   * import of `IFoo` resolves to the file with both — a strategy that takes the
   * first export of that name gets the value. The strategy found the right
   * file and name; the type declared there is the supertype, so the edge moves
   * to it rather than being dropped (dropping it lost ~900 `implements` edges
   * on vscode).
   *
   * Otherwise this only ever REMOVES an edge, never adds one. A dropped ref
   * stays in `unresolved_refs` as `failed`, which is the honest record for a
   * supertype that lives outside the repo — silent beats wrong.
   */
  private gateTargetKind(result: ResolvedRef | null, ref: UnresolvedRef): ResolvedRef | null {
    if (!result) return result;

    // A `#define` is a value, never a callee (#1838): a macro defined only in
    // an unrelated file is not what `NAME(x)` here expands to either.
    if (ref.referenceKind === 'calls') {
      const target = this.nodeById(result.targetNodeId);
      if (target?.kind === 'constant' && CPP_DEFINE_SIGNATURE.test(target.signature ?? '')) return null;
      // A Go call made through an expression — `h.Validate().Error()`, a
      // `.Metrics()` chained onto the line above — calls a method of whatever
      // the expression is. A type is called only bare (`T(x)`, `(*T)(x)`) or
      // through its package; as a struct here it read as an instantiation.
      if (target && ref.language === 'go' && GO_TYPE_KINDS.has(target.kind) &&
          !ref.referenceName.includes('.') && !isGoBareName(ref, this.context)) return null;
    }

    // A TypeScript interface or type alias is no value: nothing calls one or
    // makes an instance of it. A strategy that found one by name meant the
    // value its file declares beside it (`interface Ok` and `function Ok` in a
    // result module); with none there, the name is a value from elsewhere
    // that the project only types (`new Response()`, `new Worker()`), and
    // links nothing.
    if ((ref.referenceKind === 'calls' || ref.referenceKind === 'instantiates') && ESM_IMPORT_LANGUAGES.has(ref.language)) {
      const target = this.nodeById(result.targetNodeId);
      if (target && (target.kind === 'interface' || target.kind === 'type_alias')) {
        const value = this.sameNamedValueOfType(target);
        if (!value) return null;
        result = { ...result, targetNodeId: value.id };
      }
    }

    // An `imports` reference names something importable — never a member that
    // only exists inside a type, nor its own import statement. A module path
    // that names no file (`./missing`, `stdio.h`, `pkg.mod`, a C# `using` of
    // an outside namespace) reaches the statement by its qualified name; as an
    // edge to itself it is never retried, while a failed ref is retried by the
    // sync that adds the file it names.
    if (ref.referenceKind === 'imports') {
      const target = this.nodeById(result.targetNodeId);
      if (target?.kind === 'import' && target.filePath === ref.filePath) return null;
      // The module a Python import statement names is a module, whatever a
      // framework's naming says (`import router` is no FastAPI `router = …`).
      if (target && ref.language === 'python' && target.kind !== 'file' && target.kind !== 'module' &&
          (this.kernelResolver ?? this.liveKernel(1)).isPythonImportModule(this.pythonKernelRef(ref))) return null;
      return target && !isImportableKind(target.kind) ? null : result;
    }

    // A Go type declaration — an alias, a defined type, a struct's fields —
    // names its types as an embedding does (below): written through a package
    // that is none of the file's imports as indexed, the type found by its
    // bare name is another package's namesake, or the declaration itself
    // (`op clientv3.Op` beside the file's own `Op`).
    if (ref.language === 'go' && ref.referenceKind === 'references' &&
        GO_TYPE_KINDS.has(this.nodeById(ref.fromNodeId)?.kind ?? '') && isGoUnknownQualified(ref, this.context)) return null;

    // A Go type position — a parameter or result type, a composite literal's
    // type — names a type of the package Go reads it from (route handlers are
    // `references` too, but values).
    if (ref.language === 'go' && (ref.referenceKind === 'instantiates' ||
        (ref.referenceKind === 'references' && this.nodeById(ref.fromNodeId)?.kind !== 'route'))) {
      return goTypePositionTarget(result, ref, this.context);
    }

    if (!isInheritanceRef(ref)) return result;
    const target = this.nodeById(result.targetNodeId);
    if (target && !isSupertypeTarget(target)) {
      const type = this.sameNamedTypeOfValue(target);
      if (!type) return null;
      result = { ...result, targetNodeId: type.id };
    }
    if (isBoundToOutOfRepoImport(ref, this.context)) return null;
    // A Go type embedded through a package (`clientv3.KV`) is that package's.
    // When the package is none of the file's imports as indexed (clientv3
    // imported unaliased as `go.etcd.io/etcd/client/v3`), a type found by its
    // bare name is some other package's namesake.
    if (ref.language === 'go' && isGoUnknownQualified(ref, this.context)) return null;
    // One embedded bare that only a package the file dot-imports declares is
    // that package's, not a namesake as near the file.
    if (ref.language === 'go') return goDotImportedSupertype(result, ref, this.context);
    return result;
  }

  /** The one supertype-kind node a TypeScript value shares its name and file with. */
  /**
   * The value a file declares beside a type of the same name — `export
   * function Ok()` beside `export interface Ok`, a class merged with an
   * interface — which a call or `new` written with the name reaches. The
   * first by position; null when the file declares none.
   */
  private sameNamedValueOfType(type: Node): Node | null {
    return this.context
      .getNodesInFile(type.filePath)
      .filter((n) => n.name === type.name && TYPE_COMPANION_VALUE_KINDS.has(n.kind))
      .sort((a, b) => a.startLine - b.startLine || a.startColumn - b.startColumn)[0] ?? null;
  }

  private sameNamedTypeOfValue(value: Node): Node | null {
    if (value.kind !== 'constant' && value.kind !== 'variable') return null;
    if (value.language !== 'typescript' && value.language !== 'tsx') return null;
    const types = this.context
      .getNodesInFile(value.filePath)
      .filter((n) => n.name === value.name && isSupertypeTarget(n));
    return types.length === 1 ? types[0]! : null;
  }

  /**
   * Drop a FRAMEWORK-strategy resolution that crosses two *known* language
   * families for a type-usage (`references`) or import-binding (`imports`)
   * edge. The framework strategy is intentionally ungated for cross-language
   * bridges, but those legitimate bridges are either `calls` edges (RN/Expo
   * JS → native) or config↔code edges whose config side (`yaml`/`blade`/…) is
   * not a known programming-language family. A `references`/`imports` edge
   * between two *known* families is always a coincidental name collision — the
   * React/Svelte/Vue PascalCase component resolvers name-match `getNodesByName`
   * without a language check, so a TS `<TestRunner>` ref happily matched a
   * Kotlin `class TestRunner`. Gating only the both-known-cross-family case
   * lets config bridges and `calls` bridges through untouched. Anything else
   * that crosses a code boundary is the same collision — a Svelte
   * `new String()` is not a Dart class — and so is a call bridge that lands
   * on something other than a function or method (JS `Function(…)` is not a
   * Kotlin class).
   */
  private gateFrameworkLanguage(result: ResolvedRef | null, ref: UnresolvedRef): ResolvedRef | null {
    if (!result) return result;
    const tgt = this.getLanguageFromNodeId(result.targetNodeId);
    if (tgt && ref.language && crossesCodeBoundary(tgt, ref.language)) {
      if (ref.referenceKind !== 'calls') return null;
      const kind = this.queries.getNodeById(result.targetNodeId)?.kind;
      if (kind !== 'function' && kind !== 'method') return null;
    }
    if (ref.referenceKind !== 'references' && ref.referenceKind !== 'imports') return result;
    // Package imports cannot target prose found by a framework's name lookup.
    if (ref.referenceKind === 'imports' && tgt === 'markdown' && ref.language !== 'markdown') return null;
    if (tgt && ref.language && crossesKnownFamily(tgt, ref.language)) return null;
    return result;
  }
}

/**
 * The routes a sync added, removed or renamed: `before` is every route node
 * before the sync changed a file, `after` every one after its post-extract
 * pass, and a route whose file and path are on one side only changed. A route
 * renamed in place — the same node under a new path — is in the result twice,
 * as its old self and its new one.
 */
export function changedRoutes(before: readonly Node[], after: readonly Node[]): Node[] {
  const key = (route: Node): string => `${route.filePath}\0${route.name}`;
  const beforeKeys = new Set(before.map(key));
  const afterKeys = new Set(after.map(key));
  return [...before.filter((route) => !afterKeys.has(key(route))), ...after.filter((route) => !beforeKeys.has(key(route)))];
}

/**
 * Create a reference resolver instance
 */
export function createResolver(projectRoot: string, queries: QueryBuilder): ReferenceResolver {
  const resolver = new ReferenceResolver(projectRoot, queries);
  resolver.initialize();
  return resolver;
}

function goDirOf(p: string): string {
  const dir = path.posix.dirname(p.replace(/\\/g, '/'));
  return dir === '.' || dir === '/' ? '' : dir;
}
