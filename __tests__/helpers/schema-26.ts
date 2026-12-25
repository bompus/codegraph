import type { SqliteDatabase } from '../../src/db/sqlite-adapter';

const COLUMNS = `id, kind, name, qualified_name, file_path, language, start_line, end_line, start_column, end_column,
  docstring, signature, search_text, visibility, is_exported, is_async, is_static, is_abstract,
  decorators, type_parameters, return_type, updated_at`;

/**
 * Take an index back to the tables schema 26 and older had: nodes known by id
 * alone, and unresolved_refs and edges tables with symbols' ids in each row.
 * For a test of an older index, or of a migration before version 27.
 */
export function toSchema26(db: SqliteDatabase): void {
  const triggers = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'nodes'").all() as Array<{ sql: string }>).map((r) => r.sql);
  const indexes = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name IN ('nodes', 'refs', 'links') AND sql IS NOT NULL").all() as Array<{ sql: string }>)
    .map((r) => r.sql.replace('ON refs(from_seq,', 'ON unresolved_refs(from_node_id,').replace('ON refs(', 'ON unresolved_refs(')
      .replace('ON links(', 'ON edges(').replace('source_seq', 'source').replace('target_seq', 'target'));
  db.pragma('foreign_keys = OFF');
  db.exec(`
    CREATE TABLE nodes_26 (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, qualified_name TEXT NOT NULL,
      file_path TEXT NOT NULL, language TEXT NOT NULL, start_line INTEGER NOT NULL, end_line INTEGER NOT NULL,
      start_column INTEGER NOT NULL, end_column INTEGER NOT NULL, docstring TEXT, signature TEXT, search_text TEXT,
      visibility TEXT, is_exported INTEGER DEFAULT 0, is_async INTEGER DEFAULT 0, is_static INTEGER DEFAULT 0,
      is_abstract INTEGER DEFAULT 0, decorators TEXT, type_parameters TEXT, return_type TEXT, updated_at INTEGER NOT NULL
    );
    INSERT INTO nodes_26 (rowid, ${COLUMNS}) SELECT seq, ${COLUMNS} FROM nodes;
    CREATE TABLE refs_26 (
      id INTEGER PRIMARY KEY AUTOINCREMENT, from_node_id TEXT NOT NULL, reference_name TEXT NOT NULL,
      reference_kind TEXT NOT NULL, line INTEGER NOT NULL, col INTEGER NOT NULL, candidates TEXT,
      file_path TEXT NOT NULL DEFAULT '', language TEXT NOT NULL DEFAULT 'unknown', status TEXT NOT NULL DEFAULT 'pending',
      name_tail TEXT NOT NULL DEFAULT '', failure_reason TEXT, FOREIGN KEY (from_node_id) REFERENCES nodes(id) ON DELETE CASCADE
    );
    INSERT INTO refs_26 SELECT id, from_node_id, reference_name, reference_kind, line, col, candidates,
      file_path, language, status, name_tail, failure_reason FROM unresolved_refs;
    CREATE TABLE edges_26 (
      id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, target TEXT NOT NULL, kind TEXT NOT NULL, metadata TEXT,
      line INTEGER, col INTEGER, provenance TEXT DEFAULT NULL,
      FOREIGN KEY (source) REFERENCES nodes(id) ON DELETE CASCADE, FOREIGN KEY (target) REFERENCES nodes(id) ON DELETE CASCADE
    );
    INSERT INTO edges_26 SELECT id, source, target, kind, metadata, line, col, provenance FROM edges;
    DROP VIEW edges;
    DROP TABLE links;
    DROP VIEW unresolved_refs;
    DROP TABLE refs;
    DROP TABLE nodes;
    ALTER TABLE nodes_26 RENAME TO nodes;
    ALTER TABLE refs_26 RENAME TO unresolved_refs;
    ALTER TABLE edges_26 RENAME TO edges;
    ${[...indexes, ...triggers].join(';\n')};
    CREATE INDEX idx_unresolved_file_path ON unresolved_refs(file_path);
    DELETE FROM schema_versions WHERE version >= 27;
    INSERT OR IGNORE INTO schema_versions (version, applied_at, description) VALUES (26, 0, 'schema 26');
  `);
  db.pragma('foreign_keys = ON');
}
