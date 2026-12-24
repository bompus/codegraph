/**
 * A documented data member of a named object literal is a `field` node, found
 * by its name and by its comment (upstream #3408). It is for search alone.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodeGraph } from '../src';
import { buildDeadCodeReport } from '../src/graph/dead-code';

describe('documented data members of a named literal', () => {
  let dir = '';
  let cg: CodeGraph | undefined;
  const close = () => { cg?.close(); cg = undefined; if (dir) fs.rmSync(dir, { recursive: true, force: true }); };
  afterEach(close);

  async function index(files: Record<string, string>): Promise<CodeGraph> {
    close();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-data-members-'));
    for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), text);
    return cg = await CodeGraph.init(dir, { index: true });
  }
  const members = (g: CodeGraph, file: string) => g.getNodesInFile(file).filter((n) => n.kind === 'field').sort((a, b) => a.startLine - b.startLine || a.startColumn - b.startColumn);
  const names = (g: CodeGraph, file: string) => members(g, file).map((n) => n.qualifiedName);
  const node = (g: CodeGraph, qualified: string) => g.getNodesByQualifiedName(qualified)[0]!;

  it('are found by name and by comment, past the owner\'s signature; the others get no node', async () => {
    const padding = Array.from({ length: 40 }, (_, i) => `  padding${i}: ${i},`).join('\n');
    const g = await index({ 'a.ts': `export const LONG_CFG = {\n${padding}\n  /** zzdeeptoken 深在对象字面量里 */\n  omegaField: 7,\n} as const;\n` });
    expect(names(g, 'a.ts')).toEqual(['LONG_CFG::omegaField']);
    const omega = node(g, 'LONG_CFG::omegaField');
    expect(omega).toMatchObject({ startLine: 43, signature: '= 7', docstring: 'zzdeeptoken 深在对象字面量里' });
    for (const query of ['zzdeeptoken', 'omegaField', '深在对象字面量里']) {
      expect(g.searchNodes(query).map((r) => r.node.id), query).toContain(omega.id);
      expect([...(await g.findRelevantContext(query)).nodes.values()].map((n) => n.name).sort(), query).toEqual(['LONG_CFG', 'omegaField']);
    }
  });

  it('keep their whole path: what holds one has a node only when something under it has', async () => {
    const g = await index({ 'settings.ts': `export const SETTINGS = {
  featureFlags: {
    /** Show the new billing page. */
    billing: false,
    limits: { burst: {
      /** How many at once. */
      size: 5,
      other: 1,
    } },
    /** Second of its level. */
    search: true,
  },
  plainGroup: { nothing: { documented: 1 } },
  /** Holds a literal. */
  retry: {
    /** Attempts before giving up. */
    attempts: 3,
  },
};
` });
    expect(names(g, 'settings.ts')).toEqual(['featureFlags', 'featureFlags::billing', 'featureFlags::limits', 'featureFlags::limits::burst',
      'featureFlags::limits::burst::size', 'featureFlags::search', 'retry', 'retry::attempts'].map((n) => `SETTINGS::${n}`));
    expect(node(g, 'SETTINGS::retry').docstring).toBe('Holds a literal.');
    expect(node(g, 'SETTINGS::featureFlags').signature ?? null).toBeNull();
    expect(g.getIncomingEdges(node(g, 'SETTINGS::featureFlags::search').id).map((e) => `${e.kind} ${g.getNode(e.source)!.qualifiedName}`)).toEqual(['contains SETTINGS::featureFlags']);
  });

  it('are read through `as const`, `satisfies` and parentheses, in every language of the family', async () => {
    const literal = (name: string) => `const ${name} = {\n  /** doc */\n  one: 1,\n}`;
    const g = await index({
      'a.ts': `type T = object;\nexport ${literal('A')} as const;\nexport ${literal('B')} satisfies T;\nexport const C = ({\n  // line\n  three: 3,\n});\n`,
      'b.js': `${literal('D')};\nmodule.exports = D;\n`,
      'c.vue': `<script setup lang="ts">\n${literal('E')};\n</script>\n<template><p>{{ E.one }}</p></template>\n`,
      'e.ets': `export ${literal('G')};\n`,
      'd.svelte': `<script>\n  ${literal('F')};\n</script>\n<p>{F.one}</p>\n`,
    });
    expect(names(g, 'a.ts')).toEqual(['A::one', 'B::one', 'C::three']);
    for (const file of ['b.js', 'c.vue', 'd.svelte', 'e.ets']) expect(members(g, file).map((n) => [n.name, n.docstring]), file).toEqual([['one', 'doc']]);
  });

  it('are keys that read as names: no function, computed key, array row or local, and no other comment', async () => {
    const doc = (line: string) => `  /** zzdoc */\n  ${line}\n`;
    const g = await index({
      'keys.ts': `const other = { z: 1 };\nexport const TABLE = {\n${["'snake_key': 1,", "'en-US': 2,", '42: 4,', '[other.z]: 5,', '...other,', 'other,', 'handler() { return 1; },', 'arrow: () => 2,', '$dollar: 6,'].map(doc).join('')}
  rows: [\n    /** zzrow */\n    { inRow: 1 },\n  ],
  retries: 3, // trailing, not the next one's
  timeoutMs: 9,
  home: 'https://example.test', cdn: '//cdn.example.test',
};
export function local() {\n  const INNER = {\n    /** zzlocal */\n    innerField: 1,\n  };\n  return INNER;\n}
`,
      'v.min.js': `var CFG={/** zz */k0:0,${Array.from({ length: 400 }, (_, i) => `k${i + 1}:${i}`).join(',')}};${'function a(){return CFG}'.repeat(40)}`,
    });
    expect(names(g, 'keys.ts')).toEqual(['TABLE::snake_key', 'TABLE::$dollar']);
    expect(node(g, 'TABLE::handler').kind).toBe('function');
    expect(members(g, 'v.min.js')).toEqual([]);
  });

  it('show sixty characters of a value, never half a surrogate pair', async () => {
    const g = await index({ 'v.ts': `export const V = {\n  /** d */\n  long: '${'x'.repeat(80)}',\n  /** d */\n  pair: '${'y'.repeat(58)}😀 more',\n};\n` });
    expect(members(g, 'v.ts').map((n) => n.signature)).toEqual([`= '${'x'.repeat(59)}...`, `= '${'y'.repeat(58)}...`]);
  });

  it('are never what a reference means: every other link is what it was', async () => {
    const files = (documented: boolean) => {
      const literal = (name: string) => `export const ${name} = {\n${['ParseError', 'URL', 'fmt', 'helper', 'Widget', 'Shape'].map((key) => `${documented ? '  /** Documented. */\n' : ''}  ${key}: compute(),`).join('\n')}\n};\n`;
      return {
        'errors.ts': 'export class ParseError extends Error {}\nexport function fmt(x: string) { return x; }\nexport function compute() { return 1; }\n',
        'codes.ts': `import { compute } from './errors';\n${literal('ErrorCodes')}`,
        // A bare name that is another script's function, beside a member of the same name.
        'bare.js': `const BARE = {\n${documented ? '  /** Documented. */\n' : ''}  fmtBare: 1,\n};\nfunction run() { return fmtBare(BARE); }\n`,
        'lib.js': 'function fmtBare() { return 1; }\n',
        'codes.vue': `<script>\nimport { compute } from './errors';\n${literal('VueCodes')}</script>\n`,
        'use.ts': `import { ParseError, fmt } from './errors';
import { Widget } from 'some-package';
import type { Shape } from 'other-package';
export function helper() { return 1; }
export function fail() { fmt('x'); helper(); return new ParseError('bad'); }
export function link() { return new URL('https://example.test'); }
export function make(shape: Shape) { return new Widget(shape); }
`,
      };
    };
    const links = (g: CodeGraph) => Object.keys(files(true)).flatMap((file) => g.getNodesInFile(file)).flatMap((n) => g.getOutgoingEdges(n.id))
      .filter((e) => e.kind !== 'contains')
      .map((e) => `${g.getNode(e.source)!.qualifiedName} -${e.kind}-> ${g.getNode(e.target)!.kind} ${g.getNode(e.target)!.qualifiedName} ${JSON.stringify(e.metadata ?? null)}`).sort();
    const without = links(await index(files(false)));
    const g = await index(files(true));
    expect(['codes.ts', 'codes.vue', 'bare.js'].map((file) => members(g, file).length)).toEqual([6, 6, 1]);
    expect(without.some((l) => l.startsWith('run -calls-> function fmtBare'))).toBe(true);
    expect(links(g)).toEqual(without);
    expect(without.some((l) => l.includes('-instantiates-> class ParseError'))).toBe(true);
    const report = buildDeadCodeReport(g, { kinds: ['field'] }); // Nor is one dead code for having no link.
    expect([report.entries, report.excluded.declarations]).toEqual([[], 12]);
  });

  it('are no changed definition to a sync', async () => {
    const settings = (documented: boolean) => `export const SETTINGS = {\n${documented ? '  /** The record. */\n' : ''}  id: 1,\n};\n`;
    const g = await index({ 'settings.ts': settings(false), 'model.ts': 'export function id() { return 1; }\nexport function use() { return id(); }\n' });
    const callers = () => g.getCallers(g.getNodesInFile('model.ts').find((n) => n.name === 'id')!.id).map((c) => c.node.name);
    for (const documented of [true, false]) {
      fs.writeFileSync(path.join(dir, 'settings.ts'), settings(documented));
      expect((await g.sync()).definitionDelta).toBeUndefined();
      expect(names(g, 'settings.ts')).toEqual(documented ? ['SETTINGS::id'] : []);
      expect(callers()).toEqual(['use']);
    }
  });
});
