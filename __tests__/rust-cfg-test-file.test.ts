/**
 * A Rust module file is test code when its parent declares it under a test
 * `cfg` — `#[cfg(test)] mod tests;` loading `tests.rs` or `tests/mod.rs` (#3265).
 */
import { describe, it, expect } from 'vitest';
import { inCfgTestFile, inCfgTestModule, isTestCode } from '../src/graph/test-code';
import type { Node } from '../src/types';

const reader = (files: Record<string, string>) => (p: string): string | undefined => files[p];

describe('inCfgTestFile', () => {
  it('reads the parent of name.rs and name/mod.rs alike', () => {
    const read = reader({ 'src/store.rs': 'pub fn a() {}\n\n#[cfg(test)]\nmod tests;\n' });
    expect(inCfgTestFile('src/store/tests.rs', read)).toBe(true);
    expect(inCfgTestFile('src/store/tests/mod.rs', read)).toBe(true);
  });

  it('reads a mod.rs or crate-root parent', () => {
    expect(inCfgTestFile('src/store/tests.rs', reader({ 'src/store/mod.rs': '#[cfg(test)]\n#[allow(unused)]\npub(crate) mod tests;\n' }))).toBe(true);
    expect(inCfgTestFile('src/tests.rs', reader({ 'src/lib.rs': '#[cfg(all(test, feature = "x"))]\nmod tests;\n' }))).toBe(true);
  });

  it('follows a plain module down from a test module file', () => {
    const read = reader({
      'src/store.rs': '#[cfg(test)]\nmod tests;\n',
      'src/store/tests/mod.rs': 'mod fixtures;\n',
    });
    expect(inCfgTestFile('src/store/tests/fixtures.rs', read)).toBe(true);
  });

  it('reads a declaration on the attribute\'s own line, and an attribute over several lines', () => {
    for (const cfg of ['#[cfg(test)] ', '#[cfg(test)] #[path_free] ', '#[cfg(all(\n    test,\n    feature = "x"\n))]\n']) {
      expect(inCfgTestFile('src/store/tests.rs', reader({ 'src/store.rs': `pub fn a() {}\n${cfg}mod tests;\n` })), cfg).toBe(true);
      const inline = `pub fn a() {}\n${cfg}mod tests {\n    fn b() {}\n}\nfn c() {}\n`;
      const lineOf = (text: string) => inline.split('\n').findIndex((l) => l.includes(text)) + 1;
      expect(inCfgTestModule(inline, lineOf('fn b')), cfg).toBe(true);
      expect(inCfgTestModule(inline, lineOf('fn c')), cfg).toBe(false);
    }
    expect(inCfgTestFile('src/store/real.rs', reader({ 'src/store.rs': '#[cfg(not(\n    test\n))]\nmod real;\n' }))).toBe(false);
    expect(inCfgTestFile('src/store/real.rs', reader({ 'src/store.rs': '#[cfg(test)] mod tests;\nmod real;\n' }))).toBe(false);
  });

  it('is not fooled by a plain, a not(test), or a nested declaration', () => {
    expect(inCfgTestFile('src/store/tests.rs', reader({ 'src/store.rs': 'mod tests;\n' }))).toBe(false);
    expect(inCfgTestFile('src/store/real.rs', reader({ 'src/store.rs': '#[cfg(not(test))]\nmod real;\n' }))).toBe(false);
    expect(inCfgTestFile('src/store/tests.rs', reader({ 'src/store.rs': 'mod inner {\n    #[cfg(test)]\n    mod tests;\n}\n' }))).toBe(false);
    expect(inCfgTestFile('src/store/other.rs', reader({ 'src/store.rs': '#[cfg(test)]\nmod tests;\nmod other;\n' }))).toBe(false);
    expect(inCfgTestFile('src/lib.rs', reader({}))).toBe(false);
  });
});

describe('isTestCode, by qualified name', () => {
  const node = (kind: Node['kind'], qualifiedName: string): Node =>
    ({ id: qualifiedName, kind, name: qualifiedName.split('::').pop()!, qualifiedName, filePath: 'src/wire.ts', language: 'typescript', startLine: 1, endLine: 1 } as Node);

  it('counts what a test scope encloses, and the scope itself', () => {
    expect(isTestCode(node('function', 'tests::reads_a_row'))).toBe(true);
    expect(isTestCode(node('class', 'Outer::Tests'))).toBe(true);
  });

  it('does not count a member merely named `test` or `tests`', () => {
    expect(isTestCode(node('property', 'WireEntryPoints::tests'))).toBe(false);
    expect(isTestCode(node('method', 'Pattern::test'))).toBe(false);
    // An Erlang qualified name ends in the arity, which its name leaves out.
    expect(isTestCode({ ...node('function', 'mymod::test/0'), name: 'test' })).toBe(false);
    expect(isTestCode({ ...node('function', 'tests::test/0'), name: 'test' })).toBe(true);
  });
});
