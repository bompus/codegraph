import type { SqliteDatabase } from './sqlite-adapter';

/** The connections that read an older index's edges through views of their own. */
const withViews = new WeakSet<SqliteDatabase>();

/**
 * Before schema 28 an edge named its symbols by id. A read-only open leaves such
 * an index as it is, so this connection gets the table queries read now, `links`,
 * and the row numbers in `edges`, as views of its own.
 */
export function readOldEdgesAsLinks(db: SqliteDatabase): void {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'edges'").get()) return;
  // Version 2 added `provenance`.
  const provenance = db.prepare("SELECT 1 FROM pragma_table_info('edges') WHERE name = 'provenance'").get() ? 'e.provenance' : 'NULL AS provenance';
  db.exec(`
    CREATE TEMP VIEW edges AS SELECT e.id, e.source, e.target, e.kind, e.metadata, e.line, e.col, ${provenance},
        s.rowid AS source_seq, t.rowid AS target_seq
      FROM main.edges e JOIN main.nodes s ON s.id = e.source JOIN main.nodes t ON t.id = e.target;
    CREATE TEMP VIEW links AS SELECT * FROM temp.edges;
  `);
  withViews.add(db);
}

/** Drops those views once a writer has converted the index: from then on they only cost time. */
export function dropOldEdgeViews(db: SqliteDatabase): void {
  if (!withViews.has(db) || !db.prepare("SELECT 1 FROM main.sqlite_master WHERE name = 'links'").get()) return;
  db.exec('DROP VIEW temp.links; DROP VIEW temp.edges');
  withViews.delete(db);
}
