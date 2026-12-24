/**
 * A member (a property, a field, an enum member) is not what a question is
 * about when a declaration matches it. When none does, the member answers,
 * with what holds it (upstream #3408).
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodeGraph } from '../src';

describe('a question only a member matches', () => {
  let dir = '';
  let cg: CodeGraph | undefined;
  afterEach(() => { cg?.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  async function index(files: Record<string, string>): Promise<CodeGraph> {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-member-search-'));
    for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), text);
    return cg = await CodeGraph.init(dir, { index: true });
  }
  const held = async (g: CodeGraph, query: string, options = {}) =>
    [...(await g.findRelevantContext(query, options)).nodes.values()].map((n) => `${n.kind} ${n.name}`).sort();

  const FILES = {
    'shape.ts': `export interface Shape {
  /** zzinterfacetoken */
  width: number;
  height: number;
}
export class Account {
  /** zzclasstoken */
  balanceCents = 0;
}
export function area(shape: Shape) { return shape.width; }
`,
    'Level.java': 'public enum Level {\n  LOUDEST\n}\n',
  };

  it('is answered with the member and its declaration, by a word of its comment or by its name', async () => {
    const g = await index(FILES);
    expect(await held(g, 'zzinterfacetoken')).toEqual(['interface Shape', 'property width']);
    expect(await held(g, 'zzclasstoken')).toEqual(['class Account', 'property balanceCents']);
    expect(await held(g, 'balanceCents')).toEqual(['class Account', 'property balanceCents']);
    expect(await held(g, 'LOUDEST')).toEqual(['enum Level', 'enum_member LOUDEST']);
    // Nothing is walked out of it, however far the caller lets a walk go.
    expect(await held(g, 'zzinterfacetoken', { traversalDepth: 3 })).toEqual(['interface Shape', 'property width']);
    expect(await held(g, 'zzabsenttoken')).toEqual([]);
  });

  it('leaves a question a declaration matches, or one that names its kinds, as it was', async () => {
    const g = await index(FILES);
    expect(await held(g, 'Shape')).toContain('interface Shape');
    expect(await held(g, 'zzinterfacetoken', { nodeKinds: ['function'] })).toEqual([]);
  });

  it('reads the text index alone, never every name for a part of one', async () => {
    const g = await index(FILES);
    const names = (query: string, indexedTextOnly?: boolean) => g.searchNodes(query, { indexedTextOnly }).map((r) => r.node.name);
    expect(names('anceCent')).toContain('balanceCents');
    expect(names('anceCent', true)).toEqual([]);
    expect(names('balanceCentz', true)).toEqual([]);
    for (const query of ['balanceCents', 'zzclasstoken']) expect(names(query, true), query).toContain('balanceCents');
  });
});
