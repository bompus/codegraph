/**
 * On a large project a sync hands most synthesis passes to two worker threads.
 * They have no snapshot of the index for a native resolver, and must not open
 * one on the live file, so a pass that asks for it runs on the main thread.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Worker } from 'node:worker_threads';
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
    const ran: string[] = [];
    const beside = await withWorkers((pool) => {
      const run = pool.runSynthPass.bind(pool);
      pool.runSynthPass = async (name) => {
        const result = await run(name);
        ran.push(name);
        return result;
      };
      return synthesize(pool);
    });
    // The heaviest passes, on the workers and not in a retry here.
    expect(ran).toEqual(expect.arrayContaining(['jsxEdges', 'tierEdges']));
    const by = new Set(alone.edges!.map((e) => e.metadata?.synthesizedBy));
    expect([...by]).toEqual(expect.arrayContaining(['jsx-render', 'const-alias', 'http-client']));
    expect(beside.edges).toEqual(alone.edges);
    expect([...beside.tagReads!].sort()).toEqual([...alone.tagReads!].sort());
    expect(alone.tagReads!.size).toBeGreaterThan(0);
  }, 60_000);

  it('refuses a pass that needs the native resolver', async () => {
    await withWorkers((pool) => expect(pool.runSynthPass('constAliasEdges')).rejects.toThrow(/native resolver/));
    expect(SYNTH_PASSES.filter((p) => p.kernel).map((p) => p.name)).toEqual(['constAliasEdges', 'cppTemplateEdges', 'reactRouterLinkEdges']);
  }, 60_000);

  it('runs every pass itself, one at a time, when the workers fail', async () => {
    const alone = await synthesize(null);
    const pool = { size: 2, hasKernel: false, runSynthPass: () => Promise.reject(new Error('gone')) };
    let running = 0;
    let most = 0;
    const runs = SYNTH_PASSES.map((pass) => {
      const run = pass.run;
      return vi.spyOn(pass, 'run').mockImplementation(async (...args) => {
        most = Math.max(most, ++running);
        try {
          return await run(...args);
        } finally {
          running--;
        }
      });
    });
    try {
      expect((await synthesize(pool as unknown as ResolverPool)).edges).toEqual(alone.edges);
    } finally {
      for (const spy of runs) spy.mockRestore();
    }
    expect(most).toBe(1);
  }, 60_000);

  it('waits for the other worker to end before it runs what a dead one left', async () => {
    const alone = await synthesize(null);
    await withWorkers(async (pool) => {
      await pool.ready();
      const workers = (pool as unknown as { workers: Array<{ worker: Worker }> }).workers.map((w) => w.worker);
      let alive = workers.length;
      for (const worker of workers) worker.once('exit', () => { alive--; });
      const jsx = SYNTH_PASSES.find((p) => p.name === 'jsxEdges')!;
      const run = jsx.run;
      const aliveAtRetry: number[] = [];
      const spy = vi.spyOn(jsx, 'run').mockImplementation((...args) => {
        aliveAtRetry.push(alive);
        return run(...args);
      });
      const send = pool.runSynthPass.bind(pool);
      pool.runSynthPass = (name) => {
        const sent = send(name);
        // What a dead worker does to the pool, without ending one by force, which can crash Windows (worker-teardown.ts).
        if (name === 'jsxEdges') (pool as unknown as { fail(err: Error): void }).fail(new Error('a worker died'));
        return sent;
      };
      try {
        expect((await synthesize(pool)).edges).toEqual(alone.edges);
      } finally {
        spy.mockRestore();
      }
      expect(aliveAtRetry).toEqual([0]);
    });
  }, 60_000);

  it('takes a skip list longer than a call has room for arguments', async () => {
    const skips = Array.from({ length: 200_000 }, (_, i): [string, string, string] => ['jsxEdges', `f${i}.ts`, 'h']);
    const sent: string[] = [];
    const pool = { size: 2, hasKernel: false, runSynthPass: async (name: string) => { sent.push(name); return { edges: [], ms: 0, skips: name === 'jsxEdges' ? skips : [] }; } };
    const jsx = vi.spyOn(SYNTH_PASSES.find((p) => p.name === 'jsxEdges')!, 'run');
    const save = vi.spyOn(queries, 'saveSynthSkips').mockImplementation(() => undefined);
    try {
      await synthesize(pool as unknown as ResolverPool);
      expect(jsx).not.toHaveBeenCalled();
      expect(save.mock.calls[0]![1].length).toBeGreaterThanOrEqual(200_000);
    } finally {
      jsx.mockRestore();
      save.mockRestore();
    }
    expect(sent).toContain('jsxEdges');
  }, 60_000);

  it('ends only once the workers have, when a pass of its own fails', async () => {
    let settled = 0;
    let sent = 0;
    const pool = {
      size: 2,
      hasKernel: false,
      runSynthPass: () => new Promise((_resolve, reject) => {
        sent++;
        setTimeout(() => { settled++; reject(new Error('gone')); }, 50);
      }),
    };
    const own = vi.spyOn(SYNTH_PASSES.find((p) => p.name === 'constAliasEdges')!, 'run').mockRejectedValue(new Error('no kernel'));
    try {
      await expect(synthesize(pool as unknown as ResolverPool)).rejects.toThrow('no kernel');
    } finally {
      own.mockRestore();
    }
    expect(sent).toBe(4);
    expect(settled).toBe(4);
  }, 60_000);
});
