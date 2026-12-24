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
`,
  'use.cc': `#include "txn.h"
DB_OPEN
void Run() { }
DB_CLOSE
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
    ['std::string', 'a', null],
    ['int', 'a', null],
  ])('%s written in "%s"', (name, scope, expected) => {
    expect(written(name, scope)).toBe(expected);
  });

  it('gives an alias itself when that is what is asked for', () => {
    expect(written('Alias', 'a', true)).toBe('type_alias a::Alias');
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
