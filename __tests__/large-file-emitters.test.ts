/**
 * A script minified to one line has every function of the file around every
 * call on it. The pass that links an emitted event to its listeners read each
 * of those functions for each registration: a 0.4 MB build of echarts took 37
 * seconds (#3501). This pins that such a file is indexed in the time its size
 * asks for, and that the answers kept by line are the ones a pass over the
 * file's nodes gives.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { enclosingFn, enclosingValue } from '../src/resolution/synth-utils';
import type { Node } from '../src/types';

describe('a script minified to one line, full of event listeners (#3501)', () => {
  let dir: string | undefined;
  let cg: CodeGraph | undefined;
  afterEach(() => {
    cg?.close();
    cg = undefined;
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  // The emitter a parameter, and one the module makes: its identity was read again for each site.
  it.each([['a parameter', 't', ''], ['a module binding', 'bus', 'var bus=new EventEmitter();']])('is indexed in seconds, and links what it linked: %s', async (_what, on, made) => {
    const file = 'static/lib/bundle.min.js';
    // Just under the source size limit. Handlers as minified code passes them: an
    // inline function with no name, a short name used again and again, a method
    // of `this`, a name nothing declares; and one event emitted and listened to
    // from every function.
    const parts = [made, 'function u(t){return t}'];
    let count = 0;
    for (let length = 0; length < 900_000; count++) {
      const part = `function f${count}(t,e){var n=this;t.on("click",function(t){return e(t)});t.on("move",u);t.on("up",this._end,this);t.on("log",console.log);${on}.on("change",u);${made ? on : 'n'}.emit("change",e)}`;
      parts.push(part);
      length += part.length;
    }
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-large-emitters-'));
    fs.mkdirSync(path.join(dir, path.dirname(file)), { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"big"}\n');
    fs.writeFileSync(path.join(dir, file), parts.join('') + '\n');
    const started = Date.now();
    cg = await CodeGraph.init(dir, { index: true });
    expect(Date.now() - started).toBeLessThan(60_000);
    const functions = cg.getNodesInFile(file).filter((n) => n.kind === 'function');
    expect(functions.filter((n) => /^f\d+$/.test(n.name))).toHaveLength(count);
    // `u` is the handler of "change", linked once from the function the line is read as being in.
    const u = functions.find((n) => n.name === 'u')!;
    const linked = cg.getIncomingEdges(u.id).filter((e) => e.kind === 'calls');
    expect(linked).toHaveLength(1);
    expect(cg.getNode(linked[0]!.source)!.name).toMatch(/^f\d+$/);
  }, 300_000);

  it('is indexed in seconds where every site is on `this`, in a class of short methods', async () => {
    const file = 'static/lib/classes.min.js';
    const count = 400;
    const methods = Array.from({ length: count }, (_, i) => `m${i}(e){if(e){this.on("change",this.u)}else{this.bus.on("log",this.u)}this.emit("change",e);this.bus.emit("log",e)}`);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-large-emitters-'));
    fs.mkdirSync(path.join(dir, path.dirname(file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), `class E{constructor(){this.bus=new EventEmitter()}u(t){return t}${methods.join('')}}\n`);
    const started = Date.now();
    cg = await CodeGraph.init(dir, { index: true });
    expect(Date.now() - started).toBeLessThan(60_000);
    const inFile = cg.getNodesInFile(file);
    expect(inFile.filter((n) => /^m\d+$/.test(n.name))).toHaveLength(count);
    const linked = cg.getIncomingEdges(inFile.find((n) => n.name === 'u')!.id).filter((e) => (e.metadata as { synthesizedBy?: string } | undefined)?.synthesizedBy === 'event-emitter');
    expect(linked).toHaveLength(1);
  }, 300_000);
});

describe('an emitter imported through barrels of thousands of constants', () => {
  it('costs one reading of each barrel, not one for each constant and importer', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-barrel-emitters-'));
    try {
      fs.mkdirSync(path.join(root, 'src'));
      const write = (name: string, text: string): void => fs.writeFileSync(path.join(root, 'src', `${name}.ts`), text);
      write('bus', "import { EventEmitter } from 'node:events';\nexport const bus = new EventEmitter();\n");
      const barrels = 40;
      const modules = 200;
      for (let i = 0; i < barrels; i++) write(`r${i}`, `export * from './bus';\n${Array.from({ length: 4000 }, (_, j) => `export const k${i}_${j} = ${j};\n`).join('')}`);
      for (let i = 0; i < modules; i++) write(`m${i}`, `import { bus } from './r${i % barrels}';\nfunction h${i}() {}\nexport function s${i}() { bus.on('e${i}', h${i}); bus.emit('e${(i + 1) % modules}'); }\n`);
      const graph = await CodeGraph.init(root, { index: true });
      try {
        const heard = graph.getIncomingEdges(graph.getNodesByName('h7')[0]!.id).filter((e) => (e.metadata as { synthesizedBy?: string } | undefined)?.synthesizedBy === 'event-emitter');
        expect(heard.map((e) => graph.getNode(e.source)!.name)).toEqual(['s6']);
        const started = Date.now();
        fs.appendFileSync(path.join(root, 'src/m7.ts'), '// edited\n');
        await graph.sync();
        expect(Date.now() - started).toBeLessThan(20_000);
      } finally {
        graph.close();
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 300_000);
});

describe('the function, and the value, a line is in', () => {
  const random = (seed: number) => () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const written = (nodes: readonly Node[], line: number, kinds: ReadonlySet<string>): Node | null => {
    let best: Node | null = null;
    for (const n of nodes) {
      if (!kinds.has(n.kind)) continue;
      if (n.startLine <= line && (n.endLine ?? n.startLine) >= line && (!best || n.startLine >= best.startLine)) best = n;
    }
    return best;
  };
  const FUNCTIONS = new Set(['function', 'method']);
  const VALUES = new Set(['constant', 'variable']);
  const fileOf = (count: number, lines: number, seed: number): Node[] => {
    const next = random(seed);
    const kinds = ['function', 'method', 'constant', 'variable', 'class'] as const;
    return Array.from({ length: count }, (_, i) => {
      const startLine = 1 + Math.floor(next() * lines);
      return { id: `n${i}`, name: `n${i}`, kind: kinds[i % kinds.length], startLine, endLine: startLine + Math.floor(next() * 12) } as unknown as Node;
    });
  };

  it.each([[5, 40], [63, 200], [64, 200], [900, 1], [900, 3], [4000, 5000]])("is the one a pass over the file's nodes finds, asked once or again (%i nodes on %i lines)", (count, lines) => {
    const nodes = fileOf(count, lines, count + lines);
    const next = random(count);
    for (let ask = 0; ask < 400; ask++) {
      // A line asked about before as often as a new one: a kept answer is the answer.
      const line = ask % 2 ? 1 + Math.floor(next() * (lines + 14)) : 1 + (ask % 7);
      expect(enclosingFn(nodes, line), `function around line ${line}`).toBe(written(nodes, line, FUNCTIONS));
      expect(enclosingValue(nodes, line), `value around line ${line}`).toBe(written(nodes, line, VALUES));
    }
  });

  it('reads the array the context hands out now, not the one it handed out before', () => {
    const before = fileOf(200, 1, 3);
    const after = fileOf(200, 1, 4);
    expect(enclosingFn(before, 1)).toBe(written(before, 1, FUNCTIONS));
    expect(enclosingFn(after, 1)).toBe(written(after, 1, FUNCTIONS));
    expect(enclosingFn(after, 1)).not.toBe(enclosingFn(before, 1));
  });
});
