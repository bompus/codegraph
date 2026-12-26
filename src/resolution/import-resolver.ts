/**
 * Import Resolver
 *
 * Resolves import paths to actual files and symbols.
 */

import { importNamed } from './imports-named';
import * as fs from 'fs';
import * as path from 'path';
import { moduleTail, moduleReferenceKeys } from '../db/reference-tail';
import { Binding, Language } from '../types';
import { UnresolvedRef,  ResolutionContext, ImportMapping } from './types';
import { applyAliases, aliasAndBaseUrlCandidates, type AliasMap } from './path-aliases';
import { resolveWorkspaceImport, workspaceImportTargets, type WorkspaceImportTargets } from './workspace-packages';
import { readDirEntries } from '../directory';
import { readRegularFileSync } from '../file-limits';
import { escapesRoot } from '../utils';

/**
 * Extension resolution order by language
 */
const EXTENSION_RESOLUTION: Record<string, string[]> = {
  // `/index.jsx` last, as tsc probes a directory: a route table resolves the
  // module its `lazy(() => import('views/x'))` loads as TypeScript, whatever
  // the file is written in, and admin templates keep their pages in
  // `views/x/index.jsx`.
  typescript: ['.ts', '.tsx', '.d.ts', '.js', '.jsx', '/index.ts', '/index.tsx', '/index.js', '/index.jsx'],
  // ArkTS imports both `.ets` components and plain `.ts` logic modules —
  // HarmonyOS projects are always a mix. `/Index.ets` (capital I) is ohpm's
  // module-entry convention, hit when a bare workspace import ("data") is
  // rewritten to the member's directory; lowercase variants for safety.
  arkts: ['.ets', '.ts', '.d.ts', '.js', '/Index.ets', '/index.ets', '/index.ts', '/index.js'],
  // A JavaScript file imports TypeScript modules too, as the bundler and
  // tsc's `allowJs` read it: mastodon's `modal_root.jsx` imports
  // `./audio_modal`, which is `audio_modal.tsx`. JavaScript comes first, so a
  // `helpers.ts` beside `helpers.js` doesn't take its importers. Never `.d.ts`:
  // a declaration file is not the module a JavaScript file runs.
  javascript: ['.js', '.jsx', '.mjs', '.cjs', '.xsjs', '.xsjslib', '.ts', '.tsx', '/index.js', '/index.jsx', '/index.ts', '/index.tsx'],
  tsx: ['.tsx', '.ts', '.d.ts', '.js', '.jsx', '/index.tsx', '/index.ts', '/index.js', '/index.jsx'],
  jsx: ['.jsx', '.js', '.tsx', '.ts', '/index.jsx', '/index.js', '/index.tsx', '/index.ts'],
  // SFC consumers import plain TS/JS, sibling components, and barrels
  // (`./lib` → `./lib/index.ts`). Without a list, relative imports from a
  // `.svelte`/`.vue` file resolve to nothing, so barrel callers vanish (#629).
  svelte: ['.ts', '.js', '.svelte', '.tsx', '.jsx', '/index.ts', '/index.js', '/index.svelte'],
  vue: ['.ts', '.js', '.vue', '.tsx', '.jsx', '/index.ts', '/index.js', '/index.vue'],
  astro: ['.ts', '.js', '.astro', '.tsx', '.jsx', '/index.ts', '/index.js', '/index.astro'],
  python: ['.py', '/__init__.py'],
  go: ['.go'],
  rust: ['.rs', '/mod.rs'],
  java: ['.java'],
  c: ['.h', '.c'],
  cpp: ['.h', '.hpp', '.hxx', '.cpp', '.cc', '.cxx'],
  csharp: ['.cs'],
  php: ['.php'],
  ruby: ['.rb'],
  objc: ['.h', '.m', '.mm'],
  nix: ['.nix', '/default.nix'],
};

// Per-context memo for import-specifier → file resolution: pure given a
// stable file set, which is exactly the window between
// ReferenceResolver.clearCaches() calls — clearImportResolverMemos() is
// invoked there, so the staleness discipline matches the resolver's own caches.
const importPathMemos = new WeakMap<ResolutionContext, Map<string, string | null>>();

/** Drop the per-context memo tables (see ReferenceResolver.clearCaches). */
export function clearImportResolverMemos(context: ResolutionContext): void {
  importPathMemos.delete(context);
  cobolCopybookIndexes.delete(context);
  PROJECT_FOLDER_SUFFIXES.delete(context);
}

export function resolveImportPath(
  importPath: string,
  fromFile: string,
  language: Language,
  context: ResolutionContext
): string | null {
  let memo = importPathMemos.get(context);
  if (!memo) {
    memo = new Map();
    importPathMemos.set(context, memo);
  }
  const key = `${language}\0${fromFile}\0${importPath}`;
  const hit = memo.get(key);
  if (hit !== undefined || memo.has(key)) return hit ?? null;
  const resolved = resolveImportPathUncached(importPath, fromFile, language, context);
  memo.set(key, resolved);
  return resolved;
}

function resolveImportPathUncached(
  importPath: string,
  fromFile: string,
  language: Language,
  context: ResolutionContext
): string | null {
  // COBOL COPY/EXEC SQL INCLUDE names a copybook member, not a path — the
  // compiler searches a library, so we match against indexed file basenames.
  // Must run before isExternalImport: a bare member name would otherwise be
  // misclassified as an external package.
  if (language === 'cobol') {
    return resolveCobolCopybook(importPath, fromFile, context);
  }

  // Skip external/npm packages — but pass the context so the
  // bare-specifier heuristic can consult the project's tsconfig
  // alias map first (custom prefixes like `@components/*` would
  // otherwise be misclassified as npm). What still looks like a package
  // may name a file through the importing app's own config.
  if (isExternalImport(importPath, language, context, fromFile)) {
    return resolveFromOwnConfig(importPath, fromFile, language, context);
  }

  const projectRoot = context.getProjectRoot();
  const fromDir = path.dirname(path.join(projectRoot, fromFile));

  // Handle relative imports
  if (importPath.startsWith('.')) {
    return resolveRelativeImport(importPath, fromDir, language, context);
  }

  // Handle absolute/aliased imports (like @/ or src/)
  const aliased = resolveAliasedImport(importPath, projectRoot, language, context, fromFile);
  if (aliased) return aliased;

  // C/C++ include directory search: when neither relative nor aliased
  // resolution found a match, search -I directories from
  // compile_commands.json or heuristic probing.
  if (language === 'c' || language === 'cpp') {
    return resolveCppIncludePath(importPath, language, context);
  }

  return null;
}

/**
 * COBOL copybook lookup: `COPY CVACT01Y` (or `EXEC SQL INCLUDE X`) names a
 * library member resolved by the compiler's copybook search path, so we match
 * the member against indexed file basenames, case-insensitively. `.cpy` wins
 * over a same-named program; a same-directory hit wins within a tier. The
 * stem index is built once per resolution context (a per-ref scan of every
 * file node would go quadratic on copybook-heavy repos).
 */
const cobolCopybookIndexes = new WeakMap<ResolutionContext, Map<string, string[]>>();

function resolveCobolCopybook(
  member: string,
  fromFile: string,
  context: ResolutionContext
): string | null {
  let index = cobolCopybookIndexes.get(context);
  if (!index) {
    index = new Map();
    for (const fileNode of context.getNodesByKind('file')) {
      const normalized = fileNode.filePath.replace(/\\/g, '/');
      const base = normalized.split('/').pop() ?? '';
      const dot = base.lastIndexOf('.');
      const stem = (dot > 0 ? base.slice(0, dot) : base).toLowerCase();
      const paths = index.get(stem);
      if (paths) paths.push(fileNode.filePath);
      else index.set(stem, [fileNode.filePath]);
    }
    cobolCopybookIndexes.set(context, index);
  }

  const candidates = index.get(member.toLowerCase());
  if (!candidates || candidates.length === 0) return null;

  const fromDir = fromFile.replace(/\\/g, '/').split('/').slice(0, -1).join('/');
  let best: string | null = null;
  let bestScore = -1;
  for (const candidate of candidates) {
    const normalized = candidate.replace(/\\/g, '/');
    const ext = normalized.slice(normalized.lastIndexOf('.')).toLowerCase();
    let score = 0;
    if (ext === '.cpy') score += 4;
    else if (ext === '.cbl' || ext === '.cob' || ext === '.cobol') score += 2;
    if (normalized.split('/').slice(0, -1).join('/') === fromDir) score += 1;
    if (score > bestScore) {
      bestScore = score;
      best = candidate;
    }
  }
  return best;
}

/**
 * C and C++ standard library header names (without delimiters).
 * Used by isExternalImport to filter system includes from resolution.
 */
const C_CPP_STDLIB_HEADERS = new Set([
  // C standard library headers
  'assert.h', 'complex.h', 'ctype.h', 'errno.h', 'fenv.h', 'float.h',
  'inttypes.h', 'iso646.h', 'limits.h', 'locale.h', 'math.h', 'setjmp.h',
  'signal.h', 'stdalign.h', 'stdarg.h', 'stdatomic.h', 'stdbool.h',
  'stddef.h', 'stdint.h', 'stdio.h', 'stdlib.h', 'stdnoreturn.h',
  'string.h', 'tgmath.h', 'threads.h', 'time.h', 'uchar.h', 'wchar.h',
  'wctype.h',
  // C++ C-library wrappers (cname form)
  'cassert', 'ccomplex', 'cctype', 'cerrno', 'cfenv', 'cfloat',
  'cinttypes', 'ciso646', 'climits', 'clocale', 'cmath', 'csetjmp',
  'csignal', 'cstdalign', 'cstdarg', 'cstdbool', 'cstddef', 'cstdint',
  'cstdio', 'cstdlib', 'cstring', 'ctgmath', 'ctime', 'cuchar',
  'cwchar', 'cwctype',
  // C++ STL headers
  'algorithm', 'any', 'array', 'atomic', 'barrier', 'bit', 'bitset',
  'charconv', 'chrono', 'codecvt', 'compare', 'complex', 'concepts',
  'condition_variable', 'coroutine', 'deque', 'exception', 'execution',
  'expected', 'filesystem', 'format', 'forward_list', 'fstream',
  'functional', 'future', 'generator', 'initializer_list', 'iomanip',
  'ios', 'iosfwd', 'iostream', 'istream', 'iterator', 'latch',
  'limits', 'list', 'locale', 'map', 'mdspan', 'memory', 'memory_resource',
  'mutex', 'new', 'numbers', 'numeric', 'optional', 'ostream', 'print',
  'queue', 'random', 'ranges', 'ratio', 'regex', 'scoped_allocator',
  'semaphore', 'set', 'shared_mutex', 'source_location', 'span',
  'spanstream', 'sstream', 'stack', 'stacktrace', 'stdexcept',
  'stdfloat', 'stop_token', 'streambuf', 'string', 'string_view',
  'strstream', 'syncstream', 'system_error', 'thread', 'tuple',
  'type_traits', 'typeindex', 'typeinfo', 'unordered_map',
  'unordered_set', 'utility', 'valarray', 'variant', 'vector',
  'version',
]);

/**
 * Languages whose imports are ES-module specifiers, extracted by
 * `extractJSImports` and therefore classified by the same bare-specifier /
 * alias / workspace rules. Svelte, Vue and Astro belong here: an SFC imports
 * inside its `<script>` block (Astro: the `---` frontmatter) with exactly the
 * same syntax, and leaving them out made `isExternalImport` answer "not
 * external" for every npm specifier in an SFC.
 */
export const ESM_IMPORT_LANGUAGES: ReadonlySet<Language> = new Set<Language>([
  'typescript', 'tsx', 'javascript', 'jsx', 'arkts', 'svelte', 'vue', 'astro',
]);

/** Rust path roots that always name a standard-library crate. */
const RUST_STDLIB_ROOTS = new Set(['std', 'core', 'alloc', 'proc_macro']);

/**
 * Check if an import is external (npm package, etc.)
 *
 * `context` is consulted for project-defined path aliases
 * (tsconfig/jsconfig `paths`). Without that check, custom prefixes
 * like `@components/*` would fail the bare-specifier heuristic and
 * be classified as external before alias resolution can run.
 */
export function isExternalImport(
  importPath: string,
  language: Language,
  context?: ResolutionContext,
  fromFile?: string,
  options: { aliasPrefixes?: boolean } = {}
): boolean {
  // Relative imports are not external
  if (importPath.startsWith('.')) {
    return false;
  }

  // Workspace-member imports (`@scope/ui`, `@scope/ui/widgets`) are LOCAL to
  // a monorepo even though they look like bare npm specifiers. Consult the
  // workspace map first so they aren't misclassified as external (#629). The
  // map is null for single-package repos, so this is a no-op there.
  const workspaces = context?.getWorkspacePackages?.();
  if (workspaces && resolveWorkspaceImport(importPath, workspaces, fromFile)) {
    return false;
  }

  // Common external patterns
  if (ESM_IMPORT_LANGUAGES.has(language)) {
    // Node built-ins
    if (['fs', 'path', 'os', 'crypto', 'http', 'https', 'url', 'util', 'events', 'stream', 'child_process', 'buffer'].includes(importPath)) {
      return true;
    }
    // Project-defined alias prefix? Treat as local. (`aliasPrefixes: false`
    // skips this, for a caller that has already asked `resolveImportPath`
    // whether an alias maps the specifier to a file.) A catch-all `"*"` has no
    // prefix and matches `react` too: what it names is left to
    // resolveFromOwnConfig, which keeps the app's packages out.
    if (context && options.aliasPrefixes !== false) {
      const { scoped, root } = aliasMapsFor(context, fromFile);
      for (const aliases of [scoped, root]) {
        if (aliases?.patterns.some(pat => pat.prefix !== '' && importPath.startsWith(pat.prefix))) return false;
      }
    }
    // Scoped packages or bare specifiers that don't start with aliases
    if (!importPath.startsWith('@/') && !importPath.startsWith('~/') && !importPath.startsWith('src/')) {
      // Likely an npm package
      return true;
    }
  }

  if (language === 'python') {
    // Standard library modules
    const stdLibs = ['os', 'sys', 'json', 're', 'math', 'datetime', 'collections', 'typing', 'pathlib', 'logging'];
    if (stdLibs.includes(importPath.split('.')[0]!)) {
      return true;
    }
  }

  if (language === 'go') {
    // Relative imports (rare in idiomatic Go but the grammar allows them).
    if (importPath.startsWith('.')) {
      return false;
    }
    // In-module imports look like `<module-path>/sub/pkg` — local to
    // this project. Without the module-path check we'd flag every
    // cross-package call in a Go monorepo as external (issue #388).
    if (context?.getGoPackageDir?.(importPath) != null) {
      return false;
    }
    // `internal/` packages stay local even when go.mod is missing —
    // preserves the pre-#388 escape hatch for repos without a parsed module path.
    if (importPath.includes('/internal/')) {
      return false;
    }
    // Anything else is the Go standard library or a third-party module.
    return true;
  }

  if (language === 'c' || language === 'cpp') {
    // C/C++ standard library headers — both C-style (<stdio.h>) and
    // C++-style (<cstdio>, <vector>) forms. Checked against the import
    // path (which the extractor strips of <> or "" delimiters).
    if (C_CPP_STDLIB_HEADERS.has(importPath)) return true;
    // C++ headers without .h extension (e.g. "vector", "string")
    const withoutExt = importPath.replace(/\.h$/, '');
    if (C_CPP_STDLIB_HEADERS.has(withoutExt)) return true;
  }

  return false;
}

/**
 * The importers whose relative import of a folder reads the folder's
 * `package.json` `main`, as Node and the bundlers do. Nix (`/default.nix`),
 * Python (`/__init__.py`) and the rest load a folder their own way.
 */
const FOLDER_MAIN_LANGUAGES: ReadonlySet<Language> = new Set<Language>(['javascript', 'typescript', 'tsx', 'jsx']);

/** A `package.json`'s `main`, a leading byte-order mark skipped as Node skips it; null when it has none or doesn't parse. */
export function packageJsonMain(text: string): string | null {
  try {
    const main = (JSON.parse(text.replace(/^\uFEFF/, '')) as { main?: unknown } | null)?.main;
    return typeof main === 'string' && main.trim() ? main.trim() : null;
  } catch {
    return null;
  }
}

/**
 * Resolve a relative import
 */
function resolveRelativeImport(
  importPath: string,
  fromDir: string,
  language: Language,
  context: ResolutionContext
): string | null {
  const projectRoot = context.getProjectRoot();
  const extensions = EXTENSION_RESOLUTION[language] || [];

  // Python dotted-relative imports (`from .certs import x`, `from ..pkg.mod
  // import y`): leading dots are PACKAGE levels (1 = current package), and the
  // remainder is a dotted submodule path. `path.resolve(dir, '.certs')` would
  // treat `.certs` as a literal hidden filename, so translate the Python form
  // to a real filesystem-relative path before resolving.
  if (language === 'python' && importPath.startsWith('.')) {
    const dots = importPath.length - importPath.replace(/^\.+/, '').length;
    const up = '../'.repeat(Math.max(0, dots - 1));    // 1 dot = current dir
    const rest = importPath.slice(dots).replace(/\./g, '/'); // 'sub.mod' -> 'sub/mod'
    const pyBase = path.resolve(fromDir, up + rest);
    const pyRel = path.relative(projectRoot, pyBase).replace(/\\/g, '/');
    for (const ext of extensions) {
      if (context.fileExists(pyRel + ext)) return pyRel + ext;
    }
    if (pyRel && context.fileExists(pyRel)) return pyRel;
    return null;
  }

  // Try the path as-is first
  const basePath = path.resolve(fromDir, importPath);
  const relativePath = path.relative(projectRoot, basePath).replace(/\\/g, '/');

  // Try each extension
  let mainTried = !FOLDER_MAIN_LANGUAGES.has(language);
  for (const ext of extensions) {
    if (relativePath === '' && !ext.startsWith('/')) continue;
    // A folder's `package.json` `main` comes before its index files, as Node
    // loads a folder.
    if (ext.startsWith('/') && !mainTried && !escapesRoot(relativePath)) {
      mainTried = true;
      const main = packageJsonMain(context.readFile(relativePath === '' ? 'package.json' : `${relativePath}/package.json`) ?? '');
      const entry = main && path.posix.normalize(path.posix.join(relativePath, main));
      const hit = entry && entry !== '.' && !escapesRoot(entry) ? indexedTarget(entry, language, context) : null;
      if (hit) return hit;
    }
    const candidatePath = relativePath === '' ? ext.slice(1) : relativePath + ext;
    if (context.fileExists(candidatePath)) {
      return candidatePath;
    }
  }

  // Try without extension (might already have one)
  if (context.fileExists(relativePath)) {
    return relativePath;
  }

  return findSourceForEmittedSpecifier(relativePath, language, context);
}

/**
 * TypeScript under `moduleResolution: node16 | nodenext | bundler` writes the
 * EMITTED extension in the specifier (`import x from './util.js'` for
 * `util.ts`, `.mjs` for `.mts`, `.cjs` for `.cts`), and the source file with that
 * exact name never exists in the repo. Without this remap the import resolver
 * returned null for every such import, so each imported name fell through to
 * bare-name matching: a method wrapping the same-named helper it imports
 * (`renderDockStyles() { return renderDockStyles() }`) resolved to ITSELF, and
 * any repo-wide same-named symbol could win the cross-module edge.
 */
const EMITTED_TO_SOURCE_EXTENSIONS: ReadonlyArray<readonly [RegExp, readonly string[]]> = [
  [/\.js$/, ['.ts', '.tsx', '.d.ts']],
  [/\.jsx$/, ['.tsx']],
  [/\.mjs$/, ['.mts', '.d.mts']],
  [/\.cjs$/, ['.cts', '.d.cts']],
];

function findSourceForEmittedSpecifier(
  relativePath: string,
  language: Language,
  context: ResolutionContext,
  exists: (file: string) => boolean = (file) => context.fileExists(file)
): string | null {
  if (!EMITTED_SPECIFIER_LANGUAGES.has(language)) return null;
  for (const [emitted, sources] of EMITTED_TO_SOURCE_EXTENSIONS) {
    if (!emitted.test(relativePath)) continue;
    const stem = relativePath.replace(emitted, '');
    for (const ext of sources) {
      const candidate = stem + ext;
      if (exists(candidate)) return candidate;
    }
    return null;
  }
  return null;
}

/** Languages whose import specifiers can name the emitted `.js` of a `.ts` source. */
const EMITTED_SPECIFIER_LANGUAGES: ReadonlySet<string> = new Set([
  'typescript', 'tsx', 'javascript', 'jsx', 'vue', 'svelte', 'astro', 'arkts',
]);

/** The tsconfig `paths` maps for `fromFile`: its nearest nested config's, then the root's. */
function aliasMapsFor(context: ResolutionContext, fromFile?: string): { scoped: AliasMap | null; root: AliasMap | null } {
  return {
    scoped: fromFile !== undefined ? context.getScopedAliasesFor?.(fromFile) ?? null : null,
    root: context.getProjectAliases?.() ?? null,
  };
}

const DECLARATION_FILE = /\.d\.[cm]?ts$/;

/**
 * Resolve an aliased/absolute import.
 *
 * Tries, in order:
 *   1. Project-defined `compilerOptions.paths` (tsconfig/jsconfig).
 *      Each pattern can have multiple replacements; tried in tsconfig
 *      priority order with extension permutations.
 *   2. The legacy hard-coded fallback list (`@/`, `~/`, `src/`, ...)
 *      for projects that have aliases but no tsconfig paths block.
 *   3. Direct path lookup (with extensions).
 */
function resolveAliasedImport(
  importPath: string,
  projectRoot: string,
  language: Language,
  context: ResolutionContext,
  fromFile: string
): string | null {
  const tryWithExt = (basePath: string): string | null => tryWithExtensions(basePath, language, context);

  // 1. Project tsconfig/jsconfig paths.
  //    The nearest nested config first. Its targets can name build output the
  //    checkout lacks, so a miss or a declaration-only hit falls back to the
  //    root config's aliases and the workspace package's source.
  const { scoped, root } = aliasMapsFor(context, fromFile);
  let declaration: string | null = null;
  for (const c of scoped ? applyAliases(importPath, scoped, projectRoot) : []) {
    const hit = tryWithExt(c);
    if (hit && !DECLARATION_FILE.test(hit)) return hit;
    declaration ??= hit;
  }
  for (const c of root ? applyAliases(importPath, root, projectRoot) : []) {
    const hit = tryWithExt(c);
    if (hit) return hit;
  }

  // 1.5 Workspace packages and path dependencies: the entry the package's
  //     manifest declares for the import (#2502), else the member's
  //     directory (`@scope/ui/widgets` → `packages/ui/widgets`), where the
  //     extension/index permutations find its barrel (#629). A path into the
  //     package's build output the index lacks (`@acme/utils/lib/path`) is
  //     read as the source it is built from (`src/path.ts`), as a declared
  //     entry is, before a file only a local build left on disk.
  const workspaces = context.getWorkspacePackages?.();
  const targets = workspaces ? workspaceImportTargets(importPath, workspaces, fromFile) : null;
  if (targets) {
    const declared = declaredWorkspaceEntry(targets, language, context);
    if (declared) return declared;
    const direct = tryWithExt(targets.directory);
    if (direct && (context.isIndexedFile?.(direct) ?? true)) return direct;
    const built = builtSourceOf(targets.directory, targets.packageDir, language, context);
    if (built) return built;
    if (direct) return direct;
  }
  if (declaration) return declaration;

  // 2. Hard-coded fallback list. Kept for projects that use these
  //    conventional aliases without declaring them in tsconfig.
  const fallbackAliases: Record<string, string> = {
    '@/': 'src/',
    '~/': 'src/',
    '@src/': 'src/',
    'src/': 'src/',
    '@app/': 'app/',
    'app/': 'app/',
  };
  for (const [alias, replacement] of Object.entries(fallbackAliases)) {
    if (importPath.startsWith(alias)) {
      const hit = tryWithExt(importPath.replace(alias, replacement));
      if (hit) return hit;
    }
  }

  // 3. Direct path.
  return tryWithExt(importPath);
}

/**
 * The file `basePath` names: with the language's extensions or index files, as
 * is, or as an emitted `.js` — each spelled as the index keys it
 * (indexedSpelling).
 */
function tryWithExtensions(basePath: string, language: Language, context: ResolutionContext): string | null {
  for (const ext of EXTENSION_RESOLUTION[language] || []) {
    const candidate = indexedSpelling(basePath + ext, language);
    if (context.fileExists(candidate)) return candidate;
  }
  const asIs = indexedSpelling(basePath, language);
  if (context.fileExists(asIs)) return asIs;
  return findSourceForEmittedSpecifier(asIs, language, context);
}

/**
 * A path as the index keys its files. The alias, workspace and direct-path
 * branches join an import specifier as written, so `@/widgets/Chart/` made
 * `src/widgets/Chart//index.tsx` and `src/widgets/./Chart` made
 * `src/widgets/./Chart/index.tsx`. The disk check accepts either spelling, but
 * no file node or `files` row is keyed by it, so the import linked nothing
 * (#2577). An ES module specifier is read lexically — by Node, tsc and the
 * bundlers alike — so `.` and empty segments drop out and `..` folds, here as
 * there. A trailing slash still names a folder: `Chart/` gives
 * `Chart/index.tsx`, never `Chart.tsx`. Other languages keep the path as
 * found: a C include's `a/../b.h` follows the folder `a` on disk, symlinks
 * included.
 */
function indexedSpelling(filePath: string, language: Language): string {
  return ESM_IMPORT_LANGUAGES.has(language) && /\/\/|(?:^|\/)\.\.?(?:\/|$)/.test(filePath)
    ? path.posix.normalize(filePath)
    : filePath;
}

/**
 * The file a package's declared entry for an import lands on (#2502): the
 * first declared target, in order (`exports` by condition, then the root's
 * `main`-style fields), that the index holds, or that is build output the
 * index lacks (`dist/index.js`), read as the source it is built from
 * (`src/index.ts`). So `import`'s `./build/index.js` leads to `src/index.ts`
 * before a custom condition's `./src/browser.ts` does. Null when none holds
 * — the caller then tries the package's directory, as it did before entries
 * were read.
 */
function declaredWorkspaceEntry(targets: WorkspaceImportTargets, language: Language, context: ResolutionContext): string | null {
  for (const target of targets.declared) {
    const hit = indexedTarget(target, language, context) ?? builtSourceOf(target, targets.packageDir, language, context);
    if (hit) return hit;
  }
  return null;
}

/** `target`, build output the index lacks, as the indexed source it is built from (see builtSourcesOf); null when there is none. */
function builtSourceOf(target: string, packageDir: string, language: Language, context: ResolutionContext): string | null {
  for (const source of builtSourcesOf(target, packageDir)) {
    const hit = indexedTarget(source, language, context);
    if (hit) return hit;
  }
  return null;
}

/**
 * `target` as a file the index holds: as written, with the language's
 * extensions or index files, or as the source of an emitted `.js`. Only the
 * index counts: build output a developer has built locally is on disk, but
 * nothing links to it.
 */
function indexedTarget(target: string, language: Language, context: ResolutionContext): string | null {
  const indexed = (file: string): boolean => context.isIndexedFile?.(file) ?? context.fileExists(file);
  const asIs = indexedSpelling(target, language);
  if (indexed(asIs)) return asIs;
  for (const ext of EXTENSION_RESOLUTION[language] || []) {
    const candidate = indexedSpelling(target + ext, language);
    if (indexed(candidate)) return candidate;
  }
  return findSourceForEmittedSpecifier(asIs, language, context, indexed);
}

/** A package's build folder: `dist/`, `build/`, `lib/`, `out/`, `es/`, `esm/`, `cjs/`. */
const BUILD_ROOT = /^(?:dist|build|lib|out|output|es|esm|cjs|umd)\//;
/** The format subfolder a bundler adds below it (`dist/esm/`, `dist/types/`), or the source folder tsc mirrors (`dist/src/`). */
const BUILD_FORMAT = /^(?:esm|cjs|es|mjs|module|modules|commonjs|types|typings|umd|node|browser|src)\//;
/** An emitted file's extension, declaration files included. */
const EMITTED_EXTENSION = /(?:\.d)?\.(?:[cm]?[jt]s|[jt]sx)$/;

/**
 * The source files a package's build output may be built from,
 * extension-less, most literal first: the build folder mirrored under
 * `src/` (vite's `dist/node/index.js` → `src/node/index`), then without a
 * format subfolder (`dist/esm/index.mjs`, `dist/types/index.d.ts` →
 * `src/index`). The caller links one only if the index holds it, so a
 * mapping that is not clear links nothing. Empty for a target outside a
 * build folder.
 */
function builtSourcesOf(target: string, packageDir: string): string[] {
  const prefix = packageDir === '' ? '' : packageDir + '/';
  if (!target.startsWith(prefix)) return [];
  const inPackage = target.slice(prefix.length);
  const root = BUILD_ROOT.exec(inPackage);
  if (!root) return [];
  const mirrored = inPackage.slice(root[0].length);
  const format = BUILD_FORMAT.exec(mirrored);
  const stems = [mirrored, ...(format ? [mirrored.slice(format[0].length)] : [])]
    .map((rest) => rest.replace(EMITTED_EXTENSION, ''))
    .filter((stem) => stem !== '' && !stem.startsWith('src/'));
  return [...new Set(stems)].map((stem) => `${prefix}src/${stem}`);
}

/**
 * A bare specifier `isExternalImport` takes for a package, resolved through
 * the importing app's own tsconfig / jsconfig — the one nearest the file,
 * else the root's — as tsc and a paths-aware bundler resolve it: the most
 * specific `paths` pattern it matches (a catch-all `"*": ["./src/*"]`, an
 * alias only a nested app declares), then `baseUrl` (`"baseUrl": "src"`
 * makes `layout/MainLayout` read `src/layout/MainLayout`). CRA and Vite
 * admin templates import nearly everything this way.
 *
 * Only an indexed file binds: `fileExists` also answers for a folder and
 * for `node_modules`. A package — one the file's package.json or an
 * enclosing one declares, or a Node built-in — never binds to a project
 * module (`lodash` stays lodash even beside a `src/lodash/`), only to a
 * declaration file the project keeps for it, which is the package as tsc
 * reads it: `legacy-widgets` under `"*": ["./typings/*"]` is
 * `typings/legacy-widgets.d.ts`.
 */
function resolveFromOwnConfig(
  importPath: string,
  fromFile: string,
  language: Language,
  context: ResolutionContext
): string | null {
  const candidates = ownConfigCandidates(importPath, fromFile, language, context);
  if (!candidates) return null;
  const indexed = (file: string): boolean => context.isIndexedFile?.(file) !== false;
  if (context.isDeclaredPackage?.(importPath, fromFile) !== false) {
    if (!EXTENSION_RESOLUTION[language]?.includes('.d.ts')) return null;
    for (const candidate of candidates) {
      const declarations = `${candidate}.d.ts`;
      if (context.fileExists(declarations) && indexed(declarations)) return declarations;
    }
    return null;
  }
  for (const candidate of candidates) {
    const hit = tryWithExtensions(candidate, language, context);
    if (hit && indexed(hit)) return hit;
  }
  return null;
}

/** Where the importing app's own config reads a bare specifier from (see resolveFromOwnConfig), or null when it reads none. */
function ownConfigCandidates(
  importPath: string,
  fromFile: string,
  language: Language,
  context: ResolutionContext
): string[] | null {
  if (!ESM_IMPORT_LANGUAGES.has(language) || !importPath || importPath.startsWith('//') || /^[A-Za-z][\w+.-]*:/.test(importPath)) return null;
  const config = context.getNearestAliases?.(fromFile) ?? context.getProjectAliases?.();
  if (!config) return null;
  const candidates = importPath.startsWith('/')
    ? applyAliases(importPath, config, context.getProjectRoot())
    : aliasAndBaseUrlCandidates(importPath, config, context.getProjectRoot());
  return candidates.length > 0 ? candidates : null;
}

/**
 * Whether a bare specifier names one of the project's files through the
 * importing app's own config: its `paths` or `baseUrl` map it to a file the
 * index holds, and no package the app declares goes by it
 * (`layout/MainLayout` under `"baseUrl": "src"`). Not a name that maps to
 * nothing yet: under `"baseUrl": "."` an undeclared `express` is far likelier
 * a package the manifest leaves out than a module still to come.
 */
function namesOwnConfigModule(importPath: string, fromFile: string, language: Language, context: ResolutionContext): boolean {
  return context.isDeclaredPackage?.(importPath, fromFile) === false &&
    resolveImportPath(importPath, fromFile, language, context) !== null;
}

/**
 * C/C++ include directory cache (keyed by project root).
 * Loaded once per resolver instance, shared across calls.
 */
const cppIncludeDirCache = new Map<string, string[]>();

/**
 * Clear the C/C++ include directory cache (call between indexing runs)
 */
export function clearCppIncludeDirCache(): void {
  cppIncludeDirCache.clear();
}

/**
 * Discover C/C++ include search directories for a project.
 *
 * Strategy:
 * 1. Look for compile_commands.json (Clang compilation database) in the
 *    project root and common build subdirectories. Parse -I and -isystem
 *    flags from compiler commands.
 * 2. If no compilation database is found, probe for common convention
 *    directories (include/, src/, lib/, api/) and top-level directories
 *    containing .h/.hpp files.
 *
 * Returns paths relative to projectRoot.
 */
export function loadCppIncludeDirs(projectRoot: string): string[] {
  const cached = cppIncludeDirCache.get(projectRoot);
  if (cached !== undefined) return cached;

  const dirs = loadCppIncludeDirsFromCompileDB(projectRoot)
    || loadCppIncludeDirsHeuristic(projectRoot);

  cppIncludeDirCache.set(projectRoot, dirs);
  return dirs;
}

/** The compilation databases codegraph looks for, by project-relative path. */
export const CPP_COMPILE_DB_FILES = [
  'compile_commands.json',
  'build/compile_commands.json',
  'cmake-build-debug/compile_commands.json',
  'cmake-build-release/compile_commands.json',
  'out/compile_commands.json',
] as const;

/**
 * The C/C++ include search directories a project's compile_commands.json
 * names, by its -I and -isystem flags, relative to projectRoot.
 * Returns null if no compilation database is found (so the heuristic
 * fallback can run). Returns an array (possibly empty) otherwise.
 */
export function loadCppIncludeDirsFromCompileDB(projectRoot: string): string[] | null {
  for (const file of CPP_COMPILE_DB_FILES) {
    const dbPath = path.join(projectRoot, file);
    let isFile = false;
    try {
      isFile = fs.statSync(dbPath, { throwIfNoEntry: false })?.isFile() ?? false;
    } catch { /* a file where its folder should be (`build`): not there */ }
    if (isFile) return readCompileDbIncludeDirs(dbPath, projectRoot);
  }
  return null;
}

/** The include directories the compilation database at `dbPath` names; null when it can't be read. */
export function readCompileDbIncludeDirs(dbPath: string, projectRoot: string): string[] | null {
  try {
    const content = readRegularFileSync(dbPath, 'utf-8');
    const entries = JSON.parse(content) as Array<{
      directory: string;
      command?: string;
      arguments?: string[];
    }>;
    if (!Array.isArray(entries)) return null;

    const dirSet = new Set<string>();
    for (const entry of entries) {
      const dir = entry.directory || projectRoot;
      const args = entry.arguments || (entry.command ? shlexSplit(entry.command) : []);
      for (let i = 0; i < args.length; i++) {
        const arg = args[i]!;
        let includeDir: string | undefined;
        // -I<dir> (no space)
        if (arg.startsWith('-I') && arg.length > 2) {
          includeDir = arg.substring(2);
        }
        // -isystem <dir> (space-separated)
        else if ((arg === '-isystem' || arg === '-I') && i + 1 < args.length) {
          includeDir = args[i + 1];
          i++; // skip next arg
        }
        if (includeDir) {
          // Normalize: resolve relative to the compilation directory
          const absPath = path.isAbsolute(includeDir)
            ? includeDir
            : path.resolve(dir, includeDir);
          const relPath = path.relative(projectRoot, absPath).replace(/\\/g, '/');
          // Skip system directories and paths outside the project
          // (relative paths starting with .. or absolute paths like
          // /usr/include or C:\usr on Windows)
          if (!relPath.startsWith('..') && relPath.length > 0 && !path.isAbsolute(relPath)) {
            dirSet.add(relPath);
          }
        }
      }
    }
    return Array.from(dirSet);
  } catch {
    return null;
  }
}

/**
 * Minimal shlex-style split for compiler command strings.
 * Handles double-quoted and single-quoted arguments.
 */
function shlexSplit(cmd: string): string[] {
  const result: string[] = [];
  let i = 0;
  while (i < cmd.length) {
    // Skip whitespace
    while (i < cmd.length && /\s/.test(cmd[i]!)) i++;
    if (i >= cmd.length) break;
    const ch = cmd[i]!;
    if (ch === '"') {
      i++;
      let arg = '';
      while (i < cmd.length && cmd[i] !== '"') {
        if (cmd[i] === '\\' && i + 1 < cmd.length) { i++; arg += cmd[i]; }
        else { arg += cmd[i]; }
        i++;
      }
      i++; // closing quote
      result.push(arg);
    } else if (ch === "'") {
      i++;
      let arg = '';
      while (i < cmd.length && cmd[i] !== "'") { arg += cmd[i]; i++; }
      i++; // closing quote
      result.push(arg);
    } else {
      let arg = '';
      while (i < cmd.length && !/\s/.test(cmd[i]!)) { arg += cmd[i]; i++; }
      result.push(arg);
    }
  }
  return result;
}

/**
 * Heuristic include directory discovery when no compile_commands.json exists.
 * Checks common convention directories and scans top-level dirs for headers.
 */
export function loadCppIncludeDirsHeuristic(projectRoot: string): string[] {
  const dirs: string[] = [];
  const conventionDirs = ['include', 'src', 'lib', 'api', 'inc'];

  try {
    const entries = readDirEntries(projectRoot);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const name = entry.name;
      // Convention directories
      if (conventionDirs.includes(name.toLowerCase())) {
        dirs.push(name);
        continue;
      }
      // Any top-level directory containing .h or .hpp files
      try {
        const subFiles = fs.readdirSync(path.join(projectRoot, name));
        if (subFiles.some(f => /\.(h|hpp|hxx|hh)$/i.test(f))) {
          dirs.push(name);
        }
      } catch {
        // ignore permission errors
      }
    }
  } catch {
    // ignore
  }

  return dirs;
}

/**
 * Resolve a C/C++ include path by searching include directories.
 * Called as a fallback after relative and aliased resolution fail.
 */
function resolveCppIncludePath(
  importPath: string,
  language: Language,
  context: ResolutionContext
): string | null {
  const includeDirs = context.getCppIncludeDirs?.() ?? [];
  const extensions = EXTENSION_RESOLUTION[language] ?? [];

  for (const dir of includeDirs) {
    const normalizedDir = dir.replace(/\\/g, '/');
    for (const ext of extensions) {
      const candidate = normalizedDir + '/' + importPath + ext;
      if (context.fileExists(candidate)) return candidate;
    }
    // Try as-is (already has extension)
    const candidate = normalizedDir + '/' + importPath;
    if (context.fileExists(candidate)) return candidate;
  }

  return null;
}

/**
 * Import mappings from a file's binding rows, or null when the file has no
 * rows at all (its extractor emits none, so the source regexes still apply).
 * Local scope is irrelevant here: the mappings answer "what does this local
 * name import", and a `require` inside a function is still that.
 */
export function importMappingsFromBindings(rows: Binding[]): ImportMapping[] | null {
  if (rows.length === 0) return null;
  const out: ImportMapping[] = [];
  for (const r of rows) {
    if (r.kind !== 'import' || !r.targetSpec) continue;
    const exportedName = r.targetName ?? r.name;
    out.push({
      localName: r.name,
      exportedName,
      source: r.targetSpec,
      isDefault: exportedName === 'default',
      isNamespace: exportedName === '*',
    });
  }
  return out;
}

const rustCrateRootMemos = new WeakMap<ResolutionContext, Map<string, string | null>>();
const rustRsDirIndexes = new WeakMap<ResolutionContext, Map<string, string[]>>();

/** dir → indexed `.rs` files (sorted), built once per context. */
function rustRsDirIndex(context: ResolutionContext): Map<string, string[]> {
  let idx = rustRsDirIndexes.get(context);
  if (!idx) {
    idx = new Map<string, string[]>();
    for (const f of context.getAllFiles()) {
      const rel = f.replace(/\\/g, '/');
      if (!rel.endsWith('.rs')) continue;
      const dir = path.posix.dirname(rel);
      const list = idx.get(dir);
      if (list) list.push(rel);
      else idx.set(dir, [rel]);
    }
    for (const list of idx.values()) list.sort();
    rustRsDirIndexes.set(context, idx);
  }
  return idx;
}

/**
 * Whether `relFile` contains a `mod <stem>;` declaration (comment-stripped;
 * `pub`/`pub(...)` qualifiers allowed). `mod <stem> {` inline modules end in
 * `{`, not `;`, and do not match.
 */
function rustFileDeclaresMod(
  relFile: string,
  stem: string,
  context: ResolutionContext
): boolean {
  const lines =
    context.getFileLines?.(relFile) ?? context.readFile(relFile)?.split('\n') ?? null;
  if (!lines) return false;
  const re = new RegExp(
    `^\\s*(?:pub\\s*(?:\\([^)]*\\))?\\s+)?mod\\s+${stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*;`
  );
  return lines.some((l) => re.test(l.replace(/\/\/.*$/, '').replace(/\/\*.*?\*\//g, '')));
}

/**
 * Fallback crate-root discovery for layouts whose root file is not
 * `lib.rs`/`main.rs` (e.g. Linux kernel modules rooted at
 * `rust_binder_main.rs`). Climbs the `mod` declaration chain: a file's
 * parent module is the `.rs` file declaring `mod <stem>;` — either
 * `<dir>/<dirname>.rs` one level up (2018 nested modules) or any sibling
 * `.rs` in the parent dir (flat roots, `mod.rs`, `lib.rs`). The file with
 * no declarant is the crate root; its directory is the root dir.
 * Declarants must be indexed `.rs` files (graph-scoped, same as
 * `fileExists`'s fast path).
 */
function rustModChainCrateRoot(
  fromFileAbs: string,
  context: ResolutionContext
): string | null {
  const projectRoot = context.getProjectRoot();
  const toRel = (p: string) => path.relative(projectRoot, p).replace(/\\/g, '/');
  let cur = fromFileAbs.replace(/\\/g, '/');
  for (let i = 0; i < 64; i++) {
    const base = path.posix.basename(cur);
    const dir = path.posix.dirname(cur);
    const [parentDir, stem] =
      base === 'mod.rs'
        ? [path.posix.dirname(dir), path.posix.basename(dir)]
        : [dir, base.replace(/\.rs$/, '')];
    // 2018 nested-module declarant: `<up>/<basename(parent)>.rs` owns
    // `<parent>/` as its module dir (e.g. `binder/node.rs` declares
    // `mod wrapper` for `binder/node/wrapper.rs`).
    const nested = path.posix.join(
      path.posix.dirname(parentDir),
      `${path.posix.basename(parentDir)}.rs`
    );
    let declarant: string | null = null;
    if (nested !== cur && rustFileDeclaresMod(toRel(nested), stem, context)) {
      declarant = nested;
    } else {
      const parentRel = toRel(parentDir) || '.';
      for (const cand of rustRsDirIndex(context).get(parentRel) ?? []) {
        const candAbs = path.posix.join(projectRoot, cand);
        if (candAbs !== cur && rustFileDeclaresMod(cand, stem, context)) {
          declarant = candAbs;
          break;
        }
      }
    }
    if (!declarant) return dir;
    cur = declarant;
  }
  return null;
}

/** The crate-root directory (holds `lib.rs`/`main.rs`), walking up from a file. */
function rustCrateRootDir(fromFileAbs: string, context: ResolutionContext): string | null {
  let memo = rustCrateRootMemos.get(context);
  if (!memo) {
    memo = new Map<string, string | null>();
    rustCrateRootMemos.set(context, memo);
  }
  const key = fromFileAbs.replace(/\\/g, '/');
  if (memo.has(key)) return memo.get(key)!;
  const projectRoot = context.getProjectRoot();
  const toRel = (p: string) => path.relative(projectRoot, p).replace(/\\/g, '/');
  let dir = path.dirname(fromFileAbs);
  let found: string | null = null;
  for (let i = 0; i < 64; i++) {
    if (context.fileExists(toRel(path.join(dir, 'lib.rs'))) ||
        context.fileExists(toRel(path.join(dir, 'main.rs')))) {
      found = dir;
      break;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const result = found ?? rustModChainCrateRoot(fromFileAbs, context);
  memo.set(key, result);
  return result;
}

/** Directory under which the current file's module declares its SUBMODULES. */
function rustSelfModuleDir(fromFileAbs: string): string {
  const base = path.basename(fromFileAbs);
  const dir = path.dirname(fromFileAbs);
  // mod.rs / lib.rs / main.rs own their directory; `foo.rs`'s submodules live in `foo/`.
  if (base === 'mod.rs' || base === 'lib.rs' || base === 'main.rs') return dir;
  return path.join(dir, base.replace(/\.rs$/, ''));
}

/**
 * Resolve a Rust module path (segments WITHOUT the leaf symbol) to the file of
 * the last module segment — `crate::a::b` → `<crate>/a/b.rs` (or `.../b/mod.rs`).
 * Anchors on `crate` / `self` / `super`; a bare path is tried crate-relative.
 */
function resolveRustModuleFile(
  segments: string[],
  fromFile: string,
  context: ResolutionContext
): string | null {
  if (segments.length === 0) return null;
  const projectRoot = context.getProjectRoot();
  const fromAbs = path.join(projectRoot, fromFile);
  const toRel = (p: string) => path.relative(projectRoot, p).replace(/\\/g, '/');

  // Walk a sequence of module segments down from `startDir`, mapping each to a
  // `<seg>.rs` or `<seg>/mod.rs` file. Returns the leaf module's file, or null
  // if `startDir` is null or any segment has no file on disk.
  const resolveUnder = (startDir: string | null, rest: string[]): string | null => {
    if (!startDir) return null;
    let dir = startDir;
    let targetFile: string | null = null;
    for (const seg of rest) {
      if (seg === 'self' || seg === 'crate' || seg === 'super') continue;
      const asFile = toRel(path.join(dir, seg + '.rs'));
      const asMod = toRel(path.join(dir, seg, 'mod.rs'));
      if (context.fileExists(asFile)) targetFile = asFile;
      else if (context.fileExists(asMod)) targetFile = asMod;
      else return null;
      dir = path.join(dir, seg);
    }
    return targetFile;
  };

  const first = segments[0]!;
  if (first === 'crate') {
    return resolveUnder(rustCrateRootDir(fromAbs, context), segments.slice(1));
  }
  if (first === 'self') {
    return resolveUnder(rustSelfModuleDir(fromAbs), segments.slice(1));
  }
  if (first === 'super') {
    let supers = 0;
    while (segments[supers] === 'super') supers++;
    let dir: string | null = rustSelfModuleDir(fromAbs);
    for (let s = 0; s < supers && dir; s++) dir = path.dirname(dir);
    return resolveUnder(dir, segments.slice(supers));
  }
  // Bare path. In expression position (`submodule::item()` — the router-assembly
  // and general cross-module-call pattern) the prefix is a SUBMODULE of the
  // current module, i.e. 2018 `self::`-relative — so try self-relative FIRST.
  // Fall back to crate-relative for 2015-edition / crate-root items. External
  // crate paths (`serde::de::Error`) miss both and fall through to name-matching.
  return (
    resolveUnder(rustSelfModuleDir(fromAbs), segments) ??
    resolveUnder(rustCrateRootDir(fromAbs, context), segments)
  );
}

/**
 * Rust `use` declarations, flattened to `localName → full path`.
 *
 * Rust is the one supported language whose `use` declarations leave no
 * `import` binding rows, so this is the only channel that can tell whether
 * a bare type name in a Rust file was brought in by a `use`. Handles nested
 * groups (`use a::{b::C, d as E}`), globs (skipped — they bind no single
 * name), and `as` aliases.
 */
function collectRustUseBindings(content: string): Map<string, string> {
  const out = new Map<string, string>();

  // Expand one level of `{...}` at a time so `a::{b::{C, D}, E}` flattens.
  const expand = (spec: string): string[] => {
    const open = spec.indexOf('{');
    if (open === -1) return [spec.trim()];
    const prefix = spec.slice(0, open);
    let depth = 0;
    let close = -1;
    for (let i = open; i < spec.length; i++) {
      if (spec[i] === '{') depth++;
      else if (spec[i] === '}') {
        depth--;
        if (depth === 0) { close = i; break; }
      }
    }
    if (close === -1) return [];
    const suffix = spec.slice(close + 1);
    const inner = spec.slice(open + 1, close);
    const parts: string[] = [];
    let depth2 = 0;
    let start = 0;
    for (let i = 0; i <= inner.length; i++) {
      const ch = inner[i];
      if (ch === '{') depth2++;
      else if (ch === '}') depth2--;
      if (i === inner.length || (ch === ',' && depth2 === 0)) {
        const seg = inner.slice(start, i).trim();
        if (seg) parts.push(seg);
        start = i + 1;
      }
    }
    return parts.flatMap((p) => expand(prefix + p + suffix));
  };

  // `use` items end at the first `;`. Attributes/visibility (`pub use`) are
  // irrelevant to the binding itself.
  const useRe = /(^|\n)\s*(?:pub(?:\([^)]*\))?\s+)?use\s+([^;]+);/g;
  let m: RegExpExecArray | null;
  while ((m = useRe.exec(content)) !== null) {
    for (const spec of expand(m[2]!.replace(/\s+/g, ' '))) {
      const aliasMatch = /^(.*?)\s+as\s+([A-Za-z_]\w*)$/.exec(spec);
      const rawPath = (aliasMatch ? aliasMatch[1]! : spec).trim();
      if (!rawPath || rawPath.endsWith('*')) continue;
      const segments = rawPath.split('::').map((s) => s.trim()).filter(Boolean);
      const leaf = segments[segments.length - 1];
      if (!leaf) continue;
      const local = aliasMatch ? aliasMatch[2]! : leaf;
      out.set(local, segments.join('::'));
    }
  }
  return out;
}

/**
 * Is `name`, as used in `ref`'s file, bound by an import whose module lives
 * OUTSIDE the repository?
 *
 * When it is, no in-repo node can be the referent: the symbol is defined in a
 * third-party crate/package, and any same-named local symbol the name-matcher
 * finds is a coincidence. Rust `use std::error::Error;` + `impl Error for
 * MapperError {}` bound to a local `MapperError::Error` variant, and once
 * non-type kinds were filtered out it simply moved to an unrelated local
 * `type Error` alias — restricting kinds alone RELOCATES the false edge
 * instead of removing it, so locality has to be checked too.
 *
 * Answers only when it can be CERTAIN, because a false "yes" deletes a real
 * edge. Two languages qualify, each with an oracle that cannot be wrong:
 *
 *  - **Rust** — the `use` path is rooted at a standard-library crate
 *    (`std`/`core`/`alloc`/`proc_macro`), which by definition ships outside
 *    any repository. Deliberately NOT generalized to "the module path doesn't
 *    resolve to a file": a crate can re-export another workspace crate's
 *    modules (`pub use pupil_core::{ports, domain};`), so `crate::ports::X`
 *    has no `src/ports/` directory to walk yet is entirely in-repo — that
 *    generalization measured 13 real trait implementations deleted.
 *  - **ES modules** — `isExternalImport`, which already accounts for tsconfig
 *    path aliases and monorepo workspace packages, unless the specifier still
 *    names a project file through the importing app's `baseUrl` or catch-all
 *    `paths` (`import Base from 'components/Base'`).
 *
 * Everything else returns false and resolves exactly as before. JVM and Python
 * imports notably do NOT go through `resolveImportPath` (they have dedicated
 * FQN/module matchers), so there is no trustworthy oracle to consult here.
 */
export function isBoundToOutOfRepoImport(
  ref: UnresolvedRef,
  context: ResolutionContext
): boolean {
  const name = ref.referenceName;
  if (name.includes('::') || name.includes('.')) return false; // qualified refs resolve by path

  if (ref.language === 'rust') {
    const content = context.readFile(ref.filePath);
    if (!content) return false;
    const usePath = collectRustUseBindings(content).get(name);
    if (!usePath) return false;
    const segments = usePath.split('::');
    if (segments.length < 2 || !RUST_STDLIB_ROOTS.has(segments[0]!)) return false;
    // 2015-edition crate-relative paths can shadow a stdlib root with a local
    // module of the same name — if the path walks to a real file, it's local.
    return resolveRustModuleFile(segments.slice(0, -1), ref.filePath, context) === null;
  }

  if (!ESM_IMPORT_LANGUAGES.has(ref.language)) return false;
  for (const imp of context.getImportMappings(ref.filePath, ref.language)) {
    if (imp.localName !== name) continue;
    return isExternalImport(imp.source, ref.language, context, ref.filePath);
  }
  return false;
}

/**
 * A module specifier written as a path — relative (`./x`, `../x`), rooted, or
 * an alias with a folder in it (`@/lib/x`, `~/x`, `$lib/x`) — or a scoped
 * package (`@excalidraw/common`), which no binding can be named and which a
 * `tsconfig` path or a workspace member can map to a project file; rather
 * than an imported binding's name or a bare package (`react`, `lodash`).
 */
function isJsPathSpecifier(name: string): boolean {
  return name.startsWith('./') || name.startsWith('../') || name === '.' || name === '..' ||
    (name.includes('/') && !/\s/.test(name));
}

/**
 * A JS/TS `imports` reference that names a module by path — from a script, or
 * from a Vue, Svelte or Astro component's. It names a FILE, not a symbol.
 */
export function isJsPathImportRef(ref: UnresolvedRef): boolean {
  return ref.referenceKind === 'imports' && ESM_IMPORT_LANGUAGES.has(ref.language) && isJsPathSpecifier(ref.referenceName);
}

/**
 * A JS/TS `imports` reference to the module of an import named by one bare
 * segment — `'config'` in `import { DEFAULT_THEME_MODE } from 'config'` under
 * `"baseUrl": "src"`. Shaped like a package, it names a file only when
 * resolveImportPath finds one (the app's `baseUrl` or catch-all `paths`, a
 * workspace member); a real package stays unresolved. A name some import
 * binds locally is that binding, not the module, and resolves as one.
 */
function isJsBareModuleRef(ref: UnresolvedRef, context: ResolutionContext): boolean {
  if (ref.referenceKind !== 'imports' || !ESM_IMPORT_LANGUAGES.has(ref.language) || isJsPathSpecifier(ref.referenceName)) return false;
  const imports = context.getImportMappings(ref.filePath, ref.language);
  return imports.some((m) => m.source === ref.referenceName) && !imports.some((m) => m.localName === ref.referenceName);
}

/**
 * The file a JS/TS module reference names: a path (`../lib/a`, `@/lib/x`), a
 * scoped package a `tsconfig` path or a workspace member maps to the project,
 * or a bare module under a `baseUrl`. Null for any other reference, and for
 * one that names no file of the project but its own.
 */
export function jsModuleFile(ref: UnresolvedRef, context: ResolutionContext): string | null {
  if (!isJsPathImportRef(ref) && !isJsBareModuleRef(ref, context)) return null;
  const file = resolveImportPath(ref.referenceName, ref.filePath, ref.language, context);
  return file && file !== ref.filePath ? file : null;
}

/**
 * The tail a reference that failed to resolve is parked under when it goes
 * through an import binding the module's key finds and its own tail does not:
 *  - the binding's whole name, when the module it imports does not declare it
 *    by that name: a default import (`import tagsController from
 *    './tag/tag.controller'`, a CommonJS `require`), a namespace import, or an
 *    aliased one (`import { Component as Wrapper }`, `{ default as X }`) — the
 *    import itself, a call, `new`, a JSX tag, a value. Its own name, the
 *    default tail, is one the module never declares. A sync still looks it up
 *    by that name as well: a binding its module never resolves is linked by
 *    the name alone.
 *  - a direct member of any binding, a named import's included
 *    (`NODE_PATH_EXCLUDELIST.includes(p)`, `store.get(k)`, `NS.make()`). It
 *    reaches the binding's declaration, or a member of it, through the module,
 *    and its default tail is the member's name (`includes`, `get`), which the
 *    module seldom declares and which too many other failed refs share for the
 *    retry to look it up. A sync still looks it up by that member's name, which
 *    is the member a namespace import's barrel forwards or the method a guess
 *    by name links, and by its receiver's, which a barrel's source declares.
 *    A chain (`URI.file(p).toString()`) or a longer path
 *    (`vscode.window.showErrorMessage`) keeps its member's name: what its last
 *    member hangs off is what another member returns or holds, seldom a type
 *    the module declares. Parked under the module as well, they tripled the
 *    refs an edit of a hot module retries on vscode, and none of them resolved.
 *  - a direct member call on a local the file declares with a type it
 *    imports (`const cache = new LRUCache(10)`, `cache: LRUCache<K, V>`, a
 *    typed parameter, then `cache.get(k)`), but not an array of it:
 *    resolution reads that declaration and calls the member of the class,
 *    which the type's binding imports, so the call waits for that module as a
 *    member of the binding itself does.
 * Resolution reaches each through the module, so a sync's retry has to find
 * it by the module: under the module's {@link moduleTail} ('module:tag'), the
 * key a sync looks up for every file it adds or changes, so the file that
 * appears or gains the export finds it.
 *
 * Only for a module of the project: a package's binding keeps its tail. A
 * bare specifier is the project's when the importing app's own config
 * (`baseUrl`, a catch-all `"*"`) maps it to a file the index holds and no
 * package the app declares goes by it. Undefined for every other reference,
 * and for the whole name of an unaliased named import, which is the name its
 * module declares. A Python reference is {@link pythonImportBindingTail}'s,
 * by its whole name only.
 */
export function importBindingTail(ref: UnresolvedRef, context: ResolutionContext, typeHead?: string, typeFile?: string): string | undefined {
  if (ref.language === 'python') return pythonImportBindingTail(ref, context);
  if (!ESM_IMPORT_LANGUAGES.has(ref.language)) return undefined;
  // An import's dotted name is a path, not a member.
  const receiver = ref.referenceKind === 'imports' ? undefined : MEMBER_RECEIVER.exec(ref.referenceName)?.[1];
  const name = receiver ?? ref.referenceName;
  if (!receiver && !IDENTIFIER.test(name)) return undefined;
  const mappings = context.getImportMappings(ref.filePath, ref.language);
  // A receiver typed by another file's signature waits for that file, whose
  // edit may give it a project type.
  if (typeFile && receiver) return moduleTail(typeFile) || undefined;
  const binding = importNamed(mappings, name) ??
    (receiver && ref.referenceKind === 'calls' ? localTypeBinding(typeHead, mappings) : undefined);
  if (!binding) return undefined;
  // The importing file passes its nearest tsconfig aliases (`#/views/…` in a monorepo app).
  if (isExternalImport(binding.source, ref.language, context, ref.filePath) &&
      // A module the app's `baseUrl` or catch-all `paths` reads (`layout/MainLayout`).
      !namesOwnConfigModule(binding.source, ref.filePath, ref.language, context)) return undefined;
  // `..` names a folder through the importing file's own location.
  const modulePath = binding.source.startsWith('.')
    ? path.posix.join(path.posix.dirname(ref.filePath), binding.source) : binding.source;
  const tail = moduleTail(modulePath);
  if (!tail) return undefined;
  if (!receiver && !binding.isDefault && !binding.isNamespace && binding.exportedName === binding.localName) {
    const moduleFile = resolveImportPath(binding.source, ref.filePath, ref.language, context);
    if (!moduleFile || !(context.isIndexedFile?.(moduleFile) ?? true) || !moduleReferenceKeys(moduleFile).includes(tail)) return undefined;
    if (context.resolveImport?.({ ...ref, referenceKind: 'references' })) return undefined;
  }
  return tail;
}

/**
 * {@link importBindingTail} for Python: `from .models import User as
 * UserModel` and `from . import helpers as h` bind a name their module has as
 * `User` and `helpers`, `import app.tools as tl` one it has as `tools`. The
 * module is the one the import names by its dotted path, counted from the
 * importing file's own package when it starts with dots (`.` is that package,
 * each further dot the one above): `.models` in `app/main.py` is `app/models`,
 * parked as 'module:models', and `.` is `app`, 'module:app'. The name may
 * import a submodule of it (`helpers` is `app/helpers.py`), whose keys hold
 * the package's name too (moduleReferenceKeys).
 *
 * An installed package's alias can't be told from a module the project doesn't
 * have yet (`from settings import Config as Cfg`), so it waits for its module
 * too, and a sync still finds it by its own name. An import of the standard
 * library keeps its tail.
 *
 * So does an unaliased `import x`, and an unaliased `from fastapi import
 * FastAPI` unless its module is in one of the project's own folders
 * ({@link isProjectPythonModule}). The name is the one the module has, but a
 * package often re-exports it from the module that declares it
 * (`fastapi/__init__.py`: `from .applications import FastAPI as FastAPI`), and
 * a package `__init__.py` that appears or gains the re-export declares no node
 * of that name. An outside package's names stay off the module keys: every
 * `from django.db.models import Q` would crowd 'module:models' past the retry
 * ceiling, and the project's own modules with it.
 */
function pythonImportBindingTail(ref: UnresolvedRef, context: ResolutionContext): string | undefined {
  if (!IDENTIFIER.test(ref.referenceName)) return undefined;
  const binding = importNamed(context.getImportMappings(ref.filePath, 'python'), ref.referenceName);
  if (!binding || isExternalImport(binding.source, 'python', context)) return undefined;
  const declared = binding.isNamespace ? binding.source.slice(binding.source.lastIndexOf('.') + 1) : binding.exportedName;
  if (isExternalImport(binding.source, 'python', context, ref.filePath)) return undefined;
  if (declared === binding.localName && (binding.isNamespace || !isProjectPythonModule(binding.source, context))) return undefined;
  const modulePath = pythonModulePath(binding.source, ref.filePath);
  return modulePath ? moduleTail(modulePath) || undefined : undefined;
}

/**
 * Whether a Python import's module is in one of the project's own folders: a
 * relative one is, and an absolute one when a folder of the project ends in its
 * dotted path (`app/api` for `app.api`, the package) or in the package holding
 * it (`app` for `app.api`, a module file), at any depth, as `src/` layouts put
 * it. A folder, not a module: `fastapi/__init__.py` is what goes missing, while
 * `fastapi/` keeps its other files.
 */
function isProjectPythonModule(source: string, context: ResolutionContext): boolean {
  if (source.startsWith('.')) return true;
  const folders = projectFolderSuffixes(context);
  const modulePath = source.replace(/\./g, '/');
  const slash = modulePath.lastIndexOf('/');
  return folders.has(modulePath) || (slash > 0 && folders.has(modulePath.slice(0, slash)));
}

/**
 * Per-context memo: every trailing run of folder names the project's files sit
 * in (`a/b/c.py` gives 'a/b', 'b' and 'a'). The file set is that of the
 * resolution pass; dropped by clearImportResolverMemos.
 */
const PROJECT_FOLDER_SUFFIXES = new WeakMap<ResolutionContext, Set<string>>();

function projectFolderSuffixes(context: ResolutionContext): Set<string> {
  let suffixes = PROJECT_FOLDER_SUFFIXES.get(context);
  if (suffixes) return suffixes;
  const folders = new Set<string>();
  for (const file of context.getAllFiles()) {
    for (let i = file.lastIndexOf('/'); i > 0; i = file.lastIndexOf('/', i - 1)) {
      const folder = file.slice(0, i);
      if (folders.has(folder)) break;
      folders.add(folder);
    }
  }
  suffixes = new Set<string>();
  for (const folder of folders) {
    for (let i = -1; ; i = folder.indexOf('/', i + 1)) {
      suffixes.add(folder.slice(i + 1));
      if (folder.indexOf('/', i + 1) === -1) break;
    }
  }
  PROJECT_FOLDER_SUFFIXES.set(context, suffixes);
  return suffixes;
}

/**
 * A Python import's module as a project path: `app.models` → 'app/models';
 * from `app/sub/views.py`, `.models` → 'app/sub/models', `..` → 'app' and
 * `..forms` → 'app/forms'. Null when its dots climb above the project.
 */
export function pythonModulePath(source: string, fromFile: string): string | null {
  const name = source.replace(/^\.+/, '');
  const dots = source.length - name.length;
  if (dots === 0) return name.replace(/\./g, '/');
  const modulePath = path.posix.join(path.posix.dirname(fromFile), '../'.repeat(dots - 1), name.replace(/\./g, '/'));
  return modulePath === '..' || modulePath.startsWith('../') ? null : modulePath;
}

/**
 * The import binding of the type a local is declared with, for a direct member
 * call on it (`cache.get(k)`): `typeHead` is the head of that type as the
 * kernel read it for the call (`LRUCache` of `new LRUCache<K, V>(…)`, `lib` of
 * `new lib.LRUCache()`), none for a method arrays have called on an array
 * (`results.push(…)`), which resolution links to no project class, so no edit
 * of the type's module does.
 */
function localTypeBinding(typeHead: string | undefined, mappings: ImportMapping[]): ImportMapping | undefined {
  return typeHead === undefined ? undefined : importNamed(mappings, typeHead);
}

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
/** The receiver of a direct member reference: `store` of `store.get`, none of `store.get().then` or `a.b.c`. */
const MEMBER_RECEIVER = /^([A-Za-z_$][\w$]*)\.[A-Za-z_$][\w$]*$/;
