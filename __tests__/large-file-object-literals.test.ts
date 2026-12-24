/**
 * A call through an object literal (`holder.member()`) costs what it reads of
 * its own, not its holder's whole text.
 *
 * A compiled bundle keeps its code in a few object literals of megabytes
 * (`var J={…},A={…}`) and calls through them tens of thousands of times. Each
 * call read its holder again from the start: 0.8 MB of a script minified to one
 * line took minutes. What the kept reading decides is what a fresh one did: the
 * last member of a key wins, a spread or a computed key hides what came before
 * it, and a member written inside another member's function is none of the holder's.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

/** What a case may take on a loaded machine. Each takes about two seconds. */
const ALLOWED_MS = 60_000;

describe('calls through large object literals', () => {
  let dir: string | undefined;
  let cg: CodeGraph | undefined;
  afterEach(() => {
    cg?.close();
    cg = undefined;
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  async function index(files: Record<string, string>): Promise<number> {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-large-literals-'));
    for (const [rel, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), content);
    }
    const started = Date.now();
    cg = await CodeGraph.init(dir, { index: true });
    return Date.now() - started;
  }
  /** Each call out of the functions named `name`: the file-qualified target and its line. */
  const callsOf = (name: string): string[] => cg!.getNodesByName(name)
    .flatMap((n) => cg!.getOutgoingEdges(n.id)).filter((e) => e.kind === 'calls')
    .map((e) => cg!.getNode(e.target)!).map((t) => `${t.qualifiedName}:${t.startLine}`).sort();

  it('sixteen holders whose members call each other out of order', async () => {
    const count = 16_000;
    const per = count / 16;
    const member = (i: number): string => { const j = (i * 7919 + 1) % count; return `m${i}:function m${i}(a){return H${Math.floor(j / per)}.m${j}(a)},\n`; };
    const holders = Array.from({ length: 16 }, (_, k) => `H${k}={${Array.from({ length: per }, (_, x) => member(k * per + x)).join('')}z:0}`);
    expect(await index({ 'web/main.js': `(function program(){var ${holders.join(',')}\nH1.m${per}(0)})()\n` })).toBeLessThan(ALLOWED_MS);
    for (const i of [0, 5, count - 1]) expect(callsOf(`m${i}`).map((c) => c.replace(/:\d+$/, '').split('::').pop()), `m${i}`).toEqual([`m${(i * 7919 + 1) % count}`]);
  }, 300_000);

  it('a script minified to one line', async () => {
    const count = 9000;
    const text = `var A={${Array.from({ length: count }, (_, i) => `m${i}:function(t){return t+${i}},`).join('')}z:0};${Array.from({ length: count }, (_, i) => `function f${i}(){return A.m${(i * 7) % count}(${i})}`).join('')}\n`;
    expect(await index({ 'static/bundle.min.js': text })).toBeLessThan(ALLOWED_MS);
    expect(cg!.getNodesInFile('static/bundle.min.js').filter((n) => /^f\d+$/.test(n.name))).toHaveLength(count);
  }, 300_000);

  it('a class minified to one line, whose short methods call through `this`', async () => {
    const count = 3000;
    const methods = Array.from({ length: count }, (_, i) => `m${i}(e){this.u(e);this.bus.on("log",e)}`);
    expect(await index({ 'static/classes.min.js': `class E{constructor(){this.bus=new Bus()}u(t){return t}${methods.join('')}}\n` })).toBeLessThan(ALLOWED_MS);
    for (const i of [0, 7, count - 1]) expect(callsOf(`m${i}`), `m${i}`).toEqual(['E::u:1']);
  }, 300_000);

  it('a call on a long line is typed by what its own scope sees', async () => {
    const pad = `const pad = '${'x'.repeat(5000)}';`;
    await index({
      'src/cache.ts': 'export class LRU { get() { return 1; } }\nexport class Other { get() { return 2; } }\n',
      'src/line.ts': [
        "import { LRU } from './cache';",
        'const cache = new LRU();',
        `${pad} const Widget = class Widget { run(cache: any) { return cache.get(); } }; export function after() { return cache.get(); }`,
        `${pad} export const Second = class Second { walk() { return cache.get(); } }; cache.get();`,
        '',
      ].join('\n'),
    });
    const file = cg!.getNodesInFile('src/line.ts').find((n) => n.kind === 'file')!;
    expect(cg!.getOutgoingEdges(file.id).filter((e) => e.kind === 'calls').map((e) => cg!.getNode(e.target)!.qualifiedName)).toContain('LRU::get');
  }, 120_000);

  it('reads a holder as one call alone would: the last of a key, a spread, and a function inside a member', async () => {
    const filler = Array.from({ length: 100 }, (_, i) => `  pad${i}() { return ${i}; },`).join('\n');
    await index({
      'src/api.js': [
        'const rest = {};',
        'export const twice = {',
        filler,
        '  run() { return 1; },',
        '  run() { return 2; },',
        '};',
        'export const hidden = {',
        '  gone() { return 1; },',
        '  ...rest,',
        '  kept() { function inner() { return 3; } return inner(); },',
        '};',
        'export function a() { return twice.run(); }',
        'export function b() { return hidden.gone(); }',
        'export function c() { return hidden.kept(); }',
        'export function d() { return hidden.inner(); }',
        '',
      ].join('\n'),
    });
    expect(callsOf('a')).toEqual(['twice::run:104']);
    expect(callsOf('b').filter((c) => c.includes('gone'))).toEqual([]);
    expect(callsOf('c')).toEqual(['hidden::kept:109']);
    expect(callsOf('d').filter((c) => c.includes('inner'))).toEqual([]);
  }, 120_000);
});
