/**
 * `if try await f() {` in Swift (#3212). tree-sitter-swift 0.7.3 read the
 * `{` that opens the body as a trailing closure on `f(…)`: the condition
 * became an ERROR node, the enclosing method could run past its own closing
 * brace with the next member indexed inside it, and calls were recorded
 * under names made of source text (`await best(h) { r += 1 }`). 0.7.4 parses
 * it.
 */
import { describe, it, expect } from 'vitest';
import { parseSourceTreeSync } from '../src/extraction/parse-tree';
import { tryKernelExtract } from '../src/extraction/kernel';

/** The issue's larger sample: the condition spans two lines. */
const KIT = `struct Kit {
    func restore() {
        for d in ds {
            if try await best(h, s: s,
                              n: n) { r += 1 }
        }
        _ = try await cas(p: a)
    }
    func received() {
    }
}
`;

/** The issue's smaller sample. */
const SMALL = `struct Kit {
    func restore() {
        if try await best(h) { r += 1 }
        try await cas()
    }
    func received() {
    }
}
`;

/** The other conditions the issue names, and a call wrapped in Swift 6.2's `unsafe`. */
const OTHERS = `func load() async throws {
    if try await fetch() { go() }
    while try await next() { step() }
    if let v = try await load(x) { use(v) }
    let p = unsafe pointer.advanced(by: 1)
    unsafe Foo.make().bar()
}
`;

describe('Swift: `if try await f() {` parses (#3212)', () => {
  const extract = (source: string) => tryKernelExtract('Kit.swift', source, 'swift')!;

  it('parses every sample without an error', () => {
    for (const source of [KIT, SMALL, OTHERS]) {
      const tree = parseSourceTreeSync(source, 'swift')!;
      expect(tree.rootNode.hasError, source).toBe(false);
    }
  });

  it('keeps each method to its own lines and the calls to their names', () => {
    for (const [source, restoreEnd, receivedLines] of [[KIT, 8, [9, 10]], [SMALL, 5, [6, 7]]] as const) {
      const result = extract(source);
      const methods = result.nodes
        .filter((n) => n.kind === 'method' || n.kind === 'function')
        .map((n) => `${n.kind} ${n.qualifiedName} ${n.startLine}-${n.endLine}`)
        .sort();
      expect(methods).toEqual([`method Kit::received ${receivedLines[0]}-${receivedLines[1]}`, `method Kit::restore 2-${restoreEnd}`]);
      const calls = result.unresolvedReferences.filter((r) => r.referenceKind === 'calls').map((r) => r.referenceName).sort();
      expect(calls).toEqual(['best', 'cas']);
    }
  });

  it('reads the calls in the other conditions, and through `unsafe`', () => {
    const calls = extract(OTHERS).unresolvedReferences
      .filter((r) => r.referenceKind === 'calls')
      .map((r) => r.referenceName)
      .sort();
    // `unsafe Foo.make().bar()` is `(unsafe Foo.make()).bar()`: the chain is read through the wrapper.
    expect(calls).toEqual(['Foo.make', 'Foo.make().bar', 'fetch', 'go', 'load', 'next', 'pointer.advanced', 'step', 'use']);
  });
});
