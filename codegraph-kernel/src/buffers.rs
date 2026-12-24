//! Flat buffer contract — the ONE boundary crossing per file.
//!
//! The kernel returns six Buffers: meta, nodes, edges, refs, bindings, arena. All rows
//! are fixed-width little-endian; every string is an (offset, len) pair into
//! the UTF-8 arena. `OFFSET == NONE (0xFFFF_FFFF)` means "field absent".
//!
//! THIS FILE AND `src/extraction/kernel/layout.ts` MUST MATCH BYTE FOR BYTE.
//! Any layout change bumps `KERNEL_ABI_VERSION` — the TS loader refuses a
//! version it doesn't know and refuses to load the kernel.
//!
//! Layout (ABI v3):
//!
//! meta (40 bytes):
//!   0   u8   KERNEL_ABI_VERSION
//!   1   u8   flags: bit 0 = the walker's tree parsed without errors. An older
//!            v3 kernel leaves the byte 0, which reads as "unknown", so the
//!            layout stays v3.
//!   2   [2]  pad
//!   4   u32  node count
//!   8   u32  edge count
//!   12  u32  ref count
//!   16  u32  arena byte length
//!   20  u32  errors-JSON arena offset (NONE = no errors)
//!   24  u32  errors-JSON byte length
//!   28  f64  kernel-side wall duration (ms) — introspection only; the TS
//!            wrapper measures the ExtractionResult.durationMs it reports
//!   36  u32  binding count (v3)
//!
//! node row (96 bytes):
//!   0   u8   NodeKind index (NODE_KINDS order)
//!   1   u8   visibility (0 absent, 1 public, 2 private, 3 protected, 4 internal)
//!   2   u16  bool flags — bit pairs (present, value):
//!            0/1 isExported, 2/3 isAsync, 4/5 isStatic, 6/7 isAbstract
//!   4   u32  startLine (1-based)
//!   8   u32  endLine
//!   12  u32  startColumn (0-based)
//!   16  u32  endColumn
//!   20  str  name
//!   28  str  qualifiedName
//!   36  str  id (kernel-computed: "kind:hash32", or "file:<path>" for the file node)
//!   44  str  docstring
//!   52  str  signature
//!   60  str  decorators (NUL-joined list)
//!   68  str  typeParameters (NUL-joined list)
//!   76  str  returnType
//!   84  str  extraJson (escape hatch: JSON of any extra Node props)
//!   92  u32  metrics slot (reserved for Arc 3.2 per-node code metrics; 0)
//!
//! edge row (44 bytes):
//!   0   u32  source node row index (NONE → use sourceIdStr)
//!   4   u32  target node row index (NONE → use targetIdStr)
//!   8   u8   EdgeKind index (EDGE_KINDS order)
//!   9   u8   provenance (0 absent, 1 tree-sitter, 2 scip, 3 heuristic)
//!   10  u16  pad
//!   12  u32  line (NONE absent)
//!   16  u32  column (NONE absent)
//!   20  str  metadataJson
//!   28  str  sourceIdStr
//!   36  str  targetIdStr
//!
//! ref row (40 bytes):
//!   0   u32  fromNode row index (NONE → use fromNodeIdStr)
//!   4   u8   ReferenceKind (EDGE_KINDS index, or 200 = function_ref)
//!   5   u8   flags — bit 0: ref carries the extracting file's path (v2; the
//!            ruby/php visitNode hooks set `filePath: ctx.filePath` on their
//!            mixin/trait `implements` refs — decode re-attaches the decode
//!            call's own filePath, which is byte-identical); bit 1: ref
//!            carries the extracting file's language (markdown path refs)
//!   6   [2]  pad
//!   8   u32  line (1-based)
//!   12  u32  column (0-based)
//!   16  str  referenceName
//!   24  str  candidates (NUL-joined list)
//!   32  str  fromNodeIdStr

pub const KERNEL_ABI_VERSION: u8 = 3;
pub const NONE: u32 = 0xFFFF_FFFF;

pub const META_SIZE: usize = 40;
pub const NODE_ROW_SIZE: usize = 96;
pub const EDGE_ROW_SIZE: usize = 44;
pub const REF_ROW_SIZE: usize = 40;
/// Binding row (v3): see the layout note above `BindingRow`.
pub const BINDING_ROW_SIZE: usize = 64;

/// Mirror of NODE_KINDS in src/types.ts — order is the wire contract.
pub const NODE_KINDS: [&str; 24] = [
    "file",
    "module",
    "class",
    "struct",
    "interface",
    "trait",
    "protocol",
    "function",
    "method",
    "property",
    "field",
    "variable",
    "constant",
    "enum",
    "enum_member",
    "type_alias",
    "namespace",
    "parameter",
    "import",
    "export",
    "route",
    "component",
    "union",
    "endpoint",
];

/// Mirror of EDGE_KINDS in src/types.ts — order is the wire contract.
pub const EDGE_KINDS: [&str; 13] = [
    "contains",
    "calls",
    "imports",
    "exports",
    "extends",
    "implements",
    "references",
    "type_of",
    "returns",
    "instantiates",
    "overrides",
    "decorates",
    "navigates",
];

/// ReferenceKind code for the internal-only `function_ref` (#756).
pub const FUNCTION_REF_CODE: u8 = 200;

/// Ref-row flag bit 0: the ref carries `filePath` = the extracted file.
pub const REF_FLAG_FILE_PATH: u8 = 1;
/// The ref carries the file's language, as `addReference` (tree-sitter.ts)
/// emits it. Ordinary refs must NOT set this: their generic counterparts have no
/// `language` field and parity compares the objects whole.
pub const REF_FLAG_LANGUAGE: u8 = 2;

/// Index of `kind` in NODE_KINDS. A `match` (not a scan) so a literal
/// argument folds to its constant at the call site — the walkers ask for
/// `"contains"`/`"calls"`/`"references"` once per node or ref emitted.
#[inline]
pub fn node_kind_index(kind: &str) -> Option<u8> {
    Some(match kind {
        "file" => 0,
        "module" => 1,
        "class" => 2,
        "struct" => 3,
        "interface" => 4,
        "trait" => 5,
        "protocol" => 6,
        "function" => 7,
        "method" => 8,
        "property" => 9,
        "field" => 10,
        "variable" => 11,
        "constant" => 12,
        "enum" => 13,
        "enum_member" => 14,
        "type_alias" => 15,
        "namespace" => 16,
        "parameter" => 17,
        "import" => 18,
        "export" => 19,
        "route" => 20,
        "component" => 21,
        "union" => 22,
        "endpoint" => 23,
        _ => return None,
    })
}

/// Index of `kind` in EDGE_KINDS — same shape as `node_kind_index`.
#[inline]
pub fn edge_kind_index(kind: &str) -> Option<u8> {
    Some(match kind {
        "contains" => 0,
        "calls" => 1,
        "imports" => 2,
        "exports" => 3,
        "extends" => 4,
        "implements" => 5,
        "references" => 6,
        "type_of" => 7,
        "returns" => 8,
        "instantiates" => 9,
        "overrides" => 10,
        "decorates" => 11,
        "navigates" => 12,
        _ => return None,
    })
}

/// Edge kind codes (EDGE_KINDS order) for the kinds a walker emits by name.
pub const EDGE_CONTAINS: u8 = 0;
pub const EDGE_CALLS: u8 = 1;
pub const EDGE_IMPORTS: u8 = 2;
pub const EDGE_EXTENDS: u8 = 4;
pub const EDGE_IMPLEMENTS: u8 = 5;
pub const EDGE_REFERENCES: u8 = 6;
pub const EDGE_INSTANTIATES: u8 = 9;
pub const EDGE_DECORATES: u8 = 11;

/// (offset, len) arena reference. `NONE_STR` encodes an absent field.
pub type StrRef = (u32, u32);
pub const NONE_STR: StrRef = (NONE, 0);

/// UTF-8 string arena. Strings are appended verbatim; no dedup (per-file
/// buffers are transient and small — intern later if profiling says so).
///
/// It holds at most `limit` bytes, the budget `stack::run_guarded` arms for
/// the extraction (read once, when the walker makes its arena). A string that
/// would take it past the budget is not copied: `put` returns an empty
/// reference and trips the guard, which unwinds every walker and defers the
/// file (stack.rs). The budget is under 4 GiB, so an offset never wraps.
pub struct Arena {
    buf: Vec<u8>,
    limit: usize,
}

impl Default for Arena {
    fn default() -> Self {
        Arena { buf: Vec::new(), limit: crate::stack::arena_limit() }
    }
}

impl Arena {
    pub fn put(&mut self, s: &str) -> StrRef {
        let off = self.buf.len() as u32;
        if !self.fits(s.len()) {
            return (off, 0);
        }
        self.buf.extend_from_slice(s.as_bytes());
        (off, s.len() as u32)
    }

    /// Whether `len` more bytes stay within the budget; trips the guard when
    /// they would not.
    #[inline]
    fn fits(&self, len: usize) -> bool {
        if len <= self.limit - self.buf.len() {
            return true;
        }
        crate::stack::pass_arena_budget();
        false
    }

    /// `put`, or NONE_STR for an absent string.
    pub fn put_opt(&mut self, s: Option<&str>) -> StrRef {
        match s {
            Some(s) => self.put(s),
            None => NONE_STR,
        }
    }

    /// NUL-joined list; absent when the list is empty (decorators,
    /// typeParameters, candidates).
    pub fn put_list(&mut self, items: &[String]) -> StrRef {
        if items.is_empty() {
            return NONE_STR;
        }
        // Checked before the join, so an over-budget list is never built.
        let joined_len = items.iter().map(String::len).sum::<usize>() + items.len() - 1;
        if !self.fits(joined_len) {
            return (self.buf.len() as u32, 0);
        }
        let joined = items.join("\0");
        self.put(&joined)
    }

    pub fn len(&self) -> u32 {
        self.buf.len() as u32
    }

    pub fn into_vec(self) -> Vec<u8> {
        self.buf
    }
}

/// Tri-state booleans packed as (present, value) bit pairs.
#[derive(Default, Clone, Copy)]
pub struct BoolFlags(pub u16);

impl BoolFlags {
    pub fn set(&mut self, pair: u16, value: bool) {
        self.0 |= 1 << (pair * 2);
        if value {
            self.0 |= 1 << (pair * 2 + 1);
        }
    }
}

pub const FLAG_IS_EXPORTED: u16 = 0;
pub const FLAG_IS_ASYNC: u16 = 1;
pub const FLAG_IS_STATIC: u16 = 2;
pub const FLAG_IS_ABSTRACT: u16 = 3;

pub struct NodeRow {
    pub kind: u8,
    pub visibility: u8,
    pub flags: BoolFlags,
    pub start_line: u32,
    pub end_line: u32,
    pub start_column: u32,
    pub end_column: u32,
    pub name: StrRef,
    pub qualified_name: StrRef,
    pub id: StrRef,
    pub docstring: StrRef,
    pub signature: StrRef,
    pub decorators: StrRef,
    pub type_parameters: StrRef,
    pub return_type: StrRef,
    pub extra_json: StrRef,
}

pub struct EdgeRow {
    pub source_idx: u32,
    pub target_idx: u32,
    pub kind: u8,
    pub provenance: u8,
    pub line: u32,
    pub column: u32,
    pub metadata_json: StrRef,
    pub source_id_str: StrRef,
    pub target_id_str: StrRef,
}

/// Binding kinds (v3) — `BINDING_KINDS` in layout.ts mirrors the order.
pub const BINDING_DECL: u8 = 0;
pub const BINDING_IMPORT: u8 = 1;
pub const BINDING_REEXPORT: u8 = 2;
#[allow(dead_code)] // pins the layout.ts numbering; no walker emits it yet
pub const BINDING_ALIAS: u8 = 3;
pub const BINDING_PARAM: u8 = 4;
pub const BINDING_LOCAL: u8 = 5;

/// Export forms (v3) — `EXPORT_FORMS` in layout.ts mirrors the order.
pub const EXPORT_NONE: u8 = 0;
pub const EXPORT_ESM: u8 = 1;
pub const EXPORT_ESM_LATER: u8 = 2;
pub const EXPORT_ESM_DEFAULT: u8 = 3;
pub const EXPORT_CJS: u8 = 4;
pub const EXPORT_CJS_OBJECT: u8 = 5;
pub const EXPORT_PUBLIC: u8 = 6;

/// One binding of a name in a file (docs/design/resolution-binding-model-plan.md
/// §2.1). Row layout (64 bytes):
///   0   u8   kind (BINDING_*)
///   1   u8   export form (EXPORT_*)
///   2   u16  pad
///   4   u32  node row index (NONE when the binding declares no node)
///   8   u32  scope start line (1-based)
///   12  u32  scope end line
///   16  str  name (as written in this file)
///   24  str  target spec (import / re-export specifier, NONE otherwise)
///   32  str  target name (imported / re-exported name; `default`, `*`)
///   40  str  exported as (NONE when not exported)
///   48  str  storage (language visibility word; for JS/TS, `scoped` on an import a function or block holds)
///   56  u32  line of the binding site
///   60  u32  pad
pub struct BindingRow {
    pub kind: u8,
    pub export_form: u8,
    pub node_idx: u32,
    pub scope_start: u32,
    pub scope_end: u32,
    pub name: StrRef,
    pub target_spec: StrRef,
    pub target_name: StrRef,
    pub exported_as: StrRef,
    pub storage: StrRef,
    pub line: u32,
}

pub struct RefRow {
    pub from_idx: u32,
    pub kind: u8,
    pub line: u32,
    pub column: u32,
    pub reference_name: StrRef,
    pub candidates: StrRef,
    pub from_id_str: StrRef,
}

fn push_str_ref(buf: &mut Vec<u8>, r: StrRef) {
    buf.extend_from_slice(&r.0.to_le_bytes());
    buf.extend_from_slice(&r.1.to_le_bytes());
}

pub struct Tables {
    pub nodes: Vec<u8>,
    pub edges: Vec<u8>,
    pub refs: Vec<u8>,
    pub bindings: Vec<u8>,
    pub node_count: u32,
    pub edge_count: u32,
    pub ref_count: u32,
    pub binding_count: u32,
    /// Import nodes made for `export … from` statements: no symbols of the
    /// file's own, so they do not count against a collapsed parse.
    pub reexport_imports: u32,
}

impl Default for Tables {
    fn default() -> Self {
        Tables {
            nodes: Vec::with_capacity(NODE_ROW_SIZE * 64),
            edges: Vec::with_capacity(EDGE_ROW_SIZE * 64),
            refs: Vec::with_capacity(REF_ROW_SIZE * 64),
            bindings: Vec::new(),
            node_count: 0,
            edge_count: 0,
            ref_count: 0,
            binding_count: 0,
            reexport_imports: 0,
        }
    }
}

impl Tables {
    pub fn push_node(&mut self, r: &NodeRow) -> u32 {
        let buf = &mut self.nodes;
        buf.push(r.kind);
        buf.push(r.visibility);
        buf.extend_from_slice(&r.flags.0.to_le_bytes());
        buf.extend_from_slice(&r.start_line.to_le_bytes());
        buf.extend_from_slice(&r.end_line.to_le_bytes());
        buf.extend_from_slice(&r.start_column.to_le_bytes());
        buf.extend_from_slice(&r.end_column.to_le_bytes());
        push_str_ref(buf, r.name);
        push_str_ref(buf, r.qualified_name);
        push_str_ref(buf, r.id);
        push_str_ref(buf, r.docstring);
        push_str_ref(buf, r.signature);
        push_str_ref(buf, r.decorators);
        push_str_ref(buf, r.type_parameters);
        push_str_ref(buf, r.return_type);
        push_str_ref(buf, r.extra_json);
        buf.extend_from_slice(&0u32.to_le_bytes()); // metrics slot (Arc 3.2)
        let idx = self.node_count;
        self.node_count += 1;
        idx
    }

    /// A structural `contains` edge from `parent` to `child` (no position,
    /// metadata or provenance).
    pub fn push_contains(&mut self, parent: u32, child: u32) {
        self.push_edge(&EdgeRow {
            source_idx: parent,
            target_idx: child,
            kind: EDGE_CONTAINS,
            provenance: 0,
            line: NONE,
            column: NONE,
            metadata_json: NONE_STR,
            source_id_str: NONE_STR,
            target_id_str: NONE_STR,
        });
    }

    /// Sets the `extraJson` of a row already written: what is known of a node
    /// only after the nodes under it are made.
    pub fn set_node_extra_json(&mut self, row: u32, extra_json: StrRef) {
        let at = row as usize * NODE_ROW_SIZE + 84;
        self.nodes[at..at + 4].copy_from_slice(&extra_json.0.to_le_bytes());
        self.nodes[at + 4..at + 8].copy_from_slice(&extra_json.1.to_le_bytes());
    }

    pub fn push_edge(&mut self, r: &EdgeRow) {
        let buf = &mut self.edges;
        buf.extend_from_slice(&r.source_idx.to_le_bytes());
        buf.extend_from_slice(&r.target_idx.to_le_bytes());
        buf.push(r.kind);
        buf.push(r.provenance);
        buf.extend_from_slice(&0u16.to_le_bytes()); // pad
        buf.extend_from_slice(&r.line.to_le_bytes());
        buf.extend_from_slice(&r.column.to_le_bytes());
        push_str_ref(buf, r.metadata_json);
        push_str_ref(buf, r.source_id_str);
        push_str_ref(buf, r.target_id_str);
        self.edge_count += 1;
    }

    pub fn push_ref(&mut self, r: &RefRow) {
        self.push_ref_flagged(r, 0);
    }

    pub fn push_binding(&mut self, r: &BindingRow) {
        let buf = &mut self.bindings;
        buf.push(r.kind);
        buf.push(r.export_form);
        buf.extend_from_slice(&0u16.to_le_bytes());
        buf.extend_from_slice(&r.node_idx.to_le_bytes());
        buf.extend_from_slice(&r.scope_start.to_le_bytes());
        buf.extend_from_slice(&r.scope_end.to_le_bytes());
        push_str_ref(buf, r.name);
        push_str_ref(buf, r.target_spec);
        push_str_ref(buf, r.target_name);
        push_str_ref(buf, r.exported_as);
        push_str_ref(buf, r.storage);
        buf.extend_from_slice(&r.line.to_le_bytes());
        buf.extend_from_slice(&0u32.to_le_bytes());
        debug_assert_eq!(buf.len() % BINDING_ROW_SIZE, 0);
        self.binding_count += 1;
    }

    /// (start_line, end_line) of an already-pushed node row.
    pub fn node_lines(&self, row: u32) -> (u32, u32) {
        let off = row as usize * NODE_ROW_SIZE;
        let rd = |o: usize| u32::from_le_bytes(self.nodes[off + o..off + o + 4].try_into().unwrap());
        (rd(4), rd(8))
    }

    /// Move an already-pushed node row's end to (`end_line`, `end_column`).
    pub fn set_node_end(&mut self, row: u32, end_line: u32, end_column: u32) {
        let off = row as usize * NODE_ROW_SIZE;
        self.nodes[off + 8..off + 12].copy_from_slice(&end_line.to_le_bytes());
        self.nodes[off + 16..off + 20].copy_from_slice(&end_column.to_le_bytes());
    }

    pub fn push_ref_flagged(&mut self, r: &RefRow, flags: u8) {
        let buf = &mut self.refs;
        buf.extend_from_slice(&r.from_idx.to_le_bytes());
        buf.push(r.kind);
        buf.push(flags);
        buf.extend_from_slice(&[0u8; 2]); // pad
        buf.extend_from_slice(&r.line.to_le_bytes());
        buf.extend_from_slice(&r.column.to_le_bytes());
        push_str_ref(buf, r.reference_name);
        push_str_ref(buf, r.candidates);
        push_str_ref(buf, r.from_id_str);
        self.ref_count += 1;
    }
}

/// One file's encoded tables, ready to hand across the JS boundary.
pub struct EmitOut {
    pub meta: Vec<u8>,
    pub nodes: Vec<u8>,
    pub edges: Vec<u8>,
    pub refs: Vec<u8>,
    pub bindings: Vec<u8>,
    pub arena: Vec<u8>,
}

impl EmitOut {
    /// The binding rows alone, for `bindings_file`: nodes, edges and refs
    /// are dropped and every row's node index is cleared — the TS side
    /// created its own nodes and re-attaches ids by name and line
    /// (`attachBindingNodeIds`). One emitter, the walk, for both paths; the
    /// arena keeps its strings, so the rows' references stay valid.
    pub fn bindings_only(mut self) -> EmitOut {
        for row in self.bindings.as_chunks_mut::<BINDING_ROW_SIZE>().0 {
            row[4..8].copy_from_slice(&NONE.to_le_bytes());
        }
        let binding_count = (self.bindings.len() / BINDING_ROW_SIZE) as u32;
        let duration_ms = f64::from_le_bytes(self.meta[28..36].try_into().unwrap_or([0; 8]));
        let tables = Tables {
            nodes: Vec::new(),
            edges: Vec::new(),
            refs: Vec::new(),
            bindings: self.bindings,
            node_count: 0,
            edge_count: 0,
            ref_count: 0,
            binding_count,
            reexport_imports: 0,
        };
        EmitOut {
            meta: build_meta(&tables, self.arena.len() as u32, NONE_STR, duration_ms, 0),
            nodes: Vec::new(),
            edges: Vec::new(),
            refs: Vec::new(),
            bindings: tables.bindings,
            arena: self.arena,
        }
    }
}

/// The generic extractor's parse-collapse warning (tree-sitter.ts, #1522): a tree
/// with errors that yielded no symbol at all is indexed but contributes
/// nothing to the graph. Emitted as the file's only `errors` entry so the CLI
/// can surface it exactly as the generic extractor does. NONE_STR otherwise.
pub fn parse_collapse_warning(
    arena: &mut Arena,
    tables: &Tables,
    root_has_error: bool,
    file_path: &str,
) -> StrRef {
    if !root_has_error {
        return NONE_STR;
    }
    let file_kind = node_kind_index("file").unwrap_or(u8::MAX);
    let symbols = tables
        .nodes
        .chunks(NODE_ROW_SIZE)
        .filter(|row| row.first().copied() != Some(file_kind))
        .count();
    // (A re-export's import of its module is none: a barrel whose other lines
    // failed to parse has lost what it passes on.)
    if symbols > tables.reexport_imports as usize {
        return NONE_STR;
    }
    let mut path_json = String::with_capacity(file_path.len());
    for c in file_path.chars() {
        match c {
            '"' => path_json.push_str("\\\""),
            '\\' => path_json.push_str("\\\\"),
            c if c < ' ' => path_json.push_str(&format!("\\u{:04x}", c as u32)),
            c => path_json.push(c),
        }
    }
    let json = format!(
        "[{{\"message\":\"{path_json}: parse produced no symbols (tree has errors) — the file is indexed but contributes nothing to the graph\",\"severity\":\"warning\",\"code\":\"parse_error\"}}]"
    );
    arena.put(&json)
}

/// Meta byte 1, bit 0: the tree the walker read has no ERROR or MISSING node.
pub const META_PARSED_CLEAN: u8 = 1;

pub fn build_meta(t: &Tables, arena_len: u32, errors_json: StrRef, duration_ms: f64, flags: u8) -> Vec<u8> {
    let mut m = Vec::with_capacity(META_SIZE);
    m.push(KERNEL_ABI_VERSION);
    m.push(flags);
    m.extend_from_slice(&[0u8; 2]);
    m.extend_from_slice(&t.node_count.to_le_bytes());
    m.extend_from_slice(&t.edge_count.to_le_bytes());
    m.extend_from_slice(&t.ref_count.to_le_bytes());
    m.extend_from_slice(&arena_len.to_le_bytes());
    m.extend_from_slice(&errors_json.0.to_le_bytes());
    m.extend_from_slice(&errors_json.1.to_le_bytes());
    m.extend_from_slice(&duration_ms.to_le_bytes());
    m.extend_from_slice(&t.binding_count.to_le_bytes());
    debug_assert_eq!(m.len(), META_SIZE);
    m
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn row_sizes_match_constants() {
        let mut t = Tables::default();
        let mut a = Arena::default();
        let name = a.put("x");
        t.push_node(&NodeRow {
            kind: 0,
            visibility: 0,
            flags: BoolFlags::default(),
            start_line: 1,
            end_line: 1,
            start_column: 0,
            end_column: 0,
            name,
            qualified_name: name,
            id: name,
            docstring: NONE_STR,
            signature: NONE_STR,
            decorators: NONE_STR,
            type_parameters: NONE_STR,
            return_type: NONE_STR,
            extra_json: NONE_STR,
        });
        assert_eq!(t.nodes.len(), NODE_ROW_SIZE);
        t.push_edge(&EdgeRow {
            source_idx: 0,
            target_idx: 0,
            kind: 0,
            provenance: 0,
            line: NONE,
            column: NONE,
            metadata_json: NONE_STR,
            source_id_str: NONE_STR,
            target_id_str: NONE_STR,
        });
        assert_eq!(t.edges.len(), EDGE_ROW_SIZE);
        t.push_ref(&RefRow {
            from_idx: 0,
            kind: 1,
            line: 1,
            column: 0,
            reference_name: name,
            candidates: NONE_STR,
            from_id_str: NONE_STR,
        });
        assert_eq!(t.refs.len(), REF_ROW_SIZE);
        let meta = build_meta(&t, a.len(), NONE_STR, 0.0, 0);
        assert_eq!(meta.len(), META_SIZE);
    }
}

/// The file node every walker emits first (TreeSitterExtractor.extract): id
/// `file:<path>`, name = the basename, qualified name = the path, lines
/// 1..=`line_count`, isExported explicitly false. Returns the basename (the
/// file scope's name). The three arena puts keep their order — arena bytes
/// are part of the golden output.
pub fn push_file_node<'p>(arena: &mut Arena, tables: &mut Tables, file_path: &'p str, line_count: u32) -> &'p str {
    push_file_node_with_docstring(arena, tables, file_path, line_count, None)
}

/// `push_file_node` for languages whose files carry a module docstring.
pub fn push_file_node_with_docstring<'p>(
    arena: &mut Arena,
    tables: &mut Tables,
    file_path: &'p str,
    line_count: u32,
    docstring: Option<&str>,
) -> &'p str {
    let base_name = file_path.rsplit(['/', '\\']).next().unwrap_or(file_path);
    let mut flags = BoolFlags::default();
    flags.set(FLAG_IS_EXPORTED, false);
    let file_id = arena.put(&crate::ids::file_node_id(file_path));
    let name_ref = arena.put(base_name);
    let qn_ref = arena.put(file_path);
    tables.push_node(&NodeRow {
        kind: node_kind_index("file").unwrap(),
        visibility: 0,
        flags,
        start_line: 1,
        end_line: line_count,
        start_column: 0,
        end_column: 0,
        name: name_ref,
        qualified_name: qn_ref,
        id: file_id,
        docstring: arena.put_opt(docstring),
        signature: NONE_STR,
        decorators: NONE_STR,
        type_parameters: NONE_STR,
        return_type: NONE_STR,
        extra_json: NONE_STR,
    });
    base_name
}

/// A walker's tables as the finished extraction: the parse-collapse warning
/// (when the tree has errors), the meta block with the walk's duration since
/// `t0`, and the five buffers.
pub fn finish(mut arena: Arena, tables: Tables, has_error: bool, file_path: &str, t0: std::time::Instant) -> EmitOut {
    let duration_ms = t0.elapsed().as_secs_f64() * 1000.0;
    let errors_json = parse_collapse_warning(&mut arena, &tables, has_error, file_path);
    let flags = if has_error { 0 } else { META_PARSED_CLEAN };
    let meta = build_meta(&tables, arena.len(), errors_json, duration_ms, flags);
    EmitOut {
        meta,
        nodes: tables.nodes,
        edges: tables.edges,
        refs: tables.refs,
        bindings: tables.bindings,
        arena: arena.into_vec(),
    }
}

#[cfg(test)]
mod kind_const_tests {
    use super::*;

    #[test]
    fn edge_consts_match_table() {
        for (name, code) in [
            ("contains", EDGE_CONTAINS),
            ("calls", EDGE_CALLS),
            ("imports", EDGE_IMPORTS),
            ("extends", EDGE_EXTENDS),
            ("implements", EDGE_IMPLEMENTS),
            ("references", EDGE_REFERENCES),
            ("instantiates", EDGE_INSTANTIATES),
            ("decorates", EDGE_DECORATES),
        ] {
            assert_eq!(edge_kind_index(name), Some(code), "{name}");
            assert_eq!(EDGE_KINDS[code as usize], name);
        }
    }
}
