/**
 * Database Migrations
 *
 * Schema versioning and migration support.
 */

import * as fs from 'fs';
import * as path from 'path';
import { SqliteDatabase } from './sqlite-adapter';
import { referenceNameTail, MEMBER_TAIL_SQL, MODULE_PARKED_SQL } from './reference-tail';

/**
 * Current schema version
 */
export const CURRENT_SCHEMA_VERSION = 28;

/** How long an open waits for a process that is migrating the same index. */
const MIGRATION_WAIT_MS = 45_000;

/**
 * Migration definition
 */
interface Migration {
  version: number;
  description: string;
  up: (db: SqliteDatabase) => void;
}

/** The statements of schema.sql that `pattern` matches. */
function schemaDdl(pattern: RegExp): string {
  return (fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf-8').match(pattern) ?? []).join('\n');
}

/**
 * All migrations in order
 *
 * Note: Version 1 is the initial schema, handled by schema.sql
 * Future migrations go here.
 */
const migrations: Migration[] = [
  {
    version: 2,
    description: 'Add project metadata, provenance tracking, and unresolved ref context',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS project_metadata (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
        ALTER TABLE unresolved_refs ADD COLUMN file_path TEXT NOT NULL DEFAULT '';
        ALTER TABLE unresolved_refs ADD COLUMN language TEXT NOT NULL DEFAULT 'unknown';
        ALTER TABLE edges ADD COLUMN provenance TEXT DEFAULT NULL;
        CREATE INDEX IF NOT EXISTS idx_unresolved_file_path ON unresolved_refs(file_path);
        CREATE INDEX IF NOT EXISTS idx_edges_provenance ON edges(provenance);
      `);
    },
  },
  {
    version: 3,
    description: 'Add lower(name) expression index for memory-efficient case-insensitive lookups',
    up: (db) => {
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_nodes_lower_name ON nodes(lower(name));
      `);
    },
  },
  {
    version: 4,
    description:
      'Drop redundant idx_edges_source / idx_edges_target (covered by source_kind / target_kind composites)',
    up: (db) => {
      db.exec(`
        DROP INDEX IF EXISTS idx_edges_source;
        DROP INDEX IF EXISTS idx_edges_target;
      `);
    },
  },
  {
    version: 5,
    description:
      'Add nodes.return_type — normalized return/result type for receiver-type inference (C++ singletons/factories, #645)',
    up: (db) => {
      db.exec(`
        ALTER TABLE nodes ADD COLUMN return_type TEXT;
      `);
    },
  },
  {
    version: 6,
    description:
      'Dedup duplicate edge rows and add a UNIQUE identity index so INSERT OR IGNORE actually dedups (#1034)',
    up: (db) => {
      // `insertEdge` has always used `INSERT OR IGNORE`, but the edges table had
      // no UNIQUE constraint, so nothing conflicted and byte-identical rows
      // accumulated whenever two passes emitted the same edge. Collapse each
      // identity group to its lowest id, then add the constraint that makes
      // `OR IGNORE` keep its promise. IFNULL folds nullable line/col so
      // coordinate-less edges dedup too (SQLite treats each NULL as distinct) —
      // and it MUST match the GROUP BY exactly, or the index creation would
      // fail on a pair the DELETE left behind. Idempotent: the index is
      // `IF NOT EXISTS` and the DELETE is a no-op once the table is unique.
      db.exec(`
        DELETE FROM edges
        WHERE id NOT IN (
          SELECT MIN(id) FROM edges
          GROUP BY source, target, kind, IFNULL(line, -1), IFNULL(col, -1)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_edges_identity
          ON edges(source, target, kind, IFNULL(line, -1), IFNULL(col, -1));
      `);
    },
  },
  {
    version: 7,
    description:
      'Add name_segment_vocab — prose-word → symbol-name lookup for the prompt hook’s graph-derived gate',
    up: (db) => {
      // DDL only — instant on any size database (the row-churn hazards of #1067
      // don't apply). The table starts EMPTY on migrated databases; `sync`
      // detects that over a populated graph and backfills batched+yielding
      // (CodeGraph.rebuildNameSegmentVocab), and a full index into a fresh
      // database fills it from scratch. Keep the definition in lockstep with
      // schema.sql.
      db.exec(`
        CREATE TABLE IF NOT EXISTS name_segment_vocab (
          segment TEXT NOT NULL,
          name TEXT NOT NULL,
          PRIMARY KEY (segment, name)
        ) WITHOUT ROWID;
      `);
    },
  },
  {
    version: 8,
    description:
      'Track attempted-but-unresolvable refs as status=failed so sync can retry them when a changed file adds a matching symbol (#1240)',
    up: (db) => {
      // DDL only — instant on any size database. No backfill needed: rows are
      // only ever queried by name_tail once they carry status='failed', and
      // both fields are written together by markReferencesFailed. Legacy rows
      // (all 'pending' after this migration) are orphans from interrupted runs
      // that the #1187 sweep grinds down on the next sync, marking survivors
      // failed with their tails as it goes. The tail index is partial: on a
      // healthy index the pending set is empty and the failed set is the only
      // population worth indexing. Keep the definitions in lockstep with
      // schema.sql. ALTER TABLE has no IF NOT EXISTS, so guard each column for
      // idempotency — a database created from current schema.sql already has
      // both (matters when migrations are re-run from an older recorded
      // version, as the v6 regression test does).
      const cols = db.prepare('PRAGMA table_info(unresolved_refs)').all() as Array<{ name: string }>;
      const hasColumn = (name: string) => cols.some((c) => c.name === name);
      if (!hasColumn('status')) {
        db.exec("ALTER TABLE unresolved_refs ADD COLUMN status TEXT NOT NULL DEFAULT 'pending'");
      }
      if (!hasColumn('name_tail')) {
        db.exec("ALTER TABLE unresolved_refs ADD COLUMN name_tail TEXT NOT NULL DEFAULT ''");
      }
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_unresolved_status ON unresolved_refs(status);
        CREATE INDEX IF NOT EXISTS idx_unresolved_failed_tail ON unresolved_refs(name_tail) WHERE status = 'failed';
      `);
    },
  },
  {
    version: 9,
    description:
      'Add files.generated — index-time content-header generated-file detection for ranking (#1500)',
    up: (db) => {
      // DDL only — instant on any size database, and NO backfill: the flag is
      // derived from file CONTENT, which this migration has no access to (the
      // files table stores a hash, not the bytes). Migrated rows therefore stay
      // 0 until the next full index re-extracts them, and every reader unions
      // the flag with the path-only check, so an un-backfilled database keeps
      // exactly the pre-#1500 behavior instead of regressing. `sync` heals it
      // file-by-file as files change. This is why the CHANGELOG entry says a
      // re-index is required to pick up the new detection.
      //
      // ALTER TABLE has no IF NOT EXISTS, so guard for idempotency — a database
      // created from current schema.sql already has the column (matters when
      // migrations are re-run from an older recorded version, as the v6
      // regression test does). Keep in lockstep with schema.sql.
      const cols = db.prepare('PRAGMA table_info(files)').all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === 'generated')) {
        db.exec('ALTER TABLE files ADD COLUMN generated INTEGER NOT NULL DEFAULT 0');
      }
      db.exec(
        'CREATE INDEX IF NOT EXISTS idx_files_generated ON files(path) WHERE generated = 1'
      );
    },
  },
  {
    version: 10,
    description:
      'Add literals — identifier-like string literal → enclosing symbol, so explore seeds on storage keys and flags',
    up: (db) => {
      // DDL only. No backfill: the values come from file CONTENT the migration
      // cannot see, so the table stays empty until the next full index and
      // explore behaves exactly as before for those queries. Keep in lockstep
      // with schema.sql.
      db.exec(`
        CREATE TABLE IF NOT EXISTS literals (
          value TEXT NOT NULL,
          node_id TEXT NOT NULL,
          file_path TEXT NOT NULL,
          PRIMARY KEY (value, node_id)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS idx_literals_file ON literals(file_path);
      `);
    },
  },
  {
    version: 11,
    description:
      'Add bindings — what each name in a file is bound to and whether it is exported (resolution-binding-model-plan.md)',
    up: (db) => {
      // DDL only. No backfill: rows come from file CONTENT the migration cannot
      // see, so the table stays empty until the next full index and readers
      // union with nodes.is_exported until then. Keep in lockstep with schema.sql.
      db.exec(`
        CREATE TABLE IF NOT EXISTS bindings (
          file_path   TEXT NOT NULL,
          name        TEXT NOT NULL,
          kind        TEXT NOT NULL,
          node_id     TEXT,
          target_spec TEXT,
          target_name TEXT,
          exported_as TEXT,
          export_form TEXT,
          scope_start INTEGER NOT NULL,
          scope_end   INTEGER NOT NULL,
          storage     TEXT,
          line        INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_bindings_file ON bindings(file_path);
        CREATE INDEX IF NOT EXISTS idx_bindings_name ON bindings(name);
      `);
    },
  },
  {
    version: 12,
    description: 'Retain unresolved receiver diagnostics',
    up: (db) => {
      const columns = db.prepare('PRAGMA table_info(unresolved_refs)').all() as Array<{ name: string }>;
      if (columns.length > 0 && !columns.some(column => column.name === 'failure_reason')) {
        db.exec('ALTER TABLE unresolved_refs ADD COLUMN failure_reason TEXT');
      }
    },
  },
  {
    version: 13,
    description: 'Near-duplicate function bodies: MinHash signatures and pairs',
    up: (db) => {
      db.exec(`-- Near-duplicate function bodies (src/graph/near-duplicates.ts). One MinHash
-- signature per function/method body, stamped with the node's updated_at so a
-- sync recomputes only changed bodies; an empty signature marks a body too
-- small to compare. Pairs are stored in both directions. Both follow their
-- node via ON DELETE CASCADE.
CREATE TABLE IF NOT EXISTS node_minhash (
    node_id TEXT NOT NULL UNIQUE,
    node_updated_at INTEGER NOT NULL,
    sig BLOB NOT NULL,
    FOREIGN KEY (node_id) REFERENCES nodes(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS near_duplicates (
    node_id TEXT NOT NULL,
    other_id TEXT NOT NULL,
    score REAL NOT NULL,
    PRIMARY KEY (node_id, other_id),
    FOREIGN KEY (node_id) REFERENCES nodes(id) ON DELETE CASCADE,
    FOREIGN KEY (other_id) REFERENCES nodes(id) ON DELETE CASCADE
) WITHOUT ROWID;
      `);
    },
  },
  {
    version: 14,
    description: 'Near-duplicate pair scores kept between runs',
    up: (db) => {
      // Added to schema.sql alone at first, so an index created before it
      // (already at version 13) never got the table and every near-duplicate
      // refresh on it failed. Keep in lockstep with schema.sql.
      db.exec(`
CREATE TABLE IF NOT EXISTS near_dup_scores (
    a TEXT NOT NULL,
    b TEXT NOT NULL,
    score REAL NOT NULL,
    PRIMARY KEY (a, b),
    FOREIGN KEY (a) REFERENCES nodes(id) ON DELETE CASCADE,
    FOREIGN KEY (b) REFERENCES nodes(id) ON DELETE CASCADE
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_near_dup_scores_b ON near_dup_scores(b);
      `);
    },
  },
  {
    version: 15,
    description: 'Files each synthesis pass skipped, keyed by content hash',
    up: (db) => {
      // Keep in lockstep with schema.sql.
      db.exec(`
-- Files a synthesis pass skipped for reasons that depend only on their bytes
-- (src/resolution/synth-skips.ts). A row counts only while content_hash still
-- equals the file's current hash, so an edit, revert or delete invalidates it;
-- the whole table is dropped when the build version changes.
CREATE TABLE IF NOT EXISTS synth_skips (
    pass TEXT NOT NULL,
    path TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    PRIMARY KEY (pass, path)
) WITHOUT ROWID;
      `);
    },
  },
  {
    version: 16,
    description: 'Store synthesis skips one row per file, listing the passes that skipped it',
    up: (db) => {
      // Keep in lockstep with schema.sql. The rows are a cache: dropping them costs one full scan.
      db.exec(`
DROP TABLE IF EXISTS synth_skips;
CREATE TABLE synth_skips (
    path TEXT PRIMARY KEY,
    content_hash TEXT NOT NULL,
    passes TEXT NOT NULL
) WITHOUT ROWID;
      `);
    },
  },
  {
    version: 17,
    description: 'Widen idx_nodes_kind to (kind, name) so name substring scans read only the index',
    up: (db) => {
      // Keep in lockstep with schema.sql. Partial legacy fixtures carry no nodes table.
      if ((db.prepare('PRAGMA table_info(nodes)').all() as unknown[]).length === 0) return;
      db.exec(`
        DROP INDEX IF EXISTS idx_nodes_kind;
        CREATE INDEX idx_nodes_kind ON nodes(kind, name);
      `);
    },
  },
  {
    version: 18,
    description: 'Retry a failed import when sync adds the file it names: path tails and failed-import indexes',
    up: (db) => {
      // Partial legacy databases can omit the reference table.
      if ((db.prepare('PRAGMA table_info(unresolved_refs)').all() as unknown[]).length === 0) return;
      // Partial over failed imports, so both stay small. Keep the definitions
      // in lockstep with schema.sql.
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_unresolved_failed_import_tail ON unresolved_refs(reference_kind, name_tail) WHERE status = 'failed' AND reference_kind = 'imports';
        CREATE INDEX IF NOT EXISTS idx_unresolved_failed_import_name ON unresolved_refs(reference_kind, reference_name) WHERE status = 'failed' AND reference_kind = 'imports';
      `);
      // A path import parked before this version carries its dotted tail —
      // the extension or a path fragment — which no file's keys match.
      // Rewrite it to the path tail a failed import is parked under now.
      // Idempotent: a rewritten tail rewrites to itself.
      const update = db.prepare('UPDATE unresolved_refs SET name_tail = ? WHERE id = ?');
      const rows = db
        .prepare("SELECT id, reference_name FROM unresolved_refs WHERE status = 'failed' AND reference_kind = 'imports' AND reference_name LIKE '%/%'")
        .all() as Array<{ id: number; reference_name: string }>;
      for (const row of rows) update.run(referenceNameTail(row.reference_name, 'imports'), row.id);
    },
  },
  {
    version: 19,
    description: 'Retry a failed path reference when sync adds the file it names: file-name tails',
    up: (db) => {
      if ((db.prepare('PRAGMA table_info(unresolved_refs)').all() as unknown[]).length === 0) return;
      // A path reference parked before this version — a Liquid
      // `snippets/price.liquid` — carries its extension as its tail, which no
      // node is named. Rewrite it to the file name a failed path reference is
      // parked under now. Idempotent: a rewritten tail rewrites to itself.
      const update = db.prepare('UPDATE unresolved_refs SET name_tail = ? WHERE id = ?');
      const rows = db
        .prepare("SELECT id, reference_name, name_tail FROM unresolved_refs WHERE status = 'failed' AND reference_kind = 'references' AND reference_name LIKE '%/%.%'")
        .all() as Array<{ id: number; reference_name: string; name_tail: string }>;
      for (const row of rows) {
        const tail = referenceNameTail(row.reference_name, 'references');
        if (tail !== row.name_tail) update.run(tail, row.id);
      }
    },
  },
  {
    version: 20,
    description: 'Retry a failed route module reference when sync adds or changes its file: module tails',
    up: (db) => {
      if ((db.prepare('PRAGMA table_info(unresolved_refs)').all() as unknown[]).length === 0) return;
      // A route's reference to the module it lazily loads, parked before this
      // version — React Router's `lazy-import:./pages/Team`, Vue Router's and
      // Angular's `import:./home/home.component#HomeComponent`, each also
      // behind `layout:` — carries a fragment of its path as its tail
      // ('/pages/Team', 'component#HomeComponent'), which no file's keys
      // match. Rewrite it to the module tail it is parked under now.
      // Idempotent: a rewritten tail rewrites to itself.
      //
      // Each prefix is a range of idx_unresolved_name. The `+` keeps the
      // planner off idx_unresolved_status, which it otherwise picks although
      // 'failed' is nearly every row: on vscode's index that read 830K rows,
      // about a second, to select none.
      const update = db.prepare('UPDATE unresolved_refs SET name_tail = ? WHERE id = ?');
      const rows = db
        .prepare(`SELECT id, reference_name, reference_kind, name_tail FROM unresolved_refs
          WHERE (reference_name GLOB 'lazy-import:*' OR reference_name GLOB 'import:*' OR reference_name GLOB 'layout:*')
            AND +status = 'failed' AND +reference_kind IN ('references', 'calls')`)
        .all() as Array<{ id: number; reference_name: string; reference_kind: string; name_tail: string }>;
      for (const row of rows) {
        const tail = referenceNameTail(row.reference_name, row.reference_kind);
        if (tail !== row.name_tail) update.run(tail, row.id);
      }
    },
  },
  {
    version: 21,
    description: 'Retry a failed reference through an import binding by its whole name: module-tail name index',
    up: (db) => {
      // A failed reference through an import binding the module declares
      // under another name is parked under the module's key from this
      // version on, and still looked up by its whole name. Rows parked before
      // keep the tail their name gives, which the name lookup already finds;
      // a re-index parks them under their modules. Keep the definition in
      // lockstep with schema.sql.
      if (!db.prepare("SELECT 1 FROM pragma_table_info('unresolved_refs') WHERE name = 'name_tail'").get()) return;
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_unresolved_failed_module_name ON unresolved_refs(status, reference_name) WHERE status = 'failed' AND name_tail GLOB 'module:*';
      `);
    },
  },
  {
    // Upstream's version 16; the fork's own migrations hold 16-20.
    version: 22,
    description: 'Retry a failed member reference through an import binding by its member: module-tail member index',
    up: (db) => {
      // A failed member reference through an import binding (`store.get`) is
      // parked under the module's key from this version on, and still looked
      // up by its member, the tail its name gives. Rows parked before keep
      // that tail, which the tail lookup already finds; a re-index parks
      // them under their modules. Keep the definition in lockstep with
      // schema.sql: the expression is MEMBER_TAIL_SQL.
      if (!db.prepare("SELECT 1 FROM pragma_table_info('unresolved_refs') WHERE name = 'name_tail'").get()) return;
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_unresolved_failed_module_member ON unresolved_refs(status, ${MEMBER_TAIL_SQL}) WHERE ${MODULE_PARKED_SQL};
      `);
    },
  },
  {
    version: 23,
    description:
      'Add synthesis_inputs — files whose content fed the last synthesis run, so a later sync can tell an input was removed',
    up: (db) => {
      // DDL only. No backfill: the rows come from file CONTENT the migration
      // cannot see, so the table stays empty until the next synthesis run and
      // the gate falls back on the edge-touching check until then. Keep in
      // lockstep with schema.sql.
      db.exec(`
        CREATE TABLE IF NOT EXISTS synthesis_inputs (
          file_path TEXT PRIMARY KEY REFERENCES files(path) ON DELETE CASCADE
        );
      `);
    },
  },
  {
    version: 24,
    description:
      'Add nodes.search_text and index it in nodes_fts for folded Markdown search text',
    up: (db) => {
      // The column holds text the full-text index matches without showing it
      // in the node preview (Markdown rows/items/commands past the docstring
      // cap). DDL only: a re-index fills it. Keep in lockstep with schema.sql.
      // Migration-only test databases can omit the base schema; nothing to do.
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='nodes'").get()) return;
      if (!db.prepare("SELECT 1 FROM pragma_table_info('nodes') WHERE name = 'search_text'").get()) {
        db.exec('ALTER TABLE nodes ADD COLUMN search_text TEXT');
      }
      db.exec(`
        DROP TRIGGER IF EXISTS nodes_ai;
        DROP TRIGGER IF EXISTS nodes_ad;
        DROP TRIGGER IF EXISTS nodes_au;
        DROP TABLE IF EXISTS nodes_fts;
        CREATE VIRTUAL TABLE nodes_fts USING fts5(
          id, name, qualified_name, docstring, signature, search_text,
          content='nodes', content_rowid='rowid'
        );
        CREATE TRIGGER nodes_ai AFTER INSERT ON nodes BEGIN
          INSERT INTO nodes_fts(rowid, id, name, qualified_name, docstring, signature, search_text)
          VALUES (NEW.rowid, NEW.id, NEW.name, NEW.qualified_name, NEW.docstring, NEW.signature, NEW.search_text);
        END;
        CREATE TRIGGER nodes_ad AFTER DELETE ON nodes BEGIN
          INSERT INTO nodes_fts(nodes_fts, rowid, id, name, qualified_name, docstring, signature, search_text)
          VALUES ('delete', OLD.rowid, OLD.id, OLD.name, OLD.qualified_name, OLD.docstring, OLD.signature, OLD.search_text);
        END;
        CREATE TRIGGER nodes_au AFTER UPDATE ON nodes BEGIN
          INSERT INTO nodes_fts(nodes_fts, rowid, id, name, qualified_name, docstring, signature, search_text)
          VALUES ('delete', OLD.rowid, OLD.id, OLD.name, OLD.qualified_name, OLD.docstring, OLD.signature, OLD.search_text);
          INSERT INTO nodes_fts(rowid, id, name, qualified_name, docstring, signature, search_text)
          VALUES (NEW.rowid, NEW.id, NEW.name, NEW.qualified_name, NEW.docstring, NEW.signature, NEW.search_text);
        END;
        INSERT INTO nodes_fts(nodes_fts) VALUES('rebuild');
      `);
    },
  },
  {
    version: 25,
    description: 'Add object_members: the names of object-literal members, for search by name (upstream #3408)',
    up: (db) => {
      // Empty until a file is indexed again: its rows are written with the
      // nodes they belong to. Keep in lockstep with schema.sql.
      db.exec(`
        CREATE TABLE IF NOT EXISTS object_members (
            id INTEGER PRIMARY KEY,
            owner TEXT NOT NULL UNIQUE,
            lines TEXT NOT NULL,
            names TEXT NOT NULL,
            FOREIGN KEY (owner) REFERENCES nodes(id) ON DELETE CASCADE
        );
      `);
    },
  },
  {
    version: 26,
    description: 'Drop three indexes other indexes already answer for',
    up: (db) => {
      // idx_nodes_file_line and idx_unresolved_from_name start with the same
      // column, and SQLite reads those for both. 'failed' is nearly every row.
      db.exec(`
        DROP INDEX IF EXISTS idx_nodes_file_path;
        DROP INDEX IF EXISTS idx_unresolved_from_node;
        DROP INDEX IF EXISTS idx_unresolved_status;
      `);
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'unresolved_refs'").get()) return;
      db.exec("CREATE INDEX IF NOT EXISTS idx_unresolved_pending ON unresolved_refs(status) WHERE status = 'pending'");
    },
  },
  {
    version: 27,
    description: 'Keep failed references by symbol row number (refs), with unresolved_refs as a view over them',
    up: (db) => {
      const tables = db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('nodes', 'unresolved_refs')").get() as { n: number };
      if (tables.n < 2) return;
      // SQLite cannot give a table a primary key, so nodes is copied, with the
      // row numbers nodes_fts knows its rows by. Dropping a table drops its
      // indexes, its planner statistics and its triggers. The triggers come back
      // only if they were there: without them, an interrupted bulk load left
      // nodes_fts stale, and the open that called this rebuilds it.
      const triggers = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'nodes'").all() as Array<{ sql: string }>).map((t) => `${t.sql};`).join('\n');
      // Its columns keep their order, which depends on the release that made the
      // index: a statement another connection prepared reads them by position.
      const old = db.prepare('PRAGMA table_info(nodes)').all() as Array<{ name: string; type: string; notnull: number; dflt_value: string | null }>;
      const columns = old.map((c) => c.name).join(', ');
      const definitions = old.map((c) => c.name === 'id' ? 'id TEXT NOT NULL UNIQUE'
        : `${c.name} ${c.type}${c.notnull ? ' NOT NULL' : ''}${c.dflt_value === null ? '' : ` DEFAULT ${c.dflt_value}`}`);
      db.exec(`
        CREATE TABLE nodes_by_seq (${definitions.join(', ')}, seq INTEGER PRIMARY KEY);
        INSERT INTO nodes_by_seq (seq, ${columns}) SELECT rowid, ${columns} FROM nodes ORDER BY rowid;
        ${schemaDdl(/CREATE TABLE IF NOT EXISTS refs \([\s\S]*?\n\);/)}
        INSERT INTO refs (id, from_seq, reference_name, reference_kind, line, col, candidates, language, status, name_tail, failure_reason)
          SELECT r.id, n.rowid, r.reference_name, r.reference_kind, r.line, r.col, r.candidates,
                 NULLIF(r.language, n.language), r.status, r.name_tail, r.failure_reason
            FROM unresolved_refs r JOIN nodes n ON n.id = r.from_node_id ORDER BY r.id;
        DROP TABLE unresolved_refs;
        DROP TABLE nodes;
        ALTER TABLE nodes_by_seq RENAME TO nodes;
        ${schemaDdl(/CREATE VIEW IF NOT EXISTS unresolved_refs\b[^;]*;/)}
        ${schemaDdl(/CREATE INDEX IF NOT EXISTS \w+ ON (nodes|refs)\([^;]*;/g)}
        ${triggers}
        PRAGMA analysis_limit = 1000;
        ANALYZE nodes;
        ANALYZE refs;
        PRAGMA analysis_limit = 0;
      `);
    },
  },
  {
    version: 28,
    description: 'Keep edges by symbol row number (links), with edges as a view over them',
    up: (db) => {
      const tables = db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('nodes', 'edges')").get() as { n: number };
      if (tables.n < 2) return;
      db.exec(`
        ${schemaDdl(/CREATE TABLE IF NOT EXISTS links \([\s\S]*?\n\);/)}
        INSERT INTO links (id, source_seq, target_seq, kind, metadata, line, col, provenance)
          SELECT e.id, s.rowid, t.rowid, e.kind, e.metadata, e.line, e.col, e.provenance
            FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target ORDER BY e.id;
        DROP TABLE edges;
        ${schemaDdl(/CREATE VIEW IF NOT EXISTS edges\b[^;]*;/)}
        ${schemaDdl(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS \w+\s+ON links\([^;]*;/g)}
        PRAGMA analysis_limit = 1000;
        ANALYZE links;
        PRAGMA analysis_limit = 0;
      `);
    },
  },
];

/**
 * Get the current schema version from the database
 */
export function getCurrentVersion(db: SqliteDatabase): number {
  try {
    const row = db
      .prepare('SELECT MAX(version) as version FROM schema_versions')
      .get() as { version: number | null } | undefined;
    return row?.version ?? 0;
  } catch {
    // Table doesn't exist yet
    return 0;
  }
}

/**
 * Record a migration as applied
 */
function recordMigration(db: SqliteDatabase, version: number, description: string): void {
  db.prepare(
    'INSERT INTO schema_versions (version, applied_at, description) VALUES (?, ?, ?)'
  ).run(version, Date.now(), description);
}

/**
 * Run all pending migrations
 *
 * Another process may be opening the same index right now and running them
 * too (#2980), so `fromVersion`, read before, can be out of date by the time a
 * migration runs. Each one runs in a transaction that takes the write lock up
 * front, waiting out a process already migrating, and reads the version again
 * there, skipping a migration that process has applied. Before, the second
 * process applied it again and its open failed: recording the version broke
 * the version's uniqueness, or a migration that reads first got SQLITE_BUSY.
 * `fromVersion` stays a floor: a database built from schema.sql records only
 * v1 and the current version, and a rewound one replays what is above it.
 */
export function runMigrations(db: SqliteDatabase, fromVersion: number): void {
  const pending = migrations.filter((m) => m.version > fromVersion);

  if (pending.length === 0) {
    return;
  }

  // Sort by version
  pending.sort((a, b) => a.version - b.version);

  // With foreign keys on, dropping a table to replace it (v27) would first
  // delete its rows and all that points at them. The setting cannot change
  // inside a transaction.
  const foreignKeys = db.pragma('foreign_keys', { simple: true });
  db.pragma('foreign_keys = OFF');
  // Another process may be migrating a large index, which takes longer than a
  // connection waits for an ordinary write. Below the liveness watchdog's minute.
  const busyTimeout = db.prepare('PRAGMA busy_timeout').get() as { timeout: number };
  db.pragma(`busy_timeout = ${Math.max(busyTimeout.timeout, MIGRATION_WAIT_MS)}`);
  try {
    // Run each migration in a transaction
    for (const migration of pending) {
      db.transaction(() => {
        if (Math.max(fromVersion, getCurrentVersion(db)) >= migration.version) return;
        migration.up(db);
        recordMigration(db, migration.version, migration.description);
      }, { immediate: true })();
    }
  } finally {
    db.pragma(`busy_timeout = ${busyTimeout.timeout}`);
    db.pragma(`foreign_keys = ${foreignKeys}`);
  }
}

/**
 * Get list of pending migrations
 */
export function getPendingMigrations(db: SqliteDatabase): Migration[] {
  const current = getCurrentVersion(db);
  return migrations
    .filter((m) => m.version > current)
    .sort((a, b) => a.version - b.version);
}

