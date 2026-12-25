/**
 * What a value in a C++ template is of the template's parameter: by the scope
 * that declares it, the operator at the call itself, and the aliases between.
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-cpp-value-scopes-'));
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
const TYPES = lines('struct Key { static void Make() {} };', 'struct Other { static void Make() {} };', 'struct Fast { using K = Key; void Clear() {} void Reset() {} };', 'struct Slow { using K = Key; void Clear() {} void Reset() {} };');

describe('a value of a template parameter', () => {
  it.each([
    ['is of the parameter its declaration sees, not one that hides it', [
      'template <typename T> struct Cache {',
      '  T own_;',
      '  template <typename T> void Run(T& other) { own_.Clear(); other.Reset(); }',
      '};',
      'void Use() { Cache<Fast> cache; Slow slow; cache.Run<Slow>(slow); }',
    ], ['Run: Fast::Clear', 'Run: Slow::Reset']],
    ['is called through the operator at the call, over a line break', [
      'template <typename T> struct Cache {',
      '  void Before(T* p) { p',
      '    ->Clear(); }',
      '  void After(T* p) { p->',
      '    Reset(); }',
      '};',
      'Cache<Fast> cache;',
    ], ['After: Fast::Reset', 'Before: Fast::Clear']],
    ['is called through the operator at the call, not another on its line', [
      'template <typename T> struct Cache {',
      '  void Both(T& v) { v.Clear(); v->Clear(); }',
      '};',
      'Cache<Fast> cache;',
    ], ['Both: Fast::Clear']],
    ['is reached through a chain of aliases and an alias of a pointer', [
      'template <typename T> struct Cache {',
      '  using A = typename T::K;',
      '  using B = A;',
      '  using Ptr = T*;',
      '  void Chain() { B::Make(); }',
      '  void Pointer(Ptr p) { p->Clear(); }',
      '};',
      'Cache<Fast> cache;',
    ], ['Chain: Key::Make', 'Pointer: Fast::Clear']],
    ['is no member that a loop variable or a structured binding hides', [
      'template <typename T> struct Cache {',
      '  T current_;',
      '  template <typename U> void Loop(U& all) { for (const U& current_ : all) current_.Clear(); }',
      '  template <typename U> void Bind(U& pair) { auto& [rest, current_] = pair; current_.Clear(); }',
      '  template <typename U> void Member(U& all) { current_.Reset(); }',
      '};',
      'void Use() { Cache<Fast> cache; Slow slow; cache.Loop(slow); cache.Bind(slow); cache.Member(slow); }',
    ], ['Member: Fast::Reset']],
    ['is none for a template given a reference by an alias', [
      'template <typename T> struct Cache { void Run(T& v) { v.Clear(); } };',
      'void Use() { using Local = Fast&; Cache<Local> cache; }',
    ], []],
  ])('%s', async (_what, code, expected) => {
    const { cg } = await indexed({ 'all.cc': `${TYPES}${lines(...(code as string[]))}` });
    expect(reached(cg)).toEqual(expected);
  });
});
