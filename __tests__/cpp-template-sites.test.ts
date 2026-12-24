/**
 * Where a C++ template is written as something, in the shapes the first tests
 * (cpp-template-instantiations.test.ts) leave out: a specialization behind an
 * export macro, a CUDA file, two copies of one alias template, and a name with
 * a leading `::`.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { hasSynthesisPattern } from '../src/resolution/callback-synthesizer';
import type { Node } from '../src/types';

const roots: string[] = [];
const open: CodeGraph[] = [];
afterEach(() => {
  for (const cg of open.splice(0)) cg.close();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const lines = (...l: string[]): string => [...l, ''].join('\n');

/** What each `Run` reaches through its template's parameter, as `file: target`. */
const reached = (files: Record<string, string>): Promise<string[]> => links(files, (n) => n.filePath);
/** The same, as `Run's own name: target`. */
const reachedBy = (files: Record<string, string>): Promise<string[]> => links(files, (n) => n.qualifiedName);

async function links(files: Record<string, string>, by: (n: Node) => string): Promise<string[]> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-cpp-sites-'));
  roots.push(root);
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  const cg = await CodeGraph.init(root, { index: true });
  open.push(cg);
  return cg.getNodesByKind('method').filter((n) => n.name === 'Run').flatMap((n) =>
    cg.getOutgoingEdges(n.id).filter((e) => e.metadata?.synthesizedBy === 'cpp-template-argument').map((e) => `${by(n)}: ${cg.getNode(e.target)!.qualifiedName}`)).sort();
}

const TYPES = 'struct One { static void Make() {} };\nstruct Two { static void Make() {} };\n';
const BOX = 'template <typename T> struct Box { void Run() { T::Make(); } };\n';

describe('a specialization', () => {
  it.each([
    ['template <> struct Box<int> {};'],
    ['template <> API struct Box<int> {};'],
    ['template <> struct LIB_API(1) Box<int> {};'],
    ['template <> struct __declspec(dllexport) Box<int> {};'],
    ['template <> struct __attribute__((visibility("default"))) Box<int> {};'],
    ['template <> struct [[nodiscard]] alignas(8) Box<int> {};'],
    ['template <typename U> API struct Box<U*> { void Go() {} };'],
  ])('%s leaves the template alone', async (specialization) => {
    expect(await reached({ 'all.cc': `${TYPES}${BOX}${specialization}\nBox<One> b;\n` })).toEqual([]);
  });

  it('is not what an explicit instantiation behind a macro is', async () => {
    expect(await reached({ 'all.cc': `${TYPES}${BOX}template struct API Box<One>;\n` })).toEqual(['all.cc: One::Make']);
  });
});

describe('a CUDA or Metal file', () => {
  it.each(['use.cu', 'use.cuh', 'use.metal'])('%s writes a template as something', async (file) => {
    expect(await reached({ 'box.h': `${TYPES}${BOX}`, [file]: '#include "box.h"\nBox<One> b;\n' })).toEqual(['box.h: One::Make']);
    expect(hasSynthesisPattern(file, 'Box<One> b;')).toBe(true);
  });
});

describe('two copies of an alias template', () => {
  it('each reach what their own tree writes', async () => {
    const copy = `namespace lib {\n${BOX}template <typename T> using Vec = Box<T>;\n}\n`;
    expect(await reached({
      'a/vec.h': copy, 'a/use.cc': '#include "vec.h"\nstruct One { static void Make() {} };\nlib::Vec<One> x;\n',
      'b/vec.h': copy, 'b/use.cc': '#include "vec.h"\nstruct Two { static void Make() {} };\nlib::Vec<Two> y;\n',
    })).toEqual(['a/vec.h: One::Make', 'b/vec.h: Two::Make']);
  });
});

describe('a name written from the global scope', () => {
  const both = lines(TYPES.trimEnd(), 'template <typename T>', 'struct Box { void Run() { T::Make(); } };', 'namespace ns {', 'template <typename T>', 'struct Box { void Run() { T::Make(); } };');

  it.each([
    ['::Box<One> b;', ['Box']],
    ['auto *b = new ::Box<One>();', ['Box']],
    ['const ::Box<One> b;', ['Box']],
    ['Box<One> b;', ['ns::Box']],
    ['ns::Box<One> b;', ['ns::Box']],
    ['ns ::Box<One> b;', ['ns::Box']],
    ['::ns::Box<One> b;', ['ns::Box']],
  ])('%s inside ns is written as %j', async (use, owners) => {
    expect(await reachedBy({ 'all.cc': `${both}${use}\n}\n` })).toEqual(owners.map((o) => `${o}::Run: One::Make`));
  });

  it('is no class of the function it is written in', async () => {
    const use = (item: string): string => lines('struct Item { static void Make() {} };', 'template <typename T>', 'struct Box { void Run() { T::Make(); } };', 'void Use() {', '  struct Item { static void Make() {} };', `  Box<${item}> b;`, '}');
    expect(await reachedBy({ 'all.cc': use('::Item') })).toEqual(['Box::Run: Item::Make']);
    expect(await reachedBy({ 'all.cc': use('Item') })).toEqual(['Box::Run: Use::Item::Make']);
  });
});
