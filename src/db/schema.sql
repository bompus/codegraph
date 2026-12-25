-- CodeGraph SQLite Schema
-- Version 1

-- Schema version tracking
CREATE TABLE IF NOT EXISTS schema_versions (
    version INTEGER PRIMARY KEY,
    applied_at INTEGER NOT NULL,
    description TEXT
);

-- Insert initial version
INSERT INTO schema_versions (version, applied_at, description)
VALUES (1, strftime('%s', 'now') * 1000, 'Initial schema');

-- =============================================================================
-- Core Tables
-- =============================================================================

-- Nodes: Code symbols (functions, classes, variables, etc.)
-- `seq` is the row number nodes_fts, refs and links point at. New columns go last: a
-- statement prepared before a migration keeps reading the others by position.
CREATE TABLE IF NOT EXISTS nodes (
    id TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    qualified_name TEXT NOT NULL,
    file_path TEXT NOT NULL,
    language TEXT NOT NULL,
    start_line INTEGER NOT NULL,
    end_line INTEGER NOT NULL,
    start_column INTEGER NOT NULL,
    end_column INTEGER NOT NULL,
    docstring TEXT,
    signature TEXT,
    search_text TEXT,
    visibility TEXT,
    is_exported INTEGER DEFAULT 0,
    is_async INTEGER DEFAULT 0,
    is_static INTEGER DEFAULT 0,
    is_abstract INTEGER DEFAULT 0,
    decorators TEXT, -- JSON array
    type_parameters TEXT, -- JSON array
    return_type TEXT, -- normalized return/result type name (e.g. C++ method return, for receiver-type inference)
    updated_at INTEGER NOT NULL,
    seq INTEGER PRIMARY KEY
);

-- Edges: Relationships between nodes
-- Written through `links`, which holds both symbols by row number. The view
-- `edges` adds their ids. It joins them LEFT, which costs a query that names
-- neither id nothing, unless it aggregates: such a query reads `links`. Filter on
-- the row numbers: SQLite reaches the indexes from an id only now and then.
CREATE TABLE IF NOT EXISTS links (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source_seq INTEGER NOT NULL,
    target_seq INTEGER NOT NULL,
    kind TEXT NOT NULL,
    metadata TEXT, -- JSON object
    line INTEGER,
    col INTEGER,
    provenance TEXT DEFAULT NULL,
    FOREIGN KEY (source_seq) REFERENCES nodes(seq) ON DELETE CASCADE,
    FOREIGN KEY (target_seq) REFERENCES nodes(seq) ON DELETE CASCADE
);

CREATE VIEW IF NOT EXISTS edges AS
SELECT l.id, s.id AS source, t.id AS target, l.kind, l.metadata, l.line, l.col, l.provenance, l.source_seq, l.target_seq
  FROM links l LEFT JOIN nodes s ON s.seq = l.source_seq LEFT JOIN nodes t ON t.seq = l.target_seq;

-- Files: Tracked source files.
-- `generated` is the index-time verdict from extraction/generated-detection.ts:
-- the filename convention (*.pb.go, *.g.dart, …) OR a generation banner in the
-- file's header. Go's convention is a CONTENT marker, so a generated
-- `payroll.go` beside hand-written use-cases is invisible to the path check
-- alone (#1500) — deciding it here means ranking never reads file headers per
-- request. Migration v9 adds the column to existing databases; rows keep the
-- 0 default until the next full index, so readers treat it as a hint that
-- only ever ADDS to the path signal, never overrides it.
CREATE TABLE IF NOT EXISTS files (
    path TEXT PRIMARY KEY,
    content_hash TEXT NOT NULL,
    language TEXT NOT NULL,
    size INTEGER NOT NULL,
    modified_at INTEGER NOT NULL,
    indexed_at INTEGER NOT NULL,
    node_count INTEGER DEFAULT 0,
    errors TEXT, -- JSON array
    generated INTEGER NOT NULL DEFAULT 0
);

-- Unresolved References: References that need resolution after full indexing.
-- status lifecycle: rows are inserted 'pending' by extraction; a completed
-- resolution pass either deletes a row (resolved) or marks it 'failed'
-- (attempted, no match — kept so a later sync can retry it when a changed
-- file introduces a symbol that could satisfy it, #1240). name_tail is the
-- last segment of reference_name ('util.greet' → 'greet'), written when a
-- row is marked failed, so the retry lookup matches new node names against
-- dotted refs too. Rows follow their from_node via ON DELETE CASCADE, so
-- re-extracting or deleting a file clears its stale rows in any status.
-- Written through `refs`, which holds its symbol by row number, and read through
-- the view `unresolved_refs`, which adds the symbol's id, file and language.
CREATE TABLE IF NOT EXISTS refs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    from_seq INTEGER NOT NULL,
    reference_name TEXT NOT NULL,
    reference_kind TEXT NOT NULL,
    line INTEGER NOT NULL,
    col INTEGER NOT NULL,
    candidates TEXT, -- JSON array
    language TEXT, -- NULL when it is the symbol's own
    status TEXT NOT NULL DEFAULT 'pending',
    name_tail TEXT NOT NULL DEFAULT '',
    failure_reason TEXT,
    FOREIGN KEY (from_seq) REFERENCES nodes(seq) ON DELETE CASCADE
);

CREATE VIEW IF NOT EXISTS unresolved_refs AS
SELECT r.id, n.id AS from_node_id, r.reference_name, r.reference_kind, r.line, r.col, r.candidates,
       n.file_path, IFNULL(r.language, n.language) AS language, r.status, r.name_tail, r.failure_reason
  FROM refs r JOIN nodes n ON n.seq = r.from_seq;

-- The members of a named object literal, by name: the two strings
-- search/object-member-names.ts describes, about thirty bytes a member.
CREATE TABLE IF NOT EXISTS object_members (
    id INTEGER PRIMARY KEY,
    owner TEXT NOT NULL UNIQUE,
    lines TEXT NOT NULL,
    names TEXT NOT NULL,
    FOREIGN KEY (owner) REFERENCES nodes(id) ON DELETE CASCADE
);

-- =============================================================================
-- Indexes for Query Performance
-- =============================================================================

-- Node indexes
-- (kind, name) covers the name LIKE scans explore runs per kind set: the scan
-- reads the index instead of each full row (5-7x faster on a 151k-node index).
CREATE INDEX IF NOT EXISTS idx_nodes_kind ON nodes(kind, name);
CREATE INDEX IF NOT EXISTS idx_nodes_name ON nodes(name);
CREATE INDEX IF NOT EXISTS idx_nodes_qualified_name ON nodes(qualified_name);
CREATE INDEX IF NOT EXISTS idx_nodes_language ON nodes(language);
-- Also every lookup by file_path alone, through its prefix.
CREATE INDEX IF NOT EXISTS idx_nodes_file_line ON nodes(file_path, start_line);
CREATE INDEX IF NOT EXISTS idx_nodes_lower_name ON nodes(lower(name));

-- Full-text search index on node names, docstrings, and signatures
CREATE VIRTUAL TABLE IF NOT EXISTS nodes_fts USING fts5(
    id,
    name,
    qualified_name,
    docstring,
    signature,
    search_text,
    content='nodes',
    content_rowid='rowid'
);

-- Triggers to keep FTS index in sync
CREATE TRIGGER IF NOT EXISTS nodes_ai AFTER INSERT ON nodes BEGIN
    INSERT INTO nodes_fts(rowid, id, name, qualified_name, docstring, signature, search_text)
    VALUES (NEW.rowid, NEW.id, NEW.name, NEW.qualified_name, NEW.docstring, NEW.signature, NEW.search_text);
END;

CREATE TRIGGER IF NOT EXISTS nodes_ad AFTER DELETE ON nodes BEGIN
    INSERT INTO nodes_fts(nodes_fts, rowid, id, name, qualified_name, docstring, signature, search_text)
    VALUES ('delete', OLD.rowid, OLD.id, OLD.name, OLD.qualified_name, OLD.docstring, OLD.signature, OLD.search_text);
END;

CREATE TRIGGER IF NOT EXISTS nodes_au AFTER UPDATE ON nodes BEGIN
    INSERT INTO nodes_fts(nodes_fts, rowid, id, name, qualified_name, docstring, signature, search_text)
    VALUES ('delete', OLD.rowid, OLD.id, OLD.name, OLD.qualified_name, OLD.docstring, OLD.signature, OLD.search_text);
    INSERT INTO nodes_fts(rowid, id, name, qualified_name, docstring, signature, search_text)
    VALUES (NEW.rowid, NEW.id, NEW.name, NEW.qualified_name, NEW.docstring, NEW.signature, NEW.search_text);
END;

-- Prose-word → symbol-name lookup for the prompt hook's graph-derived gate.
-- One row per (segment, name): segment is a lowercased word of a symbol name
-- ("OrderStateMachine" → order, state, machine — see identifier-segments.ts),
-- which lets natural-language prompt words be verified against the graph in
-- any language whose technical nouns are Latin script. File nodes are
-- excluded — a file's basename duplicates the symbols inside it and skews the
-- singleton-vs-cluster rarity statistics. FTS can't serve this lookup (its
-- tokenizer keeps camelCase names as single tokens), so segments are
-- materialized on the node write path.
-- Deletions leave orphan rows ON PURPOSE: rows are PROPOSALS, always
-- re-verified against nodes before being surfaced (CodeGraph.getSegmentMatches),
-- and a full index prunes them once it completes (a fresh one starts the table
-- empty). Populated lazily on old databases (empty until the next index/sync
-- heals it).
CREATE TABLE IF NOT EXISTS name_segment_vocab (
    segment TEXT NOT NULL,
    name TEXT NOT NULL,
    PRIMARY KEY (segment, name)
) WITHOUT ROWID;

-- Identifier-like string literal → the symbol whose body holds it
-- (extraction/literal-capture.ts). Lets an explore query that names a storage
-- key, CLI flag, or event name seed on its readers and writers: nodes_fts
-- covers names, docstrings and signatures, never string contents. Written on
-- the node write path; a file's rows are deleted with its nodes and a full
-- index clears the table. Reads still join nodes, so a stale row is never
-- surfaced. Empty on migrated databases until the next full index (the
-- source strings are not recoverable from the graph).
CREATE TABLE IF NOT EXISTS literals (
    value TEXT NOT NULL,
    node_id TEXT NOT NULL,
    file_path TEXT NOT NULL,
    PRIMARY KEY (value, node_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_literals_file ON literals(file_path);

-- Bindings: what each name in a file is bound to and whether it is exported
-- (docs/design/resolution-binding-model-plan.md §2.1). Emitted by extraction
-- for the languages whose walker supports it (TS/JS since Phase 1); the
-- single answer to "is X exported" / "what does N bind to in F". DDL-only
-- migration: rows appear on the next re-index.
CREATE TABLE IF NOT EXISTS bindings (
    file_path   TEXT NOT NULL,
    name        TEXT NOT NULL,
    kind        TEXT NOT NULL,          -- decl | import | reexport | alias | param | local
    node_id     TEXT,                   -- the declaring node for decl/local/alias
    target_spec TEXT,                   -- import / re-export specifier as written
    target_name TEXT,                   -- imported / re-exported name (default, *)
    exported_as TEXT,                   -- NULL when not exported
    export_form TEXT,                   -- esm | esm-later | esm-default | cjs | cjs-object | public
    scope_start INTEGER NOT NULL,
    scope_end   INTEGER NOT NULL,
    storage     TEXT,                   -- language visibility word (static, private, pub(crate))
    line        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bindings_file ON bindings(file_path);
CREATE INDEX IF NOT EXISTS idx_bindings_name ON bindings(name);

-- Edge indexes.
-- idx_edges_source / idx_edges_target are intentionally omitted —
-- the (source, kind) and (target, kind) composites below cover the
-- corresponding source-only / target-only lookups via SQLite's
-- left-prefix scan, so the narrow indexes are dead weight on writes.
-- Migration v4 drops them on existing databases.
CREATE INDEX IF NOT EXISTS idx_edges_kind ON links(kind);
CREATE INDEX IF NOT EXISTS idx_edges_source_kind ON links(source_seq, kind);
CREATE INDEX IF NOT EXISTS idx_edges_target_kind ON links(target_seq, kind);

-- Edge identity uniqueness. An edge IS uniquely (source, target, kind, line,
-- col); insertEdge uses `INSERT OR IGNORE`, but without something UNIQUE to
-- conflict on it behaved like a plain INSERT, so two passes emitting the same
-- edge produced byte-identical duplicate rows that inflated counts and flowed
-- into callers/impact (#1034). IFNULL folds the nullable line/col so
-- coordinate-less edges (synthesized / file-level) dedup too — SQLite treats
-- each NULL as distinct otherwise. Migration v6 dedups existing rows + adds
-- this on older databases.
CREATE UNIQUE INDEX IF NOT EXISTS idx_edges_identity
  ON links(source_seq, target_seq, kind, IFNULL(line, -1), IFNULL(col, -1));

-- File indexes.
-- idx_files_generated is PARTIAL: the generated set is a small minority of any
-- repo, so a lookup that intersects a bounded candidate list with it stays
-- proportional to the generated files, not to the repo.
CREATE INDEX IF NOT EXISTS idx_files_language ON files(language);
CREATE INDEX IF NOT EXISTS idx_files_modified_at ON files(modified_at);
CREATE INDEX IF NOT EXISTS idx_files_generated ON files(path) WHERE generated = 1;

-- Unresolved refs indexes
CREATE INDEX IF NOT EXISTS idx_unresolved_name ON refs(reference_name);
-- Also every lookup by from_seq alone, through its prefix: a symbol's
-- references, and a file's by its symbols.
CREATE INDEX IF NOT EXISTS idx_unresolved_from_name ON refs(from_seq, reference_name);
-- PARTIAL: once resolution ends nearly every row is 'failed', and those are
-- looked up by the indexes below, never by status alone.
CREATE INDEX IF NOT EXISTS idx_unresolved_pending ON refs(status) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_unresolved_failed_tail ON refs(name_tail) WHERE status = 'failed';
-- Sync's failed-import retry looks failed imports up by tail and by whole
-- name. The leading reference_kind is what makes the planner pick these over
-- idx_unresolved_failed_tail / idx_unresolved_name, whose per-key averages
-- hide how many failed calls a common tail (`index`, `types`) has.
CREATE INDEX IF NOT EXISTS idx_unresolved_failed_import_tail ON refs(reference_kind, name_tail) WHERE status = 'failed' AND reference_kind = 'imports';
CREATE INDEX IF NOT EXISTS idx_unresolved_failed_import_name ON refs(reference_kind, reference_name) WHERE status = 'failed' AND reference_kind = 'imports';
-- A failed ref through an import binding is parked under its module
-- (`module:tag`) and looked up by its whole name as well. The leading status
-- is the equality term that keeps the planner on this small index.
CREATE INDEX IF NOT EXISTS idx_unresolved_failed_module_name ON refs(status, reference_name) WHERE status = 'failed' AND name_tail GLOB 'module:*';
-- A member reference through an import binding (`store.get`) is parked under
-- its module too, and still looked up by its member: the tail its name gives,
-- what follows its last dot. Spell the expression exactly as MEMBER_TAIL_SQL
-- (reference-tail.ts) does, or SQLite will not use this index.
CREATE INDEX IF NOT EXISTS idx_unresolved_failed_module_member ON refs(status, substr(reference_name, length(rtrim(reference_name, replace(reference_name, '.', ''))) + 1)) WHERE status = 'failed' AND name_tail GLOB 'module:*';
CREATE INDEX IF NOT EXISTS idx_edges_provenance ON links(provenance);

-- Project metadata for version/provenance tracking
CREATE TABLE IF NOT EXISTS project_metadata (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);

-- Near-duplicate function bodies (src/graph/near-duplicates.ts). One MinHash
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
-- The exact score of every candidate pair near-duplicate pairing has scored,
-- keyed with a < b. Valid while neither body changes: a re-signed or deleted
-- body drops its rows (explicitly or by cascade), so a sync re-scores only the
-- pairs a changed body is in.
CREATE TABLE IF NOT EXISTS near_dup_scores (
    a TEXT NOT NULL,
    b TEXT NOT NULL,
    score REAL NOT NULL,
    PRIMARY KEY (a, b),
    FOREIGN KEY (a) REFERENCES nodes(id) ON DELETE CASCADE,
    FOREIGN KEY (b) REFERENCES nodes(id) ON DELETE CASCADE
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_near_dup_scores_b ON near_dup_scores(b);
CREATE TABLE IF NOT EXISTS near_duplicates (
    node_id TEXT NOT NULL,
    other_id TEXT NOT NULL,
    score REAL NOT NULL,
    PRIMARY KEY (node_id, other_id),
    FOREIGN KEY (node_id) REFERENCES nodes(id) ON DELETE CASCADE,
    FOREIGN KEY (other_id) REFERENCES nodes(id) ON DELETE CASCADE
) WITHOUT ROWID;
-- Files a synthesis pass skipped for reasons that depend only on their bytes
-- (src/resolution/synth-skips.ts). A row counts only while content_hash still
-- equals the file's current hash, so an edit, revert or delete invalidates it;
-- the whole table is dropped when the build version changes.
CREATE TABLE IF NOT EXISTS synth_skips (
    path TEXT PRIMARY KEY,
    content_hash TEXT NOT NULL,
    passes TEXT NOT NULL -- space-separated pass names
) WITHOUT ROWID;

-- Files whose last-seen content fed a synthesis pass, so a later sync can tell
-- an input was removed or dropped its pattern after its edges are already gone.
CREATE TABLE IF NOT EXISTS synthesis_inputs (
    file_path TEXT PRIMARY KEY REFERENCES files(path) ON DELETE CASCADE
);
