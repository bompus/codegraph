/**
 * react-dom's `root.render(<X />)` linked to the project's one class-component
 * `render()` (#2589) when `root` was declared outside the calling function — a
 * module's `let root: Root | null`, a `let popupRoot: Root` in the function
 * around the one rendering — or held what `createRoot(el)` returned. A JS/TS
 * receiver the calling function doesn't type is now read by its binding in
 * scope at the call, as the function's own declaration is: the type `Root`
 * says the method is react-dom's, and a project type the binding is written
 * with or makes with `new` is the call's type. A nearer binding of the name —
 * a parameter, an arrow's or a destructured one — still decides, and another
 * function's binding holds in that function only. Nor is a class component's
 * `render()` or lifecycle method a guess for a receiver nothing types: React
 * calls those.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

let roots: string[] = [];
let graphs: CodeGraph[] = [];

afterEach(() => {
  for (const graph of graphs) graph.close();
  graphs = [];
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  roots = [];
});

async function index(files: Record<string, string>): Promise<CodeGraph> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-receiver-scope-'));
  roots.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  const graph = await CodeGraph.init(root, { index: true });
  graphs.push(graph);
  return graph;
}

/** `caller -> Owner::method` for every `calls` edge out of `file` that lands on a method. */
function methodCalls(graph: CodeGraph, file: string): string[] {
  const out: string[] = [];
  for (const node of graph.getNodesInFile(file)) {
    for (const e of graph.getOutgoingEdges(node.id)) {
      if (e.kind !== 'calls') continue;
      const target = graph.getNode(e.target)!;
      if (target.kind === 'method') out.push(`${node.name} -> ${target.qualifiedName}`);
    }
  }
  return out.sort();
}

const BOUNDARY = 'import { Component } from "react";\nexport class Boundary extends Component<{ children?: React.ReactNode }> {\n  render() { return this.props.children; }\n}\n';

describe('a receiver is read by its binding in scope at the call', () => {
  it("links react-dom's root to no project render, however it was declared (#2589)", async () => {
    const graph = await index({
      'package.json': JSON.stringify({ name: 'app', dependencies: { react: '^18.0.0', 'react-dom': '^18.0.0' } }),
      'src/Boundary.tsx': BOUNDARY,
      // The issue's reproduction.
      'src/popup.tsx':
        'import { createRoot, type Root } from "react-dom/client";\nlet root: Root | null = null;\n' +
        'export function showPopup(el: HTMLElement) {\n  if (!root) root = createRoot(el);\n  root.render(<div />);\n}\n',
      'src/popup2.tsx':
        'import { createRoot } from "react-dom/client";\nexport function mount(el: HTMLElement) {\n  const r = createRoot(el);\n  r.render(<div />);\n}\n',
      'src/popup3.tsx':
        'import { createRoot, type Root } from "react-dom/client";\nexport function mount3(el: HTMLElement) {\n  const r: Root = createRoot(el);\n  r.render(<div />);\n}\n' +
        'export function mount4(root: Root) {\n  root.render(<div />);\n}\n',
      'src/more.tsx':
        'import { createRoot, type Root } from "react-dom/client";\nlet modRoot: Root;\n' +
        'export function a1(el: HTMLElement) { modRoot = createRoot(el); modRoot.render(<div />); }\n\n' +
        'export function outer(el: HTMLElement) {\n  let popupRoot: Root | null = null;\n  function renderPopup() { popupRoot!.render(<div />); }\n' +
        '  popupRoot = createRoot(el);\n  return renderPopup;\n}\n',
      // Through the default export, at module scope and in a function, and in JavaScript.
      'src/main.tsx':
        'import ReactDOM from "react-dom/client";\nconst el = document.getElementById("root")!;\n' +
        'if (!el.innerHTML) {\n  const root = ReactDOM.createRoot(el);\n  root.render(<div />);\n}\n' +
        'const shared = ReactDOM.hydrateRoot(el, <div />);\nexport function rerender() {\n  shared.render(<div />);\n}\n',
      'src/Card.jsx': 'import { Component } from "react";\nexport class Card extends Component {\n  render() { return null; }\n}\n',
      'src/legacy.jsx':
        'import { createRoot } from "react-dom/client";\nexport function boot(el) {\n  const root = createRoot(el);\n  root.render(<div />);\n}\n',
    });
    for (const file of ['src/popup.tsx', 'src/popup2.tsx', 'src/popup3.tsx', 'src/more.tsx', 'src/main.tsx', 'src/legacy.jsx']) {
      expect(methodCalls(graph, file), file).toEqual([]);
    }
  }, 120_000);

  it("takes a project type from a binding outside the calling function", async () => {
    const graph = await index({
      'package.json': JSON.stringify({ name: 'app' }),
      'src/queues.ts':
        'export class Store {\n  dispatch(action: string) { return action; }\n}\n' +
        'export class Queue {\n  dispatch(job: string) { return job; }\n}\n',
      'src/use.ts':
        'import { Store, Queue } from "./queues";\n' +
        // A module's binding, named after neither class.
        'const s = new Store();\nlet q: Queue | undefined;\n' +
        'export function send() { s.dispatch("a"); }\nexport function drain() { q!.dispatch("b"); }\n' +
        // The function around the one calling, and its parameter.
        'export function outer() {\n  const pending = new Queue();\n  function flush() { pending.dispatch("c"); }\n  return flush;\n}\n' +
        'export function around(svc: Store) {\n  function go() { svc.dispatch("d"); }\n  return go;\n}\n',
    });
    expect(methodCalls(graph, 'src/use.ts')).toEqual([
      'drain -> Queue::dispatch',
      'flush -> Queue::dispatch',
      'go -> Store::dispatch',
      'send -> Store::dispatch',
    ]);
  }, 120_000);

  it('lets a nearer binding of the name decide', async () => {
    const graph = await index({
      'package.json': JSON.stringify({ name: 'app', dependencies: { 'react-dom': '^18.0.0' } }),
      // A method a call is guessed to is one of its own language's.
      'src/chart.tsx': 'export class Chart {\n  render() { return 1; }\n}\n',
      'src/gauge.jsx': 'export class Gauge {\n  close() { return 1; }\n}\n',
      'src/views.tsx':
        'import { createRoot, type Root } from "react-dom/client";\nimport { Chart } from "./chart";\n' +
        'let root: Root | null = null;\nexport function init(el: HTMLElement) { root = createRoot(el); }\n' +
        // A typed parameter, an arrow's own parameter, a destructured one.
        'export function typed(root: Chart) { root.render(); }\n' +
        'export function each(items: Chart[]) { items.forEach((root) => root.render()); }\n' +
        'export function Panel({ root }: { root: any }) { return root.render(); }\n' +
        // Another function's own declaration holds in that function only.
        'export function other() { const root = new Chart(); return root; }\n' +
        'export function show() { root!.render(<div />); }\n',
      // A `new` of a parameter names no class to look the method up on.
      'src/later.jsx':
        'export function make(Backend) {\n  const watcher = new Backend();\n  function stop() { watcher.close(); }\n  return stop;\n}\n',
    });
    expect(methodCalls(graph, 'src/views.tsx')).toEqual([
      'Panel -> Chart::render',
      'each -> Chart::render',
      'typed -> Chart::render',
    ]);
    expect(methodCalls(graph, 'src/later.jsx')).toEqual(['stop -> Gauge::close']);
  }, 120_000);

  it('sees a nearer binding in a later declarator or beside a destructuring default (#3293)', async () => {
    const OUTER = 'import type { Root } from "react-dom/client";\nimport { makeOther, Other } from "./Other";\n' +
      'declare function make(): any;\ndeclare function log(...a: any[]): void;\nlet ob: Root | null = null;\n';
    const graph = await index({
      'package.json': JSON.stringify({ name: 'app', dependencies: { 'react-dom': '^19.0.0' } }),
      'src/Other.ts': 'export class Other { paint() { return 2; } }\nexport function makeOther(): Other { return new Other(); }\n',
      // The issue's reproduction: every nearer `ob` holds an Other.
      'src/shadow.ts': OUTER +
        'export function firstDeclarator() { const ob = makeOther(); ob.paint(); }\n' +
        'export function laterDeclarator() { let n = 0, ob = makeOther(); ob.paint(); }\n' +
        'export function declaratorBelow() {\n  const a = 1,\n    ob = makeOther();\n  ob.paint();\n}\n' +
        'export function destructured(o: any) { const { ob } = { ob: makeOther() }; ob.paint(); }\n' +
        'export function destructDefault(o: any) { const { ob = makeOther() } = o; ob.paint(); }\n',
      // More shapes of a declarator after the first, and of a destructuring with defaults.
      'src/shapes.ts': OUTER +
        'export function typedLater() { let n = 0, ob: Other = make(); ob.paint(); }\n' +
        'export function newLater() { const n = 1, ob = new Other(); ob.paint(); }\n' +
        'export function commaFirst() {\n  var n = 0\n    , ob = makeOther()\n  ob.paint()\n}\n' +
        'export function afterFunction() { const f = () => { return 1; }, ob = makeOther(); ob.paint(); }\n' +
        'export function afterTypeArgs() { const m = new Map<string, number>(), ob = makeOther(); ob.paint(); }\n' +
        'export function defaultFirst(o: any) {\n  const {\n    x = 1,\n    ob,\n  } = o;\n  ob.paint();\n}\n' +
        'export function nestedDefault(o: any) { const { a: [ob = makeOther()] } = o; ob.paint(); }\n' +
        'export function forHead(list: Other[]) { for (let i = 0, ob = list[0]; i < 1; i++) ob.paint(); }\n',
      // Commas that declare nothing: the outer `ob`, react-dom's, still decides.
      'src/outer.tsx': OUTER +
        'export function commaExpr() {\n  const n = 1\n  log(n), ob!.paint()\n}\n' +
        'export function jsxText() { const el = <p>Hi, ob, there</p>; log(el); ob!.paint(); }\n' +
        'export function objectType() { const o: { a: number, ob: string } = make(); log(o); ob!.paint(); }\n' +
        'export function typeArgs() { const m = new Map<string, typeof ob>(); log(m); ob!.paint(); }\n' +
        'export function inString() { const s = "a, ob = 1"; log(s); ob!.paint(); }\n' +
        'export function defaultUse(o: any) { const { a = ob } = o; log(a); ob!.paint(); }\n' +
        'export function renamedKey(o: any) { const { ob: other = 1 } = o; log(other); ob!.paint(); }\n' +
        'export function innerOnly() { function inner() { let a = 0, ob = makeOther(); return ob; } log(inner); ob!.paint(); }\n',
    });
    // Upstream leaves `makeOther` unannotated and links the rest by guessing the
    // one `paint` in the project. This resolver doesn't guess from an untyped
    // receiver, so here the factory says what it returns, and a destructured
    // `ob` or `list[0]`, whose type nothing states, links nothing.
    expect(methodCalls(graph, 'src/shadow.ts')).toEqual([
      'declaratorBelow -> Other::paint',
      'firstDeclarator -> Other::paint',
      'laterDeclarator -> Other::paint',
    ]);
    expect(methodCalls(graph, 'src/shapes.ts')).toEqual([
      'afterFunction -> Other::paint',
      'afterTypeArgs -> Other::paint',
      'commaFirst -> Other::paint',
      'newLater -> Other::paint',
      'typedLater -> Other::paint',
    ]);
    expect(methodCalls(graph, 'src/outer.tsx')).toEqual([]);
  }, 120_000);

  it('reads a later declarator by its own scope and value', async () => {
    const graph = await index({
      'package.json': JSON.stringify({ name: 'app', dependencies: {} }),
      'src/Other.ts': 'export class Other { paint() { return 2; } }\nexport class Bad { paint() { return 3; } }\nexport function makeOther(): Other { return new Other(); }\nexport function makeBad(): Bad { return new Bad(); }\n',
      'src/scopes.ts': [
        "import { makeOther, makeBad } from './Other';",
        'declare function g(...a: any[]): any;',
        // A default in a pattern is no initializer: `ob` is `o`'s own when it has one.
        'export function pattern(o: any) {',
        '  const { id,',
        '    ob = makeOther() } = o;',
        '  ob.paint(id);',
        '}',
        // The comma of an argument is no declarator's.
        'export function argument() { var ob; var a = g(1, ob = makeOther(), 2), ob = makeBad(); ob.paint(a); }',
        // A `var` in a block is its function's, and a brace in a comment closes nothing.
        'export function hoisted(x: boolean) { if (x) { var n = 0, ob = makeOther(); } ob.paint(n); }',
        'export function commented() { const n = 0, ob = makeOther(); /* } */ ob.paint(n); }',
        // An inner function's own, closed before the call, whatever is assigned after it.
        'export function closed(ob: any) { function inner() { let a = 0, ob = makeOther(); return ob; } ob = inner; ob.paint(); }',
        // The same of a first declarator, whatever follows its value.
        'let ob: any;',
        'export function comma() { function first() { const ob = makeOther(), x = 1; return x; } ob.paint(first); }',
        'export function brace() { function second() { const ob = makeOther() } ob.paint(second); }',
        'export function open() { const ob = makeOther(), x = 1; ob.paint(x); }',
        // Two calls on the line the function closes on, one on each side of its brace.
        'export function around() { function inner() { let a = 0,',
        '  ob = makeOther();',
        '  return ob.paint(a); } ob.paint(inner); }',
        '',
      ].join('\n'),
    });
    expect(methodCalls(graph, 'src/scopes.ts')).toEqual(['argument -> Bad::paint', 'commented -> Other::paint', 'hoisted -> Other::paint', 'inner -> Other::paint', 'open -> Other::paint']);
  }, 120_000);

  it('reads what each factory on one line returns from its own text', async () => {
    const graph = await index({
      'package.json': JSON.stringify({ name: 'app', dependencies: {} }),
      'src/f.js':
        'class X { paint() { return 1; } }\nclass Y { paint() { return 2; } }\nconst x = new X();\nconst y = new Y();\n' +
        'export function getX() { return x; } export function getY() { return y; }\n' +
        'export function longX() {\n  return x; } export function longY() { return y;\n}\n',
      'src/a.js':
        "import { getX, getY, longX, longY } from './f';\nfunction a() { const ob = getX(); ob.paint(); }\nfunction b() { const ob = getY(); ob.paint(); }\n" +
        'function c() { const ob = longX(); ob.paint(); }\nfunction d() { const ob = longY(); ob.paint(); }\n',
    });
    expect(methodCalls(graph, 'src/a.js')).toEqual(['a -> X::paint', 'b -> Y::paint', 'c -> X::paint', 'd -> Y::paint']);
  }, 120_000);

  it('types each call on one line by the declarator of its own block', async () => {
    const graph = await index({
      'package.json': JSON.stringify({ name: 'app', dependencies: {} }),
      'src/f.ts': 'export class X { paint() { return 1; } }\nexport class Y { paint() { return 2; } }\nexport function makeX(): X { return new X(); }\nexport function makeY(): Y { return new Y(); }\n',
      'src/a.ts': [
        "import { makeX, makeY } from './f';",
        'export function siblingX() { { const ob = makeX(); ob.paint(); } { const ob = makeY(); } }',
        'export function siblingY() { { const ob = makeX(); } { const ob = makeY(); ob.paint(); } }',
        'export function afterBlock() { const ob = makeX(); { const ob = makeY(); } ob.paint(); }',
        'export function afterLoop() { const ob = makeX(); for (let ob = makeY(); ;) { break; } ob.paint(); }',
        'export function varTwiceX() { { var ob = makeX(); ob.paint(); } { var ob = makeY(); } }',
        'export function varTwiceY() { { var ob = makeX(); } { var ob = makeY(); ob.paint(); } }',
        'export function varAfter() { ob!.paint(); var ob = makeY(); }',
        'export function inLoop() { const ob = makeX(); for (let ob = makeY(); ;) { ob.paint(); } }',
        '',
      ].join('\n'),
    });
    expect(methodCalls(graph, 'src/a.ts')).toEqual([
      'afterBlock -> X::paint', 'afterLoop -> X::paint', 'inLoop -> Y::paint', 'siblingX -> X::paint', 'siblingY -> Y::paint',
      'varAfter -> Y::paint', 'varTwiceX -> X::paint', 'varTwiceY -> Y::paint',
    ]);
  }, 120_000);

  it('types each call on one line by the declarator of its own function', async () => {
    const line = [
      'function a() { const ob = makeX(); ob.paint(); }', 'function b() { const ob = makeY(); ob.paint(); }',
      'function c() { const q = 1, ob = makeX(); ob.paint(q); }', 'function d() { const q = 1, ob = makeY(); ob.paint(q); }',
      // A value that says nothing, after one that does.
      'function e(o) { const ob = o.any; ob.paint(); }', 'function f() { let ob; ob.paint(); }',
    ].join(' ');
    const graph = await index({
      'package.json': JSON.stringify({ name: 'app', dependencies: {} }),
      'src/f.ts': 'export class X { paint() { return 1; } }\nexport class Y { paint() { return 2; } }\nexport function makeX(): X { return new X(); }\nexport function makeY(): Y { return new Y(); }\n',
      'src/a.ts': `import { makeX, makeY } from './f';\n${line.replace('e(o)', 'e(o: any)').replace('let ob;', 'let ob: any;')}\n`,
      'src/b.js': `import { makeX, makeY } from './f';\n${line}\n`,
    });
    for (const file of ['src/a.ts', 'src/b.js']) {
      expect(methodCalls(graph, file), file).toEqual(['a -> X::paint', 'b -> Y::paint', 'c -> X::paint', 'd -> Y::paint']);
    }
  }, 120_000);

  it("keeps a later declarator's var in scope through its function for a bare call (#3293, #3352)", async () => {
    const graph = await index({
      'globals.d.ts':
        'declare function describe(name: string, fn: () => void): void;\n' +
        'declare function it(name: string, fn: () => void): void;\n' +
        'declare const ready: boolean;\n',
      'a.test.ts':
        "describe('first', () => {\n" +
        '  if (ready) {\n' +
        '    var n = 0, setup = (): number => n;\n' +
        '  }\n' +
        "  it('uses first', () => { setup(); });\n" +
        '});\n' +
        "describe('second', () => {\n" +
        '  const setup = (): number => 2;\n' +
        "  it('uses second', () => { setup(); });\n" +
        '});\n',
    });
    // Two `setup`s in callbacks, which are no nodes: the call on line 5 is in
    // the scope of the first, a `var`, which holds through its function, not
    // only the `if` block it is written in.
    const calls: string[] = [];
    for (const node of graph.getNodesInFile('a.test.ts')) {
      for (const e of graph.getOutgoingEdges(node.id)) {
        const target = graph.getNode(e.target)!;
        if (e.kind === 'calls' && e.line === 5 && target.name === 'setup') calls.push(`setup@${target.startLine}`);
      }
    }
    expect(calls).toEqual(['setup@3']);
  }, 120_000);

  it('reads long and malformed declarations in bounded time (#3293)', async () => {
    const many = Array.from({ length: 3000 }, (_, i) => `a${i} = ${i}`).join(', ');
    const deep = '['.repeat(200) + ']'.repeat(200);
    const graph = await index({
      'package.json': JSON.stringify({ name: 'app', dependencies: { 'react-dom': '^19.0.0' } }),
      'src/Other.ts': 'export class Other { paint() { return 2; } }\nexport function makeOther(): Other { return new Other(); }\n',
      'src/long.ts':
        'import type { Root } from "react-dom/client";\nimport { makeOther } from "./Other";\nlet ob: Root | null = null;\n' +
        `export function many() { let ${many}, ob = makeOther(); ob.paint(); }\n` +
        `export function deep() { const d = ${deep}, ob = makeOther(); ob.paint(); }\n` +
        // Many declarations of one statement each, and one never closed.
        Array.from({ length: 2000 }, (_, i) => `const c${i} = [${i}, { k: ${i} }, (x: number) => x + ${i}];\n`).join('') +
        'export function unclosed() { const u = [1, 2, (3, ob = 4; ob!.paint(); }\n',
    });
    expect(methodCalls(graph, 'src/long.ts')).toEqual(['deep -> Other::paint', 'many -> Other::paint']);
  }, 120_000);
});
