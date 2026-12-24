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
});
