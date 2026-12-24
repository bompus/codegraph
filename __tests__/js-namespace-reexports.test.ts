/**
 * JS/TS module namespaces handed on by name, and `export *` barrels:
 * - a name a module exports as a module namespace — `export * as ns3 from
 *   './schemas'`, or zod's `import * as z from './external'; export { z }` —
 *   is that module where another file imports it by name, so `z.ipv4()`
 *   after `import { z } from './index'` is the module's `ipv4`, as after
 *   `import * as z` (#2951);
 * - through a barrel of several `export *` lines, a module's own export of a
 *   name answers before a member of an object another module exports, in
 *   whichever order the lines come (#3233).
 */

import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

let tempDir: string;
let cg: CodeGraph | null = null;

async function index(files: Record<string, string>): Promise<void> {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-ns-reexport-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(tempDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  cg = await CodeGraph.init(tempDir, { index: true });
}

/** The calls made by the function with this name, as `kind qualifiedName (file:line)`. */
function callsFrom(name: string): string[] {
  const from = cg!.getNodesByKind('function').find((n) => n.name === name);
  expect(from, `${name} should be indexed`).toBeDefined();
  return cg!.getOutgoingEdges(from!.id).filter((e) => e.kind === 'calls')
    .map((e) => { const t = cg!.getNode(e.target)!; return `${t.kind} ${t.qualifiedName} (${t.filePath}:${t.startLine})`; })
    .sort();
}

afterEach(() => {
  cg?.close();
  cg = null;
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
});

const SCHEMAS = {
  'schemas.ts':
    'export interface ZodString { ipv4(): this; nope(): this; }\n' +
    'export function ipv4(): ZodString { return null as any; }\n',
  'external.ts': 'export * from "./schemas.js";\n',
  'index.ts': 'import * as z from "./external.js";\nexport { z };\n',
  'index2.ts': 'import * as ns from "./schemas.js";\nexport { ns };\n',
  'index3.ts': 'export * as ns3 from "./schemas.js";\n',
  'outer.ts': 'export { z } from "./index.js";\n',
};

describe('a module namespace imported by name (#2951)', () => {
  it('is the module, as a namespace import of it is', async () => {
    await index({
      ...SCHEMAS,
      'b.ts': 'import * as z from "./external.js";\nexport function fb() { z.ipv4(); }\n',
      'a.ts': 'import { z } from "./index.js";\nexport function fa() { z.ipv4(); }\n',
      'c.ts': 'import { ns } from "./index2.js";\nexport function fc() { ns.ipv4(); }\n',
      'd.ts': 'import { ns3 } from "./index3.js";\nexport function fd() { ns3.ipv4(); }\n',
      'e.ts': 'import { z } from "./outer.js";\nexport function fe() { z.ipv4(); }\n',
    });
    for (const fn of ['fb', 'fa', 'fc', 'fd', 'fe']) {
      expect(callsFrom(fn), fn).toEqual(['function ipv4 (schemas.ts:2)']);
    }
  });

  it('links no method of another type to a member the module does not export', async () => {
    await index({
      ...SCHEMAS,
      'a.ts': 'import { z } from "./index.js";\nexport function fa() { z.nope(); }\n',
    });
    expect(callsFrom('fa')).toEqual([]);
  });
});

const FX = {
  'fx/deaf.ts': 'export const DEAF = {\n  log: async () => undefined,\n  mark: async () => undefined,\n}\n',
  'fx/mark.ts': 'export const mark = (entry: unknown): string => String(entry)\n',
};

describe('an export * barrel (#3233)', () => {
  it('answers with a module\'s own export before an object\'s same-named method', async () => {
    await index({
      ...FX,
      'fx/index.ts': "export * from './deaf.js'\nexport * from './mark.js'\n",
      'c.ts': "import { mark } from './fx'\nexport function useNamed() { return mark(1) }\n",
      'd.ts': "import * as NS from './fx'\nexport function useNs() { return NS.mark(1) }\n",
    });
    expect(callsFrom('useNamed')).toEqual(['function mark (fx/mark.ts:1)']);
    expect(callsFrom('useNs')).toEqual(['function mark (fx/mark.ts:1)']);
  });

  it('does so through `export * as default from` a barrel of itself', async () => {
    await index({
      ...FX,
      'fx/index.ts': "export * from './deaf.js'\nexport * from './mark.js'\nexport * as default from '.'\n",
      'e.ts': "import Fixtures from './fx'\nexport function useDefault() { return Fixtures.mark(1) }\n",
    });
    expect(callsFrom('useDefault')).toEqual(['function mark (fx/mark.ts:1)']);
  });

  it('still answers with a member when no module exports the name itself', async () => {
    await index({
      'fx/deaf.ts': 'export const DEAF = {\n  mark: async () => undefined,\n}\nexport const { mark } = DEAF\n',
      'fx/log.ts': 'export const log = (s: string): void => {}\n',
      'fx/index.ts': "export * from './log.js'\nexport * from './deaf.js'\n",
      'c.ts': "import { mark } from './fx'\nexport function useNamed() { return mark(1) }\n",
    });
    expect(callsFrom('useNamed')).toEqual(['function DEAF::mark (fx/deaf.ts:2)']);
  });
});

describe("the fork's own cases", () => {
  it('follows a namespace under a new name, as the default export, and through barrels that name each other', async () => {
    await index({
      'mark.ts': 'export function mark() { return 1; }\n',
      'decoy.ts': 'export class Decoy { mark() {} low() {} gone() {} }\n',
      'renamed.ts': 'import * as z from "./mark.js";\nexport { z as v4 };\n',
      'default.ts': 'export * as default from "./mark.js";\n',
      'a.ts': 'export * as z from "./b.js";\n',
      'b.ts': 'export * as y from "./a.js";\nexport * from "./a.js";\nexport function low() { return 2; }\n',
      'use.ts':
        'import { v4 as q } from "./renamed.js";\nimport M from "./default.js";\nimport { z } from "./a.js";\n' +
        'export function renamed() { q.mark(); }\nexport function asDefault() { M.mark(); }\nexport function cycle() { z.low(); z.gone(); }\n',
    });
    expect(callsFrom('renamed')).toEqual(['function mark (mark.ts:1)']);
    expect(callsFrom('asDefault')).toEqual(['function mark (mark.ts:1)']);
    expect(callsFrom('cycle')).toEqual(['function low (b.ts:3)']);
  });

  it.each([
    ['named line first', "export { mark } from './deaf.js'\nexport * from './mark.js'\n"],
    ['star line first', "export * from './mark.js'\nexport { mark } from './deaf.js'\n"],
  ])('answers with what a barrel exports by name before what a star line hands on: %s', async (_, barrel) => {
    await index({
      'deaf.ts': 'export const DEAF = { mark() { return 1; } };\nexport const { mark } = DEAF;\n',
      'mark.ts': 'export function mark() { return 2; }\n',
      'index.ts': barrel,
      'use.ts': "import { mark } from './index.js'\nexport function use() { return mark(); }\n",
    });
    expect(callsFrom('use')).toEqual(['function DEAF::mark (deaf.ts:1)']);
  });

  it('takes a namespace a barrel exports by name before an object of the name behind a star line', async () => {
    await index({
      'object.ts': 'export const z = { fn() { return 2; } };\n',
      'module.ts': 'export function fn() { return 1; }\n',
      'as.ts': "export * from './object.js'\nexport * as z from './module.js'\n",
      'clause.ts': "import * as z from './module.js'\nexport * from './object.js'\nexport { z }\n",
      'handed.ts': "export * from './object.js'\nexport { z } from './as.js'\n",
      'use.ts':
        "import { z as a } from './as.js'\nimport { z as b } from './clause.js'\nimport { z as c } from './handed.js'\n" +
        'export function use() { a.fn(); b.fn(); c.fn(); }\n',
    });
    const fn = 'function fn (module.ts:1)';
    expect(callsFrom('use')).toEqual([fn, fn, fn]);
  });

  it('lets a real export win among star lines when one of them leads to a member through a named line', async () => {
    const files = (barrel: string) => ({
      'deaf.ts': 'export const DEAF = { mark() { return 1; } };\nexport const { mark } = DEAF;\n',
      'mid.ts': "export { mark } from './deaf.js'\n",
      'real.ts': 'export function mark() { return 2; }\n',
      'first.ts': "export * from './mid.js'\nexport * from './real.js'\n",
      'last.ts': "export * from './real.js'\nexport * from './mid.js'\n",
      'only.ts': "export * from './mid.js'\n",
      'use.ts': `import { mark } from './${barrel}.js'\nexport function use() { return mark(); }\n`,
    });
    for (const [barrel, target] of [['first', 'function mark (real.ts:1)'], ['last', 'function mark (real.ts:1)'], ['only', 'function DEAF::mark (deaf.ts:1)']]) {
      await index(files(barrel!));
      expect(callsFrom('use'), barrel).toEqual([target]);
      cg!.close();
      fs.rmSync(tempDir!, { recursive: true, force: true });
    }
  });

  it('finds a namespace behind any number of star lines, and not where a parameter or a local has its name', async () => {
    const leaves = Array.from({ length: 40 }, (_, i) => `leaf${i}`);
    await index({
      ...Object.fromEntries(leaves.map((leaf, i) => [`${leaf}.ts`, `export function own${i}() { return ${i}; }\n`])),
      'impl.ts': 'export function fn() { return 1; }\n',
      'schemas.ts': "export * as sub from './impl.js'\n",
      'index.ts': "import * as z from './schemas.js'\nexport { z }\n",
      'wide.ts': `${leaves.map((leaf) => `export * from './${leaf}.js'\n`).join('')}export * from './schemas.js'\n`,
      'use.ts':
        "import * as ST from './wide.js'\nimport { z } from './index.js'\n" +
        'export function wide() { ST.sub.fn(); }\nexport function outer() { z.sub.fn(); }\n' +
        'export function param(z: any) {\n  z.sub.fn();\n}\nexport function local() {\n  const z = load();\n  z.sub.fn();\n}\n',
    });
    for (const caller of ['wide', 'outer']) expect(callsFrom(caller), caller).toEqual(['function fn (impl.ts:1)']);
    for (const caller of ['param', 'local']) expect(callsFrom(caller), caller).toEqual([]);
  });

  it('goes through a namespace inside a namespace, however either is exported', async () => {
    await index({
      'impl.ts': 'export function fn() { return 1; }\n',
      'decoy.ts': 'export class Decoy { fn() {} }\n',
      'schemas.ts': "export * as sub from './impl.js'\n",
      'index.ts': "import * as z from './schemas.js'\nexport { z }\n",
      'default.ts': "export * as default from './schemas.js'\n",
      'barrel.ts': "export { sub } from './schemas.js'\n",
      'star.ts': "export * from './schemas.js'\n",
      'use.ts':
        "import { z } from './index.js'\nimport M from './default.js'\nimport * as NS from './barrel.js'\nimport * as ST from './star.js'\n" +
        'export function named() { z.sub.fn(); }\nexport function asDefault() { M.sub.fn(); }\n' +
        'export function barrel() { NS.sub.fn(); }\nexport function star() { ST.sub.fn(); }\nexport function missing() { z.sub.gone(); }\n',
    });
    for (const caller of ['named', 'asDefault', 'barrel', 'star']) expect(callsFrom(caller), caller).toEqual(['function fn (impl.ts:1)']);
    expect(callsFrom('missing')).toEqual([]);
  });

  it('follows a namespace a file imports by name or as a default and exports again', async () => {
    await index({
      'impl.ts': 'export function fn() { return 1; }\n',
      'decoy.ts': 'export const sub = { fn() { return 2; } };\n',
      'schemas.ts': "export * as sub from './impl.js'\n",
      'whole.ts': "import * as z from './impl.js'\nexport default z\n",
      'named.ts': "import { sub } from './schemas.js'\nexport { sub }\n",
      'twice.ts': "import { sub } from './named.js'\nexport { sub as again }\n",
      'default.ts': "import sub from './whole.js'\nexport { sub }\n",
      'to-default.ts': "import { sub } from './schemas.js'\nexport default sub\n",
      // Exported here by name, so the star line's object of that name isn't it.
      'star.ts': "import { sub } from './schemas.js'\nexport { sub }\nexport * from './decoy.js'\n",
      // Two files that import the name from each other end at nothing.
      'loop-a.ts': "import { sub } from './loop-b.js'\nexport { sub }\n",
      'loop-b.ts': "import { sub } from './loop-a.js'\nexport { sub }\n",
      'use.ts': [
        "import { sub as a } from './named.js'", "import { again as b } from './twice.js'", "import { sub as c } from './default.js'",
        "import d from './to-default.js'", "import { sub as e } from './star.js'", "import * as NS from './named.js'", "import { sub as g } from './loop-a.js'",
        'export function named() { a.fn(); }', 'export function twice() { b.fn(); }', 'export function fromDefault() { c.fn(); }',
        'export function toDefault() { d.fn(); }', 'export function star() { e.fn(); }', 'export function inside() { NS.sub.fn(); }',
        'export function loop() { g.fn(); }', 'export function missing() { a.gone(); }', '',
      ].join('\n'),
    });
    for (const caller of ['named', 'twice', 'fromDefault', 'toDefault', 'star', 'inside']) expect(callsFrom(caller), caller).toEqual(['function fn (impl.ts:1)']);
    expect(callsFrom('loop')).toEqual([]);
    expect(callsFrom('missing')).toEqual([]);
  });

  it.each([
    'module.exports = function cast (o) { return o }\n',
    'exports = module.exports = function cast (o) { return o }\n',
    'module.exports = function * cast (o) { yield o }\n',
  ])('calls the function a CommonJS module is: %s', async (source) => {
    await index({
      'odd-name.js': source,
      'other.js': 'exports.cast = function cast () { return 0 }\n',
      'use.js': "const convert = require('./odd-name')\nfunction build () { return convert(2) }\nmodule.exports = build\n",
    });
    expect(callsFrom('build')).toEqual(['function cast (odd-name.js:1)']);
  });
});
