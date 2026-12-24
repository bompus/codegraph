/**
 * A Ruby heredoc word of 256 characters or more (docs/grammars/tree-sitter-ruby.patch).
 *
 * tree-sitter-ruby 0.23.1's scanner saves an open heredoc's word with its
 * length in one byte. A longer word (`out <<"…"`, an append written without a
 * space, or a half-typed `<<'SQL` whose next quote is far away) came back too
 * short, and the scanner's assertion ended the process. So each text is
 * extracted in a child process, a clean file after it.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'child_process';
import * as path from 'path';

const DIST = path.resolve(__dirname, '../dist');
const append = (...words: string[]) => `class Buffer\n  def write(out)\n    out ${words.map((w) => `<<"${w}"`).join(' ')}\n    flush(out)\n  end\nend\n`;
const halfTyped = (distance: number) => `class Report\n  SQL = <<'${'SQL\n  def m(a) a + 1 end\n'.repeat(distance).slice(0, distance)}'\n  def run; end\nend\n`;

const TEXTS: Record<string, string> = {
  // From 1,015 characters a word no longer fits the scanner's state.
  ...Object.fromEntries([255, 256, 300, 1_010, 1_014, 1_015, 1_019, 1_020, 5_000, 100_000].map((n) => [`a word of ${n}`, append('x'.repeat(n))])),
  ...Object.fromEntries([100, 300, 1_200].map((n) => [`a half-typed opener, its quote ${n} on`, halfTyped(n)])),
  'two long openers on a line': append('a'.repeat(300), 'b'.repeat(400)),
  'an opener inside a heredoc body': `def f(out)\n  t = <<~EOS\n    #{out <<"${'x'.repeat(300)}"}\n  EOS\nend\n`,
  'a letter outside ASCII': append(`é${'x'.repeat(299)}`),
};

const SCRIPT = `
const path = require('path');
const { initGrammars, loadGrammarsForLanguages } = require(path.join(process.argv[1], 'extraction/grammars.js'));
const { extractFromSource } = require(path.join(process.argv[1], 'extraction/index.js'));
(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['ruby']);
  const names = (text) => extractFromSource('a.rb', text, 'ruby').nodes.map((n) => n.kind + ':' + n.name);
  const text = require('fs').readFileSync(0, 'utf8');
  console.log(JSON.stringify([names(text), names('class After\\n  def ping; end\\nend\\n')]));
})();
`;

describe('a Ruby heredoc with a long word', () => {
  it.each(Object.keys(TEXTS))('%s', (name) => {
    for (const text of [TEXTS[name]!, TEXTS[name]!.replace(/\n/g, '\r\n')]) {
      const child = spawnSync(process.execPath, ['-e', SCRIPT, DIST], { input: text, encoding: 'utf8', timeout: 60_000, env: { ...process.env, CODEGRAPH_TELEMETRY: '0' } });
      expect({ status: child.status, signal: child.signal }, child.stderr.slice(0, 300)).toEqual({ status: 0, signal: null });
      const [own, after] = JSON.parse(child.stdout) as string[][];
      expect(own![0]).toBe('file:a.rb');
      expect(after).toEqual(['file:a.rb', 'class:After', 'method:ping']);
    }
  }, 120_000);
});
