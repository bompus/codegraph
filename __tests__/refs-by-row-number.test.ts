/**
 * Failed references hold their symbol by row number (`refs`), and are read
 * through the view `unresolved_refs`, which adds the symbol's id, file and
 * language. Schema 26 and older wrote those into every row.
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
    queries.insertEdges([{ source: 'alpha', target: 'beta', kind: 'calls', line: 4, column: 1 }]);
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
    toSchema26(conn.getDb());
    conn.close();
    conn = DatabaseConnection.open(file);
    queries = new QueryBuilder(conn.getDb());
    expect(byName(queries)).toEqual(before);
    expect(queries.getOutgoingEdges('alpha').map((e) => e.target)).toEqual(['beta']);
    expect(queries.searchNodes('beta').map((r) => r.node.id)).toEqual(['beta']);
    expect(conn.getDb().prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_unresolved%' AND tbl_name = 'refs'").all()).toHaveLength(8);
    queries.deleteNode('beta');
    expect(byName(queries).map((r) => r.referenceName)).toEqual(['util.missing']);
    expect(queries.getOutgoingEdges('alpha')).toEqual([]);
    expect(conn.getDb().prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  // `codegraph init` in a new worktree copies a sibling's index with VACUUM
  // INTO, which numbers the rows of a table without a declared key again.
  it('keeps references and search with their symbols in a VACUUM INTO copy', () => {
    queries.deleteNode('gone');
    const copy = path.join(dir, 'copy.db');
    conn.getDb().prepare('VACUUM INTO ?').run(copy);
    const { db } = createDatabase(copy, { readOnly: true });
    try {
      const q = new QueryBuilder(db);
      expect(byName(q)).toEqual(byName(queries));
      expect(q.searchNodes('beta').map((r) => r.node.id)).toEqual(['beta']);
      expect(q.searchNodes('alpha').map((r) => r.node.id)).toEqual(['alpha']);
    } finally {
      db.close();
    }
  });
});
