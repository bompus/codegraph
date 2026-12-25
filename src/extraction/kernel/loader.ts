/**
 * Native-kernel loader — finds, loads, and contract-verifies the
 * codegraph-kernel .node addon.
 *
 * The kernel is the only parser. {@link getKernel} resolves every failure
 * mode (no binary for this platform, dlopen error, ABI/kind-table mismatch)
 * to `null` for fail-soft probes; parse-time callers use {@link requireKernel},
 * whose error names each binary it found and why it was rejected. Set
 * CODEGRAPH_KERNEL_DEBUG=1 to trace every candidate.
 *
 * CODEGRAPH_KERNEL=0 stops routing to the bespoke walkers and skips the cFnPtr
 * sweep (checked per call); it does not stop the addon from loading.
 *
 * Search order:
 *   1. CODEGRAPH_KERNEL_PATH — explicit .node path (dev/testing override)
 *   2. <up3>/kernel/codegraph-kernel.node — the release bundle layout
 *      (lib/dist/** next to lib/kernel/; see scripts/build-bundle.sh)
 *   3. <up3>/codegraph-kernel/prebuilds/<platform>-<arch>/codegraph-kernel.node
 *      — from-source runs and tests (staged by scripts/build-kernel.mjs)
 *
 * "up3" = three directories above this file, which is the package root both
 * from src/extraction/kernel/ and from dist/extraction/kernel/.
 */

import * as fs from 'fs';
import * as path from 'path';
import { installRoot, isCompiled } from '../../compiled';
import { createRequire } from 'module';
import { NODE_KINDS, EDGE_KINDS } from '../../types';
import { KERNEL_ABI_VERSION } from './layout';

/** Raw buffer tables for one file — see layout.ts for the byte layout. */
export interface KernelBuffers {
  meta: Buffer;
  nodes: Buffer;
  edges: Buffer;
  refs: Buffer;
  /** v3: per-file binding rows (resolution-binding-model-plan.md). */
  bindings: Buffer;
  arena: Buffer;
}

export interface KernelContractInfo {
  abiVersion: number;
  kernelVersion: string;
  nodeKinds: string[];
  edgeKinds: string[];
  languages: string[];
}

export interface KernelGrammarInfo {
  abiVersion: number;
  nodeKindCount: number;
  fieldCount: number;
  nodeKinds: string[];
  fieldNames: string[];
}

/** Input to the cFnPtr extraction sweep: one file's raw text + its struct
 *  node extents (`endLine ?? startLine` applied by the caller). */
export interface CfnptrFileIn {
  text: string;
  structs: { id: string; startLine: number; endLine: number }[];
}

/** Path-driven sweep input: the kernel reads the file itself and fans the
 *  batch across threads, so the corpus's ~1.5GB of text never crosses the
 *  boundary. */
export interface CfnptrPathIn {
  path: string;
  structs: { id: string; startLine: number; endLine: number }[];
}

/** Per-file facts from the native cFnPtr extraction sweep — mirror of the
 *  Rust `CfnptrFacts` (see codegraph-kernel/src/cfnptr.rs); semantics match
 *  the JS sweep in src/resolution/c-fnptr-synthesizer.ts. */
export interface CfnptrFactsOut {
  fnPtrTypedefs: string[];
  fnTypeTypedefs: string[];
  structs: { id: string; parsed: boolean; fields: { name: string; index: number; ptr: boolean; type: string }[] }[];
  inlinePtr: boolean;
  inlineTypes: string[];
  inlineTags: string[];
  initTokens: string[];
  arrayElems: string[];
  aliasNames: string[];
  dPairs: string[];
  /** Distinct LHS field names of `x->f = fn;` / `(*x)->f = fn;` (the
   *  bare-function-assignment registration filter). OPTIONAL — absent on
   *  binaries that predate it; callers treat absence as empty. */
  assignFields?: string[];
  dispatchFields: string[];
  arrayDispatchNames: string[];
  includes: string[];
}

/** Per-file `buildEnv` inputs from the native stage-C env extraction —
 *  mirror of Rust `CfnptrFileEnv`. `includes` are the raw `#include "…"`
 *  captures; extension filtering and path resolution stay caller-side.
 *  `stripped` is the JS `src(file)` result — push it into `srcCache` so
 *  `processUnit` doesn't re-read+strip (the old `src()`-backed extractors
 *  warmed that cache as a side effect). */
export interface CfnptrFileEnvOut {
  fnMacros: { name: string; params: string[]; expansion: string }[];
  objMacros: { name: string; value: string }[];
  defined: string[];
  includes: string[];
  stripped: string;
}

/** `{name, type, isFnPtr}` — the FieldInfo members stages D/E consult; `type`
 *  stays absent for fn-pointer fields (napi `Option` rejects explicit null). */
export interface CfnptrLinkFieldIn {
  name: string;
  type?: string;
  isFnPtr: boolean;
}

export interface CfnptrLinkFileIn {
  /** Project-relative path (the node filePath — `registeredAt` uses it). */
  rel: string;
  /** Absolute path the kernel reads. */
  abs: string;
  /** Stage-D survivor flag (facts pre-gate). */
  prop: boolean;
  /** Stage-E survivor flag. */
  dispatch: boolean;
  /** The file's function/method extents, in `getNodesInFile` order. */
  fns: { id: string; startLine: number; endLine: number }[];
}

/** The registration tables verbatim — mirror of Rust `CfnptrLinkTables`. */
export interface CfnptrLinkTablesIn {
  fieldToStructs: { field: string; structs: string[] }[];
  structLayout: { name: string; fields: CfnptrLinkFieldIn[] }[];
  allStructFields: { name: string; variants: CfnptrLinkFieldIn[][] }[];
  globalVarType: { var: string; type: string }[];
  reg: { key: string; ids: string[] }[];
  arrayReg: { name: string; entries: { file: string; ids: string[] }[] }[];
}

export interface CfnptrLinkOut {
  edges: { source: string; target: string; line: number; via: string; registeredAt: string }[];
}

/** Whole-CST buffers (codegraph-kernel/src/tree.rs); decoded by kernel/tree.ts. */
export interface KernelTreeBuffers {
  meta: Buffer;
  nodes: Buffer;
  children: Buffer;
  fields: Buffer;
}
export interface KernelTreeNames {
  kindCount: number;
  fieldCount: number;
  names: Buffer;
}

// ---------------------------------------------------------------------------
// Phase 4 kernel resolver — native read+settle over bindings/nodes/
// unresolved_refs (resolution-binding-model-plan.md §4).
// ---------------------------------------------------------------------------

export interface KernelKv {
  key: string;
  value: string;
}

export interface KernelAliasPatternIn {
  prefix: string;
  suffix: string;
  hasWildcard: boolean;
  replacements: string[];
}

export interface KernelAliasMapIn {
  baseUrl?: string;
  declaresBaseUrl?: boolean;
  patterns: KernelAliasPatternIn[];
}

export interface KernelKvList {
  key: string;
  values: string[];
}

export interface KernelPackageEntriesIn {
  dir: string;
  exports: KernelKvList[];
  browser?: KernelKvList[];
  main: string[];
}

export interface KernelScopedPackageIn {
  dir: string;
  names: KernelKv[];
}

export interface KernelWorkspaceIn {
  sourceEntries: KernelKv[];
  byName: KernelKv[];
  entryByName?: KernelKv[];
  localLinkNames?: string[];
  entriesByDir?: KernelPackageEntriesIn[];
  scopedByName?: KernelScopedPackageIn[];
  /** Folders below the root whose manifest declares workspaces of its own. */
  nestedRoots?: string[];
}

export interface KernelResolverConfig {
  dbPath: string;
  projectRoot: string;
  aliases?: KernelAliasMapIn;
  /** Nested tsconfig/jsconfig aliases, deepest `dir` first; a file under `dir` uses `map` instead of `aliases`. */
  scopedAliases?: { dir: string; map: KernelAliasMapIn }[];
  workspaces?: KernelWorkspaceIn;
  goModules?: { modulePath: string; dir: string }[];
  /** The folder PHP's `$_SERVER['DOCUMENT_ROOT']` names, project-relative ('' for the root). */
  phpWebRoot?: string;
  /** Without one: the root the project's includes agree on, for each folder that holds such an include. */
  phpWebRoots?: { folder: string; root: string }[];
  cppIncludeDirs?: string[];
  nodeBuiltinSpecifiers: string[];
  frameworksActive: boolean;
  /** Names (`f.name`) of detected framework resolvers — lets the kernel
   *  evaluate `claimsReference` natively. Omit to keep the conservative
   *  "every prefilter miss is claimed" behavior. */
  frameworkNames?: string[];
  ambiguousNameCeiling?: number;
  /** Run token shared by every resolver of one resolution run — the pool hands
   *  it to its workers. Resolvers with the same dbPath and generation share
   *  one in-memory node table; without it the table is private to the
   *  instance. */
  generation?: string;
  /** This connection sees every implements/extends edge the run will read
   *  (the live db, or a snapshot taken after the prerequisite phase), so the
   *  kernel may walk supertypes itself. */
  supertypesComplete?: boolean;
  /** `dbPath` is a private checkpointed copy nothing writes (a pool
   *  worker's snapshot): open it `immutable=1`, with no `-wal`/`-shm`. */
  snapshot?: boolean;
  /** Answer node lookups with indexed queries instead of loading the node
   *  table — cheaper for small batches such as an incremental sync. */
  queryLookups?: boolean;
}

/** One pending unresolved_refs row, kernel-read. */
export interface ResolveRefIn {
  rowId?: number;
  fromNodeId: string;
  referenceName: string;
  referenceKind: string;
  line: number;
  column: number;
  /** Raw candidates JSON as stored — callers that need it parse it. */
  candidates?: string;
  filePath: string;
  language: string;
  failureReason?: string;
  /** files.generated at index time — bounds the name-match pool for
   *  minified/codegen sources (see kernel GENERATED_NAME_POOL_CAP). */
  generated?: boolean;
}

export interface KernelCandidateOut {
  targetNodeId: string;
  confidence: number;
  resolvedBy: string;
}

/**
 * One verdict per input ref. `status`:
 *   resolved    — verdict (gates + alias forwarding applied)
 *   unresolved  — a miss (a candidate list, when present, still merges)
 * `candidates` is populated only when frameworks are active and the kernel
 * produced a non-final verdict — the raw [import?, name?] list for the TS
 * first-max merge with framework candidates.
 */
export interface ResolveOutcome {
  status: 'resolved' | 'unresolved' | string;
  edgeKind?: string;
  alsoTargetNodeIds?: string[];
  targetNodeId?: string;
  confidence?: number;
  resolvedBy?: string;
  isFinal: boolean;
  candidates?: KernelCandidateOut[];
  /** On an `unresolved` outcome, `'defer'` marks a chain call the conformance pass retries when no
   *  framework claims it, and `'defer-this'` a `this.<member>` function ref
   *  the `this.<member>` pass retries. */
  reason?: string;
  /** From an arm resolveOneInner runs before the framework loop: the verdict
   *  stands without the framework merge. */
  preFramework?: boolean;
  /** On an unresolved TS/JS member call, the head of the type its receiver is declared with. */
  typeHead?: string;
  typeFrom?: string[];
  /** A function used as a value the kernel resolved (a paren-less Pascal method pointer). */
  fnRef?: boolean;
}

/** Where a C++ type name is written (resolve/cpp_template_lookups.rs). */
export interface CppPlace {
  filePath: string;
  line: number;
  column: number;
  /** The class or namespace it is looked up from outwards; '' for the global one. */
  scope: string;
  /** The declaration around it, or ''. */
  fromNodeId: string;
}

export interface KernelResolverLike {
  readPendingBatch(afterRowId: number, limit: number, prerequisites: boolean): ResolveRefIn[];
  resolveChunk(refs: ResolveRefIn[]): ResolveOutcome[];
  /** The conformance pass's per-ref chain match (resolveChainedCallsViaConformance). */
  resolveDeferredChains(refs: ResolveRefIn[]): ResolveOutcome[];
  /** The `this.<member>` pass's per-ref match (resolveDeferredThisMemberRefs). */
  resolveDeferredThisMembers(refs: ResolveRefIn[]): ResolveOutcome[];
  /** The import arm for one ref, behind `context.resolveImport`. */
  resolveViaImportRef(ref: ResolveRefIn): ResolveOutcome;
  /** A known node's object-literal member, behind `context.resolveNodeMember`. */
  resolveNodeMember(nodeId: string, member: string, ref: ResolveRefIn): ResolveOutcome;
  /** C++ lookups for the template pass, behind `context.cppTemplates`. */
  cppClassWritten(written: string, place: CppPlace, declared: boolean): { nodeId: string; exact: boolean } | null;
  cppClassMethod(classId: string, name: string, ref: ResolveRefIn): string | null;
  cppWrittenArguments(ref: ResolveRefIn): string[];
  cppArgumentTypes(name: string, ref: ResolveRefIn): string[];
  cppValueType(name: string, ref: ResolveRefIn): { text: string; nodeId: string } | null;
  cppAliasWritten(name: string, ref: ResolveRefIn): { text: string; nodeId: string } | null;
  cppMemberType(classId: string, path: string[], asClass: boolean, ref: ResolveRefIn): string | null;
  cppConstructor(classId: string, arity: number, ref: ResolveRefIn): string | null;
  cppNamespaceFrames(filePath: string): Array<{ start: number; end: number; path: string[] }>;
  resolvePythonModule(spec: string, from: string): string | null;
  pythonPackageRoots(): string;
  pythonPackageReopenScope(files: string[]): { targetFiles: string[]; sourceDirs: string[]; moduleLeaves: string[] };
  pythonScriptModuleScope(files: string[]): { targetFiles: string[]; sourceDirs: string[]; moduleLeaves: string[] };
  pythonPackageImportBindings(inits: string[]): { filePath: string; localName: string; binding?: string }[];
  clearPythonModuleCaches(): void;
  isPythonFromImportModule(ref: ResolveRefIn): boolean;
  isPythonImportModule(ref: ResolveRefIn): boolean;
  isPythonOutsideModuleReceiver(name: string, ref: ResolveRefIn): boolean;
  resolvePythonGlobalCall(receiver: string, member: string, ref: ResolveRefIn): ResolveOutcome;
  resolvePythonAttribute(ref: ResolveRefIn): { claimed: boolean; targetNodeId?: string; typeFrom: string[] };
  isNameCandidateVisible(nodeId: string, ref: ResolveRefIn): boolean;
  /** Deterministic conn teardown — must run while no other-build conn can do
   *  shm work (before pool workers spawn / after they die). Without it the
   *  rusqlite conn closes at GC time, whose shm teardown races node:sqlite
   *  conns (cross-build wal-index locks can't see each other). */
  close(): void;
}

export interface ContainedSourceRead {
  content?: Buffer | null;
  bytesRead: number;
  limitReached: boolean;
}

export interface ContainedSourceReaderLike {
  read(relative: string, maxFileBytes: number, remainingBytes: number): ContainedSourceRead;
}

export interface GoSourceScopeLike {
  declarationAt(name: string, line: number, column: number): {
    line: number; column: number; declaredType?: string;
  } | null;
}

export interface KernelModule {
  GoSourceScope?: new (source: string) => GoSourceScopeLike;
  /** Required for writer mutations; older kernels remain usable for reads. */
  tryWriterMutationLock?(path: string): { release(): void } | null;
  /** Descriptor-verified source reads. Older released kernels omit this API;
   * scans then leave absence unproven. */
  ContainedSourceReader?: new (root: string) => ContainedSourceReaderLike;
  /** `parseBudgetMs`: how long the native parse may run before it is cancelled
   *  with a `timeout:` error (#3274); unbounded without it. */
  extractFile(filePath: string, content: string, language: string, parseBudgetMs?: number): KernelBuffers;
  /** Binding rows only, from the AST, for a TS/JS-family or ArkTS file the
   *  generic extractor extracts (resolution-binding-model-plan.md §2.4).
   *  OPTIONAL: absent on older binaries; the caller then emits no rows. */
  bindingsFile?(filePath: string, content: string, language: string, parseBudgetMs?: number): KernelBuffers;
  /** What Rust expression macros' arguments call and reference, by the macro's
   *  start, for the generic extractor (rustlang/macro_calls.rs, #3251). OPTIONAL:
   *  absent on older binaries. */
  rustMacroRefs?(content: string, parseBudgetMs?: number): Array<{ macroLine: number; macroColumn: number; name: string; isCall: boolean; line: number; column: number }>;
  /** Native batch resolver over persisted bindings — the only resolver. */
  KernelResolver?: new (config: KernelResolverConfig) => KernelResolverLike;
  /** Parse-tree service for read-time consumers (Phase 3). OPTIONAL: absent
   *  on older binaries — kernel/tree.ts feature-detects and the consumers
   *  return no tree when that optional API is unavailable. */
  parseTree?(content: string, language: string, budgetMs?: number): KernelTreeBuffers;
  /** Kind and field name tables for a grammar, fetched once per language. */
  treeNames?(language: string): KernelTreeNames | null;
  contractInfo(): KernelContractInfo;
  grammarInfo(language: string): KernelGrammarInfo | null;
  /** Batched cFnPtr extraction sweep (task #5 step 2). OPTIONAL: absent on
   *  older binaries — callers feature-detect and keep their JS path. */
  cfnptrScanFiles?(files: CfnptrFileIn[]): CfnptrFactsOut[];
  /** Path-driven, internally threaded sweep — the kernel reads each file
   *  itself. OPTIONAL: absent on older binaries. */
  cfnptrScanPaths?(files: CfnptrPathIn[]): CfnptrFactsOut[];
  /** Native `stripCommentsForRegex(text, 'c')` — differential-oracle hook. */
  cfnptrStripC?(text: string): string;
  /** Path-driven per-file env extraction for stage C's `buildEnv`, internally
   *  threaded — output is index-aligned with input. OPTIONAL: absent on older
   *  binaries — the synthesizer keeps its lazy LRU-cached extractor path. */
  cfnptrFileEnvs?(paths: string[]): (CfnptrFileEnvOut | null)[];
  /** Stages D+E of the fn-pointer synthesis — field←field propagation to a
   *  fixpoint, then dispatch-site edges — internally threaded, file-order
   *  deterministic. OPTIONAL: absent on older binaries. */
  cfnptrLink?(files: CfnptrLinkFileIn[], tables: CfnptrLinkTablesIn): CfnptrLinkOut;
}

const debugEnabled = () => process.env.CODEGRAPH_KERNEL_DEBUG === '1';
function debug(msg: string): void {
  if (debugEnabled()) process.stderr.write(`[codegraph-kernel] ${msg}\n`);
}

/** Languages the loaded binary supports (contract-verified). Empty when no kernel. */
let kernelLanguages: ReadonlySet<string> = new Set();
/** undefined = not attempted yet; null = attempted and unavailable. */
let cached: KernelModule | null | undefined;
/** Binaries found but not usable on the last load attempt, with the reason. */
let rejected: string[] = [];

function candidatePaths(): string[] {
  const candidates: string[] = [];
  if (process.env.CODEGRAPH_KERNEL_PATH) candidates.push(process.env.CODEGRAPH_KERNEL_PATH);
  candidates.push(path.join(installRoot, 'kernel', 'codegraph-kernel.node'));
  candidates.push(
    path.join(
      installRoot,
      'codegraph-kernel',
      'prebuilds',
      `${process.platform}-${process.arch}`,
      'codegraph-kernel.node'
    )
  );
  return candidates;
}

/**
 * Verify the binary speaks our wire contract: same ABI version and byte-equal
 * NodeKind/EdgeKind tables (kinds cross the boundary as indexes into these).
 */
/** Why the binary cannot be used, or null when it speaks our wire contract. */
function contractMismatch(info: KernelContractInfo): string | null {
  if (info.abiVersion !== KERNEL_ABI_VERSION) {
    return `ABI ${info.abiVersion} != expected ${KERNEL_ABI_VERSION}`;
  }
  const sameTable = (a: readonly string[], b: readonly string[]) =>
    a.length === b.length && a.every((v, i) => v === b[i]);
  if (!sameTable(info.nodeKinds, NODE_KINDS) || !sameTable(info.edgeKinds, EDGE_KINDS)) {
    return 'NodeKind/EdgeKind tables differ from src/types.ts';
  }
  return null;
}

/** Thrown by {@link requireKernel} when no usable kernel binary was found. */
export class KernelUnavailableError extends Error {
  constructor(readonly searched: string[], readonly rejected: string[] = []) {
    const what = `CodeGraph's native engine (codegraph-kernel.node for ${process.platform}-${process.arch})`;
    super(
      (rejected.length
        ? `${what} could not be used: ${rejected.join('; ')}. `
        : `${what} was not found. Looked in: ${searched.join(', ')}. `) +
        `Install a release bundle for this platform, or build from source with \`npm run build:kernel\` (needs a Rust toolchain).`
    );
    this.name = 'KernelUnavailableError';
  }
}

/**
 * The kernel, or a {@link KernelUnavailableError}. Since the wasm path was
 * removed (kernel-only-extraction-plan.md, Phase 5) there is no other parser,
 * so every parse-time caller goes through this rather than tolerating null.
 */
export function requireKernel(): KernelModule {
  const k = getKernel();
  if (!k) throw new KernelUnavailableError(candidatePaths(), rejected);
  return k;
}

function loadAddon(file: string): unknown {
  if (isCompiled) {
    // `require` in a compiled program finds only what the program contains.
    const addon = { exports: {} };
    process.dlopen(addon, file);
    return addon.exports;
  }
  // createRequire: works identically from CJS output and future ESM.
  return createRequire(__filename)(file);
}

/**
 * Load (once per process) and return the kernel module, or null when
 * unavailable. Fail-soft callers (feature probes, tests that skip without a
 * binary) use this; parse-time callers use {@link requireKernel}.
 */
export function getKernel(): KernelModule | null {
  if (cached !== undefined) return cached;
  cached = null;
  rejected = [];
  const reject = (candidate: string, reason: string) => {
    debug(`${candidate}: ${reason} — ignoring`);
    rejected.push(`${candidate} (${reason})`);
  };
  for (const candidate of candidatePaths()) {
    try {
      if (!fs.existsSync(candidate)) continue;
      const mod = loadAddon(candidate) as KernelModule;
      if (typeof mod.extractFile !== 'function' || typeof mod.contractInfo !== 'function') {
        reject(candidate, 'missing expected exports');
        continue;
      }
      const info = mod.contractInfo();
      const mismatch = contractMismatch(info);
      if (mismatch) {
        reject(candidate, mismatch);
        continue;
      }
      kernelLanguages = new Set(info.languages);
      debug(`loaded ${candidate} (languages: ${[...kernelLanguages].join(', ')})`);
      cached = mod;
      break;
    } catch (err) {
      reject(candidate, `failed to load: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return cached;
}

/** True when the kill switch is off, a verified binary is loaded, and it supports `language`. */
export function kernelSupports(language: string): boolean {
  if (process.env.CODEGRAPH_KERNEL === '0') return false;
  return getKernel() !== null && kernelLanguages.has(language);
}

/** Test hook: forget the loaded module so a changed env is re-evaluated. */
export function resetKernelForTests(): void {
  cached = undefined;
  kernelLanguages = new Set();
}
