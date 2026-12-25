/**
 * Where a googletest typed suite finds its fixture and its types: through more
 * than one alias, past long comments, only in files it includes, and in a sync
 * that adds nothing but the macro.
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

function write(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
}

async function indexed(files: Record<string, string>): Promise<{ cg: CodeGraph; root: string }> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-cpp-typed-lists-'));
  roots.push(root);
  write(root, files);
  const cg = await CodeGraph.init(root, { index: true });
  open.push(cg);
  return { cg, root };
}

/** What functions reach through a template's parameter, as `caller: target`. */
const reached = (cg: CodeGraph): string[] =>
  (['function', 'method'] as const).flatMap((kind) => cg.getNodesByKind(kind)).flatMap((n) =>
    cg.getOutgoingEdges(n.id).filter((e) => e.metadata?.synthesizedBy === 'cpp-template-argument').map((e) => `${n.name}: ${cg.getNode(e.target)!.qualifiedName}`)).sort();

const lines = (...l: string[]): string => [...l, ''].join('\n');
// (A second class with the member, so that no guess by its name alone finds it.)
const A = 'class A { public: static void Go() {} }; class Spare { public: static void Go() {} };';
const FIXTURE = 'template <typename T> class Suite : public ::testing::Test {};';
const TEST = 'TYPED_TEST(Suite, Works) { TypeParam::Go(); }';

describe('the types of a typed suite', () => {
  it.each([
    ['two using aliases', 'using Base = ::testing::Types<A>;', 'using Listed = Base;'],
    ['two typedefs', 'typedef ::testing::Types<A> Base;', 'typedef Base Listed;'],
    ['a typedef of a using alias', 'using Base = ::testing::Types<A>;', 'typedef Base Listed;'],
    ['a using alias of a typedef', 'typedef ::testing::Types<A> Base;', 'using Listed = Base;'],
  ])('are read through %s', async (_what, first, second) => {
    const { cg } = await indexed({ 'all.cc': lines('#include <gtest/gtest.h>', A, FIXTURE, first, second, 'TYPED_TEST_SUITE(Suite, Listed);', TEST) });
    expect(reached(cg)).toEqual(['TYPED_TEST: A::Go']);
  });

  it.each([
    ['a named argument', ['TYPED_TEST(/*fixture=*/Suite, Works) { TypeParam::Go(); }']],
    ['a comment on each line', ['TYPED_TEST(  // the fixture, (first)', '    Suite,  // its name', '    Works) { TypeParam::Go(); }']],
    ['another test on its line', ['TYPED_TEST(Other, First) { } TYPED_TEST(Suite, Works) { TypeParam::Go(); }']],
  ])('reach a test with %s', async (_what, test) => {
    const other = 'template <typename T> class Other : public ::testing::Test {};';
    const { cg } = await indexed({ 'all.cc': lines('#include <gtest/gtest.h>', A, FIXTURE, other, 'TYPED_TEST_SUITE(Suite, ::testing::Types<A>);', ...test) });
    expect(reached(cg)).toEqual(['TYPED_TEST: A::Go']);
  });

  it('are read past a long comment in the list', async () => {
    const { cg } = await indexed({ 'all.cc': lines('#include <gtest/gtest.h>', A, FIXTURE, `using Listed = ::testing::Types<  // ${'left out for now '.repeat(40)}`, '  A>;', 'TYPED_TEST_SUITE(Suite, Listed);', TEST) });
    expect(reached(cg)).toEqual(['TYPED_TEST: A::Go']);
  });

  it('are not those of a namesake in a header the test does not include', async () => {
    const { cg } = await indexed({
      'tests/a_test.h': lines(A, 'using TestTypes = ::testing::Types<A>;'),
      'tests/b_test.cc': lines('#include <gtest/gtest.h>', '#include "generated.h"', FIXTURE, 'TYPED_TEST_SUITE(Suite, TestTypes);', TEST),
    });
    expect(reached(cg)).toEqual([]);
  });

  it('are not those of a namesake fixture in a header the test does not include', async () => {
    const { cg } = await indexed({
      'tests/a_test.h': lines(A, FIXTURE, 'TYPED_TEST_SUITE(Suite, ::testing::Types<A>);'),
      'tests/b_test.cc': lines('#include <gtest/gtest.h>', '#include "generated.h"', TEST),
    });
    expect(reached(cg)).toEqual([]);
  });

  it.each([
    ['INSTANTIATE_TYPED_TEST_SUITE_P(My, Suite, Listed);'],
    ['INSTANTIATE_TYPED_TEST_CASE_P(My, Suite, Listed);'],
    ['TYPED_TEST_SUITE(Suite, Listed);'],
    ['TYPED_TEST_CASE(Suite, Listed);'],
  ])('are linked by a sync that adds only %s', async (macro) => {
    const { cg, root } = await indexed({
      'suite.h': lines('#include <gtest/gtest.h>', A, FIXTURE, 'using Listed = ::testing::Types<A>;', 'TYPED_TEST_P(Suite, Works) { TypeParam::Go(); }'),
      'bare.hpp': 'int nothing;\n',
      'unit.cc': lines('#include "suite.h"', '#include "bare.hpp"'),
    });
    expect(reached(cg)).toEqual([]);
    write(root, { 'bare.hpp': lines(macro) });
    await cg.sync();
    expect(reached(cg)).toEqual(['TYPED_TEST_P: A::Go']);
    expect(hasSynthesisPattern('bare.hpp', macro)).toBe(true);
  });
});
