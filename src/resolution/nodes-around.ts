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
