/**
 * Where a C++ template is written as something, in the shapes the first tests
 * (cpp-template-instantiations.test.ts) leave out: a specialization behind an
 * export macro, a CUDA file, and two copies of one alias template.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { hasSynthesisPattern } from '../src/resolution/callback-synthesizer';

const roots: string[] = [];
const open: CodeGraph[] = [];
afterEach(() => {
  for (const cg of open.splice(0)) cg.close();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

/** What each `Run` reaches through its template's parameter, as `file: target`. */
async function reached(files: Record<string, string>): Promise<string[]> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-cpp-sites-'));
  roots.push(root);
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  const cg = await CodeGraph.init(root, { index: true });
  open.push(cg);
  return cg.getNodesByKind('method').filter((n) => n.name === 'Run').flatMap((n) =>
    cg.getOutgoingEdges(n.id).filter((e) => e.metadata?.synthesizedBy === 'cpp-template-argument').map((e) => `${n.filePath}: ${cg.getNode(e.target)!.qualifiedName}`)).sort();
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
