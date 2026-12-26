//! Row types and the per-run read-only node table the pool workers share.

use super::*;
use rusqlite::OptionalExtension;

// ---------------------------------------------------------------------------
// Row types (mirror src/types.ts Node + db/schema.sql bindings).
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
pub(super) struct KNode {
    pub(super) id: String,
    pub(super) kind: String,
    pub(super) name: String,
    pub(super) qualified_name: String,
    pub(super) file_path: String,
    pub(super) language: String,
    pub(super) start_line: i64,
    pub(super) end_line: i64,
    pub(super) start_column: i64,
    pub(super) end_column: i64,
    pub(super) signature: Option<String>,
    pub(super) visibility: Option<String>,
    pub(super) is_exported: bool,
    pub(super) return_type: Option<String>,
    /// JSON `string[]` (queries.ts safeJsonParse) — None when absent/malformed.
    pub(super) type_parameters: Option<Vec<String>>,
    /// JSON `string[]` like type_parameters — Kotlin `expect`/`actual` etc.
    pub(super) decorators: Option<Vec<String>>,
    /// `async` function or method: its call yields a Promise.
    pub(super) is_async: bool,
    pub(super) is_static: bool,
    /// Abstract method/class body — a `super.m()` call never lands on it.
    pub(super) is_abstract: bool,
}

impl KNode {
    /// A row selected with NODE_COLS, in that column order (positional reads:
    /// a by-name read scans the column list per column per row).
    pub(super) fn from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Self> {
        let raw_tps: Option<String> = row.get(14)?;
        let raw_decs: Option<String> = row.get(15)?;
        Ok(KNode {
            id: row.get(0)?,
            kind: row.get(1)?,
            name: row.get(2)?,
            qualified_name: row.get(3)?,
            file_path: row.get(4)?,
            language: row.get(5)?,
            start_line: row.get(6)?,
            end_line: row.get(7)?,
            start_column: row.get(8)?,
            end_column: row.get(9)?,
            signature: row.get(10)?,
            visibility: row.get(11)?,
            is_exported: row.get::<_, i64>(12)? != 0,
            return_type: row.get(13)?,
            type_parameters: raw_tps.as_deref().and_then(parse_json_string_array),
            decorators: raw_decs.as_deref().and_then(parse_json_string_array),
            is_async: row.get::<_, Option<i64>>(16)?.unwrap_or(0) != 0,
            is_static: row.get::<_, Option<i64>>(17)?.unwrap_or(0) != 0,
            is_abstract: row.get::<_, Option<i64>>(18)?.unwrap_or(0) != 0,
        })
    }
}

/// Compiled patterns for the one pattern still built per reference — the
/// C++ declarator regex, whose greedy type-capture prefix has no split form
/// (`cpp_declarator_match`). Shared by every resolver in the process and
/// FIFO-bounded: a per-resolver map compiled the same pattern once per pool
/// worker and grew without bound (the receiver-type patterns, since split
/// into `Affix` forms, once put ~50k regexes, about 2 GB, in six workers).
/// An evicted pattern just recompiles.
pub(super) struct RegexCache {
    pub(super) map: HashMap<String, Arc<Regex>>,
    pub(super) order: VecDeque<String>,
}

pub(super) const REGEX_CACHE_CAP: usize = 4096;

pub(super) static REGEX_CACHE: LazyLock<Mutex<RegexCache>> =
    LazyLock::new(|| Mutex::new(RegexCache { map: HashMap::new(), order: VecDeque::new() }));

pub(super) fn shared_regex(pattern: &str) -> Result<Arc<Regex>> {
    if let Some(re) = REGEX_CACHE.lock().unwrap_or_else(|p| p.into_inner()).map.get(pattern) {
        return Ok(re.clone());
    }
    // Compiled outside the lock: a compile is the expensive part, and two
    // workers racing on one pattern just insert the same thing twice.
    let re = Arc::new(Regex::new(pattern).map_err(|e| Error::from_reason(e.to_string()))?);
    let mut cache = REGEX_CACHE.lock().unwrap_or_else(|p| p.into_inner());
    if let Some(existing) = cache.map.get(pattern) {
        return Ok(existing.clone());
    }
    if cache.map.len() >= REGEX_CACHE_CAP {
        if let Some(oldest) = cache.order.pop_front() {
            cache.map.remove(&oldest);
        }
    }
    cache.order.push_back(pattern.to_string());
    cache.map.insert(pattern.to_string(), re.clone());
    Ok(re)
}

pub(super) fn shared_regex_count() -> usize {
    REGEX_CACHE.lock().unwrap_or_else(|p| p.into_inner()).map.len()
}

/// A candidate list as one node query returns it — that query's ORDER BY,
/// as pointers into the run's table. Cloning it is one refcount.
pub(super) type NodeList = Arc<Vec<Arc<KNode>>>;

/// The `nodes` and `files` tables of one database, loaded once and indexed
/// the way the resolver queries them. Resolution never writes nodes, so the
/// table is immutable for the run. It replaces the per-resolver caches of
/// owned row copies (`name_cache`, `qname_cache`, `file_nodes`, `node_by_id`,
/// `lower_cache`, `known_names`, `known_files`) that each pool worker filled
/// separately — six workers held up to four copies of every touched node on
/// a large corpus, and every miss was a SQLite query.
///
/// The orders reproduce the TypeScript queries' ORDER BY exactly: SQLite
/// scans a `WHERE col = ?` through the column's index in rowid order and its
/// sorter is stable, so a stable sort of the rowid-ordered group by the
/// ORDER BY keys (BINARY collation, byte order) is the same sequence.
/// `CODEGRAPH_NODE_TABLE_VERIFY=1` re-runs every replaced query and reports
/// any sequence that differs.
pub(super) struct NodeTable {
    /// getNodesByName — ORDER BY file_path, start_line.
    pub(super) by_name: HashMap<String, NodeList>,
    /// getNodesByLowerName — `lower(name) = lower(?)`, rowid order. SQLite's
    /// built-in `lower()` folds ASCII only, as `to_ascii_lowercase` does.
    /// Built on first use: only the fuzzy matcher asks.
    pub(super) by_lower: std::sync::OnceLock<HashMap<String, NodeList>>,
    /// luaBasenameIndex (import-resolver.ts): basename → indexed paths in
    /// `getAllFiles()` order (`ORDER BY path`, byte order). Built on first use.
    lua_basenames: std::sync::OnceLock<HashMap<String, Arc<Vec<String>>>>,
    /// `.rs` files by exact parent directory, sorted. Built on first use.
    rust_rs_dirs: std::sync::OnceLock<HashMap<String, Arc<Vec<String>>>>,
    /// The Python attribute-write index, built on first use.
    pub(super) python_attr_writers: std::sync::Mutex<Option<Arc<super::python_globals::PyAttrWriters>>>,
    /// Every node in rowid order — the source for the lazy indexes.
    pub(super) nodes: Vec<Arc<KNode>>,
    /// getNodesByQualifiedName — rowid order.
    pub(super) by_qname: HashMap<String, NodeList>,
    /// getNodesInFile — ORDER BY start_line.
    pub(super) by_file: HashMap<String, NodeList>,
    /// getNodeById.
    pub(super) by_id: HashMap<String, Arc<KNode>>,
    /// `SELECT path FROM files` — knownFiles.
    pub(super) files: HashSet<String>,
    /// `files`, sorted. Built on first use.
    file_list: std::sync::OnceLock<Arc<Vec<String>>>,
    pub(super) empty: NodeList,
}

/// The languages whose `field` nodes are an object literal's data members, which
/// no lookup but the one by id returns (src/resolution/object-members.ts, #3408).
const OBJECT_DATA_MEMBER_LANGUAGES: [&str; 8] = ["typescript", "tsx", "javascript", "jsx", "arkts", "vue", "svelte", "astro"];

fn is_object_data_member(n: &KNode) -> bool {
    n.kind == "field" && OBJECT_DATA_MEMBER_LANGUAGES.contains(&n.language.as_str())
}

pub(super) fn push_group(map: &mut HashMap<String, Vec<Arc<KNode>>>, key: &str, n: &Arc<KNode>) {
    match map.get_mut(key) {
        Some(list) => list.push(n.clone()),
        None => {
            map.insert(key.to_string(), vec![n.clone()]);
        }
    }
}

pub(super) fn freeze(map: HashMap<String, Vec<Arc<KNode>>>) -> HashMap<String, NodeList> {
    map.into_iter().map(|(k, v)| (k, Arc::new(v))).collect()
}

impl NodeTable {
    pub(super) fn load(conn: &Connection) -> rusqlite::Result<NodeTable> {
        let t0 = std::time::Instant::now();
        let table = Self::load_inner(conn)?;
        if std::env::var_os("CODEGRAPH_KERNEL_STATS").is_some_and(|v| v == "1") {
            eprintln!(
                "[node-table] loaded {} nodes, {} names, {} files in {} ms",
                table.by_id.len(),
                table.by_name.len(),
                table.files.len(),
                t0.elapsed().as_millis()
            );
        }
        Ok(table)
    }

    pub(super) fn load_inner(conn: &Connection) -> rusqlite::Result<NodeTable> {
        let sql = format!("SELECT {NODE_COLS} FROM nodes ORDER BY rowid");
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map([], KNode::from_row)?;
        let count: usize = conn.query_row("SELECT count(*) FROM nodes", [], |r| r.get::<_, i64>(0))? as usize;
        let mut nodes: Vec<Arc<KNode>> = Vec::with_capacity(count);
        let mut by_name: HashMap<String, Vec<Arc<KNode>>> = HashMap::with_capacity(count / 2);
        let mut by_qname: HashMap<String, Vec<Arc<KNode>>> = HashMap::with_capacity(count / 2);
        let mut by_file: HashMap<String, Vec<Arc<KNode>>> = HashMap::with_capacity(count / 8);
        let mut by_id: HashMap<String, Arc<KNode>> = HashMap::with_capacity(count);
        for row in rows {
            let n = Arc::new(row?);
            if is_object_data_member(&n) {
                by_id.insert(n.id.clone(), n);
                continue;
            }
            push_group(&mut by_name, &n.name, &n);
            push_group(&mut by_qname, &n.qualified_name, &n);
            push_group(&mut by_file, &n.file_path, &n);
            by_id.insert(n.id.clone(), n.clone());
            nodes.push(n);
        }
        for list in by_name.values_mut() {
            list.sort_by(|a, b| {
                a.file_path
                    .as_bytes()
                    .cmp(b.file_path.as_bytes())
                    .then(a.start_line.cmp(&b.start_line))
            });
        }
        for list in by_file.values_mut() {
            list.sort_by_key(|n| n.start_line);
        }
        let mut stmt = conn.prepare("SELECT path FROM files")?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        let mut files = HashSet::new();
        for p in rows {
            files.insert(p?);
        }
        let table = NodeTable {
            by_name: freeze(by_name),
            by_lower: std::sync::OnceLock::new(),
            lua_basenames: std::sync::OnceLock::new(),
            rust_rs_dirs: std::sync::OnceLock::new(),
            python_attr_writers: std::sync::Mutex::new(None),
            nodes,
            by_qname: freeze(by_qname),
            by_file: freeze(by_file),
            by_id,
            files,
            file_list: std::sync::OnceLock::new(),
            empty: Arc::new(Vec::new()),
        };
        if std::env::var_os("CODEGRAPH_NODE_TABLE_VERIFY").is_some_and(|v| v == "1") {
            let mismatches = table.verify(conn)?;
            eprintln!("[node-table] verify: {mismatches} mismatches");
        }
        Ok(table)
    }

    /// Every indexed path, in `ORDER BY path` order.
    pub(super) fn sorted_files(&self) -> Arc<Vec<String>> {
        self.file_list.get_or_init(|| {
            let mut files: Vec<String> = self.files.iter().cloned().collect();
            files.sort();
            Arc::new(files)
        }).clone()
    }

    /// The indexed paths sharing `basename`, in `ORDER BY path` order.
    pub(super) fn lua_basename_bucket(&self, basename: &str) -> Arc<Vec<String>> {
        let index = self.lua_basenames.get_or_init(|| {
            let mut m: HashMap<String, Vec<String>> = HashMap::new();
            for f in self.sorted_files().iter() {
                let base = f.rsplit('/').next().unwrap_or("").to_string();
                m.entry(base).or_default().push(f.clone());
            }
            m.into_iter().map(|(k, v)| (k, Arc::new(v))).collect()
        });
        index.get(basename).cloned().unwrap_or_default()
    }

    /// The `.rs` files directly under `dir`, sorted.
    pub(super) fn rust_rs_files_in_dir(&self, dir: &str) -> Arc<Vec<String>> {
        let index = self.rust_rs_dirs.get_or_init(|| {
            let mut m: HashMap<String, Vec<String>> = HashMap::new();
            for f in &self.files {
                let normalized = pos_normalize(f);
                if normalized.ends_with(".rs") {
                    m.entry(pos_dirname(&normalized).to_string()).or_default().push(normalized);
                }
            }
            m.into_iter()
                .map(|(k, mut v)| {
                    v.sort();
                    (k, Arc::new(v))
                })
                .collect()
        });
        index.get(dir).cloned().unwrap_or_default()
    }

    /// The lowercase-name index, built on first use.
    pub(super) fn by_lower(&self) -> &HashMap<String, NodeList> {
        self.by_lower.get_or_init(|| {
            let mut map: HashMap<String, Vec<Arc<KNode>>> = HashMap::with_capacity(self.by_name.len());
            for n in &self.nodes {
                if n.name.bytes().any(|b| b.is_ascii_uppercase()) {
                    push_group(&mut map, &n.name.to_ascii_lowercase(), n);
                } else {
                    push_group(&mut map, &n.name, n);
                }
            }
            freeze(map)
        })
    }

    /// Re-runs each replaced per-key query and counts id sequences that
    /// differ from the table's — the check behind the ordering argument
    /// above (a second pass over the database; the first five differences
    /// go to stderr).
    pub(super) fn verify(&self, conn: &Connection) -> rusqlite::Result<usize> {
        let checks: [(&str, &HashMap<String, NodeList>, &str); 4] = [
            ("name", &self.by_name, "SELECT id FROM nodes WHERE name = ?1 ORDER BY file_path, start_line"),
            ("lower", self.by_lower(), "SELECT id FROM nodes WHERE lower(name) = lower(?1)"),
            ("qname", &self.by_qname, "SELECT id FROM nodes WHERE qualified_name = ?1"),
            ("file", &self.by_file, "SELECT id FROM nodes WHERE file_path = ?1 ORDER BY start_line"),
        ];
        let mut mismatches = 0usize;
        for (label, map, sql) in checks {
            let object_members = format!("id NOT IN (SELECT id FROM nodes WHERE kind = 'field' AND language IN ('{}')) AND", OBJECT_DATA_MEMBER_LANGUAGES.join("', '"));
            let mut stmt = conn.prepare(&sql.replacen("WHERE", &format!("WHERE {object_members}"), 1))?;
            for (key, list) in map {
                let rows = stmt.query_map([key], |r| r.get::<_, String>(0))?;
                let mut expected = Vec::with_capacity(list.len());
                for id in rows {
                    expected.push(id?);
                }
                let same = expected.len() == list.len()
                    && expected.iter().zip(list.iter()).all(|(e, n)| *e == n.id);
                if !same {
                    mismatches += 1;
                    if mismatches <= 5 {
                        eprintln!("[node-table] {label} {key:?}: table {:?} vs sqlite {expected:?}",
                            list.iter().map(|n| n.id.as_str()).collect::<Vec<_>>());
                    }
                }
            }
        }
        Ok(mismatches)
    }
}

/// Tables shared across the resolvers of one run, keyed by database path
/// and run generation. `Weak`, so a table lives exactly as long as some
/// resolver holds it — the pool's workers drop theirs at teardown, and the
/// next run's generation never matches a stale entry.
pub(super) static NODE_TABLES: OnceLock<Mutex<HashMap<String, Weak<NodeTable>>>> = OnceLock::new();

pub(super) fn node_table_for(db_path: &str, generation: Option<&str>, conn: &Connection) -> Result<Arc<NodeTable>> {
    let load = || NodeTable::load(conn).map_err(|e| Error::from_reason(format!("node table: {e}")));
    let Some(generation) = generation else {
        return Ok(Arc::new(load()?));
    };
    let key = format!("{db_path}\0{generation}");
    let registry = NODE_TABLES.get_or_init(Default::default);
    // Held across the load, so concurrent workers wait for one table instead
    // of each building their own.
    let mut tables = registry.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(table) = tables.get(&key).and_then(Weak::upgrade) {
        return Ok(table);
    }
    let table = Arc::new(load()?);
    tables.retain(|_, weak| weak.strong_count() > 0);
    tables.insert(key, Arc::downgrade(&table));
    Ok(table)
}

/// Per-key query results for a resolver that never loads the node table.
/// Every statement orders rows exactly as `NodeTable::load_inner` groups them
/// (rowid breaks ties), and each node id maps to one shared `Arc`.
#[derive(Default)]
pub(super) struct QueryLookups {
    by_name: HashMap<String, NodeList>,
    by_lower: HashMap<String, NodeList>,
    by_qname: HashMap<String, NodeList>,
    by_file: HashMap<String, NodeList>,
    by_kind: HashMap<String, NodeList>,
    by_id: HashMap<String, Option<Arc<KNode>>>,
    known_files: HashMap<String, bool>,
    /// `SELECT path FROM files`, sorted — the Lua/Rust file buckets.
    sorted_files: Option<Arc<Vec<String>>>,
}

pub(super) enum LookupKey<'a> {
    Name(&'a str),
    Lower(&'a str),
    QualifiedName(&'a str),
    File(&'a str),
    Kind(&'a str),
}

impl QueryLookups {
    fn canonical(&mut self, n: KNode) -> Arc<KNode> {
        match self.by_id.get(&n.id) {
            Some(Some(existing)) => existing.clone(),
            _ => {
                let id = n.id.clone();
                let n = Arc::new(n);
                self.by_id.insert(id, Some(n.clone()));
                n
            }
        }
    }

    pub(super) fn nodes(&mut self, conn: &Connection, key: LookupKey<'_>) -> rusqlite::Result<NodeList> {
        let (memo_hit, sql, arg) = match key {
            LookupKey::Name(k) => (self.by_name.get(k), "WHERE name = ?1 ORDER BY file_path, start_line, rowid", k.to_string()),
            LookupKey::Lower(k) => (
                self.by_lower.get(&k.to_ascii_lowercase()),
                "WHERE lower(name) = ?1 ORDER BY rowid",
                k.to_ascii_lowercase(),
            ),
            LookupKey::QualifiedName(k) => (self.by_qname.get(k), "WHERE qualified_name = ?1 ORDER BY rowid", k.to_string()),
            LookupKey::File(k) => (self.by_file.get(k), "WHERE file_path = ?1 ORDER BY start_line, rowid", k.to_string()),
            LookupKey::Kind(k) => (self.by_kind.get(k), "WHERE kind = ?1 ORDER BY file_path, start_line, rowid", k.to_string()),
        };
        if let Some(hit) = memo_hit {
            return Ok(hit.clone());
        }
        let mut stmt = conn.prepare(&format!("SELECT {NODE_COLS} FROM nodes {sql}"))?;
        let rows: Vec<KNode> = stmt.query_map([&arg], KNode::from_row)?.collect::<rusqlite::Result<_>>()?;
        drop(stmt);
        let list: NodeList = Arc::new(rows.into_iter().filter(|n| !is_object_data_member(n)).map(|n| self.canonical(n)).collect());
        let memo = match key {
            LookupKey::Name(_) => &mut self.by_name,
            LookupKey::Lower(_) => &mut self.by_lower,
            LookupKey::QualifiedName(_) => &mut self.by_qname,
            LookupKey::File(_) => &mut self.by_file,
            LookupKey::Kind(_) => &mut self.by_kind,
        };
        memo.insert(arg, list.clone());
        Ok(list)
    }

    pub(super) fn node_by_id(&mut self, conn: &Connection, id: &str) -> rusqlite::Result<Option<Arc<KNode>>> {
        if let Some(hit) = self.by_id.get(id) {
            return Ok(hit.clone());
        }
        let sql = format!("SELECT {NODE_COLS} FROM nodes WHERE id = ?1");
        let row = conn.query_row(&sql, [id], KNode::from_row).optional()?;
        let n = row.map(|n| self.canonical(n));
        self.by_id.insert(id.to_string(), n.clone());
        Ok(n)
    }

    pub(super) fn known_file(&mut self, conn: &Connection, path: &str) -> rusqlite::Result<bool> {
        if let Some(&hit) = self.known_files.get(path) {
            return Ok(hit);
        }
        let hit = conn.query_row("SELECT 1 FROM files WHERE path = ?1", [path], |_| Ok(())).optional()?.is_some();
        self.known_files.insert(path.to_string(), hit);
        Ok(hit)
    }

    pub(super) fn sorted_files(&mut self, conn: &Connection) -> rusqlite::Result<Arc<Vec<String>>> {
        if let Some(files) = &self.sorted_files {
            return Ok(files.clone());
        }
        let mut stmt = conn.prepare("SELECT path FROM files")?;
        let mut files: Vec<String> = stmt.query_map([], |r| r.get::<_, String>(0))?.collect::<rusqlite::Result<_>>()?;
        files.sort();
        let files = Arc::new(files);
        self.sorted_files = Some(files.clone());
        Ok(files)
    }
}

/// safeJsonParse for the `["a","b"]` shape type_parameters is stored as —
/// returns None on anything that is not a flat array of JSON strings.
pub(super) fn parse_json_string_array(raw: &str) -> Option<Vec<String>> {
    let inner = raw.trim().strip_prefix('[')?.strip_suffix(']')?;
    if inner.trim().is_empty() {
        return Some(Vec::new());
    }
    let mut out = Vec::new();
    let mut rest = inner;
    loop {
        rest = rest.trim_start();
        let s = rest.strip_prefix('"')?;
        let mut val = String::new();
        let mut chars = s.char_indices();
        let mut escaped = false;
        let mut end = 0usize;
        let mut closed = false;
        while let Some((i, c)) = chars.next() {
            if escaped {
                val.push(match c {
                    'n' => '\n',
                    't' => '\t',
                    'r' => '\r',
                    'b' => '\u{8}',
                    'f' => '\u{c}',
                    'u' => {
                        let mut code = 0u32;
                        for _ in 0..4 {
                            let (_, h) = chars.next()?;
                            code = code * 16 + h.to_digit(16)?;
                        }
                        char::from_u32(code)?
                    }
                    other => other,
                });
                escaped = false;
            } else if c == '\\' {
                escaped = true;
            } else if c == '"' {
                end = i;
                closed = true;
                break;
            } else {
                val.push(c);
            }
        }
        if !closed || escaped {
            return None;
        }
        rest = &s[end + 1..];
        out.push(val);
        rest = rest.trim_start();
        if rest.is_empty() {
            break;
        }
        rest = rest.strip_prefix(',')?;
    }
    Some(out)
}

#[derive(Clone, Debug)]
pub(super) struct KBinding {
    pub(super) name: String,
    pub(super) kind: String,
    pub(super) node_id: Option<String>,
    pub(super) target_spec: Option<String>,
    pub(super) target_name: Option<String>,
    pub(super) exported_as: Option<String>,
    pub(super) scope_start: i64,
    pub(super) scope_end: i64,
    pub(super) storage: Option<String>,
    pub(super) line: i64,
}

impl KBinding {
    /// A JS/TS import a function or a block holds, not the module.
    pub(super) fn is_scoped_import(&self) -> bool {
        self.kind == "import" && self.storage.as_deref() == Some("scoped")
    }
}

/// A file's binding rows. Looking a name up at a line visits only the scopes
/// of the name around it: a large file can bind `err` in every function.
pub(super) struct Bindings {
    rows: Vec<KBinding>,
    by_name: std::cell::OnceCell<HashMap<String, NameScopes>>,
    rows_of: std::cell::OnceCell<HashMap<String, Vec<u32>>>,
}

/// Rows from which a file's bindings are looked up by name.
const INDEXED_ROWS: usize = 256;

/// Spans of lines, in the order they start, and a tree of their greatest ends:
/// `ends[size + k]` is the `k`th's, `ends[i]` the greater of `ends[2 * i]` and
/// `ends[2 * i + 1]`. The few that hold a line are found without reading the rest.
#[derive(Default)]
pub(super) struct Spans {
    starts: Vec<i64>,
    ends: Vec<i64>,
}

impl Spans {
    /// Of `(start, end)` pairs, in the order they start.
    pub(super) fn new(spans: impl Iterator<Item = (i64, i64)>) -> Self {
        let (starts, last): (Vec<i64>, Vec<i64>) = spans.unzip();
        let size = starts.len().next_power_of_two();
        let mut ends = vec![i64::MIN; 2 * size];
        ends[size..size + last.len()].copy_from_slice(&last);
        for i in (1..size).rev() {
            ends[i] = ends[2 * i].max(ends[2 * i + 1]);
        }
        Self { starts, ends }
    }

    /// The places of the spans that hold `line`, in order.
    pub(super) fn around(&self, line: i64) -> Vec<usize> {
        let started = self.starts.partition_point(|start| *start <= line);
        let mut found = Vec::new();
        // (tree node, its first leaf, how many leaves it covers)
        let mut pending = vec![(1usize, 0usize, self.ends.len() / 2)];
        while let Some((node, first, leaves)) = pending.pop() {
            if first >= started || self.ends[node] < line {
                continue;
            }
            if leaves == 1 {
                found.push(first);
            } else {
                pending.extend([(2 * node + 1, first + leaves / 2, leaves / 2), (2 * node, first, leaves / 2)]);
            }
        }
        found
    }
}

/// Nodes from which a file's are looked up in an index.
pub(super) const INDEXED_NODES: usize = 64;

pub(super) fn first_namespace(nodes: &[Arc<KNode>]) -> Option<Arc<KNode>> {
    nodes.iter().find(|n| n.kind == "namespace").cloned()
}

/// The nodes of a file with many, looked up by the lines they cover, by name
/// and by qualified name: every reference of the file asks.
pub(super) struct FileIndex {
    pub(super) list: NodeList,
    spans: std::cell::OnceCell<Spans>,
    last_around: RefCell<Option<(i64, NodeList)>>,
    names: std::cell::OnceCell<Vec<u32>>,
    qualified: std::cell::OnceCell<Vec<u32>>,
    /// The answers that are long themselves.
    long: RefCell<HashMap<(bool, String), NodeList>>,
    namespace: std::cell::OnceCell<Option<Arc<KNode>>>,
}

impl FileIndex {
    pub(super) fn new(list: NodeList) -> Self {
        Self {
            list,
            spans: Default::default(),
            last_around: Default::default(),
            names: Default::default(),
            qualified: Default::default(),
            long: Default::default(),
            namespace: Default::default(),
        }
    }

    pub(super) fn around(&self, line: i64) -> NodeList {
        if let Some((_, hit)) = self.last_around.borrow().as_ref().filter(|(at, _)| *at == line) {
            return hit.clone();
        }
        let spans = self.spans.get_or_init(|| Spans::new(self.list.iter().map(|n| (n.start_line, n.end_line.max(n.start_line)))));
        let found: NodeList = Arc::new(spans.around(line).into_iter().map(|k| self.list[k].clone()).collect());
        *self.last_around.borrow_mut() = Some((line, found.clone()));
        found
    }

    pub(super) fn namespace(&self) -> Option<Arc<KNode>> {
        self.namespace.get_or_init(|| first_namespace(&self.list)).clone()
    }

    /// The nodes whose name, or qualified name, is `name`, in the file's order.
    pub(super) fn called(&self, name: &str, qualified: bool) -> NodeList {
        let of = |k: u32| -> &str {
            let n = &self.list[k as usize];
            if qualified { &n.qualified_name } else { &n.name }
        };
        let order = if qualified { &self.qualified } else { &self.names };
        let order = order.get_or_init(|| {
            let mut order: Vec<u32> = (0..self.list.len() as u32).collect();
            order.sort_by(|a, b| of(*a).cmp(of(*b)));
            order
        });
        let first = order.partition_point(|&k| of(k) < name);
        let count = order[first..].partition_point(|&k| of(k) == name);
        let read = || -> NodeList { Arc::new(order[first..first + count].iter().map(|&k| self.list[k as usize].clone()).collect()) };
        if count < INDEXED_NODES {
            return read();
        }
        self.long.borrow_mut().entry((qualified, name.to_string())).or_insert_with(read).clone()
    }
}

/// A name's rows, in the order their scopes start.
#[derive(Default)]
struct NameScopes {
    rows: Vec<usize>,
    spans: Spans,
}

impl std::ops::Deref for Bindings {
    type Target = [KBinding];
    fn deref(&self) -> &[KBinding] {
        &self.rows
    }
}

impl Bindings {
    pub(super) fn new(rows: Vec<KBinding>) -> Self {
        Self { rows, by_name: Default::default(), rows_of: Default::default() }
    }

    /// The rows of `name`, in order.
    pub(super) fn named<'a>(&'a self, name: &'a str) -> impl Iterator<Item = &'a KBinding> {
        let indexed = (self.rows.len() >= INDEXED_ROWS)
            .then(|| self.rows_of.get_or_init(|| {
                let mut rows_of: HashMap<String, Vec<u32>> = HashMap::new();
                for (k, row) in self.rows.iter().enumerate() {
                    match rows_of.get_mut(row.name.as_str()) {
                        Some(rows) => rows.push(k as u32),
                        None => drop(rows_of.insert(row.name.clone(), vec![k as u32])),
                    }
                }
                rows_of
            }).get(name).map_or(&[][..], Vec::as_slice));
        let all = if indexed.is_some() { &[][..] } else { &self.rows[..] };
        indexed.unwrap_or_default().iter().map(|&k| &self.rows[k as usize]).chain(all.iter().filter(move |r| r.name == name))
    }

    /// The rows of `name` whose scope holds `line`, in the order of the rows.
    pub(super) fn around(&self, name: &str, line: i64) -> Vec<&KBinding> {
        let holds = |r: &KBinding| r.scope_start <= line && line <= r.scope_end;
        if self.rows.len() < INDEXED_ROWS {
            return self.rows.iter().filter(|r| r.name == name && holds(r)).collect();
        }
        let by_name = self.by_name.get_or_init(|| {
            let mut by_name: HashMap<String, NameScopes> = HashMap::new();
            for (k, row) in self.rows.iter().enumerate() {
                match by_name.get_mut(row.name.as_str()) {
                    Some(scopes) => scopes.rows.push(k),
                    None => drop(by_name.insert(row.name.clone(), NameScopes { rows: vec![k], spans: Spans::default() })),
                }
            }
            for NameScopes { rows, spans } in by_name.values_mut() {
                rows.sort_by_key(|&k| self.rows[k].scope_start);
                *spans = Spans::new(rows.iter().map(|&k| (self.rows[k].scope_start, self.rows[k].scope_end)));
            }
            by_name
        });
        let Some(NameScopes { rows, spans }) = by_name.get(name) else { return Vec::new() };
        let mut found: Vec<usize> = spans.around(line).into_iter().map(|k| rows[k]).collect();
        found.sort_unstable();
        found.into_iter().map(|k| &self.rows[k]).collect()
    }
}

/// A file's imports, looked up by the name each binds: every reference of the
/// file asks, and a file can have thousands.
pub(super) struct Imports {
    rows: Vec<KImport>,
    by_name: std::cell::OnceCell<HashMap<String, Vec<u32>>>,
    by_source: std::cell::OnceCell<HashMap<String, Vec<u32>>>,
}

impl std::ops::Deref for Imports {
    type Target = [KImport];
    fn deref(&self) -> &[KImport] {
        &self.rows
    }
}

impl Imports {
    pub(super) fn new(rows: Vec<KImport>) -> Self {
        Self { rows, by_name: Default::default(), by_source: Default::default() }
    }

    fn places(&self, name: &str) -> &[u32] {
        self.by_name.get_or_init(|| {
            let mut by_name: HashMap<String, Vec<u32>> = HashMap::new();
            for (k, import) in self.rows.iter().enumerate() {
                by_name.entry(import.local_name.clone()).or_default().push(k as u32);
            }
            by_name
        }).get(name).map_or(&[], Vec::as_slice)
    }

    /// The imports that bind `name`, in order.
    pub(super) fn named(&self, name: &(impl AsRef<str> + ?Sized)) -> std::vec::IntoIter<&KImport> {
        let name = name.as_ref();
        if self.rows.len() < 16 {
            return self.rows.iter().filter(|m| m.local_name == name).collect::<Vec<_>>().into_iter();
        }
        self.places(name).iter().map(|&k| &self.rows[k as usize]).collect::<Vec<_>>().into_iter()
    }

    /// The imports from `source`, in order.
    pub(super) fn naming_source(&self, source: &str) -> impl Iterator<Item = &KImport> {
        let places = self.by_source.get_or_init(|| {
            let mut by_source: HashMap<String, Vec<u32>> = HashMap::new();
            for (k, import) in self.rows.iter().enumerate() {
                by_source.entry(import.source.clone()).or_default().push(k as u32);
            }
            by_source
        }).get(source).map_or(&[][..], Vec::as_slice);
        places.iter().map(|&k| &self.rows[k as usize])
    }

    /// The imports a reference to `path` can go through, in order: those that
    /// bind it, or what stands before one of its dots.
    pub(super) fn reaching(&self, path: &str) -> Vec<&KImport> {
        if self.rows.len() < 16 {
            return self.rows.iter()
                .filter(|m| path.strip_prefix(m.local_name.as_str()).is_some_and(|rest| rest.is_empty() || rest.starts_with('.')))
                .collect();
        }
        let mut places: Vec<u32> = path.match_indices('.').map(|(at, _)| &path[..at]).chain([path])
            .flat_map(|name| self.places(name)).copied().collect();
        places.sort_unstable();
        places.into_iter().map(|k| &self.rows[k as usize]).collect()
    }
}

/// ImportMapping (import-resolver.ts).
#[derive(Clone, Debug)]
pub(super) struct KImport {
    pub(super) local_name: String,
    pub(super) exported_name: String,
    pub(super) source: String,
    pub(super) is_default: bool,
    pub(super) is_namespace: bool,
}

/// ReExport (import-resolver.ts).
#[derive(Clone, Debug)]
pub(super) struct KReExport {
    pub(super) kind: &'static str, // 'named' | 'wildcard'
    pub(super) exported_name: Option<String>,
    pub(super) original_name: Option<String>,
    pub(super) source: String,
}

/// FileExportIndex (import-resolver.ts): per-file export lookup —
/// first-wins `by_name` over `isExported` nodes plus binding-row aliases,
/// and the three default-export guesses. (The TS `declared` map is dead
/// code there and not ported.)
#[derive(Debug)]
pub(super) struct FileExportIndexK {
    pub(super) by_name: HashMap<String, Arc<KNode>>,
    pub(super) default_component: Option<Arc<KNode>>,
    pub(super) default_binding: Option<Arc<KNode>>,
    /// Exported members of something else in a JS/TS file (`export const d =
    /// { f() {} }` → `d::f`) by name: no import's first answer, only its last,
    /// after the file's own bindings, export clause and re-exports (#2945).
    /// That last answer is what reaches `d.f` through `export const { f } = d`,
    /// whose binding has no node of its own.
    pub(super) members: HashMap<String, Arc<KNode>>,
    /// import-resolver.ts `defaultFnClass`: the file's first exported function
    /// or class, the guess for `export default <expression>` (`memo(Card)`),
    /// which names no declaration.
    pub(super) default_fn_class: Option<Arc<KNode>>,
    /// The file states an `export default` naming no declaration that is not
    /// an anonymous function, class or arrow (upstream's `'unstated'`, the
    /// only case `default_fn_class` answers; `'anonymous'` binds nothing).
    pub(super) default_expr: bool,
}

/// WorkspacePackages (workspace-packages.ts).
#[derive(Clone, Debug, Default)]
/// workspace-packages.ts PackageEntries.
pub(super) struct WorkspaceEntriesK {
    /// `exports` key → targets, best first (ordered like the map was read).
    pub(super) exports: Vec<(String, Vec<String>)>,
    /// The same keys' `browser` condition targets, best first.
    pub(super) browser: Vec<(String, Vec<String>)>,
    /// source/module/main/types/typings targets, best first.
    pub(super) main: Vec<String>,
}

pub(super) struct WorkspaceK {
    pub(super) source_entries: Vec<(String, String)>,
    pub(super) by_name: HashMap<String, String>,
    pub(super) entry_by_name: Option<HashMap<String, String>>,
    pub(super) local_link_names: HashSet<String>,
    /// Package directory → its manifest's declared entries.
    pub(super) entries_by_dir: HashMap<String, WorkspaceEntriesK>,
    /// Manifest directory → path-dependency name → package directory.
    pub(super) scoped_by_name: HashMap<String, HashMap<String, String>>,
    /// Folders below the root that declare workspaces of their own.
    pub(super) nested_roots: Vec<String>,
}

// ---------------------------------------------------------------------------
// Query layer — every statement reproduces the TypeScript ORDER BY verbatim
// (src/db/queries.ts): candidate order is observable through findBestMatch's
// first-max scoring.
// ---------------------------------------------------------------------------

pub(super) const NODE_COLS: &str = "id, kind, name, qualified_name, file_path, language, \
                         start_line, end_line, start_column, end_column, \
                         signature, visibility, is_exported, return_type, \
                         type_parameters, decorators, is_async, is_static, is_abstract";
