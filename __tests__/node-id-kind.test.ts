/**
 * An id that begins with a kind's name is a node of that kind. The breadth-first
 * walk leans on it: out of a node with many edges it leaves unread the stretches
 * of the edge index that hold the kinds it was not asked for
 * (QueryBuilder.getOutgoingEdgesToKinds). Pinned here: the rule, over every
 * fixture, and that such a walk returns what reading every edge returns.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import type { QueryBuilder } from '../src/db/queries';
import { GraphTraverser } from '../src/graph/traversal';
import { NODE_KINDS, type EdgeKind, type Node, type NodeKind, type Subgraph, type TraversalOptions } from '../src/types';

describe('node ids and the walk', () => {
  let dir: string;
  let cg: CodeGraph | undefined;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-node-id-')); });
  afterEach(() => { cg?.close(); cg = undefined; fs.rmSync(dir, { recursive: true, force: true }); });

  const index = async (files: Record<string, string>) => {
    for (const [rel, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), body);
    }
    const g = cg = await CodeGraph.init(dir, { index: true });
    const nodes = NODE_KINDS.flatMap((kind) => g.getNodesByKind(kind));
    const queries = (g as unknown as { queries: QueryBuilder }).queries;
    // The same walk over the same queries, reading every edge.
    const plain = new GraphTraverser(new Proxy(queries, {
      get(target, property) {
        if (property === 'getOutgoingEdgesToKinds') return (id: string, kinds?: EdgeKind[]) => target.getOutgoingEdges(id, kinds);
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }));
    const shown = (sub: Subgraph) => ({ nodes: [...sub.nodes.keys()], edges: sub.edges });
    const walk = (from: Node, options: TraversalOptions) => {
      const got = shown(g.traverse(from.id, options));
      expect(got, `${from.name} ${JSON.stringify(options)}`).toEqual(shown(plain.traverseBFS(from.id, options)));
      return got;
    };
    const one = (name: string): Node => {
      const found = nodes.filter((n) => n.name === name && n.kind !== 'import');
      expect(found, name).toHaveLength(1);
      return found[0]!;
    };
    return { g, nodes, queries, walk, one };
  };
  const lines = (count: number, unit: (i: number) => string) => Array.from({ length: count }, (_, i) => unit(i)).join('\n');
  const expectIdsTellTheirKind = (nodes: Node[]) => expect(nodes.filter((n) =>
    NODE_KINDS.some((kind) => n.id.startsWith(`${kind}:`) && n.kind !== kind)).map((n) => `${n.kind} ${n.id}`)).toEqual([]);

  it('an id that begins with a kind is a node of that kind, in every language the fixtures hold', async () => {
    fs.cpSync(path.join(__dirname, 'fixtures'), path.join(dir, 'fixtures'), { recursive: true });
    const { nodes } = await index({});
    expect(nodes.length).toBeGreaterThan(5000);
    expect(new Set(nodes.map((n) => n.language)).size).toBeGreaterThanOrEqual(15);
    expectIdsTellTheirKind(nodes);
  }, 120_000);

  it('a walk out of a wide declaration returns what reading every edge returned', async () => {
    const { g, queries, walk, one } = await index({
      'model.ts': `export class Model {\n${lines(700, (i) => (i % 2 ? `  field${i} = ${i};` : `  method${i}() { return this.method${Math.max(0, i - 2)}(); }`))}\n}\nexport function build() { return new Model(); }\n`,
      'kinds.ts': `export enum Kind {\n${lines(700, (i) => `  K${i} = ${i},`)}\n}\n`,
    });
    const declarations: NodeKind[] = ['file', 'class', 'function', 'method', 'enum'];
    for (const start of ['Model', 'method100', 'field101', 'Kind', 'K5', 'build']) {
      for (const options of [
        { direction: 'both', nodeKinds: declarations, limit: 20, maxDepth: 1 },
        { direction: 'both', nodeKinds: declarations, edgeKinds: ['contains', 'calls'], limit: 2000, maxDepth: 3 },
        { direction: 'outgoing', nodeKinds: ['property', 'field', 'enum_member'], limit: 5000, maxDepth: 1 },
        { direction: 'both', limit: 300, maxDepth: 2 },
      ] as TraversalOptions[]) walk(one(start), options);
    }
    // Past the bound, edges to the kinds not asked for are not read; under it, all are.
    expect(queries.getOutgoingEdgesToKinds(one('Kind').id, undefined, declarations)).toEqual([]);
    expect(queries.getOutgoingEdgesToKinds(one('Model').id, undefined, ['method'])).toHaveLength(350);
    expect(queries.getOutgoingEdgesToKinds(one('build').id, undefined, ['field'])).toEqual(g.getOutgoingEdges(one('build').id));
  }, 60_000);

  it("a walk reads the edges to what a bridge made, whose ids begin with no kind's name", async () => {
    const { nodes, walk, one } = await index({
      'package.json': '{"name":"big","dependencies":{"expo":"^51.0.0","expo-modules-core":"^1.12.0"}}\n',
      'ios/BigModule.swift': `import ExpoModulesCore\n\npublic class BigModule: Module {\n  public func definition() -> ModuleDefinition {\n    Name("Big")\n${lines(300, (i) => `    AsyncFunction("fn${i}") { (x: Int) -> Int in\n      return x\n    }`)}\n  }\n}\n`,
      'src/use.ts': `import { requireNativeModule } from 'expo-modules-core';\n\nconst Big = requireNativeModule('Big');\n\nexport function use() {\n${lines(300, (i) => `  Big.fn${i}(1);`)}\n}\n`,
    });
    expect(nodes.filter((n) => n.id.startsWith('expo-module:')).length).toBeGreaterThanOrEqual(300);
    expectIdsTellTheirKind(nodes);
    const reached = walk(one('use'), { direction: 'outgoing', nodeKinds: ['method'], limit: 1000, maxDepth: 1 });
    expect(reached.nodes.filter((id) => id.startsWith('expo-module:'))).toHaveLength(300);
  }, 60_000);

  it('a walk keeps the methods of a CFML component, whose ids say function', async () => {
    const { walk, one } = await index({
      'Big.cfc': `<cfcomponent>\n<cfscript>\n${lines(300, (i) => `function m${i}() { return ${i}; }`)}\n</cfscript>\n</cfcomponent>\n`,
    });
    expect(walk(one('Big'), { direction: 'outgoing', nodeKinds: ['method'], limit: 1000, maxDepth: 1 }).nodes).toHaveLength(301);
  }, 60_000);
});
