/**
 * Small helpers the dynamic-edge synthesizers share: a per-match line
 * resolver over one source string, and "the function this line is in".
 */

import type { Node } from '../types';
import { nodesAroundLineIn } from './nodes-around';

/** The kinds a call site can be attributed to. */
export const FN_KINDS: ReadonlySet<string> = new Set(['method', 'function', 'component']);

/**
 * Per-match line resolver over `src`, 1-based at `baseLine`. The inline
 * `src.slice(0, idx).split('\n').length` idiom is O(source-length) PER MATCH,
 * which goes quadratic on a match-dense source (a generated function full of
 * `.push(` calls re-scanned tens of thousands of times was most of the #1235
 * indexing wedge). Builds the newline index once — lazily, since most sources
 * never produce a match — then answers each call with a binary search.
 */
export function makeLineAt(src: string, baseLine: number): (idx: number) => number {
  let nl: number[] | null = null;
  return (idx: number) => {
    if (!nl) {
      nl = [];
      for (let i = src.indexOf('\n'); i !== -1; i = src.indexOf('\n', i + 1)) nl.push(i);
    }
    // Count newlines strictly before idx.
    let lo = 0;
    let hi = nl.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (nl[mid]! < idx) lo = mid + 1;
      else hi = mid;
    }
    return baseLine + lo;
  };
}

/**
 * The answers `enclosingFn` and `enclosingValue` gave for a file's lines, by
 * the array of nodes the context handed out. A line of a script minified to
 * one line has every node of the file around it and is asked about for every
 * site on it: some thousand sites, each going through some thousand nodes
 * (#3501). The answer for a line is the same each time.
 */
/** Below this many nodes in a file, nothing is kept. */
const KEEP_FROM_NODES = 64;
const ENCLOSING_FN = new WeakMap<readonly Node[], Map<number, Node | null>>();
const ENCLOSING_VALUE = new WeakMap<readonly Node[], Map<number, Node | null>>();

function keptByLine(
  kept: WeakMap<readonly Node[], Map<number, Node | null>>,
  nodesInFile: readonly Node[],
  line: number,
  find: () => Node | null,
): Node | null {
  // A few nodes are gone through as quickly as an answer is looked up.
  if (nodesInFile.length < KEEP_FROM_NODES) return find();
  let byLine = kept.get(nodesInFile);
  if (!byLine) {
    byLine = new Map();
    kept.set(nodesInFile, byLine);
  }
  let found = byLine.get(line);
  if (found === undefined) {
    found = find();
    byLine.set(line, found);
  }
  return found;
}

/** Innermost function/method node whose line range contains `line`. */
export function enclosingFn(nodesInFile: readonly Node[], line: number): Node | null {
  return keptByLine(ENCLOSING_FN, nodesInFile, line, () => {
    let best: Node | null = null;
    // Among the nodes that can hold the line, not all of the file's: every pass asks this for every site it finds.
    for (const n of nodesAroundLineIn(nodesInFile, line)) {
      if (!FN_KINDS.has(n.kind)) continue;
      const end = n.endLine ?? n.startLine;
      if (n.startLine <= line && end >= line) {
        if (!best || n.startLine >= best.startLine) best = n; // prefer the tightest (latest-starting) encloser
      }
    }
    return best;
  });
}

/**
 * The smallest `constant` / `variable` node whose lines contain `line` — the
 * value a top-level registration is written inside (`const worker = new
 * Worker('q', async (job) => …)`): what a caller imports and a walk can start
 * from when no function encloses the site.
 */
export function enclosingValue(nodesInFile: readonly Node[], line: number): Node | null {
  return keptByLine(ENCLOSING_VALUE, nodesInFile, line, () => {
    let best: Node | null = null;
    for (const n of nodesAroundLineIn(nodesInFile, line)) {
      if (n.kind !== 'constant' && n.kind !== 'variable') continue;
      const end = n.endLine ?? n.startLine;
      if (n.startLine <= line && end >= line) {
        if (!best || n.startLine >= best.startLine) best = n;
      }
    }
    return best;
  });
}

/**
 * Index of the delimiter matching the opener at `openIdx` (`(`, `[`, or
 * `{`), skipping over line/block comments and `'…'`/`"…"`/`…` string
 * literals (with escapes). Returns `-1` when the source is unbalanced past
 * `openIdx`. Language-agnostic by design — callers use it for Kotlin/Swift
 * trailing closures and Dart map literals; template-string interpolations
 * containing the close delimiter are consumed whole, which matches how
 * those languages nest braces anyway.
 */
export function matchBalanced(src: string, openIdx: number): number {
  const open = src[openIdx];
  const close = open === '(' ? ')' : open === '[' ? ']' : open === '{' ? '}' : null;
  if (!open || !close) return -1;
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    const c = src[i]!;
    if (c === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i + 2);
      if (nl === -1) return -1;
      i = nl;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      if (end === -1) return -1;
      i = end + 1;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      for (i++; i < src.length; i++) {
        const s = src[i]!;
        if (s === '\\') {
          i++;
          continue;
        }
        if (s === c || (s === '\n' && c !== '`')) break;
      }
      if (i >= src.length) return -1;
      continue;
    }
    if (c === open) depth++;
    else if (c === close) {
      if (--depth === 0) return i;
    }
  }
  return -1;
}
