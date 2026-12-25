/**
 * A synthesis pass may skip a file on a later run when an earlier run dropped
 * it for reasons that depend only on its bytes (src/resolution/synth-skips.ts).
 * These pin that a sync using those skips lands exactly the synthesized edges
 * a fresh index would, after each kind of edit that could make a stale skip
 * wrong: a skipped file gaining a registry, reverting to its skipped bytes,
 * being deleted, and a build-version change.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodeGraph } from '../src';

let dir: string;
const write = (rel: string, body: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), body);
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const dbOf = (cg: CodeGraph) => (cg as any).db.db as import('node:sqlite').DatabaseSync;

const synthesized = (cg: CodeGraph): string[] =>
  (dbOf(cg).prepare(
    `SELECT s.qualified_name AS src, t.qualified_name AS tgt, e.kind AS kind, e.line AS line, e.metadata AS meta
       FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
      WHERE e.provenance = 'heuristic'
      ORDER BY 1, 2, 3, 4, 5`,
  ).all() as Array<Record<string, unknown>>).map((r) => JSON.stringify(r));

// The skips that apply now: a row whose hash no longer matches its file stays in the table but never applies.
const skipped = (cg: CodeGraph, pass: string): string[] =>
  (dbOf(cg).prepare(
    `SELECT s.path AS path FROM synth_skips s JOIN files f ON f.path = s.path AND f.content_hash = s.content_hash
      WHERE ' ' || s.passes || ' ' LIKE '% ' || ? || ' %' ORDER BY s.path`,
  ).all(pass) as Array<{ path: string }>).map((r) => r.path);
const storedRows = (cg: CodeGraph, file: string): number =>
  (dbOf(cg).prepare('SELECT COUNT(*) AS n FROM synth_skips WHERE path = ?').get(file) as { n: number }).n;

async function fresh(): Promise<string[]> {
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'synth-skips-fresh-'));
  try {
    fs.cpSync(dir, copy, { recursive: true, filter: (p) => !p.includes(`${path.sep}.codegraph`) });
    const cg = await CodeGraph.init(copy, { silent: true });
    await cg.indexAll();
    const out = synthesized(cg);
    cg.close();
    return out;
  } finally {
    fs.rmSync(copy, { recursive: true, force: true });
  }
}

const registry = (a: string, b: string, run: string): string =>
  [
    `function ${a}() { return 1; }`,
    `function ${b}() { return 2; }`,
    `const handlers = { first: ${a}, second: ${b} };`,
    `export function ${run}(name: string) {`,
    '  return handlers[name]();',
    '}',
    '',
  ].join('\n');
const REGISTRY = registry('saveItem', 'loadItem', 'runIt');
const LATER = registry('storeItem', 'fetchItem', 'goIt');
const PLAIN = 'export function helper(x: number) {\n  return x + 1;\n}\n';

describe('content-only synthesis skips', () => {
  let cg: CodeGraph;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synth-skips-'));
    write('src/registry.ts', REGISTRY);
    write('src/plain.ts', PLAIN);
    write('src/other.ts', 'export const values = [1, 2, 3];\nexport const first = values[0];\n');
    cg = await CodeGraph.init(dir, { silent: true });
    await cg.indexAll();
  });

  afterEach(() => {
    try { cg.close(); } catch { /* already closed */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('records files the registry pass dropped for their content alone', () => {
    const rows = skipped(cg, 'registryEdges');
    expect(rows).toContain('src/plain.ts');
    expect(rows).toContain('src/other.ts');
    expect(rows).not.toContain('src/registry.ts');
    expect(synthesized(cg).some((e) => e.includes('object-registry'))).toBe(true);
  });

  it('scans a skipped file again once it gains a registry, and matches a fresh index', async () => {
    write('src/plain.ts', LATER);
    await cg.sync();
    expect(synthesized(cg).filter((e) => e.includes('plain.ts') && e.includes('object-registry')).length).toBe(2);
    expect(synthesized(cg)).toEqual(await fresh());
  });

  it('matches a fresh index after reverting to the skipped bytes and after a delete', async () => {
    write('src/plain.ts', LATER);
    await cg.sync();
    write('src/plain.ts', PLAIN);
    await cg.sync();
    expect(synthesized(cg)).toEqual(await fresh());
    fs.rmSync(path.join(dir, 'src/other.ts'));
    await cg.sync();
    expect(storedRows(cg, 'src/other.ts')).toBe(0);
    expect(synthesized(cg)).toEqual(await fresh());
  });

  it('ignores skips written by a different build', async () => {
    const db = dbOf(cg);
    db.prepare("UPDATE project_metadata SET value = 'older-build' WHERE key = 'synth_skips_version'").run();
    // A wrong skip for the registry file: a different build must not apply it.
    db.prepare("INSERT OR REPLACE INTO synth_skips (path, content_hash, passes) SELECT path, content_hash, 'registryEdges' FROM files WHERE path = 'src/registry.ts'").run();
    write('src/other.ts', 'export const values = [1, 2];\n');
    await cg.sync();
    expect(synthesized(cg)).toEqual(await fresh());
    expect(skipped(cg, 'registryEdges')).not.toContain('src/registry.ts');
  });
});

describe('the list of files that feed synthesis', () => {
  let cg: CodeGraph;
  const inputs = (g: CodeGraph): string[] =>
    (dbOf(g).prepare('SELECT file_path AS path FROM synthesis_inputs ORDER BY file_path').all() as Array<{ path: string }>).map((r) => r.path);
  /** The list a sync makes by reading every file. */
  const relisted = async (): Promise<string[]> => {
    dbOf(cg).exec("DELETE FROM synthesis_inputs; UPDATE project_metadata SET value = 'relist' WHERE key = 'synthesis_pending'");
    await cg.sync();
    return inputs(cg);
  };
  const refreshes = () => vi.spyOn((cg as unknown as { resolver: { resynthesize(): Promise<number> } }).resolver, 'resynthesize');

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synthesis-inputs-'));
    write('package.json', JSON.stringify({ name: 'app', dependencies: { react: '^18' } }));
    write('src/registry.ts', REGISTRY);
    write('src/plain.ts', PLAIN);
    write('src/card.ts', "import { createElement } from 'react';\nexport default function Card() {\n  return createElement('div');\n}\n");
    write('src/index.ts', "import Card from './card';\nexport default Card;\n");
    write('src/page.tsx', "import Card from './index';\nexport function Page() {\n  return <Card />;\n}\n");
    cg = await CodeGraph.init(dir, { silent: true });
    await cg.indexAll();
  });

  afterEach(() => {
    try { cg.close(); } catch { /* already closed */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('follows each edit without reading the unchanged files, and matches a whole listing', async () => {
    expect(inputs(cg)).not.toContain('src/plain.ts');
    // The modules a tag is read through, which hold no pattern of their own.
    expect(inputs(cg)).toEqual(expect.arrayContaining(['src/card.ts', 'src/index.ts', 'src/page.tsx']));
    write('src/plain.ts', LATER);
    write('src/index.ts', "import Card from './card';\n\nexport default Card;\n");
    await cg.sync();
    expect(inputs(cg)).toEqual(expect.arrayContaining(['src/plain.ts', 'src/index.ts']));
    write('src/plain.ts', PLAIN);
    await cg.sync();
    expect(inputs(cg)).not.toContain('src/plain.ts');
    const kept = inputs(cg);
    expect(kept).toEqual(await relisted());
  });

  it('is made again by the first sync of another build, and after storing files outside a sync', async () => {
    dbOf(cg).prepare("UPDATE project_metadata SET value = 'older-build' WHERE key = 'synth_skips_version'").run();
    dbOf(cg).prepare("DELETE FROM synthesis_inputs WHERE file_path = 'src/registry.ts'").run();
    write('src/plain.ts', PLAIN + '\n');
    await cg.sync();
    expect(inputs(cg)).toContain('src/registry.ts');
    expect(inputs(cg)).not.toContain('src/plain.ts');

    write('src/registry.ts', REGISTRY + '\n');
    await cg.indexFiles(['src/registry.ts']);
    write('src/plain.ts', PLAIN);
    await cg.sync();
    expect(inputs(cg)).toContain('src/registry.ts');
  });

  it('may be empty: an edit that feeds nothing still rebuilds nothing', async () => {
    for (const file of ['src/registry.ts', 'src/card.ts', 'src/index.ts', 'src/page.tsx']) fs.rmSync(path.join(dir, file));
    await cg.sync();
    expect(inputs(cg)).toEqual([]);
    const spy = refreshes();
    write('src/plain.ts', PLAIN + '\n');
    await cg.sync();
    expect(spy).not.toHaveBeenCalled();
  });

  it('keeps a route file that a sync stores again without an edit to it', async () => {
    write('package.json', JSON.stringify({ name: 'app', dependencies: { '@solidjs/start': '^1', 'solid-js': '^1' } }));
    write('src/routes/about.tsx', 'export default function About() {\n  return <main />;\n}\n');
    await cg.sync();
    expect(inputs(cg)).toContain('src/routes/about.tsx');
    write('src/plain.ts', PLAIN + '\n');
    const result = await cg.sync();
    expect(result.changedFilePaths).toContain('src/routes/about.tsx');
    expect(inputs(cg)).toContain('src/routes/about.tsx');
    const kept = inputs(cg);
    expect(kept).toEqual(await relisted());
  });
});

describe('content-only framework detection skips', () => {
  let cg: CodeGraph;
  const routes = (g: CodeGraph): string[] =>
    (dbOf(g).prepare(
      `SELECT n.id AS id, t.qualified_name AS target FROM nodes n
         LEFT JOIN edges e ON e.source = n.id LEFT JOIN nodes t ON t.id = e.target
        WHERE n.kind = 'route' ORDER BY 1, 2`,
    ).all() as Array<Record<string, unknown>>).map((r) => JSON.stringify(r));
  const freshRoutes = async (): Promise<string[]> => {
    const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'detect-skips-fresh-'));
    try {
      fs.cpSync(dir, copy, { recursive: true, filter: (p) => !p.includes(`${path.sep}.codegraph`) });
      const g = await CodeGraph.init(copy, { silent: true });
      await g.indexAll();
      const out = routes(g);
      g.close();
      return out;
    } finally {
      fs.rmSync(copy, { recursive: true, force: true });
    }
  };

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'detect-skips-'));
    write('package.json', '{ "name": "app" }\n');
    write('src/app.ts', PLAIN);
    write('src/users.ts', 'export function listUsers() { return []; }\n');
    cg = await CodeGraph.init(dir, { silent: true });
    await cg.indexAll();
  });

  afterEach(() => {
    try { cg.close(); } catch { /* already closed */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('detects a framework a skipped file gains on sync, and matches a fresh index', async () => {
    expect(skipped(cg, 'detect:http-routing')).toContain('src/app.ts');
    expect(routes(cg)).toEqual([]);
    write('src/app.ts', [
      "import { Hono } from 'hono';",
      "import { listUsers } from './users';",
      'const app = new Hono();',
      "app.get('/users', listUsers);",
      'export default app;',
      '',
    ].join('\n'));
    await cg.sync();
    expect(routes(cg).some((r) => r.includes('/users'))).toBe(true);
    expect(routes(cg)).toEqual(await freshRoutes());
    expect(skipped(cg, 'detect:http-routing')).not.toContain('src/app.ts');
  });

  it('detects Elysia the same way where no manifest declares anything, and loads its skips', async () => {
    expect(skipped(cg, 'detect:elysia')).toContain('src/app.ts');
    write('src/app.ts', "import { Elysia } from 'elysia';\nimport { listUsers } from './users';\nexport const app = new Elysia().get('/users', listUsers);\n");
    await cg.sync();
    expect(routes(cg).some((r) => r.includes('/users'))).toBe(true);
    expect(routes(cg)).toEqual(await freshRoutes());
    expect(skipped(cg, 'detect:elysia')).not.toContain('src/app.ts');
  });
});

describe('content-only cross-tier skips', () => {
  let cg: CodeGraph;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tier-skips-'));
    write('src/store.ts', 'export const store = new Map<string, string>();\n');
    write('src/calls.ts', "import { store } from './store';\nexport function load() {\n  return store.get('/users');\n}\n");
    write('src/cache.ts', "const memo = new Map<string, number>();\nexport function read() {\n  return memo.get('k');\n}\n");
    cg = await CodeGraph.init(dir, { silent: true });
    await cg.indexAll();
  });

  afterEach(() => {
    try { cg.close(); } catch { /* already closed */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('skips a file whose calls go nowhere on its content alone, never one whose calls depend on an import', async () => {
    expect(skipped(cg, 'tierEdges')).toContain('src/cache.ts');
    expect(skipped(cg, 'tierEdges')).not.toContain('src/calls.ts');
    // The import becomes an HTTP client: the unchanged caller now makes a request.
    write('src/store.ts', "import axios from 'axios';\nexport const store = axios.create({ baseURL: 'https://api.example.com' });\n");
    await cg.sync();
    expect(synthesized(cg).some((e) => e.includes('https://api.example.com/users'))).toBe(true);
    expect(synthesized(cg)).toEqual(await fresh());
  });
});
