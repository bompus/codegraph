/**
 * Which `<script>` in a Svelte file is a script (#3489): one written as an
 * element, not text in a template expression, an HTML comment or a quoted
 * attribute value.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadAllGrammars } from '../src/extraction/grammars';
import type { ExtractionResult } from '../src/types';

beforeAll(async () => {
  await initGrammars();
  await loadAllGrammars();
});

const T = '`';
const lines = (...l: string[]) => l.join('\n') + '\n';

/** The symbols a file yields, as "name@line", sorted. */
const symbols = (r: ExtractionResult) =>
  r.nodes.filter((n) => n.kind !== 'file' && n.kind !== 'component').map((n) => `${n.name}@${n.startLine}`).sort();
/** The calls a file makes, as "name@line", in order. */
const calls = (r: ExtractionResult) =>
  r.unresolvedReferences.filter((u) => u.referenceKind === 'calls').map((u) => `${u.referenceName}@${u.line}`);

// The file of the report.
const LITERAL = lines(
  '<script lang="ts">',
  '\tconst x = 1;',
  '\tfunction hello() { return x; }',
  '</script>',
  '',
  `{@html ${T}<script type="application/ld+json">\${JSON.stringify({ a: 1 })}</script>${T}}`,
  '',
  '<p>{hello()}</p>',
);

describe('a <script> written inside a Svelte template expression', () => {
  it('is not a script block: the file has no parse error (the report)', () => {
    const r = extractFromSource('src/routes/+page.svelte', LITERAL);
    expect(r.errors).toEqual([]);
    expect(symbols(r)).toEqual(['hello@3', 'x@2']);
    // What the expression interpolates is the component's own code, and the
    // line is read like any other line of markup.
    expect(calls(r)).toEqual(['JSON.stringify@6', 'hello@8']);
  });

  it("does not run on to the component's own script when its closing tag is escaped", () => {
    const r = extractFromSource('src/routes/+page.svelte', lines(
      `{@html ${T}<script type="application/ld+json">\${JSON.stringify(schema)}<\\/script>${T}}`,
      '<p>{fmt(date)}</p>',
      '<Header />',
      '<script lang="ts">',
      '\tconst ready = true;',
      '\tfunction later() { return ready; }',
      '</script>',
    ));
    expect(r.errors).toEqual([]);
    expect(symbols(r)).toEqual(['later@6', 'ready@5']);
    // The markup between the two is still read.
    expect(calls(r)).toEqual(expect.arrayContaining(['JSON.stringify@1', 'fmt@2']));
    expect(r.unresolvedReferences.some((u) => u.referenceName === 'Header' && u.line === 3)).toBe(true);
  });
});
