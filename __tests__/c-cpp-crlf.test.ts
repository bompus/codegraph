/**
 * A C or C++ file reads the same with Windows (CRLF) line endings as with Unix
 * ones. The texts become CRLF in memory, because a checkout can normalize a file.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { extractFromSource } from '../src/extraction';
import { detectLanguage, initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';

const FIXTURES = path.join(__dirname, 'fixtures');
const C_FAMILY = /\.(?:c|cc|cpp|cxx|h|hh|hpp|hxx|cu|cuh|metal|m|mm)$/;
const toLf = (source: string): string => source.replace(/\r\n/g, '\n');
const toCrlf = (source: string): string => toLf(source).replace(/\n/g, '\r\n');

/** One line per symbol, edge and reference; an id is written as its symbol. */
function read(file: string, source: string): string[] {
  const result = extractFromSource(file, source, detectLanguage(file, source));
  // An Objective-C import's node takes in the blank line below it with LF only.
  const symbols = new Map(result.nodes.map((n) => [
    n.id, `${n.kind} ${n.qualifiedName} ${n.startLine}${n.kind === 'import' && n.language === 'objc' ? '' : `-${n.endLine}`}`,
  ]));
  const at = (id: string): string => symbols.get(id) ?? id;
  return [
    ...symbols.values(),
    ...result.edges.map((e) => `${e.kind}: ${at(e.source)} -> ${at(e.target)} at ${e.line}`),
    ...result.unresolvedReferences.map((r) => `${r.referenceKind}: ${at(r.fromNodeId)} -> ${r.referenceName} at ${r.line}:${r.column}`),
  ].map(toLf).sort();
}

function differences(file: string, source: string): string[] {
  const lf = read(file, toLf(source));
  expect(lf.length, `${file} was not parsed`).toBeGreaterThan(1);
  const crlf = read(file, toCrlf(source));
  return [
    ...lf.filter((l) => !crlf.includes(l)).map((l) => `${file}: only with LF: ${l}`),
    ...crlf.filter((l) => !lf.includes(l)).map((l) => `${file}: only with CRLF: ${l}`),
    ...(lf.length === crlf.length ? [] : [`${file}: ${lf.length} rows with LF, ${crlf.length} with CRLF`]),
  ];
}

const CASES: Array<[string, string, string[], string]> = [
  ['the #else branch below a line that ends in a comment', 'src/size.cpp', ['small_size', 'Wide', 'wide_size', 'after'], `
int limit = 1; // the default
#ifdef SMALL
int small_size() { return 1; }
#else
class Wide {
 public:
  int size() const { return 2; }
};
int wide_size() { return Wide().size(); }
#endif
int after() { return limit; }
`],
  ['code below a line comment that holds the opening of a block comment', 'src/guard.cpp', ['Guard', 'ok', 'after'], `
int limit = 1; // read from conf/*.ini
class Guard {
 public:
  Guard() noexcept
#ifdef NO_THREADS
      : ok_(false)
#else
      : ok_(true)
#endif
  {
  }
  bool ok() const { return ok_; }
  bool ok_;
};
int after() { return limit; }
`],
  ['a function whose return type is a macro, below a line that ends in a comment', 'src/next.c', ['next', 'after'], `
#define API(type) type
static int step; // of one
API(int) next(void)
{
    return step;
}
int after(void) { return next(); }
`],
];

describe('C and C++ with CRLF line endings', () => {
  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['c', 'cpp', 'objc']);
  });

  it.each(CASES)('keeps %s', (_label, file, expected, source) => {
    const names = extractFromSource(file, toCrlf(source), detectLanguage(file, source)).nodes.map((n) => n.name);
    expect(names).toEqual(expect.arrayContaining(expected));
    expect(differences(file, source)).toEqual([]);
  });

  it('every C, C++ and Objective-C fixture reads the same with either line ending, also with a comment on each line', () => {
    const files = fs.readdirSync(FIXTURES, { recursive: true, encoding: 'utf8' }).filter((f) => C_FAMILY.test(f)).sort();
    expect(files.length).toBeGreaterThan(5);
    const found = files.flatMap((file) => {
      const source = fs.readFileSync(path.join(FIXTURES, file), 'utf8');
      // A line that ends in \ stays as it is.
      const commented = toLf(source).replace(/^.*[^\\\n]$/gm, '$& // see conf/*.ini, x');
      return [...differences(file, source), ...differences(`commented/${file}`, commented)];
    });
    expect(found).toEqual([]);
  });
});
