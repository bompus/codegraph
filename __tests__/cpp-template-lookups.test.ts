/** What a C++ name written at a place names, as the template pass asks the kernel. */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import type { ResolutionContext } from '../src/resolution/types';

const FILES: Record<string, string> = {
  'txn.h': `#define DB_OPEN namespace db {
#define DB_CLOSE }
namespace a {
class Base { public: void Commit() {} struct Part {}; };
class Txn : public Base { public: void Put(int k) {} void Put(int k, int v) {} };
using Alias = Txn;
namespace inner { class Txn { public: void Put(int k) {} }; }
}
class Txn {};
namespace al = a::inner;
`,
  'use.cc': `#include "txn.h"
DB_OPEN
void Run() { }
DB_CLOSE
`,
  'more.cc': `#include "txn.h"
using namespace a;
namespace real = a::inner;
class T {};
class Listener {};
class DBTest { public: class Listener {}; };
TEST_F(DBTest, Works) { }
template <class T> class Box { void Go() {} };
template <class U> struct Near { U u; };
Near<Listener> near_one;
void After() { }
template <
  typename A,
  typename B,
  typename C,
  typename T>
class WideBox { void Go() {} };
template <class T> void Make() { struct Held { T t; }; }
TEST_F(DBTest, Local) {
  class Listener {};
}
`,
  'local.cc': `#include "txn.h"
void Shadow() {
  struct Txn {};
}
`,
};

describe('C++ lookups for the template pass', () => {
  let root = '';
  let cg: CodeGraph | undefined;
  let lookups: NonNullable<ResolutionContext['cppTemplates']>;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cpp-lookups-'));
    for (const [rel, content] of Object.entries(FILES)) fs.writeFileSync(path.join(root, rel), content);
    cg = await CodeGraph.init(root, { index: true });
    lookups = (cg as unknown as { resolver: { getResolutionContext(): ResolutionContext } }).resolver.getResolutionContext().cppTemplates!;
  }, 60_000);

  afterAll(() => {
    cg?.close();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  const written = (name: string, scope: string, declared = false) => {
    const hit = lookups.classWritten(name, { filePath: 'use.cc', line: 3, column: 0, scope, fromNodeId: '' }, declared);
    return hit && `${hit.node.kind} ${hit.node.qualifiedName}${hit.exact ? '' : ' (by name)'}`;
  };

  it.each([
    ['Txn', 'a::inner', 'class a::inner::Txn'],
    ['Txn', 'a', 'class a::Txn'],
    ['Txn', '', 'class Txn'],
    ['::Txn', 'a', 'class Txn'],
    ['const a::Txn&', '', 'class a::Txn'],
    ['Txn::Part', 'a', 'struct a::Base::Part'],
    ['a::Alias', '', 'class a::Txn'],
    ['Part', '', 'struct a::Base::Part (by name)'],
    ['al::Txn', '', 'class a::inner::Txn'],
    ['std::string', 'a', null],
    ['int', 'a', null],
    ['const ::Txn&', 'a', 'class Txn'],
    ['typename a::Txn* const', '', 'class a::Txn'],
  ])('%s written in "%s"', (name, scope, expected) => {
    expect(written(name, scope)).toBe(expected);
  });

  it('gives an alias itself when that is what is asked for', () => {
    expect(written('Alias', 'a', true)).toBe('type_alias a::Alias');
  });

  /** What `name` names in more.cc, inside the declaration called `around`, or after them all. */
  const inside = (name: string, around: string, declared = false) => {
    const node = cg!.getNodesInFile('more.cc').find((n) => n.name === around)!;
    const hit = lookups.classWritten(name, { filePath: 'more.cc', line: node.startLine, column: 0, scope: '', fromNodeId: node.id }, declared);
    return hit && `${hit.node.kind} ${hit.node.qualifiedName}`;
  };

  it('reads through a using directive and a namespace alias, whatever is written before the name', () => {
    expect(inside('Alias', 'After')).toBe('class a::Txn');
    expect(inside('Alias', 'After', true)).toBe('type_alias a::Alias');
    expect(inside('const real::Txn&', 'After')).toBe('class a::inner::Txn');
  });

  it("names a typed test's fixture member before a namesake, and nothing for a template's parameter", () => {
    expect(inside('Listener', 'TEST_F')).toBe('class DBTest::Listener');
    expect(inside('Listener', 'After')).toBe('class Listener');
    expect(inside('T', 'Box')).toBeNull();
    expect(inside('T', 'After')).toBe('class T');
    // (The declaration before it is a template, whose head ends where its own `>` stands.)
    expect(inside('Near', 'near_one')).toBe('struct Near');
    expect(inside('U', 'Near')).toBeNull();
  });

  it('reads a template head of any length, and that of the function around a local class', () => {
    expect(inside('T', 'WideBox')).toBeNull();
    expect(inside('T', 'Held')).toBeNull();
  });

  it('names what a function declares before what a namespace or a fixture does', () => {
    const at = (name: string, filePath: string, from: { id: string; startLine: number }, scope: string) =>
      lookups.classWritten(name, { filePath, line: from.startLine + 1, column: 0, scope, fromNodeId: from.id }, false)?.node.startLine;
    const shadow = cg!.getNodesInFile('local.cc').find((n) => n.name === 'Shadow')!;
    expect(at('Txn', 'local.cc', shadow, 'a')).toBe(3);
    const test = cg!.getNodesInFile('more.cc').filter((n) => n.name === 'TEST_F')[1]!;
    expect(at('Listener', 'more.cc', test, '')).toBe(test.startLine + 1);
  });

  it('gives the method a call reaches, by its arguments, or an inherited one', () => {
    const cls = cg!.getNodesByKind('class').find((n) => n.qualifiedName === 'a::Txn')!;
    const run = cg!.getNodesByKind('function').find((n) => n.name === 'Run')!;
    const ref = { fromNodeId: run.id, referenceName: 'T::Commit', referenceKind: 'calls' as const, line: 3, column: 0, filePath: 'use.cc', language: 'cpp' as const };
    expect(lookups.classMethod(cls, 'Commit', ref)?.qualifiedName).toBe('a::Base::Commit');
    expect(lookups.classMethod(cls, 'Missing', ref)).toBeNull();
  });

  it('gives the namespace a macro opens, by line', () => {
    expect(lookups.namespaceFrames('use.cc')).toEqual([{ start: 2, end: 4, path: ['db'] }]);
  });
});
