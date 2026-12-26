//! Query layer — every statement reproduces the TypeScript ORDER BY verbatim (src/db/queries.ts).

use super::*;

/// src/file-limits.ts MAX_SOURCE_FILE_SIZE_BYTES: extraction skips anything
/// larger, so resolution does not read it either.
const MAX_SOURCE_FILE_SIZE_BYTES: u64 = 4 * 1024 * 1024;

/// A source file's text, or None for a missing file, a non-file, or one over
/// the size limit. The size check comes before the read, so a package archive
/// that import metadata points at (`file:*.har`) is never loaded. Invalid
/// UTF-8 decodes the way extraction's `bytes.toString('utf8')` does, one
/// U+FFFD per bad sequence, so a Latin-1 comment keeps every line and the
/// UTF-16 columns extraction recorded.
pub(super) fn read_source(path: impl AsRef<std::path::Path>) -> Option<String> {
    let meta = std::fs::metadata(&path).ok()?;
    if !meta.is_file() || meta.len() > MAX_SOURCE_FILE_SIZE_BYTES {
        return None;
    }
    let bytes = std::fs::read(path).ok()?;
    Some(String::from_utf8(bytes).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned()))
}

/// manualMockNames' payload: every name (and its lowercase) a `__mocks__/`
/// file declares.
pub(super) struct MockNames {
    pub names: HashSet<String>,
    pub lower: HashSet<String>,
}

/// The mockless view's node filter: `__mocks__/` nodes out, order kept.
fn drop_mock_nodes(list: NodeList) -> NodeList {
    if !list.iter().any(|n| is_manual_mock_path(&n.file_path)) {
        return list;
    }
    Arc::new(list.iter().filter(|n| !is_manual_mock_path(&n.file_path)).cloned().collect())
}

/// classExpressions' payload (#2499): the classes named class expressions
/// declare — by name, by file, the files holding them, and the ids of them
/// and their members, which a reference outside them resolves without.
pub(super) struct ClassExprIndex {
    pub by_name: HashMap<String, Vec<Arc<KNode>>>,
    pub by_file: HashMap<String, Vec<Arc<KNode>>>,
    pub files: HashSet<String>,
    pub hidden_ids: HashSet<String>,
    pub hidden_names: HashSet<String>,
}

/// CLASS_EXPRESSION_REF_LANGUAGES: the languages a class expression's class
/// and the references to its name can be written in — TS/JS, and the
/// scripts of Vue, Svelte and Astro files.
const CLASS_EXPR_LANGS: &[&str] = &[
    "typescript", "tsx", "javascript", "jsx", "arkts", "vue", "svelte", "astro",
];

/// isJsClassExpression — a class a named class expression declares: its
/// signature is its head (`class Widget extends Base`), which a class
/// declaration doesn't carry.
fn is_js_class_expression(n: &KNode) -> bool {
    n.kind == "class" && n.signature.is_some() && CLASS_EXPR_LANGS.contains(&n.language.as_str())
}

/// writtenIn — `r` is written inside `node`'s source range.
fn written_in(n: &KNode, r: &ResolveRefIn) -> bool {
    n.file_path == r.file_path
        && (r.line > n.start_line || (r.line == n.start_line && r.column >= n.start_column))
        && (r.line < n.end_line || (r.line == n.end_line && r.column <= n.end_column))
}

/// What `derived_list` leaves out.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub(super) enum Derived {
    NoClassExpressions,
    NoImports,
    NotCallable,
}

impl KernelResolver {
    /// The live connection — errors once close() has run. Statements borrow
    /// it, so the Option indirection stays inside this accessor.
    pub(super) fn conn(&self) -> Res<&Connection> {
        self.conn
            .as_ref()
            .ok_or_else(|| Error::from_reason("KernelResolver is closed").into())
    }

    pub(super) fn table(&self) -> Res<&NodeTable> {
        if let Some(t) = self.table.get() {
            return Ok(t);
        }
        let table = node_table_for(&self.db_path, self.generation.as_deref(), self.conn()?)?;
        Ok(self.table.get_or_init(|| table))
    }

    /// A query-mode lookup: `f` runs against the memo and the connection.
    fn with_lookups<T>(
        &self,
        f: impl FnOnce(&mut QueryLookups, &Connection) -> rusqlite::Result<T>,
    ) -> Option<Res<T>> {
        let cell = self.lookups.as_ref()?;
        Some(match self.conn() {
            Ok(conn) => f(&mut cell.borrow_mut(), conn).map_err(|e| Error::from_reason(e.to_string()).into()),
            Err(e) => Err(e),
        })
    }

    /// The class-expression-free view's node filter
    /// (classExpressionFreeView's `keep`, #2499): the classes named class
    /// expressions declare and their members, out; order kept.
    fn drop_class_expr_nodes(&self, list: NodeList) -> Res<NodeList> {
        let Some(idx) = self.class_expr_index()? else {
            return Ok(list);
        };
        Ok(self.derived_list(list, Derived::NoClassExpressions, |n| !idx.hidden_ids.contains(&n.id)))
    }

    /// `list` without the nodes `keep` refuses, kept for the next call when it is
    /// long: a name or a file with thousands of nodes is asked for by each of its
    /// references. `keep` says the same for as long as the resolver lives.
    pub(super) fn derived_list(&self, list: NodeList, what: Derived, keep: impl Fn(&KNode) -> bool) -> NodeList {
        let read = |list: &NodeList| {
            if list.iter().all(|n| keep(n)) { list.clone() } else { Arc::new(list.iter().filter(|n| keep(n)).cloned().collect()) }
        };
        if list.len() < 64 {
            return read(&list);
        }
        let mut kept = self.derived_lists.borrow_mut();
        if kept.len() >= 1024 {
            kept.clear();
        }
        // The list itself is held beside the answer, so its address stays its own.
        kept.entry((Arc::as_ptr(&list) as usize, what)).or_insert_with(|| { let answer = read(&list); (list, answer) }).1.clone()
    }

    /// queries.getNodesByName — ORDER BY file_path, start_line.
    pub(super) fn nodes_by_name(&self, name: &str) -> Res<NodeList> {
        let mut list = if let Some(r) = self.with_lookups(|l, c| l.nodes(c, LookupKey::Name(name))) {
            r?
        } else {
            let t = self.table()?;
            t.by_name.get(name).cloned().unwrap_or_else(|| t.empty.clone())
        };
        // Only a name some mock declares can lose a node (mocklessContextFor).
        if self.mockless.get() && self.manual_mock_names()?.is_some_and(|m| m.names.contains(name)) {
            list = drop_mock_nodes(list);
        }
        if self.class_expr_free.get() && self.class_expr_index()?.is_some_and(|idx| idx.hidden_names.contains(name)) {
            list = self.drop_class_expr_nodes(list)?;
        }
        Ok(list)
    }

    /// queries.getNodesByLowerName — `WHERE lower(name) = lower(?)`, no
    /// ORDER BY (rowid order, same as the TS reader).
    pub(super) fn nodes_by_lower_name(&self, name: &str) -> Res<NodeList> {
        let mut list = if let Some(r) = self.with_lookups(|l, c| l.nodes(c, LookupKey::Lower(name))) {
            r?
        } else {
            let t = self.table()?;
            t.by_lower().get(&name.to_ascii_lowercase()).cloned().unwrap_or_else(|| t.empty.clone())
        };
        if self.mockless.get()
            && self.manual_mock_names()?.is_some_and(|m| m.lower.contains(&name.to_lowercase()))
        {
            list = drop_mock_nodes(list);
        }
        if self.class_expr_free.get() {
            list = self.drop_class_expr_nodes(list)?;
        }
        Ok(list)
    }

    /// queries.getNodesByQualifiedName — no ORDER BY (TS uses rowid order).
    pub(super) fn nodes_by_qualified_name(&self, qname: &str) -> Res<NodeList> {
        let mut list = if let Some(r) = self.with_lookups(|l, c| l.nodes(c, LookupKey::QualifiedName(qname))) {
            r?
        } else {
            let t = self.table()?;
            t.by_qname.get(qname).cloned().unwrap_or_else(|| t.empty.clone())
        };
        if self.mockless.get() && self.manual_mock_names()?.is_some() {
            list = drop_mock_nodes(list);
        }
        if self.class_expr_free.get() {
            list = self.drop_class_expr_nodes(list)?;
        }
        Ok(list)
    }

    /// manualMockNames (resolution/index.ts #2455): the names every Jest or
    /// Vitest manual mock (`__mocks__/`) declares, `None` when the project
    /// has none. Read once — the node table it feeds is a run constant.
    pub(super) fn manual_mock_names(&self) -> Res<Option<Rc<MockNames>>> {
        if let Some(v) = self.mock_names.get() {
            return Ok(v.clone());
        }
        let files = self.project_files()?;
        let mut names = HashSet::new();
        let mut lower = HashSet::new();
        for file in files.iter().filter(|f| is_manual_mock_path(f)) {
            for n in self.nodes_in_file_unfiltered(file)?.iter() {
                lower.insert(n.name.to_lowercase());
                names.insert(n.name.clone());
            }
        }
        let v = if names.is_empty() { None } else { Some(Rc::new(MockNames { names, lower })) };
        Ok(self.mock_names.get_or_init(|| v).clone())
    }

    /// classExpressions (resolution/index.ts #2499): the classes named class
    /// expressions declare — by name, by file, the files holding them, and
    /// the ids of them and their members. A class a CommonJS module exports
    /// is left out: the module binds it, so it reads as a declaration does.
    /// Read once — the node table it feeds is a run constant.
    pub(super) fn class_expr_index(&self) -> Res<Option<Rc<ClassExprIndex>>> {
        if let Some(v) = self.class_expr_index.get() {
            return Ok(v.clone());
        }
        let mut by_name: HashMap<String, Vec<Arc<KNode>>> = HashMap::new();
        let mut by_file: HashMap<String, Vec<Arc<KNode>>> = HashMap::new();
        let mut by_key: HashMap<(String, String), Arc<KNode>> = HashMap::new();
        let mut files = HashSet::new();
        let (mut hidden_ids, mut hidden_names) = (HashSet::new(), HashSet::new());
        for n in self.nodes_by_kind("class")?.iter() {
            if !is_js_class_expression(n) || self.class_expr_common_js_exported(n) {
                continue;
            }
            by_name.entry(n.name.clone()).or_default().push(n.clone());
            by_file.entry(n.file_path.clone()).or_default().push(n.clone());
            by_key.insert((n.file_path.clone(), n.qualified_name.clone()), n.clone());
            files.insert(n.file_path.clone());
            hidden_ids.insert(n.id.clone());
            hidden_names.insert(n.name.clone());
        }
        // A member is its class's when it is declared in its file under its
        // qualified name (`Widget::run` of `Widget`).
        for file in &files {
            for n in self.nodes_in_file_unfiltered(file)?.iter() {
                if !matches!(n.kind.as_str(), "method" | "property" | "field") {
                    continue;
                }
                if let Some(cut) = n.qualified_name.rfind("::") {
                    if by_key.contains_key(&(n.file_path.clone(), n.qualified_name[..cut].to_string())) {
                        hidden_ids.insert(n.id.clone());
                        hidden_names.insert(n.name.clone());
                    }
                }
            }
        }
        let v = (!by_name.is_empty()).then(|| Rc::new(ClassExprIndex { by_name, by_file, files, hidden_ids, hidden_names }));
        Ok(self.class_expr_index.get_or_init(|| v).clone())
    }

    /// isCommonJsExportedClass — `module.exports = class Router {…}` and
    /// `exports.Store = class Store {…}` are their module's value, which a
    /// require hands to every importer: the class is not scoped.
    fn class_expr_common_js_exported(&self, n: &KNode) -> bool {
        let Some(file) = self.read_file_uncached(&n.file_path) else {
            return false;
        };
        let prev = (n.start_line >= 2)
            .then(|| file.line((n.start_line - 2) as usize))
            .flatten()
            .unwrap_or("");
        let Some(line) = file.line((n.start_line - 1) as usize) else {
            return false;
        };
        let before = format!(
            "{prev}\n{}",
            &line[..usize::try_from(n.start_column).unwrap_or(0).min(line.len())]
        );
        re!(r"(?:^|[^\w$.])(?:module\.)?exports(?:\.[A-Za-z_$][\w$]*)?\s*=\s*$").is_match(&before)
    }

    /// classExpressionFreeContextFor (#2499): a reference written outside
    /// every named class expression resolves without the classes they
    /// declare and their members — `new Widget()` elsewhere links nothing,
    /// and a same-named class, function or binding keeps its links. Inside
    /// one the whole graph applies, unless the name is another class
    /// expression's, bound inside that one alone.
    pub(super) fn class_expr_free_for(&self, r: &ResolveRefIn) -> Res<bool> {
        if !CLASS_EXPR_LANGS.contains(&r.language.as_str()) {
            return Ok(false);
        }
        let Some(idx) = self.class_expr_index()? else {
            return Ok(false);
        };
        let first = r.reference_name.split('.').next().unwrap_or("");
        let named = idx.by_name.get(first);
        let inside = idx
            .by_file
            .get(&r.file_path)
            .is_some_and(|ns| ns.iter().any(|n| written_in(n, r)));
        Ok(!inside || named.is_some_and(|ns| !ns.iter().any(|n| written_in(n, r))))
    }

    /// classExpressionOnlyNames (#2499): the names only class expressions'
    /// classes and members carry — they name nothing in the free view, so
    /// the prefilter drops the references that would search for them.
    fn class_expr_only_names(&self) -> Res<Rc<HashSet<String>>> {
        if let Some(v) = self.class_expr_only.get() {
            return Ok(v.clone());
        }
        let mut only = HashSet::new();
        if let Some(idx) = self.class_expr_index()? {
            let mut names = HashSet::new();
            for id in &idx.hidden_ids {
                if let Some(n) = self.node_by_id(id)? {
                    names.insert(n.name.clone());
                }
            }
            for name in names {
                if self
                    .nodes_by_name(&name)?
                    .iter()
                    .all(|n| idx.hidden_ids.contains(&n.id))
                {
                    only.insert(name);
                }
            }
        }
        Ok(self.class_expr_only.get_or_init(|| Rc::new(only)).clone())
    }

    /// queries.getNodesByKind — ORDER BY file_path, start_line. The
    /// class-expression index's raw read: no resolution path iterates nodes
    /// by kind, so the free view has nothing to hide through it.
    pub(super) fn nodes_by_kind(&self, kind: &str) -> Res<NodeList> {
        if let Some(r) = self.with_lookups(|l, c| l.nodes(c, LookupKey::Kind(kind))) {
            return r;
        }
        let t = self.table()?;
        Ok(Arc::new(t.nodes.iter().filter(|n| n.kind == kind).cloned().collect()))
    }

    /// queries.getNodesInFile — ORDER BY start_line. In the
    /// class-expression-free view the classes' files lose their hidden
    /// nodes; the lookups an import reads a module's exports by
    /// (`file_export_index`, `manual_mock_names`) stay whole.
    pub(super) fn nodes_in_file(&self, file_path: &str) -> Res<NodeList> {
        let list = self.nodes_in_file_unfiltered(file_path)?;
        if self.class_expr_free.get()
            && self
                .class_expr_index()?
                .is_some_and(|idx| idx.files.contains(file_path))
        {
            return self.drop_class_expr_nodes(list);
        }
        Ok(list)
    }

    /// The index of `nodes_in_file`; None in a file with few, whose nodes the
    /// caller reads itself.
    fn file_index(&self, list: &NodeList) -> Option<Rc<FileIndex>> {
        if list.len() < INDEXED_NODES {
            return None;
        }
        let mut kept = self.file_indexes.borrow_mut();
        if kept.len() >= 256 {
            kept.clear();
        }
        // The index holds the list, so its address stays its own.
        Some(kept.entry(Arc::as_ptr(list) as usize).or_insert_with(|| Rc::new(FileIndex::new(list.clone()))).clone())
    }

    /// The nodes of `nodes_in_file` whose lines hold `line`, in order. (These
    /// three give all of a file's nodes when it has few: the caller's own
    /// conditions stay.)
    pub(super) fn nodes_around(&self, file_path: &str, line: i64) -> Res<NodeList> {
        let all = self.nodes_in_file(file_path)?;
        Ok(self.file_index(&all).map_or(all, |index| index.around(line)))
    }

    /// The first namespace of a file: a JVM file's package.
    pub(super) fn namespace_in_file(&self, file_path: &str) -> Res<Option<Arc<KNode>>> {
        let all = self.nodes_in_file(file_path)?;
        Ok(match self.file_index(&all) { Some(index) => index.namespace(), None => first_namespace(&all) })
    }

    /// The nodes of `nodes_in_file` named `name`, in order.
    pub(super) fn nodes_named_in_file(&self, file_path: &str, name: &str) -> Res<NodeList> {
        let all = self.nodes_in_file(file_path)?;
        Ok(self.file_index(&all).map_or(all, |index| index.called(name, false)))
    }

    /// The nodes of `nodes_in_file` whose qualified name is `name`, in order.
    pub(super) fn nodes_qualified_in_file(&self, file_path: &str, name: &str) -> Res<NodeList> {
        let all = self.nodes_in_file(file_path)?;
        Ok(self.file_index(&all).map_or(all, |index| index.called(name, true)))
    }

    /// `nodes_in_file` before either resolution view filters it — what the
    /// indexes and the export lookups read.
    pub(super) fn nodes_in_file_unfiltered(&self, file_path: &str) -> Res<NodeList> {
        if let Some(r) = self.with_lookups(|l, c| l.nodes(c, LookupKey::File(file_path))) {
            return r;
        }
        let t = self.table()?;
        Ok(t.by_file.get(file_path).cloned().unwrap_or_else(|| t.empty.clone()))
    }

    /// getNodeById over an optional id (a binding row's `node_id`).
    pub(super) fn node_by_opt_id(&self, id: Option<&str>) -> Res<Option<Arc<KNode>>> {
        match id {
            Some(id) => self.node_by_id(id),
            None => Ok(None),
        }
    }

    /// queries.getNodeById.
    pub(super) fn node_by_id(&self, id: &str) -> Res<Option<Arc<KNode>>> {
        if let Some(r) = self.with_lookups(|l, c| l.node_by_id(c, id)) {
            return r;
        }
        Ok(self.table()?.by_id.get(id).cloned())
    }

    /// knownSymbols membership (`SELECT DISTINCT name FROM nodes`); false
    /// once closed. In the class-expression-free view a name only their
    /// classes and members carry names nothing (classExpressionOnlyNames,
    /// #2499).
    pub(super) fn known_name(&self, name: &str) -> bool {
        let known = if let Some(r) = self.with_lookups(|l, c| l.nodes(c, LookupKey::Name(name))) {
            r.is_ok_and(|list| !list.is_empty())
        } else {
            self.table().is_ok_and(|t| t.by_name.contains_key(name))
        };
        known
            && !(self.class_expr_free.get()
                && self.class_expr_only_names().is_ok_and(|o| o.contains(name)))
    }

    /// knownFiles membership (`SELECT path FROM files`); false once closed.
    pub(super) fn known_file(&self, path: &str) -> bool {
        if let Some(r) = self.with_lookups(|l, c| l.known_file(c, path)) {
            return r.unwrap_or(false);
        }
        self.table().is_ok_and(|t| t.files.contains(path))
    }

    /// Every indexed path, sorted — query mode's source for the file buckets.
    pub(super) fn sorted_files(&self) -> Option<Arc<Vec<String>>> {
        self.with_lookups(|l, c| l.sorted_files(c)).map(|r| r.unwrap_or_default())
    }

    /// Every indexed path, sorted, from the lookups or the node table. A walk
    /// over the table's own set takes a new order each run, and its links with it.
    pub(super) fn project_files(&self) -> Res<Arc<Vec<String>>> {
        match self.sorted_files() {
            Some(files) => Ok(files),
            None => Ok(self.table()?.sorted_files()),
        }
    }

    /// queries.getBindings — ORDER BY rowid.
    pub(super) fn bindings(&mut self, file_path: &str) -> Res<Rc<Bindings>> {
        if let Some(v) = self.bindings_cache.get(file_path) {
            return Ok(v.clone());
        }
        let mut stmt = self
            .conn()?
            .prepare(
                "SELECT name, kind, node_id, target_spec, target_name, \
                 exported_as, scope_start, scope_end, storage, line \
                 FROM bindings WHERE file_path = ?1 ORDER BY rowid",
            )
            .map_err(|e| Error::from_reason(e.to_string()))?;
        let rows = stmt
            .query_map([file_path], |row| {
                Ok(KBinding {
                    name: row.get(0)?,
                    kind: row.get(1)?,
                    node_id: row.get(2)?,
                    target_spec: row.get(3)?,
                    target_name: row.get(4)?,
                    exported_as: row.get(5)?,
                    scope_start: row.get(6)?,
                    scope_end: row.get(7)?,
                    storage: row.get(8)?,
                    line: row.get(9)?,
                })
            })
            .map_err(|e| Error::from_reason(e.to_string()))?;
        let mut v = Vec::new();
        for b in rows {
            v.push(b.map_err(|e| Error::from_reason(e.to_string()))?);
        }
        drop(stmt); // release the self.conn borrow before the cache write
        let v = Rc::new(Bindings::new(v));
        self.bindings_cache.put(file_path.to_string(), v.clone());
        Ok(v)
    }

    /// context.fileExists — the knownFiles set answers for the exact and the
    /// `\`-normalized spelling, then lexical containment + existsSync
    /// fallback for files not yet indexed (queries' per-candidate hot path).
    pub(super) fn file_exists(&self, rel: &str) -> bool {
        let normalized = rel.replace('\\', "/");
        if self.known_file(rel) || self.known_file(normalized.as_str()) {
            return true;
        }
        lexical_path_within_root(&self.root_abs, rel)
            && std::fs::metadata(pos_resolve(&self.root_abs, rel)).is_ok()
    }

    /// context.getFileLines — `readFile` content split on /\r?\n/,
    /// LRU-cached (nulls cached too).
    pub(super) fn read_file(&mut self, rel: &str) -> Option<Rc<SourceFile>> {
        if let Some(v) = self.file_cache.get(rel) {
            return v.clone();
        }
        let v = read_source(pos_resolve(&self.root_abs, rel))
            .map(|text| Rc::new(SourceFile::new(text)));
        self.file_cache.put(rel.to_string(), v.clone());
        v
    }

    /// `read_file` for a sweep over many files: a cached file is shared, an
    /// uncached one is read without entering the cache, so the sweep doesn't
    /// evict the files other strategies keep there.
    pub(super) fn read_file_uncached(&self, rel: &str) -> Option<Rc<SourceFile>> {
        if let Some(v) = self.file_cache.get(rel) {
            return v.clone();
        }
        read_source(pos_resolve(&self.root_abs, rel)).map(|text| Rc::new(SourceFile::new(text)))
    }

    // -----------------------------------------------------------------------
    // Bindings → import mappings / re-exports (import-resolver.ts)
    // -----------------------------------------------------------------------

    /// importMappingsFromBindings: one mapping per `import` row with a
    /// specifier. (TS falls through to extractImportMappings for a file with
    /// no rows, which always yields `[]` — the same empty list.)
    pub(super) fn import_mappings_from_bindings(&self, rows: &[KBinding]) -> Vec<KImport> {
        rows.iter()
            .filter(|r| r.kind == "import")
            .filter_map(|r| {
                let source = r.target_spec.clone()?;
                let exported_name = r.target_name.clone().unwrap_or_else(|| r.name.clone());
                Some(KImport {
                    local_name: r.name.clone(),
                    is_default: exported_name == "default",
                    is_namespace: exported_name == "*",
                    exported_name,
                    source,
                })
            })
            .collect()
    }

    /// getImportMappings equivalent — bindings-backed, no source fallback
    /// needed (extractImportMappings is a stub returning []).
    pub(super) fn import_mappings(&mut self, file_path: &str) -> Res<Rc<Imports>> {
        if let Some(v) = self.import_map_cache.get(file_path) {
            return Ok(v.clone());
        }
        let rows = self.bindings(file_path)?;
        let v = Rc::new(Imports::new(self.import_mappings_from_bindings(&rows)));
        self.import_map_cache.insert(file_path.to_string(), v.clone());
        Ok(v)
    }

    /// reExportsFromBindings, plus imports a local export clause re-exports.
    pub(super) fn reexports(&mut self, file_path: &str) -> Res<Rc<Vec<KReExport>>> {
        if let Some(v) = self.reexport_cache.get(file_path) {
            return Ok(v.clone());
        }
        let rows = self.bindings(file_path)?;
        let mut out = Vec::new();
        for r in rows.iter() {
            // `import { signIn } from './auth'; export { signIn as login };`
            // forwards the import like `export { signIn as login } from
            // './auth'`. A namespace import (`import * as ns`) exports a
            // module object, not a member of it.
            if r.kind == "import" {
                if let (Some(exported), Some(source)) = (&r.exported_as, &r.target_spec) {
                    let original = r.target_name.clone().unwrap_or_else(|| r.name.clone());
                    if original != "*" {
                        out.push(KReExport {
                            kind: "named",
                            exported_name: Some(exported.clone()),
                            original_name: Some(original),
                            source: source.clone(),
                        });
                    }
                }
                continue;
            }
            if r.kind != "reexport" || r.target_spec.is_none() {
                continue;
            }
            if r.name == "*" {
                // `export * as ns from` exports one name, `ns`, not the
                // module's members (reExportsFromBindings).
                if r.exported_as.as_deref().is_some_and(|a| a != "*") {
                    out.push(KReExport {
                        kind: "namespace",
                        exported_name: r.exported_as.clone(),
                        original_name: None,
                        source: r.target_spec.clone().unwrap(),
                    });
                    continue;
                }
                out.push(KReExport {
                    kind: "wildcard",
                    exported_name: None,
                    original_name: None,
                    source: r.target_spec.clone().unwrap(),
                });
            } else {
                out.push(KReExport {
                    kind: "named",
                    exported_name: Some(r.exported_as.clone().unwrap_or_else(|| r.name.clone())),
                    original_name: Some(r.name.clone()),
                    source: r.target_spec.clone().unwrap(),
                });
            }
        }
        let v = Rc::new(out);
        self.reexport_cache.insert(file_path.to_string(), v.clone());
        Ok(v)
    }

    /// getFileExportIndex (import-resolver.ts).
    pub(super) fn file_export_index(&mut self, file_path: &str) -> Res<Rc<FileExportIndexK>> {
        if let Some(v) = self.export_index.get(file_path) {
            return Ok(v.clone());
        }
        let nodes = self.nodes_in_file_unfiltered(file_path)?;
        let mut by_name: HashMap<String, Arc<KNode>> = HashMap::new();
        let mut members: HashMap<String, Arc<KNode>> = HashMap::new();
        let mut default_component: Option<Arc<KNode>> = None;
        let mut default_fn_class: Option<Arc<KNode>> = None;
        for n in nodes.iter() {
            if !n.is_exported {
                continue;
            }
            // An exported object literal's method is a member of the object,
            // not one of the module's own bindings: an import of the name
            // means the module's `export function f` (upstream 59eb0d28).
            if is_js_member_node(n) {
                members.entry(n.name.clone()).or_insert_with(|| n.clone());
                continue;
            }
            by_name.entry(n.name.clone()).or_insert_with(|| n.clone());
            if default_component.is_none() && n.kind == "component" && matches!(std::path::Path::new(file_path).extension().and_then(|s| s.to_str()), Some("svelte" | "vue" | "astro")) {
                default_component = Some(n.clone());
            }
            if default_fn_class.is_none() && (n.kind == "function" || n.kind == "class") {
                // Only the expression-default fallback below reads this; it
                // narrows to a node the expression names.
                default_fn_class = Some(n.clone());
            }
        }
        let rows = self.bindings(file_path)?;
        // `export default <expression>` leaves a nodeless `default` marker row
        // (as does an anonymous function, class or arrow, which binds nothing).
        let marker_lines: Vec<i64> = rows
            .iter()
            .filter(|r| r.exported_as.as_deref() == Some("default") && r.node_id.is_none())
            .map(|r| r.line)
            .collect();
        let mut default_expr = false;
        let source = self.read_file(file_path);
        let text = source.as_ref().map(|s| s.text()).unwrap_or("");
        if !marker_lines.is_empty() {
            let mut anonymous = false;
            for &line in marker_lines.iter() {
                // A default's head may span lines (`export default (\n  x\n) => x`):
                // upstream's readDefaultExport scans the whole statement, so the
                // classifier gets the source from the marker's line to the end.
                let head = text.split('\n').skip(line.saturating_sub(1) as usize).collect::<Vec<_>>().join("\n");
                if export_default_head_is_anonymous(&head) {
                    anonymous = true;
                } else {
                    default_expr = true;
                }
            }
            default_expr &= !anonymous;
            // The node an expression default names is one of its arguments —
            // `export default observable(Model)` names `Model` — not the
            // module's first export, which a fork guard keeps out of alias
            // flow (`export default build()` links nothing).
            if default_expr {
                let mut chosen = None;
                for &line in marker_lines.iter() {
                    let head = text.split('\n').nth(line.saturating_sub(1) as usize).unwrap_or("");
                    let Some(at) = re!(r"(?-u:\b)export\s+default\s+").find(head) else { continue };
                    let expr = &head[at.end()..];
                    for word in re!(r"[A-Za-z_$][\w$]*").find_iter(expr).map(|m| m.as_str()).skip(1) {
                        if let Some(node) = nodes.iter().find(|n| {
                            n.name == word
                                && n.is_exported
                                && matches!(n.kind.as_str(), "function" | "class" | "component" | "constant" | "variable")
                        }) {
                            chosen = Some(node.clone());
                            break;
                        }
                    }
                    if chosen.is_some() { break; }
                }
                default_fn_class = chosen;
            }
        }
        let by_id: HashMap<&str, &Arc<KNode>> = nodes.iter().map(|n| (n.id.as_str(), n)).collect();
        let mut default_binding: Option<Arc<KNode>> = None;
        if let Some(bound) = default_export_binding(&rows) {
            // The binding row names the declaration it exports; by name alone
            // a same-named function nested earlier in the file would win.
            // A member of something else in the file is no default while the
            // file declares a binding of that name (upstream 59eb0d28).
            let own_declared = nodes
                .iter()
                .any(|n| n.name == bound.name && is_default_binding_kind(&n.kind) && !is_js_member_node(n));
            default_binding = bound
                .node_id
                .as_deref()
                .and_then(|id| by_id.get(id))
                .filter(|n| n.name == bound.name && is_default_binding_kind(&n.kind))
                .filter(|n| !is_js_member_node(n) || !own_declared)
                .map(|n| (*n).clone());
            if default_binding.is_none() {
                let mut candidates: Vec<&Arc<KNode>> = nodes
                    .iter()
                    .filter(|n| n.name == bound.name && is_default_binding_kind(&n.kind))
                    .collect();
                candidates.sort_by(|a, b| {
                    a.start_line
                        .cmp(&b.start_line)
                        .then(a.start_column.cmp(&b.start_column))
                });
                // `export default f` names the module's own binding before an
                // object's method of that name; a destructured binding
                // (`export default k` of `const { k } = d`) has only the member.
                candidates = module_bindings_first(candidates);
                default_binding = candidates.first().map(|n| (*n).clone());
            }
        }
        // CommonJS export assignments: `exports.NAME = <rhs>` /
        // `module.exports.NAME = <rhs>` export NAME, holding whatever the
        // right-hand side names — a function of another name included.
        if nodes.iter().find(|n| n.kind == "file").is_some_and(|n| is_js_family(&n.language)) {
            if let Some(src) = self.read_file(file_path) {
                let text = src.text();
                if text.contains("exports") {
                    if let Ok(re) = Self::cached_regex(r#"(?m)^\s*(?:module\.)?exports(?:\.([A-Za-z_$][\w$]*)|\[\s*['"]([A-Za-z_$][\w$]*)['"]\s*\])\s*=\s*([^;\n]+)"#) {
                        for caps in re.captures_iter(text) {
                            let Some(name) = caps.get(1).or_else(|| caps.get(2)).map(|m| m.as_str().to_string()) else { continue };
                            let rhs = caps[3].trim();
                            let target = Self::cached_regex(r"^(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(").ok()
                                .and_then(|r| r.captures(rhs)).map(|m| m[1].to_string())
                                .or_else(|| Self::cached_regex(r"^class\s+([A-Za-z_$][\w$]*)").ok().and_then(|r| r.captures(rhs)).map(|m| m[1].to_string()))
                                .or_else(|| Self::cached_regex(r"^([A-Za-z_$][\w$]*)\s*$").ok().and_then(|r| r.captures(rhs)).map(|m| m[1].to_string()))
                                .unwrap_or_else(|| name.clone());
                            if let Some(node) = nodes.iter().find(|n| n.name == target
                                && matches!(n.kind.as_str(), "function" | "class" | "constant" | "variable" | "method"))
                            {
                                by_name.entry(name).or_insert_with(|| node.clone());
                            }
                        }
                    }
                }
            }
        }
        // Local export clauses: `export { impl as alias }` binds the renamed
        // name to the real declaration.
        if !rows.is_empty() {
            for r in rows.iter() {
                let (Some(exported), Some(node_id)) = (r.exported_as.as_deref(), r.node_id.as_deref())
                else {
                    continue;
                };
                if by_name.contains_key(exported) {
                    continue;
                }
                if let Some(decl) = by_id.get(node_id) {
                    let decl = (*decl).clone();
                    // A member of something else in the file answers a name the
                    // module declares nothing of (`export const { f } = d`), but
                    // never before the module's own binding (upstream 59eb0d28).
                    if is_js_member_node(&decl) {
                        members.entry(exported.to_string()).or_insert(decl);
                    } else {
                        by_name.insert(exported.to_string(), decl);
                    }
                }
            }
        }
        let idx = Rc::new(FileExportIndexK {
            by_name,
            default_component,
            default_binding,
            members,
            default_fn_class,
            default_expr,
        });
        self.export_index.insert(file_path.to_string(), idx.clone());
        Ok(idx)
    }

    /// findExportedSymbol (import-resolver.ts) — bounded, cycle-safe export
    /// walk over direct exports, named re-exports and wildcard barrels.
    /// Top-level (fresh-visited) results are memoized like the TS WeakMap.
    /// commonJsDefaultExport's `module.exports = require('./x')`: the module a
    /// file forwards its whole exports from.
    fn common_js_requirement(&mut self, file: &str, language: &str) -> Res<Option<String>> {
        let Some(src) = self.read_file(file) else { return Ok(None) };
        let text = src.text();
        if !text.contains("module.exports") { return Ok(None); }
        let re = Self::cached_regex(r#"(?m)^\s*(?:exports\s*=\s*)?module\.exports\s*=\s*(?:exports\s*=\s*)?require\(\s*['"]([^'"]+)['"]\s*\)"#)?;
        let Some(source) = re.captures(text).map(|m| m[1].to_string()) else { return Ok(None) };
        self.resolve_import_path(&source, file, language)
    }

    pub(super) fn find_exported_symbol(
        &mut self,
        file_path: &str,
        want: &ExportWant,
        language: &str,
        visited: &mut HashSet<String>,
        depth: usize,
    ) -> Res<Option<Arc<KNode>>> {
        let fresh = depth == 0 && visited.is_empty();
        let visit_key = visit_key(file_path, want);
        let memo_key = if fresh { Some(format!("{visit_key}\0{language}")) } else { None };
        if let Some(k) = &memo_key {
            if let Some(hit) = self.exported_symbol_memo.get(k) {
                return Ok(hit.clone());
            }
        }
        if language == "python" {
            if !visited.insert(visit_key) {
                return Ok(None);
            }
            let name = want.member_name.as_deref().unwrap_or(&want.exported_name);
            return self.python_module_symbol(file_path, name, depth, &mut HashSet::new());
        }
        // Among what `export *` lines hand on, a module's own export of the name
        // answers before any module's member of an object, whichever line comes
        // first (#3233). What a file exports by name beats every star line.
        let mut found = self.walk_exports(file_path, want, language, &mut visited.clone(), depth, MemberTier::Named)?;
        if found.is_none() {
            found = self.walk_exports(file_path, want, language, visited, depth, MemberTier::Any)?;
        }
        self.memo_symbol_opt(memo_key, found)
    }

    /// One walk over what a module exports as `want`, through its re-exports;
    /// `members` says when a member of something else in a file may answer.
    fn walk_exports(
        &mut self,
        file_path: &str,
        want: &ExportWant,
        language: &str,
        visited: &mut HashSet<String>,
        depth: usize,
        members: MemberTier,
    ) -> Res<Option<Arc<KNode>>> {
        const REEXPORT_MAX_DEPTH: usize = 8;
        if depth > REEXPORT_MAX_DEPTH || !visited.insert(visit_key(file_path, want)) {
            return Ok(None);
        }
        let export_index = self.file_export_index(file_path)?;
        // 1. Direct hit.
        if want.is_default {
            let direct = export_index.by_name.get("default").cloned()
                .or_else(|| export_index.default_binding.clone())
                .or_else(|| export_index.default_component.clone())
                .or_else(|| export_index.default_fn_class.clone().filter(|_| export_index.default_expr));
            if let Some(d) = direct {
                return Ok(Some(d.clone()));
            }
        } else if want.is_namespace && want.member_name.is_some() {
            if let Some(d) = export_index.by_name.get(want.member_name.as_deref().unwrap()) {
                return Ok(Some(d.clone()));
            }
            // `module.exports = require('./lib/m')` forwards the whole module.
            if let Some(next) = self.common_js_requirement(file_path, language)? {
                if let Some(forwarded) = self.walk_exports(&next, want, language, visited, depth + 1, members)? {
                    return Ok(Some(forwarded));
                }
            }
        } else if let Some(d) = export_index.by_name.get(&want.exported_name) {
            return Ok(Some(d.clone()));
        }

        // 2. Named re-exports.
        let reexports = self.reexports(file_path)?;
        if reexports.is_empty() {
            return Ok((members == MemberTier::Any).then(|| exported_member(&export_index, want)).flatten());
        }
        // A namespace member (`ns.clone` through `import * as ns`) is
        // forwarded under the member's own name.
        let target_name = if want.is_default {
            "default".to_string()
        } else if want.is_namespace && want.member_name.is_some() {
            want.member_name.clone().unwrap()
        } else {
            want.exported_name.clone()
        };
        for rex in reexports.iter() {
            if rex.kind == "named" && rex.exported_name.as_deref() == Some(target_name.as_str()) {
                let next = self.resolve_import_path(&rex.source, file_path, language)?;
                let Some(next) = next else { continue };
                let want = ExportWant {
                    is_default: rex.original_name.as_deref() == Some("default"),
                    is_namespace: false,
                    exported_name: rex.original_name.clone().unwrap_or_default(),
                    member_name: None,
                };
                // Named here, so what it reaches is the answer, a member too,
                // before any star line's, unless a star line led here.
                let mut chained = self.walk_exports(&next, &want, language, &mut visited.clone(), depth + 1, members)?;
                if chained.is_none() && members == MemberTier::Named {
                    chained = self.walk_exports(&next, &want, language, visited, depth + 1, MemberTier::Any)?;
                }
                if chained.is_some() || self.namespace_export_module(&next, &want.exported_name, language)?.is_some() {
                    return Ok(chained);
                }
            }
        }
        // A namespace this file exports by name is no node, and no star line's.
        if !want.is_namespace && !want.is_default && self.named_namespace_source(file_path, &want.exported_name, language)?.is_some() {
            return Ok(None);
        }
        // Namespace exports consume one path segment without exposing their members flat.
        if want.is_namespace {
            if let Some((head, rest)) = want.member_name.as_deref().and_then(|m| m.split_once('.')) {
                if let Some(next) = self.namespace_export_module(file_path, head, language)? {
                    return self.walk_exports(&next, &ExportWant {
                        is_default: false, is_namespace: true,
                        exported_name: rest.split('.').next().unwrap_or("").to_string(),
                        member_name: Some(rest.to_string()),
                    }, language, visited, depth + 1, members);
                }
            }
        }
        if want.is_default { return Ok(None); }
        let behind_star = if members == MemberTier::Named { MemberTier::Never } else { members };
        // 3. Wildcard re-exports.
        for rex in reexports.iter() {
            if rex.kind == "wildcard" {
                let next = self.resolve_import_path(&rex.source, file_path, language)?;
                let Some(next) = next else { continue };
                let chained =
                    self.walk_exports(&next, want, language, visited, depth + 1, behind_star)?;
                if chained.is_some() {
                    return Ok(chained);
                }
            }
        }
        Ok((members == MemberTier::Any).then(|| exported_member(&export_index, want)).flatten())
    }

    /// The module whose namespace object `file` exports as `name` (#2951):
    /// `export * as name from './m'`, or zod's `import * as z from
    /// './external.js'; export { z }`, through the barrels that hand it on.
    pub(super) fn namespace_export_module(&mut self, file: &str, name: &str, language: &str) -> Res<Option<String>> {
        let key = format!("{file}\0{name}\0{language}");
        if let Some(hit) = self.namespace_export_memo.get(&key) {
            return Ok(hit.clone());
        }
        let found = self.namespace_export_walk(file, name, language, &mut HashSet::new())?;
        self.namespace_export_memo.insert(key, found.clone());
        Ok(found)
    }

    /// `seen` holds every (file, name) asked, so a wide barrel or a cycle costs
    /// each once; its bound only keeps a chain of files off the stack's end.
    fn namespace_export_walk(&mut self, file: &str, name: &str, language: &str, seen: &mut HashSet<String>) -> Res<Option<String>> {
        if seen.len() > 1024 || !seen.insert(format!("{file}\0{name}")) || self.file_export_index(file)?.by_name.contains_key(name) {
            return Ok(None);
        }
        if let Some(source) = self.named_namespace_source(file, name, language)? {
            return Ok(Some(source));
        }
        // By name first: it beats every star line.
        let reexports = self.reexports(file)?;
        for kind in ["named", "wildcard"] {
            for rex in reexports.iter().filter(|r| r.kind == kind) {
                let wanted = match kind {
                    "wildcard" => name.to_string(),
                    _ if rex.exported_name.as_deref() == Some(name) => rex.original_name.clone().unwrap_or_default(),
                    _ => continue,
                };
                if let Some(next) = self.resolve_import_path(&rex.source, file, language)? {
                    if let Some(found) = self.namespace_export_walk(&next, &wanted, language, seen)? { return Ok(Some(found)); }
                }
            }
        }
        Ok(None)
    }

    /// The module `file` itself exports as the namespace `name`, by an `export
    /// * as` line or an import of one it exports.
    fn named_namespace_source(&mut self, file: &str, name: &str, language: &str) -> Res<Option<String>> {
        if let Some(rex) = self.reexports(file)?.iter().find(|r| r.kind == "namespace" && r.exported_name.as_deref() == Some(name)) {
            return self.resolve_import_path(&rex.source, file, language);
        }
        let local = self.bindings(file)?.iter().find(|b| b.kind == "import" && b.exported_as.as_deref() == Some(name)).map(|b| b.name.clone());
        let Some(local) = local else { return Ok(None) };
        let import = self.import_mappings(file)?.named(&local).find(|m| m.is_namespace && m.local_name == local).cloned();
        import.map_or(Ok(None), |import| self.resolve_import_path(&import.source, file, language))
    }

    /// Whether `root` is a module's namespace where `r` is written: `import * as
    /// root`, or an import of a name another module exports as one, that no
    /// parameter or local hides there.
    pub(super) fn is_namespace_import(&mut self, r: &ResolveRefIn, root: &str) -> Res<bool> {
        let Some(import) = self.import_mappings(&r.file_path)?.named(&root).find(|m| m.local_name == root).cloned() else { return Ok(false) };
        if self.receiver_binding(root, r)?.is_some_and(|b| matches!(b.kind.as_str(), "param" | "local")) {
            return Ok(false);
        }
        if import.is_namespace {
            return Ok(true);
        }
        let Some(module) = self.resolve_import_path(&import.source, &r.file_path, &r.language)? else { return Ok(false) };
        let name = if import.is_default { "default" } else { &import.exported_name };
        Ok(self.namespace_export_module(&module, name, &r.language)?.is_some())
    }

    pub(super) fn memo_symbol_opt(
        &mut self,
        key: Option<String>,
        v: Option<Arc<KNode>>,
    ) -> Res<Option<Arc<KNode>>> {
        if let Some(k) = key {
            self.exported_symbol_memo.insert(k, v.clone());
        }
        Ok(v)
    }
}

/// When a walk over a module's exports takes a member of something else in a file.
#[derive(Clone, Copy, PartialEq)]
enum MemberTier {
    /// Only through names the files export one by one, no star line crossed.
    Named,
    /// Not yet: a star line was crossed, and a real export elsewhere wins.
    Never,
    /// Anywhere: no module exports the name itself.
    Any,
}

/// A chain may re-enter a file for another name (`index.js` re-exports
/// `card.js`'s default, which is `index.js`'s `real`), so a visit is a (file,
/// wanted export) pair, not a file.
fn visit_key(file: &str, want: &ExportWant) -> String {
    let member = want.member_name.as_deref().unwrap_or("");
    format!("{file}\0{}{}\0{}\0{member}", want.is_default as u8, want.is_namespace as u8, want.exported_name)
}

/// The last answer for a named import: a member of something in the file, as
/// `export const { f } = d` exports `d::f`, once nothing the file declares or
/// forwards is the name (#2945).
fn exported_member(idx: &FileExportIndexK, want: &ExportWant) -> Option<Arc<KNode>> {
    let name = if want.is_default {
        None
    } else if want.is_namespace {
        want.member_name.as_deref()
    } else {
        Some(want.exported_name.as_str())
    };
    name.and_then(|n| idx.members.get(n).cloned())
}

/// defaultExportBinding (import-resolver.ts): the identifier
/// `export default NAME` names, from the file's binding rows.
pub(super) fn default_export_binding(rows: &[KBinding]) -> Option<&KBinding> {
    rows.iter().find(|r| r.exported_as.as_deref() == Some("default") && r.node_id.is_some())
}

/// `nodes` with the members of something else in their JS/TS file (an
/// object's method `d::f`) moved behind the module's own bindings. Extraction
/// marks such a member exported, so it can share a name with what an import,
/// export clause or default export means (#2945); it stays the last answer
/// because `const { f } = d` gives the binding `f` no node but `d::f`.
fn module_bindings_first(nodes: Vec<&Arc<KNode>>) -> Vec<&Arc<KNode>> {
    if nodes.iter().all(|n| !is_js_member_node(n)) {
        return nodes;
    }
    let mut own = Vec::with_capacity(nodes.len());
    let mut members = Vec::new();
    for n in nodes {
        if is_js_member_node(n) { members.push(n); } else { own.push(n); }
    }
    own.extend(members);
    own
}

/// A JS/TS node that is a member of something else in its file: an exported
/// object literal's method (`export const d = { f() {} }` → `d::f`), which
/// extraction marks exported but which no import of the name means while the
/// module declares a binding of its own. Single-file components are their
/// module's default export, whatever their script qualifies its members as.
fn is_js_member_node(n: &KNode) -> bool {
    is_js_family(&n.language) && !is_sfc_language(&n.language) && n.qualified_name != n.name
}

/// readDefaultExport's `'anonymous'` (import-resolver.ts): the line a
/// nodeless `default` binding row marks opens `export default` on a
/// function, class or arrow with no name. `export default memo(Card)` or
/// `new Service()` is an expression and answers `false`; a head the line
/// doesn't begin conservatively answers `true`.
/// The byte index of the first JavaScript line terminator at or after `from`.
fn line_comment_end(s: &str, from: usize) -> usize {
    s[from..]
        .char_indices()
        .find(|(_, c)| matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}'))
        .map(|(i, _)| from + i)
        .unwrap_or(s.len())
}

/// Skip whitespace, block comments and line comments between `export default`
/// and the expression that follows it.
fn skip_js_trivia(mut s: &str) -> &str {
    loop {
        let t = s.trim_start();
        if let Some(rest) = t.strip_prefix("/*") {
            if let Some(end) = rest.find("*/") {
                s = &rest[end + 2..];
                continue;
            }
            return t;
        }
        if let Some(rest) = t.strip_prefix("//") {
            let end = line_comment_end(rest, 0);
            if end == rest.len() {
                return "";
            }
            s = &rest[end..];
            continue;
        }
        return t;
    }
}

fn export_default_head_is_anonymous(line: &str) -> bool {
    let Some(m) = re!(r"^[ \t]*export[ \t]+default[ \t]+").find(line) else {
        return true;
    };
    let mut rest = skip_js_trivia(&line[m.end()..]);
    if let Some(after) = rest.strip_prefix("async") {
        rest = skip_js_trivia(after);
    }
    if re!(r"^(?:function|class)(?-u:\b)").is_match(rest) {
        return true;
    }
    // `x =>` is anonymous; `(…)` is an arrow's parameters when `=>` or a
    // return type follows it, else a parenthesized expression.
    if re!(r"^[A-Za-z_$][\w$]*[ \t]*=>").is_match(rest) {
        return true;
    }
    if rest.starts_with('(') {
        let mut depth = 0i32;
        let mut i = 0;
        while i < rest.len() {
            let c = rest[i..].chars().next().unwrap();
            // A comment inside the parameters is not a closer.
            if c == '/' {
                if let Some(next) = rest[i + 1..].chars().next() {
                    if next == '/' {
                        i = line_comment_end(rest, i + 2);
                        continue;
                    }
                    if next == '*' {
                        let Some(end) = rest[i + 2..].find("*/") else { return false };
                        i = i + 2 + end + 2;
                        continue;
                    }
                }
            }
            if c == '(' {
                depth += 1;
            } else if c == ')' {
                depth -= 1;
                if depth == 0 {
                    return re!(r"^[ \t]*(?:=>|:)").is_match(&rest[i + 1..]);
                }
            }
            i += c.len_utf8();
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn export_default_head_skips_comments() {
        assert!(export_default_head_is_anonymous("export default /* c */ () => 2"));
        assert!(export_default_head_is_anonymous("export default // c\n() => 2"));
        assert!(export_default_head_is_anonymous("export default // c\r() => 2"));
        assert!(export_default_head_is_anonymous("export default // c\u{2028}() => 2"));
        assert!(export_default_head_is_anonymous("export default /* c */ function () {}"));
        assert!(export_default_head_is_anonymous("export default /* c */ (/* ) */ x) => x"));
        assert!(!export_default_head_is_anonymous("export default /* c */ memo(Card)"));
        assert!(!export_default_head_is_anonymous("export default /* c */ functionality"));
        assert!(!export_default_head_is_anonymous("export default /* c */ classy"));
    }

    #[test]
    fn read_source_refuses_directories_and_oversized_files() {
        let dir = std::env::temp_dir().join(format!("cg-read-source-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let at_limit = dir.join("at-limit.ts");
        std::fs::write(&at_limit, "a".repeat(MAX_SOURCE_FILE_SIZE_BYTES as usize)).unwrap();
        let over = dir.join("over.har");
        std::fs::write(&over, "a".repeat(MAX_SOURCE_FILE_SIZE_BYTES as usize + 1)).unwrap();
        assert_eq!(read_source(&at_limit).map(|s| s.len()), Some(MAX_SOURCE_FILE_SIZE_BYTES as usize));
        assert_eq!(read_source(&over), None);
        assert_eq!(read_source(&dir), None);
        assert_eq!(read_source(dir.join("missing.ts")), None);
        let latin1 = dir.join("latin1.ts");
        std::fs::write(&latin1, b"// caf\xe9\nfoo();\n").unwrap();
        assert_eq!(read_source(&latin1).as_deref(), Some("// caf\u{FFFD}\nfoo();\n"));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
