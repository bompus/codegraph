/**
 * What a template parameter's default or a value parameter's type names is no
 * parameter: the namespace in `typename Alloc = typename ns::Policy::Alloc`
 * still names the namespace in the class's base.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

const FILES: Record<string, string> = {
  'table.h': `namespace absl {
namespace internal {
struct Policy { using Alloc = int; };
template <class P, class A> class Table { public: int size() { return 0; } };
class Plain { public: int count() { return 0; } };
}
template <typename Key, typename Alloc = typename internal::Policy::Alloc>
class Map : public internal::Table<Key, Alloc> { };
template <typename Key, typename internal::Policy::Alloc = 0>
class Set : public internal::Plain { };
class Mixed { public: int count() { return 0; } };
template <typename Mixed>
class Own : public Mixed { };
}
`,
  'use.cc': `#include "table.h"
int Sizes() {
  absl::Map<int> map;
  return map.size();
}
int Counts() {
  absl::Set<int> set;
  return set.count();
}
`,
};

describe('a C++ template whose parameters default to a type of a namespace', () => {
  let root = '';
  let cg: CodeGraph | undefined;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cpp-default-names-'));
    for (const [rel, content] of Object.entries(FILES)) fs.writeFileSync(path.join(root, rel), content);
    cg = await CodeGraph.init(root, { index: true });
  }, 60_000);

  afterAll(() => {
    cg?.close();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  const targets = (name: string, kind: string) => {
    const from = (['class', 'function'] as const).flatMap((k) => cg!.getNodesByKind(k)).find((n) => n.name === name)!;
    return cg!.getOutgoingEdges(from.id).filter((e) => e.kind === kind).map((e) => cg!.getNode(e.target)!.qualifiedName);
  };

  it('has the base class that namespace holds, and its methods', () => {
    expect(targets('Map', 'extends')).toEqual(['absl::internal::Table']);
    expect(targets('Set', 'extends')).toEqual(['absl::internal::Plain']);
    expect(targets('Sizes', 'calls')).toContain('absl::internal::Table::size');
    expect(targets('Counts', 'calls')).toContain('absl::internal::Plain::count');
  });

  it('still has no base class where that is a parameter', () => {
    expect(targets('Own', 'extends')).toEqual([]);
  });
});
