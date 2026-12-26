/**
 * The nodes of a file that can hold a given line.
 *
 * A pass that links what a call site registers asks, for every site it finds,
 * which function or value the site is in. Going through every node of the file
 * each time takes the square of a large file's size.
 *
 * Here the file's lines are cut into blocks, and each block keeps the nodes
 * whose lines reach it, in the file's own order. The nodes around a line are
 * then looked for among its block's: the ones that hold it, a few that
 * start or end nearby, and nothing else.
 */

import type { Node } from '../types';

/** Lines to a block. A block's nodes are those around it and those that start or end in it. */
const BLOCK_LINES = 64;

/** Below this many nodes a pass over all of them is as quick. */
const FEW_NODES = 64;

/** By a file's nodes, as the context hands them out: for each block of lines, the nodes that reach it; null when a node's lines can't be read. */
const BLOCKS = new WeakMap<readonly Node[], Node[][] | null>();

const NONE: readonly Node[] = [];

/**
 * Every node of a file whose lines reach the block `line` is in, in the order
 * the context gives them. A superset of the nodes that hold `line`, so a
 * caller filters these exactly as it filtered all of the file's nodes, and
 * gets the same ones. `nodes` is the list the context gave, as it was given.
 */
export function nodesAroundLineIn(nodes: readonly Node[], line: number): readonly Node[] {
  if (nodes.length < FEW_NODES || !(line >= 0)) return nodes;
  let blocks = BLOCKS.get(nodes);
  if (blocks === undefined) {
    blocks = blocksOf(nodes);
    BLOCKS.set(nodes, blocks);
  }
  if (blocks === null) return nodes;
  return blocks[Math.floor(line / BLOCK_LINES)] ?? NONE;
}

/** By a file's nodes, as the context hands them out: those of each name. */
const BY_NAME = new WeakMap<readonly Node[], Map<string, Node[]>>();

/** The nodes named `name` of a file's nodes, in their order; all of them when there are few, for the caller to filter. */
export function nodesNamedIn(nodes: readonly Node[], name: string | undefined | null): readonly Node[] {
  if (nodes.length < FEW_NODES || typeof name !== 'string') return nodes;
  let byName = BY_NAME.get(nodes);
  if (!byName) {
    byName = new Map();
    for (const n of nodes) {
      const same = byName.get(n.name);
      if (same) same.push(n);
      else byName.set(n.name, [n]);
    }
    BY_NAME.set(nodes, byName);
  }
  return byName.get(name) ?? NONE;
}

/** By a file's nodes, as the context hands them out: those of each name in small letters. */
const BY_LOWER_NAME = new WeakMap<readonly Node[], Map<string, Node[]>>();

/** `nodesNamedIn` for a language that doesn't mind the case: `lower` is the name in small letters. */
export function nodesNamedLowerIn(nodes: readonly Node[], lower: string): readonly Node[] {
  if (nodes.length < FEW_NODES) return nodes;
  let byName = BY_LOWER_NAME.get(nodes);
  if (!byName) {
    byName = new Map();
    for (const n of nodes) {
      const name = n.name.toLowerCase();
      const same = byName.get(name);
      if (same) same.push(n);
      else byName.set(name, [n]);
    }
    BY_LOWER_NAME.set(nodes, byName);
  }
  return byName.get(lower) ?? NONE;
}

/** The nodes that reach each block of lines, or null when one of them has no lines to go by: a caller then reads them all. */
function blocksOf(nodes: readonly Node[]): Node[][] | null {
  const blocks: Node[][] = [];
  for (const n of nodes) {
    if (!(n.startLine >= 0) || !(n.endLine >= n.startLine)) return null;
    const last = Math.floor(n.endLine / BLOCK_LINES);
    for (let b = Math.floor(n.startLine / BLOCK_LINES); b <= last; b++) (blocks[b] ??= []).push(n);
  }
  return blocks;
}

/** A place in a file as one number: no line is this long, but a node may say it ends past its line. */
const LINE_SPAN = 1e9;
const placeOf = (line: number, column: number): number => line * LINE_SPAN + Math.min(column, LINE_SPAN - 1);

/** A file's nodes in the order they start, by their places in the list; where each starts; and a tree of their greatest ends. */
interface Extents {
  order: number[];
  starts: number[];
  ends: Float64Array;
}

const EXTENTS = new WeakMap<readonly Node[], Extents>();

/**
 * The nodes of a file whose extents hold the columns `start` to `end` of
 * `line`, in the order the context gives them. Told apart by column too: a
 * minified file has all its nodes on one line.
 */
export function nodesHolding(nodes: readonly Node[], line: number, start: number, end: number): readonly Node[] {
  const from = placeOf(line, start);
  const to = placeOf(line, end);
  if (nodes.length < FEW_NODES) {
    return nodes.filter((n) => placeOf(n.startLine, n.startColumn) <= from && placeOf(n.endLine, n.endColumn) >= to);
  }
  let extents = EXTENTS.get(nodes);
  if (!extents) EXTENTS.set(nodes, (extents = extentsOf(nodes)));
  const { order, starts, ends } = extents;
  const size = ends.length / 2;
  const found: number[] = [];
  // Each part of the order that can still hold one: a tree node, its first place, and how many it covers.
  const pending: Array<[at: number, first: number, count: number]> = [[1, 0, size]];
  while (pending.length > 0) {
    const [at, first, count] = pending.pop()!;
    if (first >= order.length || starts[first]! > from || ends[at]! < to) continue;
    if (count === 1) found.push(order[first]!);
    else pending.push([2 * at, first, count / 2], [2 * at + 1, first + count / 2, count / 2]);
  }
  return found.sort((a, b) => a - b).map((k) => nodes[k]!);
}

function extentsOf(nodes: readonly Node[]): Extents {
  const place = nodes.map((n) => placeOf(n.startLine, n.startColumn));
  const order = nodes.map((_, k) => k).sort((a, b) => place[a]! - place[b]!);
  let size = 1;
  while (size < order.length) size *= 2;
  const ends = new Float64Array(2 * size).fill(-1);
  order.forEach((k, i) => { ends[size + i] = placeOf(nodes[k]!.endLine, nodes[k]!.endColumn); });
  for (let i = size - 1; i > 0; i--) ends[i] = Math.max(ends[2 * i]!, ends[2 * i + 1]!);
  return { order, starts: order.map((k) => place[k]!), ends };
}
