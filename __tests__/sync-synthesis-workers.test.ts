/**
 * On a large project a sync hands most synthesis passes to two worker threads.
 * They have no snapshot of the index for a native resolver, and must not open
 * one on the live file, so a pass that asks for it runs on the main thread.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodeGraph } from '../src';
import { ReferenceResolver } from '../src/resolution';
import { ResolverPool } from '../src/resolution/resolver-pool';
import { SYNTH_PASSES, synthesizeCallbackEdges, type SynthesisOutput } from '../src/resolution/callback-synthesizer';
import type { DatabaseConnection } from '../src/db';
import type { QueryBuilder } from '../src/db/queries';

const FILES: Record<string, string> = {
  'package.json': '{ "name": "app", "dependencies": { "react": "19", "express": "5" } }',
  'src/ui/index.ts': "export { Button } from './Button';\n",
  'src/ui/Button.tsx': 'export function Button() { return <button />; }\n',
  'src/App.tsx': "import { Button } from './ui';\nexport function App() { return <main><Button /></main>; }\n",
  'src/fns.ts': "export function join(a: string) { return a; }\n",
  'src/alias.ts': "import * as fns from './fns';\nexport const late = fns.join;\nexport const run = () => late('x');\n",
  'src/server.ts': "import express from 'express';\nconst app = express();\nfunction listUsers(req, res) { res.json([]); }\napp.get('/api/users', listUsers);\n",
  'src/client.ts': "export async function loadUsers() { return fetch('/api/users'); }\n",
  'src/bus.ts': "import { EventEmitter } from 'events';\nexport const bus = new EventEmitter();\nexport function onSaved() { return 1; }\nbus.on('saved', onSaved);\nexport function save() { bus.emit('saved'); }\n",
};

describe('synthesis passes of a sync on worker threads', () => {
  let root: string;
  let cg: CodeGraph;
  let queries: QueryBuilder;
  let dbPath: string;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-synth-workers-'));
    for (const [file, content] of Object.entries(FILES)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), content);
    }
    cg = await CodeGraph.init(root, { index: true });
    const inside = cg as unknown as { queries: QueryBuilder; db: DatabaseConnection };
    queries = inside.queries;
    dbPath = queries.getDatabasePath()!;
  }, 60_000);

  afterAll(() => {
    cg?.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  async function synthesize(pool: ResolverPool | null): Promise<SynthesisOutput> {
    const resolver = new ReferenceResolver(root, queries);
    resolver.initialize(false);
    const emitted: SynthesisOutput = { tagReads: new Set() };
    try {
      await synthesizeCallbackEdges(queries, resolver.getResolutionContext(), undefined, pool, undefined, emitted);
    } finally {
      resolver.closeKernel();
    }
    return emitted;
  }

  async function withWorkers<T>(run: (pool: ResolverPool) => Promise<T>): Promise<T> {
    const pool = ResolverPool.spawn(2)!;
    pool.open(dbPath, root, null, false);
    try {
      return await run(pool);
    } finally {
      await pool.destroy();
    }
  }

  it('emits the same edges in the same order, and the same files tags are read through', async () => {
    const alone = await synthesize(null);
    const beside = await withWorkers(synthesize);
    const by = new Set(alone.edges!.map((e) => e.metadata?.synthesizedBy));
    expect([...by]).toEqual(expect.arrayContaining(['jsx-render', 'const-alias', 'http-client']));
    expect(beside.edges).toEqual(alone.edges);
    expect([...beside.tagReads!].sort()).toEqual([...alone.tagReads!].sort());
    expect(alone.tagReads!.size).toBeGreaterThan(0);
  }, 60_000);

  it('refuses a pass that needs the native resolver', async () => {
    await withWorkers((pool) => expect(pool.runSynthPass('constAliasEdges')).rejects.toThrow(/native resolver/));
    expect(SYNTH_PASSES.filter((p) => p.kernel).map((p) => p.name)).toEqual(['goFuncFieldEdges', 'constAliasEdges']);
  }, 60_000);

  it('runs every pass itself when the workers fail', async () => {
    const alone = await synthesize(null);
    const pool = { size: 2, hasKernel: false, runSynthPass: () => Promise.reject(new Error('gone')) };
    const beside = await synthesize(pool as unknown as ResolverPool);
    expect(beside.edges).toEqual(alone.edges);
  }, 60_000);
});
