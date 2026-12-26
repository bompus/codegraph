/**
 * The lookups that stand in for going through all of a file's nodes find the
 * nodes such a pass finds, in the same order, on both sides of the size from
 * which they use an index.
 */
import { describe, expect, it } from 'vitest';
import type { Node } from '../src/types';
import { nodesAroundLineIn, nodesHolding, nodesNamedIn } from '../src/resolution/nodes-around';

/** `count` nodes on `lines` lines, the same each run. */
function nodesOf(count: number, lines: number): Node[] {
  let seed = count + lines;
  const below = (n: number): number => (seed = (seed * 48271) % 2147483647) % n;
  return Array.from({ length: count }, (_, i) => {
    const startLine = 1 + below(lines);
    const startColumn = below(400);
    const endLine = startLine + (below(3) === 0 ? below(lines) : 0);
    return { id: `${i}`, name: `n${below(20)}`, startLine, startColumn, endLine, endColumn: endLine === startLine ? startColumn + below(80) : below(400) } as Node;
  });
}

describe('a file\'s nodes by place and by name', () => {
  it.each([[0, 1], [5, 1], [63, 40], [64, 1], [65, 300], [900, 1], [900, 500]])('%i nodes on %i lines', (count, lines) => {
    const nodes = nodesOf(count, lines);
    const holds = (n: Node, line: number): boolean => n.startLine <= line && n.endLine >= line;
    for (let line = 1; line <= lines + 2; line += 1 + Math.floor(lines / 40)) {
      expect(nodesAroundLineIn(nodes, line).filter((n) => holds(n, line))).toEqual(nodes.filter((n) => holds(n, line)));
      for (let column = 0; column < 420; column += 23) {
        expect(nodesHolding(nodes, line, column, column + 5)).toEqual(nodes.filter((n) => holds(n, line)
          && !(n.startLine === line && n.startColumn > column) && !(n.endLine === line && n.endColumn < column + 5)));
      }
    }
    for (let i = 0; i < 21; i++) {
      expect(nodesNamedIn(nodes, `n${i}`).filter((n) => n.name === `n${i}`)).toEqual(nodes.filter((n) => n.name === `n${i}`));
    }
  });
});
