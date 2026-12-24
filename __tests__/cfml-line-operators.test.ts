/**
 * A CFML expression goes on when the next line starts with a word operator,
 * wherever it stands: a condition, an argument, a value in parentheses, and a
 * parameter's default, where tree-sitter-cfml 0.26.46 took seven of the words
 * for the next parameter (docs/grammars/tree-sitter-cfml.patch).
 */
import { describe, it, expect } from 'vitest';
import { parseSourceTreeSync } from '../src/extraction/parse-tree';

const OPERATORS = ['and', 'or', 'xor', 'eqv', 'imp', 'eq', 'neq', 'equal', 'is', 'gt', 'gte', 'ge', 'lt', 'lte', 'le', 'ct', 'nct',
  'contains', 'mod', 'in', 'instanceof', 'does not contain', 'greater than', 'less than'];
const PLACES: Record<string, (op: string) => string> = {
  condition: (op) => `if (a\n ${op} b) { c(); }`,
  argument: (op) => `x = g( a\n ${op} b );`,
  parentheses: (op) => `x = (\n len(a)\n ${op} b\n);`,
  'parameter default': (op) => `component { function f( a = 1\n ${op} 2, b ) { y(); } }`,
};

describe('a CFML line that starts with a word operator', () => {
  it.each(Object.keys(PLACES))('continues the expression above it: %s', (place) => {
    const broken = OPERATORS.flatMap((op) => [op, op.toUpperCase()]).filter((op) => parseSourceTreeSync(PLACES[place]!(op), 'cfscript')!.rootNode.hasError);
    expect(broken).toEqual([]);
  });

  it('still starts a parameter with any other word when the comma is left out', () => {
    expect(parseSourceTreeSync('component { function f( a = 1\n inner = 2\n instance ) { y(); } }', 'cfscript')!.rootNode.hasError).toBe(false);
  });
});
