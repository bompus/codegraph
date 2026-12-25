/**
 * What a call gives a C++ function template, where a specialization of it or a
 * parameter of another type could be taken for what the template gets.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-cpp-function-calls-'));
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
const TYPES = lines('struct Plain { static void Make() {} };', 'struct Fancy { static void Make() {} };', 'struct Transaction { static void Make() {} };');

describe('what a call gives a function template', () => {
  it.each([
    ['is nothing when a specialization takes it', [
      'template <typename T> void Build(T x) { T::Make(); }',
      'template <> void Build<Plain>(Plain x) { }',
      'void Use() { Plain p; Fancy f; Build(p); Build(f); }',
    ], ['Build: Fancy::Make']],
    ['is nothing beside a specialization that writes no arguments', [
      'template <typename T> void Build(T x) { T::Make(); }',
      'template <> void Build(Plain x) { }',
      'void Use() { Plain p; Build(p); }',
    ], []],
    ['is what a specialization that writes no arguments does not take', [
      'template <typename T> void Build(T x);',
      'template <> void Build(Plain x) { }',
      'template <typename T> void Build(T x) { T::Make(); }',
      'void Use() { Plain p; Fancy f; Build(p); Build(f); }',
    ], ['Build: Fancy::Make']],
    ['is nothing when a specialization a macro defines takes it', [
      'struct Wire { template <typename T> static bool Read(T* x) { T::Make(); return true; } };',
      '#define READ(TYPE) template <> bool Wire::Read<TYPE>(TYPE* x) { return true; }',
      'READ(Plain)',
      'void Use() { Plain p; Fancy f; Wire::Read(&p); Plain* q = &p; Wire::Read(q); Fancy* g = &f; Wire::Read(g); }',
    ], ['Read: Fancy::Make']],
    ['is the argument it writes, beside a specialization that writes none', [
      'template <typename T> void Build(T x);',
      'template <> void Build(Plain x) { }',
      'template <typename T> void Build(T x) { T::Make(); }',
      'void Use(bool c) { Plain p; Fancy f; Build<Plain>(c ? p : p); Build<Fancy>(c ? f : f); }',
    ], ['Build: Fancy::Make']],
    ['is the argument it writes, in a list of many lines', [
      'struct Derived : Plain { static void Make() {} };',
      'template <typename T, typename A, typename B, typename C, typename D> void Build(const T& x) { T::Make(); }',
      'void Use() { Derived d; Build<', 'Plain,', 'int,', 'int,', 'int,', 'int', '>(d); }',
    ], ['Build: Plain::Make']],
    ['is not read from a type its parameter only starts the name of', [
      'template <typename T> void Build(Transaction, T x) { T::Make(); }',
      'void Use() { Transaction t; Plain p; Build(t, p); }',
    ], ['Build: Plain::Make']],
    ['is read from the next argument when the first has no known type', [
      'template <typename T> void Build(T a, T b) { T::Make(); }',
      'void Use() { Plain p; Build({}, p); }',
    ], ['Build: Plain::Make']],
  ])('%s', async (_what, code, expected) => {
    const { cg } = await indexed({ 'all.cc': `${TYPES}${lines(...(code as string[]))}` });
    expect(reached(cg)).toEqual(expected);
  });
});
