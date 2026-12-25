/**
 * `import('./m').then(({ encode }) => encode(x))`: the callback's parameter
 * destructures the module, so its names are the module's exports, as
 * `const { encode } = await import('./m')` has them.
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-dynamic-import-then-'));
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

/** `caller -kind-> file:name` for every call and instantiation out of `file`. */
function linksFrom(graph: CodeGraph, file: string): string[] {
  const out: string[] = [];
  for (const node of graph.getNodesInFile(file)) {
    for (const e of graph.getOutgoingEdges(node.id)) {
      if (e.kind !== 'calls' && e.kind !== 'instantiates') continue;
      const target = graph.getNode(e.target)!;
      out.push(`${node.name} -${e.kind}-> ${target.filePath}:${target.name}`);
    }
  }
  return out.sort();
}

describe('a name taken from a dynamic import in then()', () => {
  it("links to that module's export, never a namesake", async () => {
    const graph = await index({
      'lib/a.ts': 'export function encode() { return 1; }\nexport function pack() { return 2; }\n',
      'lib/b.ts': 'export function encode() { return 3; }\nexport function pack() { return 4; }\nexport function other() { return 5; }\n',
      'use.ts':
        "export function one() { return import('./lib/a').then(({ encode, pack: p }) => encode() + p()); }\n" +
        "export function two() { return import('./lib/b').then(function ({ encode }) { return encode(); }); }\n" +
        // A default, and a promise of something else, bind a parameter: no project function.
        "export function three() { return import('./lib/a').then(({ other = null }) => other()); }\n" +
        'export function four(x) { return load(x).then(({ other }) => other()); }\n',
      // Each function's own import of the name, not the file's first.
      'await.ts':
        "export async function first() { const { encode } = await import('./lib/a'); return encode(); }\n" +
        "export async function second() { const { encode } = await import('./lib/b'); return encode(); }\n",
    });
    expect(linksFrom(graph, 'use.ts')).toEqual([
      'one -calls-> lib/a.ts:encode', 'one -calls-> lib/a.ts:pack', 'two -calls-> lib/b.ts:encode',
    ]);
    expect(linksFrom(graph, 'await.ts')).toEqual(['first -calls-> lib/a.ts:encode', 'second -calls-> lib/b.ts:encode']);
  }, 120_000);

  it('is nothing when the module lacks the export, and each function takes the export it names', async () => {
    const graph = await index({
      'lib/a.ts': 'export function a() { return 1; }\nexport function b() { return 2; }\n',
      'lib/other.ts': 'export function other() { return 3; }\n',
      // Not found as a node, yet exported: the name match still answers.
      'mail/mailer.js': 'module.exports = class Mailer { send() {} };\n',
      'mail/index.js': "exports.Mailer = require('./mailer');\n",
      'forwarded.ts':
        "import { serve } from 'pkg';\nexport default serve('mail', () => {\n  const { Mailer } = require('./mail');\n  return new Mailer();\n});\n",
      // Named in the module, never exported.
      'lib/named.ts': "// other\nimport { other } from './other';\nexport function own() { return other(); }\n",
      'named.ts': "export function named() { return import('./lib/named').then(({ other }) => other()); }\n",
      'missing.ts':
        "export function one() { return import('./lib/a').then(({ other }) => other()); }\n" +
        "export async function two() { const { other } = await import('./lib/a'); return other(); }\n",
      'View.vue': "<template><p /></template>\n<script setup>\nfunction load() {\n  return import('./lib/a').then(({ other }) => other());\n}\n</script>\n",
      'same.ts':
        "export function first() { return import('./lib/a').then(({ a: fn }) => fn()); }\n" +
        "export function second() { return import('./lib/a').then(({ b: fn }) => fn()); }\n" +
        "export async function third() { const { a: fn } = await import('./lib/a'); return fn(); }\n" +
        "export async function fourth() { const { b: fn } = await import('./lib/a'); return fn(); }\n",
    });
    expect(linksFrom(graph, 'missing.ts')).toEqual([]);
    expect(linksFrom(graph, 'named.ts')).toEqual([]);
    expect(linksFrom(graph, 'forwarded.ts')).toEqual(['forwarded.ts -instantiates-> mail/mailer.js:Mailer']);
    expect(linksFrom(graph, 'View.vue').filter((l) => l.includes('other'))).toEqual([]);
    expect(linksFrom(graph, 'same.ts')).toEqual([
      'first -calls-> lib/a.ts:a', 'fourth -calls-> lib/a.ts:b', 'second -calls-> lib/a.ts:b', 'third -calls-> lib/a.ts:a',
    ]);
  }, 120_000);

  it('binds the name in its callback or function alone', async () => {
    const graph = await index({
      'lib/a.ts': 'export function encode() { return 1; }\n',
      'own.ts':
        "export function load() { return import('./lib/a').then(({ encode }) => encode()); }\n" +
        'export function run() { return encode(); }\nfunction encode() { return 2; }\n',
      'unbound.ts':
        "export async function load() {\n  const { encode } = await import('./lib/a');\n  return encode();\n}\n" +
        'export function run() { return encode(); }\n',
      'plain.ts': 'export function run() { return encode(); }\n',
      // A `var` in a module's own block is the module's.
      'hoisted.js': "try {\n  var a = require('./lib/a');\n} catch (e) {}\nfunction run() { return a.encode(); }\n",
      // A field's class, required where the field is set and asked for elsewhere.
      'mailer.js': 'class Mailer {\n  send() {}\n}\nmodule.exports = Mailer;\n',
      'service.js':
        "class Service {\n  constructor() {\n    const Emails = require('./mailer');\n    this.emails = new Emails();\n  }\n" +
        '  notify() { this.emails.send(); }\n}\nmodule.exports = Service;\n',
      'decoy.js': 'class Decoy {\n  send() {}\n}\nmodule.exports = Decoy;\n',
      // The module's import outside the function, the function's inside it.
      'lib/b.ts': 'export function encode() { return 3; }\n',
      'both.ts':
        "import { encode } from './lib/b';\n" +
        "export function load() { return import('./lib/a').then(({ encode }) => encode()); }\n" +
        'export function run() { return encode(); }\n',
    });
    expect(linksFrom(graph, 'own.ts')).toEqual(['load -calls-> lib/a.ts:encode', 'run -calls-> own.ts:encode']);
    // Outside the function the name is bound by nothing, as in a file with no import at all.
    const run = (file: string) => linksFrom(graph, file).filter((l) => l.startsWith('run'));
    expect(linksFrom(graph, 'unbound.ts')).toContain('load -calls-> lib/a.ts:encode');
    expect(run('unbound.ts')).toEqual(run('plain.ts'));
    expect(linksFrom(graph, 'hoisted.js')).toEqual(['run -calls-> lib/a.ts:encode']);
    expect(linksFrom(graph, 'service.js')).toContain('notify -calls-> mailer.js:send');
    expect(linksFrom(graph, 'both.ts')).toEqual(['load -calls-> lib/a.ts:encode', 'run -calls-> lib/b.ts:encode']);
  }, 120_000);

  it("is the module's export where the pattern gives it a default", async () => {
    const graph = await index({
      'lib/a.ts': 'export function encode() { return 1; }\n',
      'lib/decoy.ts': 'export function encode() { return 2; }\nexport function enc() { return 3; }\n',
      'then.ts':
        "const fallback = () => 0;\nexport function named() { return import('./lib/a').then(({ encode = fallback }) => encode()); }\n" +
        "export function renamed() { return import('./lib/a').then(({ encode: enc = fallback }) => enc()); }\n",
      'await.ts':
        "const fallback = () => 0;\nexport async function named() {\n  const { encode = fallback } = await import('./lib/a');\n  return encode();\n}\n" +
        "export async function renamed() {\n  const { encode: enc = fallback } = await import('./lib/a');\n  return enc();\n}\n",
      // Without the export the name is the default or nothing, never a namesake, the file's own included.
      'missing.ts':
        "const fallback = () => 0;\nexport function named() { return import('./lib/a').then(({ enc = fallback }) => enc()); }\n" +
        "export async function awaited() {\n  const { enc = fallback } = await import('./lib/a');\n  return enc();\n}\nfunction enc() { return 4; }\n",
      // Inside a value of the module, or among the rest, a name is no export of it.
      'nested.ts': "export function run() { return import('./lib/a').then(({ inner: { encode }, ...enc }) => encode(enc())); }\n",
    });
    for (const file of ['then.ts', 'await.ts']) {
      expect(linksFrom(graph, file), file).toEqual(['named -calls-> lib/a.ts:encode', 'renamed -calls-> lib/a.ts:encode']);
    }
    expect(linksFrom(graph, 'nested.ts')).toEqual([]);
    expect(linksFrom(graph, 'missing.ts')).toEqual([]);
  }, 120_000);

  it('takes no name inside a nested pattern, nor the rest, for an export of the module', async () => {
    const graph = await index({
      'lib/a.ts': 'export function encode() { return 1; }\nexport function rest() { return 2; }\nexport function known() { return 3; }\nexport const inner = {};\n',
      'await.ts': "export async function run() {\n  const { inner: { encode }, known, ...rest } = await import('./lib/a');\n  known();\n  return encode(rest());\n}\n",
      'top.mjs': "const { inner: { encode }, known, ...rest } = await import('./lib/a');\nexport function run() { known(); return encode(rest()); }\n",
      'imported.ts':
        "import { encode, rest } from './lib/a';\nexport async function run() {\n  const { inner: { encode }, ...rest } = await import('./lib/a');\n  return encode(rest());\n}\n" +
        'export function outside() { return encode(rest()); }\n',
      'declared.js': "function encode() { return 9; }\nfunction run() {\n  const { inner: { encode } } = require('./lib/a');\n  return encode();\n}\nmodule.exports = run;\n",
      'require.js': "function run() {\n  const { inner: { encode }, known, ...rest } = require('./lib/a');\n  known();\n  return encode(rest());\n}\nmodule.exports = run;\n",
    });
    for (const file of ['await.ts', 'top.mjs', 'require.js']) expect(linksFrom(graph, file), file).toEqual(['run -calls-> lib/a.ts:known']);
    // They hide the file's own import or function of the name, where they hold and not outside.
    expect(linksFrom(graph, 'imported.ts')).toEqual(['outside -calls-> lib/a.ts:encode', 'outside -calls-> lib/a.ts:rest']);
    expect(linksFrom(graph, 'declared.js')).toEqual([]);
  }, 120_000);

  it('is nothing without the export, whatever else has the name', async () => {
    const graph = await index({
      'lib/a.ts': 'export function known() { return 1; }\n',
      'lib/decoy.ts': 'export function other() { return 2; }\nexport function inner() { return 3; }\n',
      // The name is in the module after the exported object, or inside a member of it.
      'lib/object.js': 'module.exports = { known() { return inner("}"); } };\nfunction other() { return 2; }\n',
      'lib/spread.js': "module.exports = { ...require('./rest'), one: 1 };\n",
      'lib/rest.js': 'function spreadOut() { return 1; }\nmodule.exports = { spreadOut };\n',
      // The file's own function is not the callback's name.
      'own.ts': "export function other() {}\nexport function run() { return import('./lib/a').then(({ other }) => other()); }\n",
      // Nothing else is declared in the file.
      'alone.ts': "import('./lib/a').then(({ other }) => other());",
      'object.ts':
        "export function one() { return import('./lib/object').then(({ other }) => other()); }\n" +
        "export function two() { return import('./lib/object').then(({ inner }) => inner()); }\n",
      'spread.ts': "export function run() { return import('./lib/spread').then(({ spreadOut }) => spreadOut()); }\n",
    });
    expect(linksFrom(graph, 'own.ts')).toEqual([]);
    expect(linksFrom(graph, 'alone.ts')).toEqual([]);
    expect(linksFrom(graph, 'object.ts')).toEqual([]);
    expect(linksFrom(graph, 'spread.ts')).toEqual(['run -calls-> lib/rest.js:spreadOut']);
  }, 120_000);
});
