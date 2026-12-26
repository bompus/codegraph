/**
 * Failed references and edges hold their symbols by row number (`refs`,
 * `links`), and are read through the views `unresolved_refs` and `edges`, which
 * add the ids. Schema 26 and older wrote ids into every row.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseConnection } from '../src/db';
import { createDatabase } from '../src/db/sqlite-adapter';
import { QueryBuilder } from '../src/db/queries';
import type { Node, UnresolvedReference } from '../src/types';
import { toSchema26 } from './helpers/schema-26';

const symbol = (id: string, filePath: string, language: Node['language'] = 'typescript'): Node => ({
  id, name: id, qualifiedName: id, kind: 'function', language, filePath, startLine: 1, endLine: 2, startColumn: 0, endColumn: 0, updatedAt: 0,
});
const reference = (fromNodeId: string, referenceName: string, extra: Partial<UnresolvedReference> = {}): UnresolvedReference => ({
  fromNodeId, referenceName, referenceKind: 'calls', line: 1, column: 0, ...extra,
});

describe('references by symbol row number', () => {
  let dir: string;
  let file: string;
  let conn: DatabaseConnection;
  let queries: QueryBuilder;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-refs-seq-'));
    file = path.join(dir, 'graph.db');
    conn = DatabaseConnection.initialize(file);
    queries = new QueryBuilder(conn.getDb());
    queries.insertNodes([symbol('gone', 'src/gone.ts'), symbol('alpha', 'src/a.ts'), symbol('beta', 'src/b.mm', 'cpp')]);
    queries.insertUnresolvedRefsBatch([
      reference('gone', 'lost', { filePath: 'src/gone.ts', language: 'typescript' }),
      reference('alpha', 'util.missing', { filePath: 'src/a.ts', language: 'typescript' }),
      reference('beta', 'NSObject.alloc', { filePath: 'src/b.mm', language: 'objc', line: 7, column: 3, candidates: ['NSObject'] }),
    ]);
    queries.insertEdges([{ source: 'alpha', target: 'beta', kind: 'calls', line: 4, column: 1, metadata: { refName: 'beta' } }]);
    queries.markReferencesFailed([reference('beta', 'NSObject.alloc', { failureReason: 'unknown-receiver' })]);
  });

  afterEach(() => {
    conn.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const byName = (q: QueryBuilder): UnresolvedReference[] =>
    q.getUnresolvedReferences().sort((a, b) => a.referenceName.localeCompare(b.referenceName));

  it('gives back the file and language of each reference, its own language when it differs', () => {
    expect(byName(queries)).toMatchObject([
      { fromNodeId: 'gone', referenceName: 'lost', filePath: 'src/gone.ts', language: 'typescript' },
      { fromNodeId: 'beta', referenceName: 'NSObject.alloc', filePath: 'src/b.mm', language: 'objc', line: 7, column: 3, candidates: ['NSObject'], failureReason: 'unknown-receiver' },
      { fromNodeId: 'alpha', referenceName: 'util.missing', filePath: 'src/a.ts', language: 'typescript' },
    ]);
    expect(queries.getUnresolvedReferencesInFile('src/b.mm').map((r) => r.referenceName)).toEqual(['NSObject.alloc']);
  });

  it('drops the references of a deleted symbol, and refuses one from a symbol it does not hold', () => {
    queries.deleteNode('gone');
    expect(byName(queries).map((r) => r.referenceName)).toEqual(['NSObject.alloc', 'util.missing']);
    expect(() => queries.insertUnresolvedRefsBatch([reference('gone', 'again')])).toThrow(/no such symbol/);
  });

  it('converts an older index in place: same references, links and search, foreign keys back on', () => {
    queries.deleteNode('gone'); // row numbers no longer start at 1
    const before = byName(queries);
    const edges = queries.getOutgoingEdges('alpha');
    expect(edges).toMatchObject([{ source: 'alpha', target: 'beta', kind: 'calls', line: 4, column: 1, metadata: { refName: 'beta' } }]);
    toSchema26(conn.getDb());
    conn.close();
    conn = DatabaseConnection.open(file);
    queries = new QueryBuilder(conn.getDb());
    expect(byName(queries)).toEqual(before);
    expect(queries.getOutgoingEdges('alpha')).toEqual(edges);
    queries.insertEdges(edges);
    expect(queries.getIncomingEdges('beta')).toEqual(edges); // still told apart from a second one
    expect(queries.searchNodes('beta').map((r) => r.node.id)).toEqual(['beta']);
    expect(conn.getDb().prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_unresolved%' AND tbl_name = 'refs'").all()).toHaveLength(8);
    queries.deleteNode('beta');
    expect(byName(queries).map((r) => r.referenceName)).toEqual(['util.missing']);
    expect(queries.getOutgoingEdges('alpha')).toEqual([]);
    expect(conn.getDb().prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(conn.getDb().prepare("SELECT DISTINCT tbl FROM sqlite_stat1 WHERE tbl IN ('nodes', 'refs') ORDER BY tbl").all()).toEqual([{ tbl: 'nodes' }, { tbl: 'refs' }]);
    expect(conn.getDb().prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_edges%' AND tbl_name = 'links'").all()).toHaveLength(5);
  });

  // Up to schema 23 search_text did not exist, so an index from then has it last.
  it.each(['schema 26', 'an older release'])('leaves a reader open on an index of %s reading the same symbols during its conversion', (made) => {
    queries.insertNode({
      ...symbol('alpha', 'src/a.ts'), docstring: 'Doc.', signature: '()', visibility: 'public', isExported: true, isAsync: false, isStatic: true,
      decorators: ['d'], typeParameters: ['T'], returnType: 'void', updatedAt: 42, searchText: 'more words',
    });
    toSchema26(conn.getDb());
    if (made === 'an older release') {
      conn.getDb().exec(`DROP TRIGGER nodes_ai; DROP TRIGGER nodes_ad; DROP TRIGGER nodes_au;
        ALTER TABLE nodes DROP COLUMN search_text; ALTER TABLE nodes ADD COLUMN search_text TEXT;
        UPDATE nodes SET search_text = 'more words' WHERE id = 'alpha'`);
    }
    const reader = createDatabase(file, { readOnly: true });
    try {
      const q = new QueryBuilder(reader.db);
      const before = q.getNodesByFile('src/a.ts');
      conn.close();
      conn = DatabaseConnection.open(file);
      expect(q.getNodesByFile('src/a.ts')).toEqual(before);
      expect(before[0]).toMatchObject({ id: 'alpha', visibility: 'public', isExported: true, decorators: ['d'], returnType: 'void', updatedAt: 42, searchText: 'more words' });
    } finally {
      reader.db.close();
    }
  });

  it('still rebuilds search that an interrupted bulk load left stale', () => {
    toSchema26(conn.getDb());
    conn.beginBulkNodeLoad();
    conn.getDb().exec("UPDATE nodes SET name = 'renamed' WHERE id = 'beta'");
    conn.close();
    conn = DatabaseConnection.open(file);
    const found = conn.getDb().prepare("SELECT n.id FROM nodes_fts JOIN nodes n ON n.seq = nodes_fts.rowid WHERE nodes_fts MATCH 'renamed'").all();
    expect(found).toEqual([{ id: 'beta' }]);
    expect(conn.getDb().prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'nodes'").get()).toEqual({ n: 3 });
  });

  it('reads an older index as it is through a read-only connection', () => {
    const calls = [queries.getOutgoingEdges('alpha'), queries.countIncomingEdges(['beta']), queries.getDependentFilePaths('src/b.mm'), queries.getStats().edgeCount, queries.getTopDependedOn(5)];
    expect(calls[2]).toEqual(['src/a.ts']);
    toSchema26(conn.getDb());
    conn.close();
    conn = DatabaseConnection.open(file, { readOnly: true });
    const old = new QueryBuilder(conn.getDb());
    expect([old.getOutgoingEdges('alpha'), old.countIncomingEdges(['beta']), old.getDependentFilePaths('src/b.mm'), old.getStats().edgeCount, old.getTopDependedOn(5)]).toEqual(calls);
    expect(conn.getSchemaVersion()?.version).toBe(26);
  });

  it('drops the views of an older index once a writer has converted it', () => {
    toSchema26(conn.getDb());
    conn.close();
    const reader = DatabaseConnection.open(file, { readOnly: true });
    try {
      const old = new QueryBuilder(reader.getDb());
      const before = [old.getStats().edgeCount, old.getOutgoingEdges('alpha')];
      conn = DatabaseConnection.open(file);
      expect([old.getStats().edgeCount, old.getOutgoingEdges('alpha')]).toEqual(before);
      expect(reader.getDb().prepare('SELECT name FROM sqlite_temp_master').all()).toEqual([]);
    } finally {
      reader.close();
    }
  });

  it('reads an index from before edges had a provenance', () => {
    const edges = queries.getOutgoingEdges('alpha');
    toSchema26(conn.getDb());
    conn.getDb().exec(`
      DROP INDEX idx_edges_provenance;
      ALTER TABLE edges DROP COLUMN provenance;
      DELETE FROM schema_versions;
      INSERT INTO schema_versions (version, applied_at, description) VALUES (1, 0, 'schema 1');
    `);
    conn.close();
    conn = DatabaseConnection.open(file, { readOnly: true });
    const old = new QueryBuilder(conn.getDb());
    expect([...old.getExistingNodeIds(['alpha', 'nobody'])]).toEqual(['alpha']);
    expect(old.getOutgoingEdges('alpha')).toEqual(edges);
  });

  it('refuses a single edge with an end the index does not hold, and leaves it out of a batch', () => {
    const lost = { source: 'alpha', target: 'nobody', kind: 'calls' as const };
    expect(() => queries.insertEdge(lost)).toThrow(/FOREIGN KEY constraint failed/);
    queries.insertEdges([lost]);
    queries.insertEdge({ source: 'beta', target: 'alpha', kind: 'calls', line: 2, column: 0 });
    queries.insertEdge({ source: 'beta', target: 'alpha', kind: 'calls', line: 2, column: 0 });
    expect(queries.getStats().edgeCount).toBe(2);
  });

  // A fresh index is read before it has planner statistics, and an older one,
  // read-only, through views of the connection's own.
  it.each(['a fresh index', 'an older index, read-only'])('reaches the edges of given symbols by index in %s', (made) => {
    if (made !== 'a fresh index') {
      toSchema26(conn.getDb());
      conn.close();
      conn = DatabaseConnection.open(file, { readOnly: true });
    }
    const db = conn.getDb();
    const prepared: string[] = [];
    const q = new QueryBuilder(new Proxy(db, {
      get(target, key) {
        const value = Reflect.get(target, key);
        if (key === 'prepare') return (sql: string) => { prepared.push(sql); return target.prepare(sql); };
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }));
    const ids = Array.from({ length: 50 }, (_, i) => `x${i}`).concat('alpha', 'beta');
    const kinds = ['calls', 'references', 'extends', 'implements'] as Array<'calls'>;
    expect(q.findEdgesBetweenNodes(ids, kinds)).toHaveLength(1);
    expect(q.findEdgesBetweenNodes(ids)).toHaveLength(1);
    expect(q.getOutgoingEdgesFrom(ids, kinds)).toHaveLength(1);
    expect(q.getIncomingEdgesTo(ids, kinds)).toHaveLength(1);
    expect(q.getOutgoingEdges('alpha', kinds)).toHaveLength(1);
    expect(q.getIncomingEdges('beta', kinds)).toHaveLength(1);
    expect(q.countIncomingEdges(ids)).toEqual(new Map([['beta', 1]]));
    expect(q.countOutgoingEdges(ids)).toEqual(new Map([['alpha', 1]]));
    expect(q.getImportBindingEdges(['src/a.ts', 'src/b.mm'])).toEqual([]);
    const reads = prepared.filter((sql) => /\b(?:edges|links)\b/.test(sql) && !sql.includes('sqlite_master'));
    expect(reads.length).toBeGreaterThanOrEqual(9);
    // (An older index has statistics by the time it is read; this small one has none.)
    if (made !== 'a fresh index') return;
    for (const sql of reads) {
      const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>).map((r) => r.detail).join(' | ');
      expect(plan, sql).toMatch(/idx_edges_(?:source_kind|target_kind|identity)/);
      expect(plan, sql).not.toMatch(/SCAN (?:l|e|links|edges)\b|idx_edges_kind/);
    }
  });
});
