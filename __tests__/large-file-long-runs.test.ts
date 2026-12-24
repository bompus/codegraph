/**
 * A file that embeds an asset (a megabyte of hex or base64 in one string)
 * indexes in the time its size asks for.
 *
 * A pattern that reads a name starts one at every character of such a run and
 * reads to its end: one 30 KB string of hex cost a second, 300 KB of it the
 * 180 seconds a file is allowed, in every language, and the file was then left
 * out with none of its symbols. What reads text for names now gets such a run
 * blanked, at its length (withoutLongRuns).
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { tryKernelExtract } from '../src/extraction/kernel';
import { TreeSitterExtractor } from '../src/extraction/tree-sitter';
import { LONGEST_NAME_RUN, withoutLongRuns } from '../src/file-limits';

/** What a case may take on a loaded machine. Each took three minutes. */
const ALLOWED_MS = 30_000;

describe('a file that holds one long run of name characters', () => {
  let dir: string | undefined;
  let cg: CodeGraph | undefined;
  afterEach(() => {
    cg?.close();
    cg = undefined;
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  const hex = '0f3a'.repeat(200_000);
  const dots = 'ab1.'.repeat(200_000);
  it.each([
    // A resolver's and synthesizers' reading of a file.
    ['TypeScript, hex', 'src/big.ts', `function helper(x: string) { return x.length; }\nexport const BLOB = "${hex}";\nexport function use() { return helper(BLOB); }\n`],
    ['TypeScript, dotted', 'src/big.ts', `function helper(x: string) { return x.length; }\nexport const BLOB = "${dots}";\nexport function use() { return helper(BLOB); }\n`],
    // A framework's reading of a file for its routes.
    ['Go', 'src/big.go', `package big\n\nfunc helper(x string) int { return len(x) }\n\nconst BLOB = "${hex}"\n\nfunc use() int { return helper(BLOB) }\n`],
    // The C function-pointer pass's.
    ['C, dotted', 'src/big.c', `int helper(const char *x) { return 1; }\nconst char *BLOB = "${dots}";\nint use(void) { return helper(BLOB); }\n`],
    // The generic extractor's reading of a string for a document's path.
    ['VB.NET', 'src/Big.vb', `Module Big\n  Const BLOB As String = "${hex}"\n  Function helper(x As String) As Integer\n    Return x.Length\n  End Function\n  Function use() As Integer\n    Return helper(BLOB)\n  End Function\nEnd Module\n`],
  ])('%s', async (_what, file, text) => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-long-run-'));
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'go.mod'), 'module example.com/big\n\nrequire github.com/gin-gonic/gin v1.10.0\n');
    fs.writeFileSync(path.join(dir, file), text);
    const started = Date.now();
    cg = await CodeGraph.init(dir, { index: true });
    expect(Date.now() - started).toBeLessThan(ALLOWED_MS);
    const helper = cg.getNodesInFile(file).find((n) => n.name === 'helper')!;
    expect(cg.getCallers(helper.id).map((c) => c.node.name)).toEqual(['use']);
  }, 300_000);
});

describe('a document path in a string', () => {
  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['typescript']);
  });

  it('is read alike by both extractors, and not where the string is one long run', () => {
    const source = `export const GUIDE = "docs/guide.md";\nexport const BLOB = "docs/${'0f3a'.repeat(300)}.md";\n`;
    const paths = (result: { unresolvedReferences: Array<{ referenceName: string }> }): string[] =>
      result.unresolvedReferences.map((r) => r.referenceName).filter((name) => name.endsWith('.md')).map((name) => name.slice(0, 40));
    expect(paths(tryKernelExtract('src/a.ts', source, 'typescript')!)).toEqual(['docs/guide.md']);
    expect(paths(new TreeSitterExtractor('src/a.ts', source, 'typescript').extract())).toEqual(['docs/guide.md']);
  });
});

describe('the runs of name characters a pattern is not given', () => {
  const run = (length: number) => 'a1.b2'.repeat(Math.ceil(length / 5)).slice(0, length);

  it('leaves a text with no run longer than a name as it is, the same string', () => {
    const text = `const key = "${run(LONGEST_NAME_RUN)}";\nfunction use() { return key; }\n`;
    expect(withoutLongRuns(text)).toBe(text);
  });

  it('blanks a longer run at its length, and nothing around it', () => {
    const long = run(LONGEST_NAME_RUN + 1);
    const text = `const a = "${long}"; const b = "${run(40)}";\nconst c = "${long}";`;
    const read = withoutLongRuns(text);
    expect(read).toHaveLength(text.length);
    expect(read).toBe(text.split(long).join('\u0001'.repeat(long.length)));
    expect(read).toContain(`const b = "${run(40)}";\nconst c = "`);
  });

  it('takes a run to end at a blank, a quote, a bracket, or a character past ASCII', () => {
    const half = run(LONGEST_NAME_RUN / 2 + 1);
    for (const between of [' ', '"', '(', ',', '\n', 'é']) {
      const text = `${half}${between}${half}`;
      expect(withoutLongRuns(text), JSON.stringify(between)).toBe(text);
    }
    // What joins names into one run does not end it.
    for (const between of ['.', ':', '/', '+', '=', '-', '_', '$']) {
      expect(withoutLongRuns(`${half}${between}${half}`), between).toBe('\u0001'.repeat(half.length * 2 + 1));
    }
  });

  it('blanks a run that reaches the end of the text', () => {
    const long = run(LONGEST_NAME_RUN * 3);
    expect(withoutLongRuns(`x = ${long}`)).toBe(`x = ${'\u0001'.repeat(long.length)}`);
  });
});
