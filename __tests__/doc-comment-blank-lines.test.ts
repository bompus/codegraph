/**
 * A comment's markers are stripped in time linear in its length. The strip of
 * a leading ` * ` was tried at every line, and each try read all the blank
 * lines below it: a comment of 100,000 took ten seconds or more.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';

describe('doc comments with blank lines', () => {
  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['typescript', 'objc']);
  });

  // TypeScript is read by the kernel, Objective-C by the TypeScript walker.
  it.each([
    ['a.ts', 'export function f() {}\n'],
    ['a.m', 'int f(void) { return 1; }\n'],
  ])('%s', (file, declaration) => {
    const docOf = (comment: string) =>
      extractFromSource(file, comment + declaration).nodes.find((n) => n.name === 'f')?.docstring;
    expect(docOf('/**\n\n\n * a\n\n\n * b\n */\n')).toBe('a\nb');
    expect(docOf('/**\r\n * a\r\n\r\nb\r\n */\r\n')).toBe('a\r\n\r\nb');
    const started = performance.now();
    expect(docOf(`/*${'\r\n'.repeat(100_000)}a */\n`)).toBe('a');
    expect(performance.now() - started).toBeLessThan(5_000);
  }, 120_000);
});
