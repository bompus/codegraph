/**
 * Which specialization of a C++ template takes an instantiation, where what
 * each side writes differs from the other: declared before it is defined, a
 * parameter written twice, arguments left to defaults, and scopes.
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-cpp-spec-matching-'));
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
const TYPES = lines('struct Plain { static void Make() {} };', 'struct Fancy { static void Make() {} };');

describe('the specialization an instantiation takes', () => {
  it.each([
    ['is one, declared and then defined', [
      'template <class T, class U> struct Pair { void Primary() { T::Make(); } };',
      'template <class T> struct Pair<T*, int>;',
      'template <class T> struct Pair<T*, int> { void Pointer() { T::Make(); } };',
      'Pair<Plain*, int> x;',
    ], ['Pointer: Plain::Make']],
    ['has one argument for a parameter it writes twice', [
      'template <class T, class U> struct Pair { void Primary() { T::Make(); } };',
      'template <class T> struct Pair<T, T> { void Both() { T::Make(); } };',
      'Pair<Plain, Fancy> x;',
      'Pair<Fancy, Fancy> y;',
    ], ['Both: Fancy::Make', 'Primary: Plain::Make']],
    ['has the default of an argument it leaves out', [
      'template <class T, class U = void> struct Traits { void Primary() { T::Make(); } };',
      'template <> struct Traits<Plain> {};',
      'template <> struct Traits<Fancy> {};',
      'Traits<Plain, int> x;',
      'Traits<Fancy, void> y;',
    ], ['Primary: Plain::Make']],
    ['reads a default where the template is declared', [
      'namespace ns {',
      'struct Foo { static void Make() {} };',
      'template <class T, class U = Foo> struct Traits { };',
      'template <class T, class U> struct Traits<T*, U> { void Pointer() { U::Make(); } };',
      '}',
      'ns::Traits<Plain*> x;',
    ], ['Pointer: ns::Foo::Make']],
    ['takes its shape under a scope and typename', [
      'namespace app {',
      'template <class T> struct Box {};',
      'template <class T> struct Traits { void Primary() { T::Make(); } };',
      'template <class T> struct Traits<Box<T>> { void Run() { T::Make(); } };',
      '}',
      'app::Traits<app::Box<Plain>> x;',
      'app::Traits<struct ::app::Box<Fancy>> y;',
    ], ['Run: Fancy::Make', 'Run: Plain::Make']],
    ['fills the default it reads with the instantiation it takes', [
      'template <class T> struct Box {};',
      'template <class T, class U = Box<T>> struct Traits { void Primary() { T::Make(); } };',
      'template <class T, class V> struct Traits<T*, Box<V>> { void Inner() { V::Make(); } };',
      'Traits<Plain*> x;',
      'Traits<Fancy, int> y;',
    ], ['Primary: Fancy::Make']],
    ['fills a default that is another parameter', [
      'template <class T, class U = T> struct Traits { };',
      'template <class T, class V> struct Traits<T*, V*> { void Inner() { V::Make(); } };',
      'Traits<Plain*> x;',
    ], ['Inner: Plain::Make']],
    ['has the default another argument fills in, or is not taken', [
      'template <class T> struct Box {};',
      'template <class T, class U = Box<T>> struct Traits { void Primary() { T::Make(); } };',
      'template <> struct Traits<Plain> {};',
      'template <> struct Traits<Fancy> {};',
      'Traits<Plain, int> x;',
      'Traits<Fancy, Box<Fancy>> y;',
    ], ['Primary: Plain::Make']],
    ['takes its shape under const and a scope', [
      'namespace app {',
      'template <class T> struct Box {};',
      'template <class T> struct Traits { void Primary() { T::Make(); } };',
      'template <class T> struct Traits<const Box<T>> { void Run() { T::Make(); } };',
      '}',
      'app::Traits<const app::Box<Plain>> x;',
    ], ['Run: Plain::Make']],
    ['has one argument where its shape has one', [
      'template <class... T> struct Box {};',
      'template <class T> struct Traits { };',
      'template <class T> struct Traits<Box<T>> { void One() { T::Make(); } };',
      'template <class T, class U, class V> struct Traits<Box<T, U, V>> { void Three() { T::Make(); V::Make(); } };',
      'Traits<Box<Plain, int>> x;',
      'Traits<Box<Fancy, Box<int, int>, Plain>> y;',
    ], ['Three: Fancy::Make', 'Three: Plain::Make']],
  ])('%s', async (_what, code, expected) => {
    const { cg } = await indexed({ 'all.cc': `${TYPES}${lines(...(code as string[]))}` });
    expect(reached(cg)).toEqual(expected);
  });
});
