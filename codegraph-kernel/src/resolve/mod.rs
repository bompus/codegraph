//! Native batch reference resolver — Phase 4 of the binding-model plan
//! (docs/design/resolution-binding-model-plan.md §"Phase 4").
//!
//! With every source-reading predicate moved onto the `bindings` table, the
//! resolve step for a bare identifier is a join over `bindings`, `nodes` and
//! `unresolved_refs`. `KernelResolver` performs that join natively on a
//! read-only connection, mirroring the `resolver-worker` chunk contract:
//! `readPendingBatch` is the `read` stage (the keyset cursor of
//! `getUnresolvedReferencesBatchAfter`) and `resolveChunk` is the `settle`
//! stage — one verdict per ref, admitted by TypeScript in input order.
//!
//! The kernel is the only resolver: every ref gets a verdict here, and the
//! TypeScript side runs the framework resolvers over it (the candidate list
//! a verdict carries under active frameworks). The arms are ports of the
//! TypeScript resolver's strategies (`resolveOneInner`, `name-matcher.ts`,
//! `import-resolver.ts`), which were removed once every language ran here
//! (resolution-binding-model-plan.md, Phase 6 leg 7f).
//!
//! Determinism is part of the contract: every query reproduces its
//! TypeScript ORDER BY verbatim because `findBestMatch` is first-max, and
//! per-statement reads see the same committed edge state the sequential
//! baseline's reads would (WAL readers never pin a snapshot here — there is
//! no spanning transaction).

#[cfg(feature = "addon")]
use napi::bindgen_prelude::*;
#[cfg(not(feature = "addon"))]
use crate::native::{Error, Result};
#[cfg(feature = "addon")]
use napi_derive::napi;
use regex::Regex;
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use std::cell::{OnceCell, RefCell};
use std::collections::{HashMap, HashSet, VecDeque};
use std::rc::Rc;
use std::sync::{Arc, LazyLock, Mutex, OnceLock, Weak};

/// This thread's own clone of a shared, statically compiled regex. A clone
/// shares the compiled program but gets its own search-cache pool, and a
/// pool's owner thread skips the pool's mutex; searched straight from the
/// static, every pool worker but one runs on the slow path (regex docs,
/// "Sharing a regex across threads can result in contention" — the case here
/// exactly: short haystacks, one search after another).
fn thread_regex(re: &'static Regex) -> Rc<Regex> {
    thread_local! {
        static LOCAL: RefCell<HashMap<usize, Rc<Regex>>> = RefCell::new(HashMap::new());
    }
    LOCAL.with(|map| {
        map.borrow_mut()
            .entry(re as *const Regex as usize)
            .or_insert_with(|| Rc::new(re.clone()))
            .clone()
    })
}

/// A fixed pattern as this thread's own regex (see thread_regex for why
/// per thread): compiled once on first use, cloned once per thread.
macro_rules! re {
    ($pattern:expr) => {{
        static SHARED: LazyLock<Regex> = LazyLock::new(|| Regex::new($pattern).unwrap());
        thread_local! {
            static RE: Rc<Regex> = Rc::new(SHARED.clone());
        }
        RE.with(Rc::clone)
    }};
}

// ---------------------------------------------------------------------------
// napi input/output shapes
// ---------------------------------------------------------------------------

#[cfg_attr(feature = "addon", napi(object))]
pub struct KernelKv {
    pub key: String,
    pub value: String,
}

#[cfg_attr(feature = "addon", napi(object))]
pub struct KernelAliasPatternIn {
    pub prefix: String,
    pub suffix: String,
    pub has_wildcard: bool,
    pub replacements: Vec<String>,
}

#[cfg_attr(feature = "addon", napi(object))]
pub struct KernelAliasMapIn {
    pub base_url: Option<String>,
    /// Whether the config (or one it extends) sets `compilerOptions.baseUrl`:
    /// a bare specifier is then also read from `base_url`.
    pub declares_base_url: Option<bool>,
    pub patterns: Vec<KernelAliasPatternIn>,
}

/// A nested tsconfig/jsconfig's aliases: files under `dir` (project-relative)
/// use `map` in place of the root config's.
#[cfg_attr(feature = "addon", napi(object))]
pub struct KernelScopedAliasIn {
    pub dir: String,
    pub map: KernelAliasMapIn,
}

/// A string-keyed entry whose value is a list — `exports` subpath → targets.
#[cfg_attr(feature = "addon", napi(object))]
pub struct KernelKvList {
    pub key: String,
    pub values: Vec<String>,
}

/// A package directory's declared entries (workspace-packages.ts PackageEntries).
#[cfg_attr(feature = "addon", napi(object))]
pub struct KernelPackageEntriesIn {
    /// Package directory relative to projectRoot.
    pub dir: String,
    /// `exports` key (`.`, `./widgets`, `./schema/*`) → its targets, best first.
    pub exports: Vec<KernelKvList>,
    /// The same keys' `browser` condition targets, best first.
    pub browser: Option<Vec<KernelKvList>>,
    /// source/module/main/types/typings targets, best first.
    pub main: Vec<String>,
}

/// A manifest directory's path-dependency names → package directories.
#[cfg_attr(feature = "addon", napi(object))]
pub struct KernelScopedPackageIn {
    pub dir: String,
    pub names: Vec<KernelKv>,
}

#[cfg_attr(feature = "addon", napi(object))]
pub struct KernelWorkspaceIn {
    /// Import-source path prefix → workspace package name (longest prefix wins).
    pub source_entries: Vec<KernelKv>,
    /// Package name → directory containing its manifest.
    pub by_name: Vec<KernelKv>,
    /// Package name → entry file, when the manifest declares one.
    pub entry_by_name: Option<Vec<KernelKv>>,
    /// Link-source package names skipped during directory checks.
    pub local_link_names: Option<Vec<String>>,
    /// Package directory → its manifest's declared entries (exports, main fields).
    pub entries_by_dir: Option<Vec<KernelPackageEntriesIn>>,
    /// Manifest directory → `file:`/`link:`/`portal:` dependency name → package dir.
    pub scoped_by_name: Option<Vec<KernelScopedPackageIn>>,
    /// Folders below the root whose manifest declares workspaces of its own:
    /// a monorepo inside the repository, with an install of its own.
    pub nested_roots: Option<Vec<String>>,
}

#[cfg_attr(feature = "addon", napi(object))]
pub struct KernelGoModule {
    pub module_path: String,
    pub dir: String,
}

#[cfg_attr(feature = "addon", napi(object))]
pub struct KernelPhpWebRoot {
    pub folder: String,
    pub root: String,
}

#[cfg_attr(feature = "addon", napi(object))]
pub struct KernelResolverConfig {
    pub db_path: String,
    pub project_root: String,
    pub aliases: Option<KernelAliasMapIn>,
    /// Deepest `dir` first, as path-aliases.ts orders them.
    pub scoped_aliases: Option<Vec<KernelScopedAliasIn>>,
    pub workspaces: Option<KernelWorkspaceIn>,
    pub go_modules: Option<Vec<KernelGoModule>>,
    /// The folder PHP's `$_SERVER['DOCUMENT_ROOT']` names, project-relative
    /// ('' for the root): the project's `codegraph.json` `webRoot`.
    pub php_web_root: Option<String>,
    /// Without one: the root the project's includes agree on, for each folder
    /// that holds such an include (php-web-root.ts).
    pub php_web_roots: Option<Vec<KernelPhpWebRoot>>,
    /// Already-resolved compile_commands include dirs (may be empty →
    /// the kernel applies the same hardcoded fallback as the TS path).
    pub cpp_include_dirs: Option<Vec<String>>,
    /// node:module builtinModules + their node: prefixed spellings.
    pub node_builtin_specifiers: Vec<String>,
    /// When true the TS orchestrator still runs framework resolvers; the
    /// kernel then reports its candidate list instead of a bare verdict.
    pub frameworks_active: bool,
    /// Names (`f.name`) of the detected framework resolvers, for the
    /// kernel's `claimsReference` evaluation. `None` means "not supplied"
    /// — the kernel then treats every prefilter miss as claimed, matching
    /// the old `frameworks_active`-only behavior.
    pub framework_names: Option<Vec<String>>,
    /// Max distinct-name count for the fuzzy matcher (queries.fuzzyMatchCeiling).
    pub ambiguous_name_ceiling: Option<u32>,
    /// Run token the pool hands every worker of one resolution run. Resolvers
    /// with the same `db_path` and generation share one in-memory node table
    /// (see NodeTable); without it the table is private to the instance.
    pub generation: Option<String>,
    /// True when this connection sees every `extends`/`implements` edge the
    /// current resolution run will read: the live db, or a snapshot taken
    /// after the prerequisite phase. Enables the supertype walks; otherwise
    /// they miss.
    pub supertypes_complete: Option<bool>,
    /// `db_path` is a private checkpointed copy nothing writes (a pool
    /// worker's snapshot). Opened `immutable=1`: no locks and no `-wal`/`-shm`
    /// — a copy has no `-shm`, and `readonly_shm=1` can't open one without it.
    pub snapshot: Option<bool>,
    /// Answer node lookups with indexed queries instead of loading the whole
    /// node table. For small batches (an incremental sync) the table load
    /// dominates; the queries return the same rows in the same order.
    pub query_lookups: Option<bool>,
}

/// One unresolved_refs row — mirrors the UnresolvedReference/rowId shape.
#[cfg_attr(feature = "addon", napi(object))]
#[derive(Clone, Default)]
pub struct ResolveRefIn {
    pub row_id: Option<i64>,
    pub from_node_id: String,
    pub reference_name: String,
    pub reference_kind: String,
    pub line: i64,
    pub column: i64,
    pub candidates: Option<String>,
    pub file_path: String,
    pub language: String,
    pub failure_reason: Option<String>,
    /// Files marked generated at index time (minified bundles, codegen
    /// output) get a bounded name-match: their same-name candidate pools
    /// are minification artifacts, and scanning all of them costs ~10× a
    /// normal ref. Absent/NULL means false.
    pub generated: Option<bool>,
}

impl ResolveRefIn {
    /// This ref re-sited at `node`'s declaration (file and first line).
    fn at(mut self, node: &KNode) -> Self {
        self.file_path = node.file_path.clone();
        self.line = node.start_line;
        self
    }

    /// This ref asking for `name` as a `kind` reference instead.
    fn naming(mut self, name: &str, kind: &str) -> Self {
        self.reference_name = name.to_string();
        self.reference_kind = kind.to_string();
        self
    }
}

#[cfg_attr(feature = "addon", napi(object))]
pub struct KernelCandidateOut {
    pub target_node_id: String,
    pub confidence: f64,
    pub resolved_by: String,
}

/// One verdict per input ref. `status`:
///   - `resolved`    — verdict (gates + alias forwarding applied). `isFinal`
///     marks the import early-win; under frameworks it can
///     still be displaced by a ≥0.9 framework hit.
///   - `unresolved`  — a miss. With a candidate list (`[]` included) the
///     framework merge still runs; `reason` marks a ref the
///     deferred passes retry (`defer`, `defer-this`).
///
/// `candidates` is populated only when `frameworksActive` and the kernel
/// produced a non-final verdict — the raw [import?, name?] list for the TS
/// first-max merge.
#[cfg_attr(feature = "addon", napi(object))]
pub struct ResolveOutcome {
    pub status: String,
    pub edge_kind: Option<String>,
    pub also_target_node_ids: Option<Vec<String>>,
    pub target_node_id: Option<String>,
    pub confidence: Option<f64>,
    pub resolved_by: Option<String>,
    pub is_final: bool,
    pub candidates: Option<Vec<KernelCandidateOut>>,
    pub reason: Option<String>,
    /// The verdict came from an arm resolveOneInner runs before the framework
    /// loop (function refs, JVM imports, Razor usings, PHP static calls, CFML
    /// component paths, Rust `Self`, a prefilter-miss store binding): it
    /// stands without the framework merge.
    pub pre_framework: bool,
    /// On an unresolved TS/JS member call (`cache.get`), the head of the type
    /// the file declares its receiver with (`LRUCache` of `new LRUCache(10)`
    /// or `cache: LRUCache<K, V>`), none for an array's own method: the name
    /// an import binds, so a sync can park the call under that import's module.
    pub type_head: Option<String>,
    pub type_from: Option<Vec<String>>,
    /// A function used as a value resolved here (a paren-less Pascal method
    /// pointer — TS's `metadata: { fnRef: true }` on matchPascalParenlessRef).
    /// `function_ref` refs get the marker from their reference kind instead.
    pub fn_ref: Option<bool>,
}

impl ResolveOutcome {
    fn unresolved() -> Self {
        ResolveOutcome {
            status: "unresolved".into(),
            edge_kind: None,
            also_target_node_ids: None,
            target_node_id: None,
            confidence: None,
            resolved_by: None,
            is_final: false,
            candidates: None,
            reason: None,
            pre_framework: false,
            type_head: None,
            type_from: None,
            fn_ref: None,
        }
    }
    /// Frameworks are active and the kernel found no name/import candidate —
    /// the TS merge must still run over framework candidates alone.
    fn no_candidates() -> Self {
        ResolveOutcome {
            candidates: Some(Vec::new()),
            ..Self::unresolved()
        }
    }
    /// A chain call nothing matched: the framework loop still runs, and when
    /// it finds nothing either the ref waits for the conformance pass
    /// (resolveOneInner's deferral) instead of failing.
    fn deferred() -> Self {
        ResolveOutcome {
            reason: Some("defer".into()),
            ..Self::no_candidates()
        }
    }
    /// A `this.<member>` function ref whose member is not on the class itself:
    /// terminal now (frameworks never run on the function_ref path), retried
    /// by the deferred `this.<member>` pass once supertype edges exist.
    fn deferred_this_member() -> Self {
        ResolveOutcome {
            reason: Some("defer-this".into()),
            ..Self::unresolved()
        }
    }
    /// A miss the framework loop may still overturn, but only with a ≥0.9 hit:
    /// lower framework candidates are discarded, not merged (the TS chain
    /// branch returns before the merge).
    fn final_miss() -> Self {
        ResolveOutcome {
            candidates: Some(Vec::new()),
            is_final: true,
            ..Self::unresolved()
        }
    }
    fn resolved(target: &KNode, confidence: f64, by: &str, is_final: bool, cands: Option<Vec<KernelCandidateOut>>) -> Self {
        ResolveOutcome {
            status: "resolved".into(),
            edge_kind: None,
            also_target_node_ids: None,
            target_node_id: Some(target.id.clone()),
            confidence: Some(confidence),
            resolved_by: Some(by.to_string()),
            is_final,
            candidates: cands,
            reason: None,
            pre_framework: false,
            type_head: None,
            type_from: None,
            fn_ref: None,
        }
    }
}

// ---------------------------------------------------------------------------
// Small internal verdict type — the kernel-side ResolvedRef.
// ---------------------------------------------------------------------------

struct KCand {
    node: Arc<KNode>,
    confidence: f64,
    resolved_by: &'static str,
}

/// A native failure. Every ref settles in the kernel — there is no longer a
/// punt back to the TypeScript pipeline.
enum Halt {
    Napi(Error),
}

type Res<T> = std::result::Result<T, Halt>;

impl From<Error> for Halt {
    fn from(e: Error) -> Self {
        Halt::Napi(e)
    }
}

impl From<Halt> for Error {
    fn from(h: Halt) -> Self {
        match h {
            Halt::Napi(e) => e,
        }
    }
}

/// method_call_shape's answer: settled already, or the parsed receiver
/// shape for the caller's own arm.
enum McShape {
    Done(Option<KCand>),
    /// `dotted`: the `recv.method` shape (dotMatch) matched.
    Parsed { receiver: String, method: String, inferable: bool, dotted: bool },
}

// ---------------------------------------------------------------------------
// Tiny LRU for file contents (queries.fileCache equivalent).
// ---------------------------------------------------------------------------

type TextRange = (usize, usize);
/// A node of the tree of a file's whole text, the same in each parse of it: its
/// kind, start and end. (A Rust macro's arguments have a tree of their own.)
type NodeSpan = (u16, usize, usize);
fn node_span(node: tree_sitter::Node<'_>) -> NodeSpan {
    (node.kind_id(), node.start_byte(), node.end_byte())
}

/// The nodes hidden from a reference: class expressions' members, mocks.
type NodeView = (bool, bool);
/// The supertypes a Swift type's declarations write, and whether the project declares it.
type SwiftDecl = (Vec<String>, bool);
type LineTypeKey = (String, i64, bool, NodeView);

/// A cached source file: its text, plus its lines and other whole-file
/// derivations, computed on first use instead of once per ref.
pub(super) struct SourceFile {
    /// With `\n` for every line break.
    text: String,
    lines: OnceCell<Vec<String>>,
    rust_uses: OnceCell<HashMap<String, String>>,
    rust_scope_uses: OnceCell<name_scope::RustScopeUses>,
    java_static_imports: OnceCell<name_scope::JavaStaticImports>,
    php_file_scope: OnceCell<php_scope::PhpFileScope>,
    php_anonymous_classes: OnceCell<bool>,
    rust_code_lines: OnceCell<Vec<String>>,
    cpp_code_lines: OnceCell<Vec<String>>,
    cpp_unnamed_namespaces: OnceCell<Vec<(cpp_translation_unit::Position, cpp_translation_unit::Position)>>,
    python_file: OnceCell<bound::PyFile>,
    python_field_file: OnceCell<bound::PyFile>,
    cpp_field_tree: OnceCell<Option<Rc<tree_sitter::Tree>>>,
    dart_tokens: OnceCell<Vec<dart_libraries::DartToken>>,
    /// On a script's long lines: the type `infer_local_receiver_type` finds, by
    /// receiver, line and whether the name is kept as written, and what
    /// `js_binding_says_nothing` says, by name, its binding's line and the call's.
    /// Both also by which nodes the reference sees (`node_view`).
    js_line_types: RefCell<HashMap<LineTypeKey, Option<String>>>,
    /// By receiver and whether the name is kept as written: a run of the lines
    /// that name it, as places in `lines_containing`, which say nothing of its type.
    untyping_lines: RefCell<HashMap<(String, bool), (usize, usize)>>,
    /// By spellings and whether the name is kept: the lines that may type them (`pascal_typing_lines`).
    pascal_typing: RefCell<HashMap<ReceiverKey, Rc<[u32]>>>,
    js_says_nothing: RefCell<HashMap<(String, i64, i64, NodeView), bool>>,
    /// The name a function's only `return` hands back, by where the function starts.
    js_returned: RefCell<HashMap<(i64, i64), method_call::ReturnedName>>,
    /// The object literals read from this text, by their extent.
    literals: RefCell<object_literal::LiteralReads>,
    /// The byte each line starts at.
    line_starts: OnceCell<Vec<usize>>,
    /// By line: the first below it that is indented less (`block_reaches`); none for a blank line.
    dedents: OnceCell<Vec<u32>>,
    /// The lines each word stands on, of the text and of `cpp_code_lines`.
    word_lines: OnceCell<WordLines>,
    cpp_word_lines: OnceCell<WordLines>,
    /// The words of `word_lines`, in order.
    sorted_words: OnceCell<Vec<Box<str>>>,
    /// Of a C++ block with many statements, by its node id and bytes: the
    /// declarations that bind each name, by their first byte, in order.
    cpp_blocks: RefCell<HashMap<(usize, usize, usize), Rc<StartsByName>>>,
    /// Of a Rust node with many children: where those of a kind start, in order.
    rust_kinds: RefCell<HashMap<KindIn, Rc<[usize]>>>,
    /// The class whose instance a JS module exports by default, and where it is written.
    default_instance: OnceCell<Option<(String, usize)>>,
    /// `text().contains(…)` of the marks calls ask a file for.
    marks: RefCell<HashMap<&'static str, bool>>,
    /// A TS class's heading, by where it starts and its name (`ts_class_head`).
    ts_heads: RefCell<HashMap<(i64, String), Rc<str>>>,
    /// UTF-16 units before each line, its line breaks counted.
    line_units: OnceCell<Vec<i64>>,
    js_braces: OnceCell<object_literal::BraceScopes>,
    /// The names a JS file hangs on the global object, `window.btoa = …`.
    js_global_assignments: OnceCell<HashSet<String>>,
    /// The names a JS file destructures from a call's result, `const { x } = f(`.
    js_destructured_call_names: OnceCell<HashSet<String>>,
    /// Whether a TS text may hold `import A = B.C`, comments and all.
    ts_has_import_alias: OnceCell<bool>,
    /// See `js_may_bind.rs`.
    js_may_bind: OnceCell<HashSet<Box<str>>>,
    js_loop_names: OnceCell<Option<HashSet<Box<str>>>>,
    /// The names `may_be_type_parameter` holds of the text.
    ts_type_parameters: OnceCell<HashSet<Box<str>>>,
    /// `import A = B.C;`, as `(A, B.C)`, in the order written.
    ts_import_equals: OnceCell<Vec<(String, String)>>,
    /// The `using`s of a C# scope.
    csharp_directives: RefCell<HashMap<NodeSpan, Rc<language_type_scope::CsharpDirectives>>>,
    /// By name and scope, `scala_closed_binder`'s answer, and by name and node, the
    /// first text in it that binds the name.
    scala_closed_binders: RefCell<HashMap<(String, NodeSpan), Option<i64>>>,
    scala_binders: RefCell<HashMap<(String, NodeSpan), Option<TextRange>>>,
    /// The `use`s written straight inside a Rust node, and where its `let`s start.
    rust_node_uses: RefCell<HashMap<NodeSpan, Rc<rust_modules::rust_paths::NodeUses>>>,
    rust_node_lets: RefCell<HashMap<NodeSpan, Rc<[usize]>>>,
    /// `lines_containing` memo, by needle.
    needle_lines: RefCell<HashMap<String, Rc<[u32]>>>,
    /// By name: the lines that declare it (`kotlin_declaring_lines`).
    kotlin_declaring: RefCell<HashMap<String, Rc<[u32]>>>,
    /// By name: what `lines_naming` answered.
    naming_lines: RefCell<HashMap<String, Rc<[u32]>>>,
}

/// Where the declarations that bind each name start, in order.
type StartsByName = HashMap<String, Vec<usize>>;
/// A node, and a kind its children are looked for by.
type KindIn = (NodeSpan, &'static str);
/// A receiver as spelled, and whether its type keeps the name as written.
/// Nodes, and bindings written as nodes, by name.
type NodesByName = HashMap<String, Vec<Arc<KNode>>>;
type ReceiverKey = (String, bool);
type WordLines = HashMap<Box<str>, Rc<[u32]>>;

/// Lines from which a file's words are looked up in an index, not searched for.
const INDEXED_LINES: usize = 512;

fn index_words(lines: &[String]) -> WordLines {
    let mut found: HashMap<&str, Vec<u32>> = HashMap::new();
    for (i, line) in lines.iter().enumerate() {
        for word in line.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_')).filter(|w| !w.is_empty()) {
            let at = found.entry(word).or_default();
            if at.last() != Some(&(i as u32)) {
                at.push(i as u32);
            }
        }
    }
    found.into_iter().map(|(word, at)| (word.into(), at.into())).collect()
}

/// The lines before `end` that may hold `word` as a whole word: every one
/// where the file is short or `word` is more than one word.
fn lines_to_read(lines: &[String], index: &OnceCell<WordLines>, word: &str, end: usize) -> Vec<usize> {
    let end = end.min(lines.len());
    if lines.len() < INDEXED_LINES || word.is_empty() || !word.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') {
        return (0..end).collect();
    }
    let index = index.get_or_init(|| index_words(lines));
    index.get(word).map_or(Vec::new(), |at| at.iter().map(|&i| i as usize).take_while(|&i| i < end).collect())
}

/// Bytes from which a line's columns are looked up in a table (`names::LONG_LINES`).
const LONG_LINE_BYTES: usize = 4096;

impl Drop for SourceFile {
    fn drop(&mut self) {
        for line in self.lines.get().into_iter().flatten().filter(|line| line.len() >= LONG_LINE_BYTES) {
            names::forget_long_line(line);
        }
    }
}

impl SourceFile {
    fn new(text: String) -> Self {
        SourceFile {
            text: if text.contains("\r\n") { text.replace("\r\n", "\n") } else { text },
            lines: OnceCell::new(),
            rust_uses: OnceCell::new(),
            rust_scope_uses: OnceCell::new(),
            java_static_imports: OnceCell::new(),
            php_file_scope: OnceCell::new(),
            php_anonymous_classes: OnceCell::new(),
            rust_code_lines: OnceCell::new(),
            cpp_code_lines: OnceCell::new(),
            cpp_unnamed_namespaces: OnceCell::new(),
            python_file: OnceCell::new(),
            python_field_file: OnceCell::new(),
            cpp_field_tree: OnceCell::new(),
            dart_tokens: OnceCell::new(),
            default_instance: OnceCell::new(),
            marks: RefCell::default(),
            ts_heads: RefCell::default(),
            line_starts: OnceCell::new(),
            dedents: OnceCell::new(),
            word_lines: OnceCell::new(),
            cpp_word_lines: OnceCell::new(),
            sorted_words: OnceCell::new(),
            cpp_blocks: RefCell::default(),
            rust_kinds: RefCell::default(),
            js_line_types: RefCell::new(HashMap::new()),
            untyping_lines: RefCell::new(HashMap::new()),
            pascal_typing: RefCell::default(),
            js_says_nothing: RefCell::new(HashMap::new()),
            js_returned: RefCell::new(HashMap::new()),
            literals: RefCell::new(HashMap::new()),
            line_units: OnceCell::new(),
            js_braces: OnceCell::new(),
            js_global_assignments: OnceCell::new(),
            js_destructured_call_names: OnceCell::new(),
            ts_has_import_alias: OnceCell::new(),
            js_may_bind: OnceCell::new(),
            js_loop_names: OnceCell::new(),
            ts_type_parameters: OnceCell::new(),
            ts_import_equals: OnceCell::new(),
            csharp_directives: RefCell::default(),
            scala_closed_binders: RefCell::default(),
            scala_binders: RefCell::default(),
            rust_node_uses: RefCell::default(),
            rust_node_lets: RefCell::default(),
            needle_lines: RefCell::new(HashMap::new()),
            naming_lines: RefCell::default(),
            kotlin_declaring: RefCell::default(),
        }
    }

    pub(super) fn text(&self) -> &str {
        &self.text
    }

    fn lines(&self) -> &Vec<String> {
        self.lines.get_or_init(|| {
            let lines: Vec<String> = self.text.split('\n').map(str::to_string).collect();
            // (A line's text stays where it is until the file is dropped.)
            for line in lines.iter().filter(|line| line.len() >= LONG_LINE_BYTES) {
                names::remember_long_line(line);
            }
            lines
        })
    }

    /// The 0-based line, or None past the file's end.
    pub(super) fn line(&self, i: usize) -> Option<&str> {
        self.lines().get(i).map(String::as_str)
    }

    /// Whether the text holds `mark` anywhere, read once.
    pub(super) fn holds(&self, mark: &'static str) -> bool {
        *self.marks.borrow_mut().entry(mark).or_insert_with(|| self.text.contains(mark))
    }

    /// The byte each line starts at, and past the last the byte after the text's end.
    fn line_starts(&self) -> &[usize] {
        self.line_starts.get_or_init(|| {
            let mut starts = vec![0];
            for line in self.lines() {
                starts.push(starts[starts.len() - 1] + line.len() + 1);
            }
            starts
        })
    }

    /// Whether no line from `decl` to `call` is indented less than `decl`: a
    /// block opened around the declaration is still open at the call.
    pub(super) fn block_reaches(&self, decl: usize, call: usize) -> bool {
        let dedents = self.dedents.get_or_init(|| {
            let lines = self.lines();
            let mut dedents = vec![u32::MAX; lines.len()];
            let mut open: Vec<(usize, usize)> = Vec::new();
            for (i, line) in lines.iter().enumerate() {
                let text = line.trim_start();
                // A blank line closes nothing, and declares nothing.
                if text.is_empty() {
                    continue;
                }
                let indent = line.len() - text.len();
                while let Some(&(at, _)) = open.last().filter(|(_, deeper)| *deeper > indent) {
                    dedents[at] = i as u32;
                    open.pop();
                }
                open.push((i, indent));
            }
            dedents
        });
        dedents[decl] as usize > call
    }

    /// The byte 0-based line `i` starts at; past the last, the byte after the text's end.
    pub(super) fn line_start(&self, i: usize) -> usize {
        let starts = self.line_starts();
        starts[i.min(starts.len() - 1)]
    }

    /// The first `end` lines, those that can't hold the whole word `word` left out.
    pub(super) fn lines_with_word(&self, word: &str, end: usize) -> Vec<usize> {
        lines_to_read(self.lines(), &self.word_lines, word, end)
    }

    /// [`Self::lines_with_word`] of `cpp_code_lines`.
    pub(super) fn cpp_code_lines_with_word(&self, word: &str, end: usize) -> Vec<usize> {
        lines_to_read(self.cpp_code_lines(), &self.cpp_word_lines, word, end)
    }

    /// The UTF-16 units before 0-based line `i`; the text's end past the last.
    fn units_before_line(&self, i: usize) -> i64 {
        let sums = self.line_units.get_or_init(|| {
            let mut sums = vec![0i64];
            for line in self.lines() {
                sums.push(sums[sums.len() - 1] + utf16_len(line) as i64 + 1);
            }
            sums
        });
        sums.get(i).copied().unwrap_or(sums[sums.len() - 1])
    }

    fn dart_tokens(&self) -> &[dart_libraries::DartToken] {
        self.dart_tokens.get_or_init(|| dart_libraries::tokens(self.text()))
    }

    /// The lines `name` stands on as a word of its own, once the file has been
    /// asked about enough names to index its words; else, and for a name that is
    /// no plain word, those that contain it. A name keeps its first answer, whose
    /// places callers remember.
    pub(super) fn lines_naming(&self, name: &str) -> Rc<[u32]> {
        if let Some(hit) = self.naming_lines.borrow().get(name) {
            return hit.clone();
        }
        let lines = self.find_lines_naming(name);
        self.naming_lines.borrow_mut().insert(name.to_string(), lines.clone());
        lines
    }

    fn find_lines_naming(&self, name: &str) -> Rc<[u32]> {
        let plain = !name.is_empty() && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_');
        if !plain || self.lines().len() < INDEXED_LINES || self.word_lines.get().is_none() && self.needle_lines.borrow().len() < 32 {
            return self.lines_containing(name);
        }
        self.word_lines.get_or_init(|| index_words(self.lines())).get(name).cloned().unwrap_or_default()
    }

    /// Indices of the lines containing `needle`, ascending — one SIMD pass
    /// over the file per distinct needle instead of a search per line per
    /// query. A pattern that needs the literal can only match these.
    pub(super) fn lines_containing(&self, needle: &str) -> Rc<[u32]> {
        if let Some(hit) = self.needle_lines.borrow().get(needle) {
            return hit.clone();
        }
        let lines = self.lines();
        // A file asked about name after name keeps its words. What follows the
        // needle's last break, `mod3` in `pkg.mod3`, starts a word of the line.
        if self.needle_lines.borrow().len() >= 32 && lines.len() >= INDEXED_LINES {
            let is_word = |c: char| c.is_ascii_alphanumeric() || c == '_';
            let start = needle.trim_end_matches(is_word);
            let word = &needle[start.len()..];
            if !start.is_empty() && !word.is_empty() {
                let index = self.word_lines.get_or_init(|| index_words(lines));
                let words = self.sorted_words.get_or_init(|| {
                    let mut words: Vec<Box<str>> = index.keys().cloned().collect();
                    words.sort_unstable();
                    words
                });
                let first = words.partition_point(|w| **w < *word);
                let mut at: Vec<u32> = words[first..].iter().take_while(|w| w.starts_with(word))
                    .flat_map(|w| index[w].iter().copied()).collect();
                at.sort_unstable();
                at.dedup();
                // (Read once each: many such words can stand on one long line.)
                at.retain(|&i| lines[i as usize].contains(needle));
                let hits: Rc<[u32]> = at.into();
                self.needle_lines.borrow_mut().insert(needle.to_string(), hits.clone());
                return hits;
            }
        }
        let finder = memchr::memmem::Finder::new(needle.as_bytes());
        let hits: Rc<[u32]> = (0..lines.len() as u32)
            .filter(|&i| finder.find(lines[i as usize].as_bytes()).is_some())
            .collect();
        self.needle_lines.borrow_mut().insert(needle.to_string(), hits.clone());
        hits
    }

    /// The file's Rust `use` bindings (collectRustUseBindings).
    pub(super) fn rust_uses(&self) -> &HashMap<String, String> {
        self.rust_uses.get_or_init(|| collect_rust_use_bindings(self.text()))
    }

    /// The names and globs of the file's project `use` trees (rustUsesOf).
    pub(super) fn rust_scope_uses(&self) -> &name_scope::RustScopeUses {
        self.rust_scope_uses.get_or_init(|| name_scope::collect_rust_scope_uses(self.text()))
    }

    /// The file's Java static imports (javaStaticImportsOf).
    pub(super) fn java_static_imports(&self) -> &name_scope::JavaStaticImports {
        self.java_static_imports.get_or_init(|| name_scope::collect_java_static_imports(self.text()))
    }

    /// The file's lines with Rust comments and literal contents blanked
    /// (fields::mask_rust_code); line numbers and columns are kept.
    pub(super) fn rust_code_lines(&self) -> &Vec<String> {
        self.rust_code_lines
            .get_or_init(|| fields::mask_rust_code(self.text()).split('\n').map(str::to_string).collect())
    }

    /// The line spans of the file's unnamed namespaces (cpp_translation_unit).
    pub(super) fn cpp_unnamed_namespaces(&self) -> &[(cpp_translation_unit::Position, cpp_translation_unit::Position)] {
        self.cpp_unnamed_namespaces.get_or_init(|| cpp_translation_unit::unnamed_namespace_spans(self.text()))
    }

    /// C++ lines with raw literals and comments masked, shared by receiver lookups.
    pub(super) fn cpp_code_lines(&self) -> &[String] {
        // (Block comments and string contents are blanked too: protobuf's `[[deprecated("Please use
        // code() instead")]]` and rocksdb's `"Unknown code(%d): "` declare no local.)
        self.cpp_code_lines.get_or_init(|| String::from_utf8_lossy(&cpp_annotations::masked_code(&cpp::mask_cpp_raw_strings(self.text()))).split('\n').map(str::to_string).collect())
    }

    /// The file's Python statements and the scopes they run in
    /// (bound::PyFile).
    pub(super) fn python_file(&self) -> &bound::PyFile {
        self.python_file.get_or_init(|| bound::PyFile::new(self.lines()))
    }

    /// [`Self::python_file`] with f- and t-string field expressions kept as
    /// code.
    pub(super) fn python_field_file(&self) -> &bound::PyFile {
        self.python_field_file.get_or_init(|| bound::PyFile::with_field_code(self.lines()))
    }

    /// The file's PHP `namespace` and header `use` imports (phpFileScope).
    pub(super) fn php_file_scope(&self) -> &php_scope::PhpFileScope {
        self.php_file_scope.get_or_init(|| php_scope::collect_php_file_scope(self.text()))
    }

    /// Whether the PHP file writes an anonymous class; most have none.
    pub(super) fn php_has_anonymous_class(&self) -> bool {
        *self.php_anonymous_classes.get_or_init(|| {
            re!(r"(?i)(?-u:\b)new\s+(?:#\[[^\]]*\]\s*)*(?:readonly\s+)?class(?-u:\b)").is_match(self.text())
        })
    }
}

impl std::ops::Deref for SourceFile {
    type Target = Vec<String>;
    fn deref(&self) -> &Vec<String> {
        self.lines()
    }
}

/// A bounded map that evicts its oldest insertion first.
/// A line longer than this is a minified script's, asked about by many calls.
const LONG_LINE: usize = 4096;

struct Lru<V> {
    map: HashMap<String, V>,
    order: VecDeque<String>,
    cap: usize,
}

type FileCache = Lru<Option<Rc<SourceFile>>>;

/// Each `use …;` in a Rust module body: whether it is `pub`, and what it names.
type UseTexts = Rc<Vec<(bool, String)>>;

/// A parsed tree and the source it was parsed from: a file re-read after
/// eviction is a different `SourceFile`, and its tree is parsed again.
type TreeCache = Lru<(Rc<SourceFile>, Option<Rc<tree_sitter::Tree>>)>;

impl<V> Lru<V> {
    fn new(cap: usize) -> Self {
        Lru { map: HashMap::new(), order: VecDeque::new(), cap }
    }
    fn get(&self, k: &str) -> Option<&V> {
        self.map.get(k)
    }
    fn put(&mut self, k: String, v: V) {
        if self.map.contains_key(&k) {
            self.order.retain(|x| x != &k);
        } else if self.map.len() >= self.cap {
            if let Some(old) = self.order.pop_front() {
                self.map.remove(&old);
            }
        }
        self.order.push_back(k.clone());
        self.map.insert(k, v);
    }
    /// Drops every entry and the table's allocation.
    fn clear(&mut self) {
        self.map = HashMap::new();
        self.order = VecDeque::new();
    }
}

// ---------------------------------------------------------------------------
// KernelResolver
// ---------------------------------------------------------------------------

thread_local! {
    static PROF: std::cell::RefCell<HashMap<String, (u64, u64)>> = std::cell::RefCell::new(HashMap::new());
}
static PROF_ON: LazyLock<bool> =
    LazyLock::new(|| std::env::var_os("CODEGRAPH_KERNEL_PROF").is_some_and(|v| v == "1"));
/// `CODEGRAPH_KERNEL_PROF=1`: attribute a step's time to `sub:<label>`;
/// otherwise the expression alone.
macro_rules! probe {
    ($r:expr, $label:expr, $e:expr) => {{
        if *PROF_ON {
            let t0 = std::time::Instant::now();
            let v = $e;
            prof_add(format!("sub:{}|{}|{}", $label, $r.reference_kind, $r.language), t0.elapsed().as_nanos() as u64);
            v
        } else {
            $e
        }
    }};
}
fn prof_add(key: String, ns: u64) {
    PROF.with(|p| {
        let mut p = p.borrow_mut();
        let e = p.entry(key).or_insert((0, 0));
        e.0 += 1;
        e.1 += ns;
    });
}
fn prof_dump(label: &str) {
    PROF.with(|p| {
        let p = p.borrow();
        for (k, (n, ns)) in p.iter() {
            eprintln!("[kernel-prof] {label} {k} n={n} ns={ns}");
        }
    });
}

mod tables;
mod affix;
mod node_table;
mod paths;
mod query;
mod prefilter;
mod imports;
mod names;
mod name_scope;
mod language_type_scope;
mod resolver_upstream;
mod js_may_bind;
mod js_modules;
mod js_scope_upstream;
mod js_objects_upstream;
mod js_object_facts_upstream;
mod overloads_upstream;
mod scala_type_scope;
mod swift_type_scope;
mod kotlin_type_scope;
mod php_scope;
mod lang_scope;
mod dart_fields;
mod dart_libraries;
mod dart_local;
mod dart_calls;
mod lua_alias;
mod member_scope;
mod pascal_overloads;
mod pascal_scope;
mod ruby_paths;
mod ruby_suites;
mod vbnet;
mod receivers;
mod bound;
mod fields;
mod java_receiver_type;
mod java_overloads;
mod kotlin_property_type;
mod rust_impls;
mod ts_known;
mod go_asserted;
mod go_build;
mod go_value;
mod method_call;
mod pipeline;
mod file_refs;
mod rust_modules;
mod rust_scope;
mod shared_trees;
mod rust_crates;
mod awaited;
mod iteration;
mod kotlin_receiver;
mod this_member;
mod member_fn_ref;
mod python_globals;
mod python_import_paths;
mod python_expression_scope;
mod python_calls;
mod object_literal;
mod cpp;
mod cpp_types;
mod cpp_aliases;
mod shopify;
mod csharp_extensions;
mod cpp_receivers;
mod cpp_range_for;
mod cpp_implicit_this;
mod cpp_namespace;
mod cpp_annotations;
mod cpp_construction;
mod cpp_template_lookups;
mod cpp_overloads;
mod c_feature_variants;
mod cpp_specializations;
mod cpp_translation_unit;
mod inherited_method;
mod store;
mod esm_scope;
mod call_shape;
mod kotlin_calls;
mod ts_flow;
mod declared_member;
mod declarations_upstream;
mod live_conn;
use self::tables::*;
use self::affix::*;
use self::node_table::*;
use self::paths::*;
use self::names::*;
use self::object_literal::LiteralProperty;
use self::prefilter::*;

/// What a `package.json` says: its `name`, and every dependency name.
pub(in crate::resolve) type PackageManifest = (Option<String>, HashSet<String>);

#[cfg_attr(feature = "addon", napi)]
pub struct KernelResolver {
    // Option so close() can drop the Connection deterministically — see
    // close() for why GC-timed teardown is unsafe on a shared -shm.
    conn: Option<Connection>,
    /// The conn is on the live db: park it instead of closing (live_conn).
    live: bool,
    project_root: String,
    root_abs: String,
    /// AliasMap (project-aliases.ts), as the TS side passes it.
    aliases: Option<KernelAliasMapIn>,
    scoped_aliases: Vec<KernelScopedAliasIn>,
    workspaces: Option<WorkspaceK>,
    go_modules: Vec<KernelGoModule>,
    php_web_root: Option<String>,
    php_web_roots: HashMap<String, String>,
    cpp_include_dirs: Vec<String>,
    node_builtins: HashSet<String>,
    frameworks_active: bool,
    supertypes_complete: bool,
    framework_names: Option<Vec<String>>,
    ambiguous_ceiling: i64,

    /// The run's node table, loaded on first use (a worker reports ready
    /// before it) and dropped by close().
    table: std::cell::OnceCell<Arc<NodeTable>>,
    /// Set when `query_lookups`: per-key query results (no table is loaded).
    lookups: Option<RefCell<node_table::QueryLookups>>,
    db_path: String,
    /// The run token the table is shared under (see NodeTable); None keeps
    /// the table private.
    generation: Option<String>,
    /// manualMockNames (#2455): the names every Jest/Vitest manual mock
    /// (`__mocks__/`) declares; `None` when the project has none.
    mock_names: OnceCell<Option<Rc<query::MockNames>>>,
    /// Set for one `resolve_ref` from non-test code: node lookups then
    /// answer as if no `__mocks__/` file were indexed (mocklessContextFor).
    mockless: std::cell::Cell<bool>,
    /// classExpressions (#2499): the named class expressions' index; `None`
    /// when the project has none.
    class_expr_index: OnceCell<Option<Rc<query::ClassExprIndex>>>,
    derived_lists: RefCell<HashMap<(usize, query::Derived), (NodeList, NodeList)>>,
    /// By the address of the list each is made of.
    file_indexes: RefCell<HashMap<usize, Rc<FileIndex>>>,
    /// Set for one `resolve_ref` written outside every named class
    /// expression: node lookups then answer as if the classes those
    /// expressions declare and their members were not indexed
    /// (classExpressionFreeContextFor).
    class_expr_free: std::cell::Cell<bool>,
    /// classExpressionOnlyNames' set: the names only class expressions'
    /// classes and members carry.
    class_expr_only: OnceCell<Rc<HashSet<String>>>,
    /// A file's bindings rows. Lookups cluster by file, so 128 files keep
    /// nearly every hit: unbounded, n8n's workers held 86-140 MB each.
    bindings_cache: Lru<Rc<Bindings>>,
    import_map_cache: HashMap<String, Rc<Imports>>,
    reexport_cache: HashMap<String, Rc<Vec<KReExport>>>,
    lua_declaration_memo: HashMap<String, Rc<NodesByName>>,
    lua_assignment_memo: HashMap<String, Rc<lua_alias::LuaAssignments>>,
    lua_member_memo: HashMap<String, Option<Arc<KNode>>>,
    export_index: HashMap<String, Rc<FileExportIndexK>>,
    import_path_memo: HashMap<String, Option<String>>,
    exported_symbol_memo: HashMap<String, Option<Arc<KNode>>>,
    /// namespace_export_module, by file, name and language.
    namespace_export_memo: HashMap<String, Option<String>>,
    sealed_memo: HashMap<String, bool>,
    esm_exports_memo: HashMap<String, (bool, HashSet<String>)>,
    /// `file\0name` -> the JS file uses the name only as a receiver (#2907).
    js_host_receiver_only: HashMap<String, bool>,
    c_static_memo: HashMap<String, bool>,
    /// cppMemberMacroArguments, by class declaration id.
    cpp_macro_arguments_memo: HashMap<String, Rc<Vec<String>>>,
    /// A C++ alias declaration's own text, by node id (cpp_alias_text): one
    /// alias is asked about by every reference that names it.
    cpp_alias_text_memo: HashMap<String, Option<String>>,
    /// cppProjectScopeNames: every name a C or C++ qualifier may start with in this project.
    cpp_scope_names: Option<Rc<HashSet<String>>>,
    rust_trait_memo: HashMap<String, bool>,
    /// RUST_TYPED_REFS (name-matcher.ts): refs a Rust typed-receiver path
    /// resolved, by row id — a trait-declared method such a ref lands on is
    /// the trait's, not a name guess.
    rust_typed_refs: HashSet<i64>,
    /// rustTraitOf, by method id → the enclosing trait node's id.
    rust_trait_of_memo: HashMap<String, Option<String>>,
    /// goDotImports, by file path.
    go_dot_imports_memo: HashMap<String, fields::GoDotImports>,
    /// A Go bound-receiver arm proved the receiver has no project method —
    /// the miss is terminal, not a name-match candidate (`goHasNoProjectMethods`,
    /// declared-type literals, field-chain and asserted-outside vetoes).
    go_mc_terminal: bool,
    /// The receiver is an asserted local whose type a function declares —
    /// no index type answers, and upstream's strategy-3 name match applies.
    go_mc_untyped_local: bool,
    /// goAliasTarget, by type node id.
    go_alias_target_memo: HashMap<String, fields::GoAliasTarget>,
    /// goUnreadFileMethods, by file path: `None` when the file can't be read.
    go_unread_methods_memo: HashMap<String, Option<HashSet<String>>>,
    /// goFileConstraint, by file path: `None` builds everywhere or can't be
    /// read.
    go_build_constraint_memo: HashMap<String, Option<Rc<go_build::GoFileConstraint>>>,
    /// preferGoBuildTwin's same-package same-name pool, by target node id.
    go_build_twins_memo: HashMap<String, Rc<Vec<Arc<KNode>>>>,
    /// javaSupertypesOf, by type name.
    java_supers_memo: HashMap<String, Rc<Vec<String>>>,
    /// phpSupertypeQns, by declaration id.
    php_supers_memo: HashMap<String, Rc<Vec<String>>>,
    /// A PHP file's anonymous classes, by path.
    php_anonymous_memo: HashMap<String, Rc<Vec<Rc<php_scope::PhpAnonymousClass>>>>,
    /// dartSupertypesOf, by type name.
    vb: vbnet::VbMemo,
    pascal: pascal_scope::PasMemo,
    /// By file (receivers.rs).
    pascal_routines: HashMap<String, Rc<receivers::PascalRoutineLines>>,
    pascal_names: HashMap<(String, String), Rc<receivers::PascalName>>,
    js_objects: js_objects_upstream::JsObjects,
    /// enclosing_scope_start_line for each line of a file, by language and file.
    scope_starts: Lru<Rc<Vec<i64>>>,
    dart_libraries: dart_libraries::DartLibraries,
    dart_locals: dart_local::DartLocals,
    dart_supers_memo: HashMap<String, Rc<Vec<String>>>,
    dart_lineage_memo: HashMap<String, Rc<HashMap<String, u32>>>,
    dart_getter_memo: HashMap<String, bool>,
    dart_fields_memo: HashMap<String, (Rc<SourceFile>, HashSet<String>)>,
    dart_extension_owner_memo: HashMap<String, Option<(Vec<String>, bool)>>,
    /// dartHierarchyAt, by call site (file, line).
    dart_hierarchy_memo: HashMap<(String, i64), Rc<HashMap<String, u32>>>,
    /// Kotlin supertypes named in a type's head, by type name.
    kotlin_supers_memo: HashMap<String, Rc<Vec<String>>>,
    /// rubyIvarClass (#3053): the class `initialize` gives an instance
    /// variable, by `owner\0name`. `None` = untyped (left to the other
    /// strategies); `Some(None)` = typed to a class the project lacks.
    ruby_ivar_memo: HashMap<String, Option<Option<Arc<KNode>>>>,
    /// How many Kotlin aliases (`val a = b`) are being followed.
    kotlin_alias_depth: u32,
    /// Set while a Python local's class is read for another local's method call.
    python_via_local: bool,
    /// How many loop and `with` targets are being read for one another.
    python_target_depth: usize,
    /// The project def a Python receiver's binding names: file, name, binding line.
    python_receiver_defs: HashMap<(String, String, i64), Option<Arc<KNode>>>,
    /// kotlinFileScope, by file.
    declared_member_memo: HashMap<(String, String), Option<String>>,
    declared_member_lines: HashMap<String, Rc<Vec<(String, usize)>>>,
    declared_member_walks: HashMap<(String, String), Option<String>>,
    member_shadow_memo: HashMap<(String, String, i64), bool>,
    /// `(class id, field)` pairs whose declaration is being read: a wrapper's holder field can lead back to the field.
    ts_field_reading: HashSet<(String, String)>,
    /// `(file, type as written)` → the file declaring the class the file imports under it.
    ts_imported_type_memo: HashMap<(String, String), Option<String>>,
    /// `(package, type)` → the project file declaring the package with that type in it.
    ts_ambient_memo: HashMap<(String, String), Option<String>>,
    /// `file` → its ambient/global scope scan (None when unreadable). The
    /// scan is a text pass (upstream's ambient-modules.ts port), memoized per
    /// file the way upstream memoizes TS_GLOBAL_SCOPES.
    ts_scope_memo: HashMap<String, Option<Rc<ts_known::TsScopeScan>>>,
    /// The project's `.d.[cm]?ts` files, computed on first ambient lookup.
    ts_dts_files: Option<Vec<String>>,
    /// `declare module '<name>'` specifier → the script declaration files
    /// declaring it (upstream's `scanned.bySpecifier`), built on first lookup.
    ts_ambient_index: Option<HashMap<String, Vec<String>>>,
    /// `(file, type as written)` → what the name names there.
    ts_named_type_memo: HashMap<(String, String), ts_known::TsNamedType>,
    /// Whether the project declares a `createInstance` returning an `InstanceType` of its constructor argument.
    ts_create_instance_declared: Option<bool>,
    /// `python_locally_bound` answers by (file, line, name). Like the memos
    /// above, it assumes sources do not change during one resolution run.
    python_bound_memo: HashMap<(String, i64, String), bool>,
    /// Whether a Python file binds a name at any line, by (file, name).
    python_file_binds_memo: HashMap<(String, String), bool>,
    kotlin_frames_memo: HashMap<String, Rc<Vec<kotlin_calls::KotlinFrame>>>,
    kotlin_head_frames_memo: HashMap<String, Rc<Vec<kotlin_calls::KotlinFrame>>>,
    kotlin_companion_receiver_memo: Option<bool>,
    kotlin_receiver_types_memo: Option<Rc<HashSet<String>>>,
    kotlin_scope_memo: HashMap<String, Rc<lang_scope::KotlinFileScope>>,
    /// Python methods named `member` on classes deriving from a class, by
    /// (class id, member).
    py_descendants_memo: HashMap<(String, String), Rc<Vec<Arc<KNode>>>>,
    /// A Python class's resolved bases, by class id: they depend on the class's
    /// own header and file, so every scan over the same classes shares them.
    py_bases_memo: HashMap<String, Rc<Vec<Arc<KNode>>>>,
    /// The files a C or C++ file sees without knowing its includes, for the file last asked:
    /// every construction in a file shares them. (One entry: a set holds nearly every header.)
    cpp_visible_memo: Option<(String, Rc<HashSet<String>>)>,
    /// Assignments and annotations typing a Python class's `self.<field>`,
    /// by (class id, field).
    py_field_facts_memo: HashMap<(String, String), Rc<Vec<member_fn_ref::PyFieldFact>>>,
    /// Python module-global typing (python_globals.rs).
    py_globals: python_globals::PyGlobalsMemo,
    /// rubyAncestry, by class qualified name.
    ruby_ancestry_memo: HashMap<String, Rc<Vec<String>>>,
    ruby_mixins_memo: HashMap<String, Rc<lang_scope::RubyMixins>>,
    /// cfmlChain, by component file.
    cfml_chain_memo: HashMap<String, Rc<HashSet<String>>>,
    /// csharpSupertypesOf, by type name.
    csharp_supers_memo: HashMap<String, Rc<Vec<String>>>,
    /// csharpStaticUsings, by file (and `dir:<dir>` for a directory's).
    csharp_static_usings_memo: HashMap<String, Rc<HashSet<String>>>,
    /// Every `global using static` owner, by project directory.
    csharp_global_statics: Option<Rc<HashMap<Option<String>, HashSet<String>>>>,
    /// The nearest `.csproj` directory, by directory.
    csharp_project_memo: HashMap<String, Option<String>>,
    /// csharpDeclaredArity, by type node id.
    csharp_arity_memo: HashMap<String, usize>,
    /// phpTypeMethod, by (qualified name, method): `Some(None)` when the type
    /// is the project's and has no such method, `None` when it is no type.
    php_type_methods_memo: HashMap<(String, String), Option<Option<Arc<KNode>>>>,
    /// objcSupertypesOf, by class name.
    objc_supers_memo: HashMap<String, Rc<Vec<String>>>,
    /// objcHierarchyAt, by the sender's class name.
    objc_hierarchy_memo: HashMap<String, Rc<HashSet<String>>>,
    /// manifest_own_packages, by directory.
    manifest_own_memo: HashMap<String, Rc<HashSet<String>>>,
    manifest_external_memo: HashMap<String, Rc<HashSet<String>>>,
    /// packageManifest (upstream ambient-modules.ts), by directory.
    pkg_manifest_memo: HashMap<String, Option<Rc<PackageManifest>>>,
    /// packageFolder, by directory.
    pkg_folder_memo: HashMap<String, String>,
    /// tsAliasedType, by (file, type name).
    ts_aliased_memo: HashMap<(String, String), Option<Arc<KNode>>>,
    /// Declarations, assignments and type guards of the TS/JS files read last.
    ts_flow_files: Lru<(Rc<SourceFile>, Option<Rc<ts_flow::FlowFile>>)>,
    /// What a binding with no type of its own holds, by file and offset.
    ts_flow_reads: HashMap<(String, usize), Option<ts_flow::TsRead>>,
    /// Whether a TS/JS function is overloaded, by its id.
    ts_overloaded_memo: HashMap<String, bool>,
    /// The other files the last reference's receiver type was read from.
    ts_type_from: Vec<String>,
    /// The members a JS file assigns to an object itself (`X.prototype.m = …`).
    js_assigned_members: HashMap<String, Rc<HashSet<String>>>,
    /// lexicalScopeOf, by candidate id: the scoping function body's lines.
    lexical_scope_memo: HashMap<String, Option<(i64, i64)>>,
    /// jsDeclarationReachable's candidate-side walk, by (candidate id,
    /// ref language) — parsed_tree selects its parser from the ref's
    /// language, so the same candidate can walk a different tree.
    js_decl_scope_memo: HashMap<(String, String), js_scope_upstream::JsDeclScope>,
    /// is_lexically_reachable's `bare` regex, by reference_name — refs are
    /// evaluated in per-ref loops, so one entry covers a whole loop.
    bare_name_memo: Option<(String, bool)>,
    /// bare_call_receiver's answer per ref (the same question is asked once
    /// per same-file candidate). Keyed on a content hash of the ref's
    /// fields — identical key means identical input, so no clearing needed.
    bare_receiver_memo: HashMap<u64, Option<(Rc<SourceFile>, String)>>,
    /// is_generated_file per path — the >256-pool scans run its ~25
    /// regexes once per candidate; pools share few unique paths.
    gen_path_memo: HashMap<String, bool>,
    generated_counts: HashMap<usize, (NodeList, usize)>,
    /// local_declaration_scope, by candidate id — its own map so the key
    /// needs no "local:"-prefixed format! alloc.
    local_decl_scope_memo: HashMap<String, Option<(i64, i64)>>,
    /// local_decl_at, by (file, name, site byte) — the typed Go receiver
    /// path (`go_local_declaration_at`, `go_named_local_written`) and the
    /// import-shadow gate walk the same ancestors for the same name+site.
    /// The value keeps the target identifier's byte range so a caller that
    /// needs the node itself can re-derive it from the tree.
    go_local_decl_memo: HashMap<(String, String, usize), go_asserted::GoDeclHit>,
    go_blocks: HashMap<String, go_asserted::GoBlocks>,
    /// go_asserted_local_type, by (file, name, line, column) — the asserted
    /// receiver check runs again inside go_named_local_written.
    go_asserted_type_memo: HashMap<(String, String, i64, i64), Option<String>>,
    language_type_scope_memo: HashMap<String, Rc<language_type_scope::LanguageTypeScope>>,
    scala_package_object_membership_memo: HashMap<String, Option<(String, i64, i64)>>,
    cpp_default_declaration_memo: HashMap<String, declarations_upstream::CppDefaultDeclarationIndex>,
    cpp_declaration_memo: HashMap<String, declarations_upstream::CppDeclarationCache>,
    scala_block_scope_memo: HashMap<String, language_type_scope::ScalaBlockScope>,
    language_type_ancestors_memo: HashMap<String, Rc<HashSet<String>>>,
    scala_imports_memo: HashMap<String, Rc<scala_type_scope::ScalaImports>>,
    scala_imported_ancestors_memo: HashMap<String, HashSet<String>>,
    java_file_ancestors_memo: HashMap<String, Rc<HashSet<String>>>,
    /// overload node id -> its Java parameters (None when unreadable).
    java_parameters_memo: HashMap<String, Option<Rc<Vec<java_overloads::JavaParameter>>>>,
    /// node id -> "this member sits inside a `private` class/object".
    private_owner_memo: HashMap<String, bool>,
    scala_package_object_supers: Option<HashMap<String, Vec<String>>>,
    language_jvm_packages: Option<HashSet<String>>,
    kotlin_lambda_receiver_memo: HashMap<String, Option<String>>,
    upstream_js_bindings: Lru<js_scope_upstream::JsBindingIndex>,
    csharp_namespace_globals_memo: HashMap<Option<String>, Rc<HashSet<String>>>,
    upstream_scope_memo: HashMap<String, bool>,
    upstream_rust_uses: HashMap<String, resolver_upstream::RustUseFacts>,
    rust_crate_graph_memo: Option<Rc<rust_crates::RustCrateGraph>>,
    upstream_rust_deps: Option<HashSet<String>>,
    /// isSwiftExtension (swift-type-visibility.ts) memo, by node id.
    swift_extension_memo: HashMap<String, bool>,
    swift_decl_memo: HashMap<(NodeView, String), Rc<SwiftDecl>>,
    /// swiftExtendedConformances memo, by node id.
    swift_conformance_memo: HashMap<String, Rc<Vec<String>>>,
    /// The type path a Swift member is declared on (ownerPath), by node id.
    swift_owner_memo: HashMap<String, Option<String>>,
    root_import_memo: HashMap<String, bool>,
    /// matchSelectedStoreCall's per-file selector names (`const a = f((s) =>`).
    selector_names_memo: HashMap<String, Rc<HashSet<String>>>,
    /// inferEsmAwaitedCallType's per-file index (`None`: no awaited binding).
    awaited_files: HashMap<String, Option<Rc<awaited::AwaitedFile>>>,
    /// resolveCobolCopybook's stem → file paths index, built on first use.
    cobol_copybooks: Option<HashMap<String, Vec<String>>>,
    /// getRazorUsings memo, by file.
    razor_usings_memo: HashMap<String, Rc<Vec<String>>>,
    rust_crate_root_memo: HashMap<String, Option<String>>,
    /// Every `#[path]` module declaration in the project, by the file it
    /// loads (`rustPathDeclarations`); built on first non-conventional lookup.
    rust_path_decls: Option<Rc<HashMap<String, Vec<rust_modules::rust_paths::RustModule>>>>,
    /// Set when a module walk met a `#[cfg]`/`cfg_attr` module declaration
    /// with no one file to read; the path is then terminal.
    rust_ambiguous_module: bool,
    /// C++ overload choices whose arguments are being typed, keyed
    /// `file:line:column:name`; a re-entered choice takes the first tied
    /// overload instead of recursing (#2999).
    cpp_argument_choices_in_flight: HashSet<String>,
    rust_scope_memo: HashMap<String, Rc<rust_scope::RustScopeFacts>>,
    rust_macro_scope_memo: HashMap<String, Option<Rc<rust_scope::RustScopeFacts>>>,
    /// factory_initializer memo: (file, binding line, root, binding node).
    factory_init_memo: HashMap<(String, i64, String, Option<String>), method_call::FirstFactory>,
    /// C/C++ directive summaries and per-root macro timelines (#1838).
    cpp_macros: cpp::MacroCache,
    cpp_namespaces: cpp_namespace::NamespaceCache,
    cpp_units: cpp_translation_unit::UnitMemo,
    /// C definitions only an unset build flag compiles (c_feature_variants).
    c_variants: c_feature_variants::VariantCache,
    /// A C++ function's id → the template arguments it is an explicit specialization for.
    cpp_specializations: HashMap<String, Option<Rc<Vec<String>>>>,
    inherited_class_methods: HashMap<(String,String), Option<Arc<KNode>>>,
    /// A Python class and its in-repo ancestors, by class id.
    python_hierarchies: HashMap<String, Rc<Vec<Arc<KNode>>>>,
    /// Whether a Python class rebinds a name as an attribute, by (class id, name).
    python_rebinds: HashMap<(String, String), bool>,
    /// The last Python name looked up by `python_bound_in_function`: file, line, name.
    python_local: Option<python_calls::PythonLocalLookup>,
    /// And by `python_expression_binds`: file, line, column, name.
    python_expression: Option<((String, i64, i64, String), bool)>,
    /// What each Python class binds to its attributes, by class id.
    python_attributes: HashMap<String, Rc<HashMap<String, Vec<python_calls::PythonAttributeValue>>>>,
    file_cache: FileCache,
    /// Trees the iteration and guard inference walk, by language and file.
    tree_cache: TreeCache,
    /// Trees other threads' resolvers parsed, or are parsing (see shared_trees.rs).
    /// Opened by the first parse: a resolver that parses nothing keeps none alive.
    shared_trees: Option<Arc<shared_trees::SharedTrees>>,
    /// `use` text per Rust module body, with the source it was read from (rust_paths.rs).
    rust_use_texts: Lru<(Rc<SourceFile>, UseTexts)>,
    /// The last reference's own line read and split (see RefLine): one
    /// reference is checked against every candidate of its name.
    ref_line: Option<((String, i64, i64), Rc<name_scope::RefLine>)>,
}

/// `Connection` is not `Sync`, so SQLite's own lock around every column read guards nothing.
const READ_ONLY: OpenFlags = OpenFlags::SQLITE_OPEN_READ_ONLY.union(OpenFlags::SQLITE_OPEN_NO_MUTEX);

/// Open `db_path` read-only without ever writing its `-shm` wal-index.
///
/// The kernel links its own SQLite build, and POSIX locks never conflict
/// within one process, so this connection cannot see node:sqlite's locks on
/// the same file. Opened normally it takes itself for the first connection
/// and truncates the `-shm` file node:sqlite still has mapped: the next
/// node:sqlite write into a region past the new end of file is a SIGBUS
/// (a sync after a large checkout crashed 3 runs in 4). `readonly_shm=1`
/// opens the `-shm` read-only, and SQLite then reads the WAL through its
/// heap-memory wal-index instead of the shared one.
fn open_read_only_shm(db_path: &str) -> rusqlite::Result<Connection> {
    let uri = format!("file:{}?readonly_shm=1", uri_path(db_path));
    Connection::open_with_flags(uri, READ_ONLY | OpenFlags::SQLITE_OPEN_URI)
        .or_else(|_| Connection::open_with_flags(db_path, READ_ONLY))
}

/// Open a snapshot copy that no connection writes. A copied WAL-mode file has
/// no `-shm`; `readonly_shm=1` then fails at the first query ("unable to open
/// database file" — the open itself is lazy, so the fallback above never
/// runs), and a plain read-only open would create one. `immutable=1` reads
/// the file as-is.
fn open_immutable(db_path: &str) -> rusqlite::Result<Connection> {
    let uri = format!("file:{}?immutable=1", uri_path(db_path));
    Connection::open_with_flags(uri, READ_ONLY | OpenFlags::SQLITE_OPEN_URI)
}

/// A filesystem path as a SQLite URI path: `/` separators, a leading `/`
/// before a Windows drive letter, and the characters a URI reserves escaped.
fn uri_path(db_path: &str) -> String {
    let path = db_path.replace('\\', "/");
    let mut out = String::with_capacity(path.len() + 8);
    if path.as_bytes().get(1) == Some(&b':') {
        out.push('/');
    }
    for c in path.chars() {
        match c {
            '%' => out.push_str("%25"),
            '?' => out.push_str("%3f"),
            '#' => out.push_str("%23"),
            ' ' => out.push_str("%20"),
            _ => out.push(c),
        }
    }
    out
}

#[cfg_attr(feature = "addon", napi)]
impl KernelResolver {
    #[cfg_attr(feature = "addon", napi(constructor))]
    pub fn new(config: KernelResolverConfig) -> Result<Self> {
        let snapshot = config.snapshot.unwrap_or(false);
        let conn = if snapshot {
            open_immutable(&config.db_path)
        } else {
            live_conn::take(&config.db_path).map_or_else(|| open_read_only_shm(&config.db_path), Ok)
        }
            .map_err(|e| Error::from_reason(format!("KernelResolver open {}: {e}", config.db_path)))?;
        let root_abs = pos_normalize(&config.project_root);
        let workspaces = config.workspaces.map(|w| WorkspaceK {
            source_entries: w.source_entries.into_iter().map(|kv| (kv.key, kv.value)).collect(),
            by_name: w.by_name.into_iter().map(|kv| (kv.key, kv.value)).collect(),
            entry_by_name: w
                .entry_by_name
                .map(|v| v.into_iter().map(|kv| (kv.key, kv.value)).collect()),
            local_link_names: w
                .local_link_names
                .map(|v| v.into_iter().collect())
                .unwrap_or_default(),
            entries_by_dir: w
                .entries_by_dir
                .map(|v| {
                    v.into_iter()
                        .map(|e| {
                            (
                                e.dir,
                                WorkspaceEntriesK {
                                    exports: e
                                        .exports
                                        .into_iter()
                                        .map(|kv| (kv.key, kv.values))
                                        .collect(),
                                    browser: e
                                        .browser
                                        .unwrap_or_default()
                                        .into_iter()
                                        .map(|kv| (kv.key, kv.values))
                                        .collect(),
                                    main: e.main,
                                },
                            )
                        })
                        .collect()
                })
                .unwrap_or_default(),
            scoped_by_name: w
                .scoped_by_name
                .map(|v| {
                    v.into_iter()
                        .map(|s| {
                            (
                                s.dir,
                                s.names.into_iter().map(|kv| (kv.key, kv.value)).collect(),
                            )
                        })
                        .collect()
                })
                .unwrap_or_default(),
            nested_roots: w.nested_roots.unwrap_or_default(),
        });
        // context.getCppIncludeDirs?.() ?? [] — the TS side resolves
        // compile_commands.json + convention heuristics and passes the list;
        // empty means no -I search, not a fallback.
        let cpp_include_dirs = config.cpp_include_dirs.unwrap_or_default();
        Ok(KernelResolver {
            conn: Some(conn),
            live: !snapshot,
            table: std::cell::OnceCell::new(),
            mock_names: std::cell::OnceCell::new(),
            mockless: std::cell::Cell::new(false),
            class_expr_index: std::cell::OnceCell::new(),
            derived_lists: RefCell::default(),
            file_indexes: RefCell::default(),
            class_expr_free: std::cell::Cell::new(false),
            class_expr_only: std::cell::OnceCell::new(),
            lookups: config.query_lookups.unwrap_or(false).then(Default::default),
            db_path: config.db_path,
            generation: config.generation,
            project_root: config.project_root,
            root_abs,
            aliases: config.aliases,
            scoped_aliases: config.scoped_aliases.unwrap_or_default(),
            workspaces,
            go_modules: config.go_modules.unwrap_or_default(),
            php_web_root: config.php_web_root,
            php_web_roots: config.php_web_roots.unwrap_or_default().into_iter().map(|w| (w.folder, w.root)).collect(),
            cpp_include_dirs,
            node_builtins: config.node_builtin_specifiers.into_iter().collect(),
            frameworks_active: config.frameworks_active,
            supertypes_complete: config.supertypes_complete.unwrap_or(false),
            framework_names: config.framework_names,
            ambiguous_ceiling: config.ambiguous_name_ceiling.unwrap_or(500) as i64,
            bindings_cache: Lru::new(128),
            import_map_cache: HashMap::new(),
            reexport_cache: HashMap::new(),
            lua_declaration_memo: HashMap::new(),
            lua_assignment_memo: HashMap::new(),
            lua_member_memo: HashMap::new(),
            export_index: HashMap::new(),
            import_path_memo: HashMap::new(),
            exported_symbol_memo: HashMap::new(),
            namespace_export_memo: HashMap::new(),
            sealed_memo: HashMap::new(),
            esm_exports_memo: HashMap::new(),
            js_host_receiver_only: HashMap::new(),
            c_static_memo: HashMap::new(),
            cpp_macro_arguments_memo: HashMap::new(),
            cpp_alias_text_memo: HashMap::new(),
            cpp_scope_names: None,
            rust_trait_memo: HashMap::new(),
            rust_typed_refs: HashSet::new(),
            rust_trait_of_memo: HashMap::new(),
            go_dot_imports_memo: HashMap::new(),
            go_mc_terminal: false,
            go_mc_untyped_local: false,
            go_alias_target_memo: HashMap::new(),
            go_unread_methods_memo: HashMap::new(),
            go_build_constraint_memo: HashMap::new(),
            go_build_twins_memo: HashMap::new(),
            java_supers_memo: HashMap::new(),
            php_supers_memo: HashMap::new(),
            php_anonymous_memo: HashMap::new(),
            vb: vbnet::VbMemo::default(),
            pascal: pascal_scope::PasMemo::default(),
            pascal_routines: HashMap::new(),
            pascal_names: HashMap::new(),
            js_objects: Default::default(),
            scope_starts: Lru::new(32),
            dart_libraries: Default::default(),
            dart_locals: Default::default(),
            dart_supers_memo: HashMap::new(),
            dart_lineage_memo: HashMap::new(),
            dart_getter_memo: HashMap::new(),
            dart_fields_memo: HashMap::new(),
            dart_extension_owner_memo: HashMap::new(),
            dart_hierarchy_memo: HashMap::new(),
            declared_member_memo: HashMap::new(),
            declared_member_lines: HashMap::new(),
            declared_member_walks: HashMap::new(),
            member_shadow_memo: HashMap::new(),
            ts_field_reading: HashSet::new(),
            ts_imported_type_memo: HashMap::new(),
            ts_ambient_memo: HashMap::new(),
            ts_scope_memo: HashMap::new(),
            ts_dts_files: None,
            ts_ambient_index: None,
            ts_named_type_memo: HashMap::new(),
            ts_create_instance_declared: None,
            python_bound_memo: HashMap::new(),
            python_file_binds_memo: HashMap::new(),
            kotlin_frames_memo: HashMap::new(),
            kotlin_head_frames_memo: HashMap::new(),
            kotlin_companion_receiver_memo: None,
            kotlin_receiver_types_memo: None,
            kotlin_scope_memo: HashMap::new(),
            kotlin_supers_memo: HashMap::new(),
            ruby_ivar_memo: HashMap::new(),
            kotlin_alias_depth: 0,
            python_via_local: false,
            python_target_depth: 0,
            python_receiver_defs: HashMap::new(),
            py_descendants_memo: HashMap::new(),
            py_bases_memo: HashMap::new(),
            cpp_visible_memo: None,
            py_field_facts_memo: HashMap::new(),
            py_globals: Default::default(),
            ruby_ancestry_memo: HashMap::new(),
            ruby_mixins_memo: HashMap::new(),
            cfml_chain_memo: HashMap::new(),
            csharp_supers_memo: HashMap::new(),
            csharp_static_usings_memo: HashMap::new(),
            csharp_global_statics: None,
            csharp_project_memo: HashMap::new(),
            csharp_arity_memo: HashMap::new(),
            php_type_methods_memo: HashMap::new(),
            objc_supers_memo: HashMap::new(),
            objc_hierarchy_memo: HashMap::new(),
            manifest_own_memo: HashMap::new(),
            manifest_external_memo: HashMap::new(),
            pkg_manifest_memo: HashMap::new(),
            pkg_folder_memo: HashMap::new(),
            ts_aliased_memo: HashMap::new(),
            ts_flow_files: Lru::new(32),
            ts_flow_reads: HashMap::new(),
            ts_overloaded_memo: HashMap::new(),
            ts_type_from: Vec::new(),
            js_assigned_members: HashMap::new(),
            lexical_scope_memo: HashMap::new(),
            js_decl_scope_memo: HashMap::new(),
            bare_name_memo: None,
            bare_receiver_memo: HashMap::new(),
            gen_path_memo: HashMap::new(),
            generated_counts: HashMap::new(),
            local_decl_scope_memo: HashMap::new(),
            go_local_decl_memo: HashMap::new(),
            go_blocks: HashMap::new(),
            go_asserted_type_memo: HashMap::new(),
            language_type_scope_memo: HashMap::new(),
            scala_package_object_membership_memo: HashMap::new(),
            cpp_default_declaration_memo: HashMap::new(),
            cpp_declaration_memo: HashMap::new(),
            scala_block_scope_memo: HashMap::new(),
            language_type_ancestors_memo: HashMap::new(),
            scala_imports_memo: HashMap::new(),
            scala_imported_ancestors_memo: HashMap::new(),
            java_file_ancestors_memo: HashMap::new(),
            java_parameters_memo: HashMap::new(),
            private_owner_memo: HashMap::new(),
            scala_package_object_supers: None,
            language_jvm_packages: None,
            kotlin_lambda_receiver_memo: HashMap::new(),
            upstream_js_bindings: Lru::new(1024),
            csharp_namespace_globals_memo: HashMap::new(),
            upstream_scope_memo: HashMap::new(),
            upstream_rust_uses: HashMap::new(),
            rust_crate_graph_memo: None,
            upstream_rust_deps: None,
            swift_extension_memo: HashMap::new(),
            swift_decl_memo: HashMap::new(),
            swift_conformance_memo: HashMap::new(),
            swift_owner_memo: HashMap::new(),
            root_import_memo: HashMap::new(),
            selector_names_memo: HashMap::new(),
            awaited_files: HashMap::new(),
            cobol_copybooks: None,
            razor_usings_memo: HashMap::new(),
            rust_crate_root_memo: HashMap::new(),
            rust_path_decls: None,
            rust_ambiguous_module: false,
            cpp_argument_choices_in_flight: HashSet::new(),
            rust_scope_memo: HashMap::new(),
            rust_macro_scope_memo: HashMap::new(),
            factory_init_memo: HashMap::new(),
            cpp_macros: cpp::MacroCache::default(),
            cpp_namespaces: cpp_namespace::NamespaceCache::default(),
            cpp_units: cpp_translation_unit::UnitMemo::default(),
            c_variants: c_feature_variants::VariantCache::default(),
            cpp_specializations: HashMap::new(),
            inherited_class_methods: HashMap::new(),
            python_hierarchies: HashMap::new(),
            python_rebinds: HashMap::new(),
            python_local: None,
            python_expression: None,
            python_attributes: HashMap::new(),
            file_cache: FileCache::new(1024),
            ref_line: None,
            tree_cache: TreeCache::new(32),
            shared_trees: None,
            rust_use_texts: Lru::new(1024),
        })
    }

    /// Deterministic teardown: releases the conn, the node table and the
    /// cached sources, trees and bindings at a known point instead of
    /// whenever V8 GCs the JS wrapper. A live-db conn is parked, not closed
    /// (live_conn): closing it would drop this process's POSIX locks on the
    /// db, node:sqlite's included. A snapshot conn closes.
    #[cfg_attr(feature = "addon", napi)]
    pub fn close(&mut self) {
        self.debug_stats("close");
        prof_dump("close");
        self.release_conn();
        self.table.take();
        self.derived_lists.take();
        self.file_indexes.take();
        self.file_cache.clear();
        self.tree_cache.clear();
        self.shared_trees = None;
        self.rust_use_texts.clear();
        self.ref_line = None;
        self.bindings_cache.clear();
        self.js_objects.clear();
        self.python_local = None;
        self.python_expression = None;
        self.python_attributes.clear();
        self.python_receiver_defs.clear();
        self.vb = Default::default();
    }

    /// Give the conn up: a live-db conn is parked for reuse, never closed —
    /// closing drops this process's POSIX locks, node:sqlite's included
    /// (see live_conn).
    fn release_conn(&mut self) {
        if let Some(conn) = self.conn.take() {
            if self.live {
                live_conn::park(&self.db_path, conn);
            }
        }
    }

    /// `CODEGRAPH_KERNEL_STATS=1`: the per-instance cache sizes, to stderr —
    /// what a resolver holds by the end of a run.
    fn debug_stats(&self, at: &str) {
        if !std::env::var_os("CODEGRAPH_KERNEL_STATS").is_some_and(|v| v == "1") {
            return;
        }
        let file_lines: usize = self.file_cache.map.values().map(|v| v.as_ref().map_or(0, |l| l.len())).sum();
        let file_bytes: usize = self
            .file_cache
            .map
            .values()
            .map(|v| v.as_ref().map_or(0, |l| l.iter().map(|s| s.capacity() + 24).sum::<usize>()))
            .sum();
        eprintln!(
            "[kernel-stats] {at}: regex(shared)={} files={} (lines={file_lines} bytes={file_bytes}) bindings={} imports={} reexports={} export_index={} memos: symbol={} import_path={} sealed={} c_static={} rust_trait={} root_import={} crate_root={} factory_init={}",
            shared_regex_count(),
            self.file_cache.map.len(),
            self.bindings_cache.map.len(),
            self.import_map_cache.len(),
            self.reexport_cache.len(),
            self.export_index.len(),
            self.exported_symbol_memo.len(),
            self.import_path_memo.len(),
            self.sealed_memo.len(),
            self.c_static_memo.len(),
            self.rust_trait_memo.len(),
            self.root_import_memo.len(),
            self.rust_crate_root_memo.len(),
            self.factory_init_memo.len(),
        );
    }

    /// The `read` stage — same keyset cursor and prerequisite split as
    /// queries.getUnresolvedReferencesBatchAfter, plus the denormalized
    /// file/language fallback via the origin node that resolveOne applies.
    #[cfg_attr(feature = "addon", napi)]
    pub fn read_pending_batch(
        &mut self,
        after_row_id: i64,
        limit: i64,
        prerequisites: bool,
    ) -> Result<Vec<ResolveRefIn>> {
        const PREREQ_KINDS: &str = "('imports','extends','implements')";
        let sql = format!(
            "SELECT r.id, r.from_node_id, r.reference_name, r.reference_kind, r.line, r.col, \
             r.candidates, r.file_path, r.language, r.failure_reason, f.generated \
             FROM unresolved_refs r LEFT JOIN files f ON f.path = r.file_path \
             WHERE r.status = 'pending' AND r.id > ?1 \
             AND r.reference_kind {} {} ORDER BY r.id LIMIT ?2",
            if prerequisites { "IN" } else { "NOT IN" },
            PREREQ_KINDS
        );
        let mut stmt = self
            .conn()?
            .prepare(&sql)
            .map_err(|e| Error::from_reason(e.to_string()))?;
        let rows = stmt
            .query_map([after_row_id, limit], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, i64>(4)?,
                    row.get::<_, i64>(5)?,
                    row.get::<_, Option<String>>(6)?,
                    row.get::<_, Option<String>>(7)?.unwrap_or_default(),
                    row.get::<_, Option<String>>(8)?.unwrap_or_default(),
                    row.get::<_, Option<String>>(9)?,
                    row.get::<_, Option<i64>>(10)?.map(|g| g != 0),
                ))
            })
            .map_err(|e| Error::from_reason(e.to_string()))?;
        let mut collected = Vec::new();
        for r in rows {
            collected.push(r.map_err(|e| Error::from_reason(e.to_string()))?);
        }
        drop(stmt);
        let mut out = Vec::new();
        for (row_id, from_node_id, reference_name, reference_kind, line, column, candidates, mut file_path, mut language, failure_reason, mut generated) in collected
        {
            // Denormalized fallback — mirrors UnresolvedRef construction in
            // resolveBatchYielding: `raw.filePath || nodePath`,
            // `raw.language || nodeLang` — falsy (empty) only; a stored
            // 'unknown' passes through unchanged.
            let stored_path_empty = file_path.is_empty();
            if stored_path_empty || language.is_empty() {
                if let Some(node) = self.node_by_id(&from_node_id)? {
                    if file_path.is_empty() {
                        file_path = node.file_path.clone();
                    }
                    if language.is_empty() {
                        language = node.language.clone();
                    }
                }
            }
            // The files.generated join could not match an empty stored
            // path: look the flag up under the path the fallback supplied,
            // as generatedPredicateFor does on the TS side.
            if stored_path_empty && generated != Some(true) {
                generated = self.file_generated(&file_path)?;
            }
            // Union with the path convention — same rule as
            // generatedPredicateFor on the TS side: the DB flag OR a
            // generated-looking filename.
            let generated = generated == Some(true) || crate::textutil::is_generated_file(&file_path);
            out.push(ResolveRefIn {
                row_id: Some(row_id),
                from_node_id,
                reference_name,
                reference_kind,
                line,
                column,
                candidates,
                file_path,
                language,
                failure_reason,
                generated: Some(generated),
            });
        }
        Ok(out)
    }

    /// is_generated_file, memoized per path — the >256-pool generated-share
    /// scans run the ~25-regex check once per candidate; pools share few
    /// unique file paths.
    pub(super) fn is_gen_path(&mut self, path: &str) -> bool {
        if let Some(&b) = self.gen_path_memo.get(path) {
            return b;
        }
        let b = crate::textutil::is_generated_file(path);
        self.gen_path_memo.insert(path.to_string(), b);
        b
    }

    /// How many of `nodes` are in generated files, kept when they are many.
    /// A file's nodes follow each other.
    fn generated_count(&mut self, nodes: &NodeList) -> usize {
        let key = Arc::as_ptr(nodes) as usize;
        if let Some((_, count)) = self.generated_counts.get(&key) {
            return *count;
        }
        let count = nodes.chunk_by(|a, b| a.file_path == b.file_path)
            .filter(|run| self.is_gen_path(&run[0].file_path))
            .map(<[_]>::len)
            .sum();
        // (The list is held, so its address stays its own.)
        if self.generated_counts.len() >= 1024 {
            self.generated_counts.clear();
        }
        self.generated_counts.insert(key, (nodes.clone(), count));
        count
    }

    /// `SELECT generated FROM files WHERE path = ?` — the join's fallback
    /// when a ref's stored file_path was empty (see read_pending_batch).
    fn file_generated(&mut self, path: &str) -> Result<Option<bool>> {
        if path.is_empty() {
            return Ok(None);
        }
        let hit = self
            .conn()?
            .query_row("SELECT generated FROM files WHERE path = ?1", [path], |row| row.get::<_, i64>(0))
            .optional()
            .map_err(|e| Error::from_reason(e.to_string()))?;
        Ok(hit.map(|g| g != 0))
    }

    /// The `settle` stage — one verdict per ref in input order.
    #[cfg_attr(feature = "addon", napi)]
    pub fn resolve_chunk(&mut self, refs: Vec<ResolveRefIn>) -> Result<Vec<ResolveOutcome>> {
        // Memos carry only intra-batch value; bounding them per entry point
        // also drops the Rc<SourceFile>s bare_receiver_memo pins.
        self.bare_receiver_memo.clear();
        self.gen_path_memo.clear();
        self.generated_counts.clear();
        let mut out = Vec::with_capacity(refs.len());
        for r in refs {
            let t0 = PROF_ON.then(std::time::Instant::now);
            self.ts_type_from.clear();
            let mut o = match per_ref(&r, ResolveOutcome::unresolved(), || self.resolve_ref(&r)) {
                Ok(o) => o,
                Err(Halt::Napi(e)) => return Err(e),
            };
            if !self.ts_type_from.is_empty() && o.type_from.is_none() {
                o.type_from = Some(std::mem::take(&mut self.ts_type_from));
            }
            if o.status == "unresolved" {
                o.type_head = match per_ref(&r, None, || self.local_type_head(&r)) {
                    Ok(head) => head,
                    Err(Halt::Napi(e)) => return Err(e),
                };
            }
            if let Some(t0) = t0 {
                let key = match o.status.as_str() {
                    "resolved" => format!("hit:{}|{}|{}", o.resolved_by.as_deref().unwrap_or(""), r.reference_kind, r.language),
                    st => format!("{st}|{}|{}", r.reference_kind, r.language),
                };
                prof_add(key, t0.elapsed().as_nanos() as u64);
            }
            out.push(o);
        }
        Ok(out)
    }

    /// Scope checks shared with the framework name heuristics.
    #[cfg_attr(feature = "addon", napi)]
    pub fn is_name_candidate_visible(&mut self, node_id: String, r: ResolveRefIn) -> Result<bool> {
        match per_ref(&r, false, || {
            let Some(node) = self.node_by_id(&node_id)? else { return Ok(false) };
            if !self.is_lexically_reachable(&node, &r)? || !self.language_type_visible(&node, &r)? {
                return Ok(false);
            }
            if node.file_path != r.file_path && !self.is_visible_across_files(&node, &r)? {
                return Ok(false);
            }
            let candidate = KCand { node: node.clone(), confidence: 1.0, resolved_by: "framework" };
            if !self.name_post_guard(&candidate, &r)? { return Ok(false); }
            Ok(r.language != "rust" || self.is_rust_name_in_scope(&node, &r))
        }) {
            Ok(visible) => Ok(visible),
            Err(Halt::Napi(error)) => Err(error),
        }
    }

    /// resolveViaImport for one ref: what a framework resolver reaches through
    /// `context.resolveImport` (expo-modules' imported-receiver lookup).
    #[cfg_attr(feature = "addon", napi)]
    pub fn resolve_via_import_ref(&mut self, r: ResolveRefIn) -> Result<ResolveOutcome> {
        match per_ref(&r, None, || self.resolve_via_import_member(&r)) {
            Ok(Some(c)) => Ok(ResolveOutcome::resolved(&c.node, c.confidence, c.resolved_by, true, None)),
            Ok(None) => Ok(ResolveOutcome::unresolved()),
            Err(Halt::Napi(e)) => Err(e),
        }
    }

    /// resolveObjectLiteralMember + resolveObjectLiteralBinding for one known
    /// node and member name: what the const-alias synthesizer reads through an
    /// object a value holds (upstream 9d3abb84). A class's static member is
    /// resolved in TS from the node table; this answers object literals only.
    #[cfg_attr(feature = "addon", napi)]
    pub fn resolve_node_member(&mut self, node_id: String, member: String, r: ResolveRefIn) -> Result<ResolveOutcome> {
        match per_ref(&r, None, || {
            let Some(container) = self.node_by_id(&node_id)? else { return Ok(None) };
            let mut member_ref = r.clone();
            member_ref.reference_name = member.clone();
            member_ref.reference_kind = "calls".to_string();
            if let Some(hit) =
                self.resolve_object_literal_member(&container, &member, &member_ref, 0.9, "import")?
            {
                return Ok(Some(hit));
            }
            self.resolve_object_literal_binding(&container, &member, &member_ref)
        }) {
            Ok(Some(c)) => Ok(ResolveOutcome::resolved(&c.node, c.confidence, c.resolved_by, true, None)),
            Ok(None) => Ok(ResolveOutcome::unresolved()),
            Err(Halt::Napi(e)) => Err(e),
        }
    }

    /// resolveDeferredThisMemberRefs' per-ref match (matchDeferredThisMember),
    /// run after the main pass wrote every implements/extends edge.
    #[cfg_attr(feature = "addon", napi)]
    pub fn resolve_deferred_this_members(&mut self, refs: Vec<ResolveRefIn>) -> Result<Vec<ResolveOutcome>> {
        self.bare_receiver_memo.clear();
        self.gen_path_memo.clear();
        self.generated_counts.clear();
        let mut out = Vec::with_capacity(refs.len());
        for r in refs {
            if !is_migrated_language(&r.language) {
                out.push(ResolveOutcome::unresolved());
                continue;
            }
            out.push(match per_ref(&r, None, || self.match_deferred_this_member(&r)) {
                Ok(Some(c)) => ResolveOutcome::resolved(&c.node, c.confidence, c.resolved_by, true, None),
                Ok(None) => ResolveOutcome::unresolved(),
                Err(Halt::Napi(e)) => return Err(e),
            });
        }
        Ok(out)
    }

    /// resolveChainedCallsViaConformance's per-ref match, run after the main
    /// pass wrote every implements/extends edge: PHP `this->prop.method`
    /// through the method-call arm, Rust chains through bound factory returns,
    /// every other chain through the dotted arm, then the language gate.
    #[cfg_attr(feature = "addon", napi)]
    pub fn resolve_deferred_chains(&mut self, refs: Vec<ResolveRefIn>) -> Result<Vec<ResolveOutcome>> {
        self.bare_receiver_memo.clear();
        self.gen_path_memo.clear();
        self.generated_counts.clear();
        let mut out = Vec::with_capacity(refs.len());
        for r in refs {
            if !is_migrated_language(&r.language) {
                out.push(ResolveOutcome::unresolved());
                continue;
            }
            let hit = per_ref(&r, None, || {
                let c = if r.language == "php" && php_prop_shape_re().is_match(&r.reference_name) {
                    self.match_method_call_free(&r)?
                } else if r.language == "rust" {
                    self.match_call_chain(&r)?
                } else {
                    self.match_dotted_call_chain(&r)?
                };
                Ok(self.gate_language(c, &r))
            });
            out.push(match hit {
                Ok(c) => match c {
                    Some(c) => {
                        let outcome = ResolveOutcome::resolved(&c.node, c.confidence, c.resolved_by, true, None);
                        if r.language == "go" { self.prefer_go_build_twin(outcome, &r)? } else { outcome }
                    }
                    None => ResolveOutcome::unresolved(),
                },
                Err(Halt::Napi(e)) => return Err(e),
            });
        }
        Ok(out)
    }
}


/// One ref's resolution with its panics caught. A panic here is a resolver
/// bug, not a ref it declines, but unwinding across the N-API boundary aborts
/// the whole indexer; caught, the ref settles `fallback` (unresolved) and the
/// rest of the batch continues, as `walk_file` (lib.rs) does for extraction.
fn per_ref<T>(r: &ResolveRefIn, fallback: T, f: impl FnOnce() -> Res<T>) -> Res<T> {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)).unwrap_or_else(|panic| {
        let msg = panic
            .downcast_ref::<&str>()
            .map(|s| s.to_string())
            .or_else(|| panic.downcast_ref::<String>().cloned())
            .unwrap_or_default();
        eprintln!(
            "[CodeGraph] kernel resolver panicked on {} ({}:{}); left unresolved: {msg}",
            r.reference_name, r.file_path, r.line
        );
        Ok(fallback)
    })
}

impl KernelResolver {
    /// A name-parameterized regex with no Affix split form (a pattern that
    /// must match the name case-insensitively, say). The resolver workers
    /// share one cache of compiled regexes, so a cached pattern is compiled
    /// once for all of them, and each thread searches through its own clone
    /// (see thread_regex for why), kept in a small cache of its own. Both keep
    /// the recently used patterns only (see Generations): a compiled pattern
    /// here holds 5-800 KB before any search (the most with a capture group
    /// or a Unicode `\b`, which add a one-pass DFA), and a worker meets some
    /// 10,000 distinct patterns on a large Python and C repository but reuses
    /// a few hundred at a time.
    fn cached_regex(pattern: &str) -> Res<Rc<Regex>> {
        Ok(cached_pattern(pattern).map_err(|e| Error::from_reason(e.to_string()))?)
    }
}

/// cached_regex's caches, apart from the N-API error type.
fn cached_pattern(pattern: &str) -> std::result::Result<Rc<Regex>, regex::Error> {
    static SHARED: LazyLock<Mutex<Generations<Regex>>> =
        LazyLock::new(|| Mutex::new(Generations::new(REGEX_GENERATION)));
    thread_local! {
        static LOCAL: RefCell<Generations<Rc<Regex>>> = RefCell::new(Generations::new(REGEX_THREAD_GENERATION));
    }
    let shared = || SHARED.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    LOCAL.with(|cell| {
        let mut local = cell.borrow_mut();
        if let Some(re) = local.get(pattern) {
            return Ok(re);
        }
        let hit = shared().get(pattern);
        let re = match hit {
            Some(re) => re,
            None => {
                // Compiled outside the lock: workers missing the same pattern
                // at once each compile it, and the last insert stays.
                let re = Regex::new(pattern)?;
                #[cfg(test)]
                tests::count_regex_compile(pattern);
                shared().insert(pattern.to_string(), re.clone());
                re
            }
        };
        let re = Rc::new(re);
        local.insert(pattern.to_string(), re.clone());
        Ok(re)
    })
}

/// Entries per generation of the cache of compiled cached_regex patterns
/// that every resolver thread shares.
const REGEX_GENERATION: usize = 512;
/// Entries per generation of each thread's cache of its own clones.
const REGEX_THREAD_GENERATION: usize = 16;

/// A two-generation cache: an approximate LRU of between `cap` and `2 * cap`
/// entries with O(1) operations. A hit in the older generation moves the entry
/// to the newer one; a full newer generation replaces the older one, dropping
/// every entry that was not used since the previous replacement.
struct Generations<V> {
    young: HashMap<String, V>,
    old: HashMap<String, V>,
    cap: usize,
}

impl<V: Clone> Generations<V> {
    fn new(cap: usize) -> Self {
        Generations { young: HashMap::new(), old: HashMap::new(), cap }
    }
    fn get(&mut self, k: &str) -> Option<V> {
        if let Some(v) = self.young.get(k) {
            return Some(v.clone());
        }
        let (k, v) = self.old.remove_entry(k)?;
        self.insert(k, v.clone());
        Some(v)
    }
    fn insert(&mut self, k: String, v: V) {
        if self.young.len() >= self.cap {
            self.old = std::mem::take(&mut self.young);
        }
        self.young.insert(k, v);
    }
}

impl From<&KCand> for KernelCandidateOut {
    fn from(c: &KCand) -> Self {
        KernelCandidateOut {
            target_node_id: c.node.id.clone(),
            confidence: c.confidence,
            resolved_by: c.resolved_by.to_string(),
        }
    }
}

impl Drop for KernelResolver {
    fn drop(&mut self) {
        self.debug_stats("drop");
        prof_dump("drop");
        self.release_conn();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Pseudo-random numbers below `n`, the same each run.
    fn below(seed: &mut u64, n: u64) -> u64 {
        *seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
        (*seed >> 33) % n
    }

    #[test]
    fn spans_around_a_line_are_those_a_scan_finds() {
        let mut seed = 7;
        for count in [0usize, 1, 2, 3, 63, 64, 65, 300] {
            let mut spans: Vec<(i64, i64)> = (0..count).map(|_| {
                let start = below(&mut seed, 200) as i64;
                (start, start + below(&mut seed, 40) as i64)
            }).collect();
            spans.sort_by_key(|span| span.0);
            let index = Spans::new(spans.iter().copied());
            for line in -1..250 {
                let scan: Vec<usize> = (0..count).filter(|&k| spans[k].0 <= line && line <= spans[k].1).collect();
                assert_eq!(index.around(line), scan, "{count} spans, line {line}");
            }
        }
    }

    #[test]
    fn a_column_of_a_long_line_is_where_counting_its_characters_puts_it() {
        let line: String = ["abc", "é", "€uro ", "😀", "z"].iter().cycle().take(6000).copied().collect();
        let source = SourceFile::new(format!("short é\n{line}\nend"));
        let held = source.line(1).unwrap();
        for units in (0..held.encode_utf16().count() + 3).step_by(7) {
            // Another copy of the text is no line of the file, so it is counted.
            assert_eq!(names::js_unit_to_byte(held, units), names::js_unit_to_byte(&line, units), "{units}");
        }
    }

    #[test]
    fn a_name_keeps_the_lines_first_found_for_it() {
        // `ab` stands on every third line, `xab` on the others.
        let text: Vec<String> = (0..INDEXED_LINES * 2).map(|i| if i % 3 == 0 { format!("ab n{i}") } else { format!("xab n{i}") }).collect();
        let source = SourceFile::new(text.join("\n"));
        assert_eq!(source.lines_naming("ab").len(), text.len());
        for i in 0..40 { source.lines_naming(&format!("n{i}")); }
        assert_eq!(source.lines_naming("ab").len(), text.len());
        assert_eq!(*source.lines_naming("n50"), [50]);
        assert!(source.word_lines.get().is_some());
    }

    #[test]
    fn a_block_reaches_the_lines_no_dedent_stands_before() {
        let mut seed = 3;
        let text: Vec<String> = (0..120).map(|_| match below(&mut seed, 5) {
            0 => " ".repeat(below(&mut seed, 6) as usize),
            _ => format!("{}x", " ".repeat(below(&mut seed, 6) as usize)),
        }).collect();
        let source = SourceFile::new(text.join("\n"));
        let indent = |l: &str| l.len() - l.trim_start().len();
        for decl in (0..text.len()).filter(|&i| !text[i].trim().is_empty()) {
            for call in decl..text.len() {
                let open = text[decl + 1..=call].iter().all(|l| l.trim().is_empty() || indent(l) >= indent(&text[decl]));
                assert_eq!(source.block_reaches(decl, call), open, "{decl} to {call}");
            }
        }
    }

    #[test]
    fn opened_names_are_those_the_pattern_finds() {
        let pattern = Regex::new(r"(?:^|[^\w$])(go)\s*(?:[(<{\[]|!|::<)").unwrap();
        for line in ["go()", "go go()", "$go() go ()", "a.go(go(1))", "ago() go", "go!(x) go::<T>()", "ego::x go::y", "é_go() égo() ·go{", "go(go(go(", ""] {
            let found: Vec<usize> = pattern.captures_iter(line).map(|m| m.get(1).unwrap().start()).collect();
            assert_eq!(opened_names(line, "go", "$", &["(", "<", "{", "[", "!", "::<"]).collect::<Vec<_>>(), found, "{line:?}");
        }
    }

    #[test]
    fn lines_containing_answers_the_same_from_the_word_index() {
        let mut text = vec!["const data = {}".to_string(); INDEXED_LINES];
        text[7] = (0..3000).map(|i| format!("item{i}: 1,")).collect();
        text[9] = "$item.run()".into();
        text[11] = "a.$items = b$item".into();
        let source = SourceFile::new(text.join("\n"));
        for i in 0..32 { source.lines_containing(&format!("n{i}")); }
        assert_eq!(*source.lines_containing("$item"), [9, 11]);
        assert!(source.word_lines.get().is_some());
    }

    #[test]
    fn cpp_receiver_lines_exclude_raw_string_declarations() {
        for prefix in ["R", "u8R", "uR", "UR", "LR"] {
            for delimiter in ["", "payload"] {
                let text = format!("Slice *ptr;\nauto text = {prefix}\"{delimiter}(\nWidget *ptr;\n){delimiter}\";\nptr->size();");
                let source = SourceFile::new(text);
                let code = source.cpp_code_lines();
                assert_eq!(code.len(), 5);
                assert_eq!(code[0], "Slice *ptr;");
                assert!(!code[2].contains("Widget"), "raw literal leaked into declarations: {prefix}/{delimiter}");
                assert_eq!(code[4], "ptr->size();");
            }
        }
    }

    #[test]
    fn utf16_len_counts_units_from_bytes() {
        for s in ["", "abc", "é", "€", "😀", "a😀é€x"] {
            assert_eq!(utf16_len(s), s.encode_utf16().count(), "{s:?}");
        }
        let wide = "€".repeat(4); // 12 bytes, 4 units
        assert!(!utf16_len_exceeds(&wide, 4) && utf16_len_exceeds(&wide, 3));
    }

    /// The cache stays within two generations however many distinct keys
    /// pass through it, and a key used once per generation is never dropped.
    #[test]
    fn generations_bound_size_and_keep_reused_keys() {
        let mut cache = Generations::new(4);
        cache.insert("hot".into(), 0);
        for i in 0..100 {
            cache.insert(format!("k{i}"), i);
            if i % 3 == 0 {
                assert_eq!(cache.get("hot"), Some(0), "after k{i}");
            }
            assert!(cache.young.len() + cache.old.len() <= 8);
        }
        assert_eq!(cache.get("k0"), None);
    }

    static REGEX_COMPILES: LazyLock<Mutex<HashMap<String, usize>>> = LazyLock::new(Default::default);

    pub(super) fn count_regex_compile(pattern: &str) {
        *REGEX_COMPILES.lock().unwrap().entry(pattern.to_string()).or_default() += 1;
    }

    /// A pattern one resolver thread compiled is reused by the others instead
    /// of being compiled again. The threads run one after another; concurrent
    /// misses may each compile.
    #[test]
    fn cached_regex_compiles_once_across_threads() {
        let pattern = r"(?:^|[^\w])(cached_regex_across_threads)\s*\(";
        for _ in 0..3 {
            let start = std::thread::spawn(move || {
                let re = cached_pattern(pattern).unwrap();
                re.captures("x.cached_regex_across_threads (1)").map(|m| m.get(1).unwrap().start())
            })
            .join()
            .unwrap();
            assert_eq!(start, Some(2));
        }
        assert_eq!(REGEX_COMPILES.lock().unwrap().get(pattern), Some(&1));
    }

    #[test]
    fn path_or_tail_needs_a_segment_boundary() {
        assert!(is_path_or_tail("pkg/mod.py", "pkg/mod.py"));
        assert!(is_path_or_tail("src/pkg/mod.py", "pkg/mod.py"));
        assert!(!is_path_or_tail("src/xpkg/mod.py", "pkg/mod.py"));
        assert!(!is_path_or_tail("mod.py", "pkg/mod.py"));
    }

    /// Rows inserted out of every query's order, with ties on each ORDER BY
    /// key, so the table's stable sorts are checked against SQLite's own
    /// answers (the `verify` pass) and against the documented sequences.
    #[test]
    fn node_table_orders_match_sqlite() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE nodes (id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, \
             qualified_name TEXT NOT NULL, file_path TEXT NOT NULL, language TEXT NOT NULL, \
             start_line INTEGER NOT NULL, end_line INTEGER NOT NULL, start_column INTEGER NOT NULL, \
             end_column INTEGER NOT NULL, signature TEXT, visibility TEXT, \
             is_exported INTEGER NOT NULL DEFAULT 0, return_type TEXT, type_parameters TEXT, decorators TEXT, \
             is_async INTEGER NOT NULL DEFAULT 0, is_static INTEGER NOT NULL DEFAULT 0, is_abstract INTEGER NOT NULL DEFAULT 0); \
             CREATE INDEX idx_nodes_name ON nodes(name); \
             CREATE INDEX idx_nodes_qualified_name ON nodes(qualified_name); \
             CREATE INDEX idx_nodes_file_path ON nodes(file_path); \
             CREATE INDEX idx_nodes_file_line ON nodes(file_path, start_line); \
             CREATE INDEX idx_nodes_lower_name ON nodes(lower(name)); \
             CREATE TABLE files (path TEXT PRIMARY KEY); \
             INSERT INTO files(path) VALUES ('b.ts'), ('a.ts');",
        )
        .unwrap();
        // (id, name, qualified_name, file_path, start_line): the files arrive in
        // reverse order, n2/n4 tie on every key, n3 differs from them in case only.
        let rows = [
            ("n1", "run", "B::run", "b.ts", 5),
            ("n2", "run", "A::run", "a.ts", 9),
            ("n3", "Run", "run", "a.ts", 9),
            ("n4", "run", "A::run", "a.ts", 9),
            ("n5", "run", "A::run", "a.ts", 2),
        ];
        for (id, name, qn, file, line) in rows {
            conn.execute(
                "INSERT INTO nodes(id, kind, name, qualified_name, file_path, language, start_line, \
                 end_line, start_column, end_column) VALUES (?1, 'function', ?2, ?3, ?4, 'typescript', ?5, ?5, 0, 0)",
                rusqlite::params![id, name, qn, file, line],
            )
            .unwrap();
        }
        let t = NodeTable::load(&conn).unwrap();
        assert_eq!(t.verify(&conn).unwrap(), 0);
        fn ids(l: &NodeList) -> Vec<&str> {
            l.iter().map(|n| n.id.as_str()).collect()
        }
        // getNodesByName: file_path, start_line, then rowid for the n2/n4 tie.
        assert_eq!(ids(&t.by_name["run"]), ["n5", "n2", "n4", "n1"]);
        // getNodesByLowerName: rowid order across both spellings.
        assert_eq!(ids(&t.by_lower()["run"]), ["n1", "n2", "n3", "n4", "n5"]);
        assert_eq!(ids(&t.by_qname["A::run"]), ["n2", "n4", "n5"]);
        // getNodesInFile: start_line, rowid on ties.
        assert_eq!(ids(&t.by_file["a.ts"]), ["n5", "n2", "n3", "n4"]);
        assert_eq!(t.by_id["n3"].qualified_name, "run");
        assert!(t.files.contains("a.ts") && !t.by_name.contains_key("missing"));
    }

    /// The match sequence (group 1, match end) an `Affix` yields for `word`
    /// on `line`, the way infer_match_line walks it.
    fn affix_matches(affix: &'static Affix, line: &str, word: &str) -> Vec<(String, usize)> {
        let mut got = Vec::new();
        let mut from = 0;
        while let Some(m) = affix.find_from(line, word, from) {
            got.push((m.group.map_or(String::new(), |(s, e)| line[s..e].to_string()), m.end));
            from = m.end;
        }
        got
    }

    /// `captures_iter` of the original pattern with `word` formatted in for
    /// `R`, in the same shape.
    fn regex_matches(pattern_with_r: &str, line: &str, word: &str) -> Vec<(String, usize)> {
        let re = Regex::new(&pattern_with_r.replace('R', &regex::escape(word))).unwrap();
        re.captures_iter(line)
            .map(|c| (c.get(1).map_or(String::new(), |g| g.as_str().to_string()), c.get(0).unwrap().end()))
            .collect()
    }

    const RECEIVERS: [&str; 7] = ["user", "x", "my_var", "über", "Foo", "this", "req"];
    const LINES: &[&str] = &[
        "foreach (string user in names)",
        "- (void)run:(const app::Tracker &)user;  app::Tracker user;",
        "let user = try! Foo.Bar<Baz>(path: p); var x = await Loader()",
        "const user = new UserStore();",
        "const user = inject<Foo.Bar>(TOKEN); x = this.svc.createInstance(Baz, 1); req = inject(Loader)",
        "readonly user: Item<K>[] = []; x: Foo[0]",
        "let user: Foo<Bar> | null = x;",
        "user = Foo.new; user: Bar",
        "  user := &Store{}",
        "var user *pkg.Client",
        "func f(user *Client, x int)",
        "func f(user pkg.Client, x int)",
        "Foo user = new Foo(); Bar user;",
        "private ?Foo $user;  $user = new Bar;",
        "struct ops *user, x;",
        "let mut user: &Foo = Bar::new();",
        "user : Foo = Bar()",
        "user <- Foo$new()",
        "x = x = Foo.new",
        "userx user\u{a0}=\u{a0}new Baz",
        "user user = Foo(); Foo user user = Bar",
        "über: Über.new  über = Straße(",
        "a.user: Foo;this.user: Bar",
        "user: Foo<Bar>[]",
        "type Foo = Bar; mod user; pub(crate) mod user ;",
        "const user = $state(new UserStore());",
        "const user = $state.raw(new UserStore());",
        "const user = $derived(new UserStore());",
        "user?: UserStore;",
        "user = Model.objects.create(); user = Model.objects.get();",
        "user = Model.objects.first(); user = Model.objects.last();",
        "user = Model.objects.latest(); user = Model.objects.earliest();",
        "user = Model.objects.get_by_natural_key();",
        "user = _Private(); holder.user = _Private();",
        "user = Foo();\n user = _Private();",
        "user: \"Foo\"; user: 'Bar'",
        "Map<String, List<Foo>>[] user;",
        "Dictionary<String, List<Foo>>[,]? user in users",
        "let user = Foo::new(); let mut user : Foo = Bar::new();",
        "Foo * _Nullable user; NSArray<Foo *> *user;",
        "- (void)read:(nullable Foo *)user;",
        "$this->user = new Repository;",
        "user := Foo.Create;",
        "",
    ];

    /// Every receiver-type pattern, split (`Affix`) against the original
    /// regex with the receiver formatted in: identical match sequences on
    /// lines carrying each language's shapes plus repeats, ties and
    /// non-ASCII whitespace.
    #[test]
    fn affix_receiver_patterns_match_the_formatted_regexes() {
        let originals: &[(&str, &[&str])] = &[
            ("typescript", &[
                r"(?-u:\b)R(?-u:\b)\s*=\s*(?:\$(?:state|derived)(?:\.raw)?\s*\(\s*)?new\s+([A-Za-z_$][A-Za-z0-9_.$]*)",
                r"(?-u:\b)R(?-u:\b)\s*=\s*(?:inject|(?:this\.)?(?:[A-Za-z0-9_$#]+\.)*createInstance)\s*<\s*([A-Z][A-Za-z0-9_.$]*)[^;=(){}]*>\s*\(",
                r"(?-u:\b)R(?-u:\b)\s*=\s*(?:inject|(?:this\.)?(?:[A-Za-z0-9_$#]+\.)*createInstance)\s*\(\s*([A-Z][A-Za-z0-9_.$]*)",
                r"(?-u:\b)R(?-u:\b)\s*\??\s*:\s*([A-Z][A-Za-z0-9_.$]*(?:(?:\s*<[^;=(){}<>]*(?:<[^;=(){}<>]*>[^;=(){}<>]*)*>)?\s*\[[^\]]*\])?)",
            ]),
            ("python", &[
                r"(?m)(?:^|;)\s*R(?-u:\b)\s*=\s*([A-Z]\w*)\.objects\.(?:create|get|first|last|latest|earliest|get_by_natural_key)\s*\(",
                r"(?m)(?:^|;)\s*R(?-u:\b)\s*=\s*(_*[A-Z][A-Za-z0-9_.]*)\s*\(",
                r#"(?-u:\b)R(?-u:\b)\s*:\s*["']([A-Z][A-Za-z0-9_.]*)["']"#,
                r"(?-u:\b)R(?-u:\b)\s*:\s*([A-Z][A-Za-z0-9_.]*)",
            ]),
            ("java", &[
                r"(?-u:\b)R(?-u:\b)\s*=\s*new\s+([A-Za-z_][A-Za-z0-9_.]*)",
                r"(?-u:\b)([A-Z][A-Za-z0-9_.]*)(?:\s*<[^;=(){}<>]*(?:<[^;=(){}<>]*>[^;=(){}<>]*)*>)?(?:\s*\[[\s,]*\])*\s+R(?-u:\b)\s*[=;,:)]",
            ]),
            ("kotlin", &[
                r"(?-u:\b)R(?-u:\b)\s*=\s*(_*[A-Z][A-Za-z0-9_.]*)\s*\(",
                r"(?-u:\b)R(?-u:\b)\s*:\s*([A-Z][A-Za-z0-9_.]*)",
            ]),
            ("rust", &[
                r"(?-u:\b)let\s+(?:mut\s+)?R(?-u:\b)(?:\s*:[^=]+)?\s*=\s*&?(?:mut\s+)?([A-Z][A-Za-z0-9_]*)",
                r"(?-u:\b)R\s*:\s*&?(?:mut\s+)?([A-Z][A-Za-z0-9_]*)",
            ]),
            ("go", &[
                r"(?-u:\b)R\s+\*?([a-z_][A-Za-z0-9_]*\.[A-Z][A-Za-z0-9_]*)(?:\s*[,)]|\s*$)",
                r"(?-u:\b)R(?-u:\b)\s*:=\s*&?([A-Za-z_][A-Za-z0-9_.]*)\s*\{",
                r"(?-u:\b)var\s+R\s+\*?([A-Za-z_][A-Za-z0-9_.]*)",
                r"(?:^|[(,])\s*R\s+\*?([a-z_][A-Za-z0-9_]*)\s*(?:\[[^\]]*\])?\s*(?:[,)]|$)",
                r"(?-u:\b)R\s+\*?([A-Z][A-Za-z0-9_.]*)",
            ]),
            ("php", &[
                r"\$?R(?-u:\b)\s*=\s*new\s+([A-Za-z_\\][A-Za-z0-9_\\]*)",
                r"(?-u:\b)([A-Za-z_\\][A-Za-z0-9_\\]*)\s+&?\$R(?-u:\b)",
            ]),
            ("c", &[
                r"(?-u:\b)(?:(?:struct|union)\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\*?\s*(?-u:\b)R(?-u:\b)\s*(?:[,)=;]|\[)",
            ]),
            ("csharp", &[
                r"(?-u:\b)R(?-u:\b)\s*=\s*new\s+([A-Za-z_][A-Za-z0-9_.]*)",
                r"(?-u:\b)([A-Z][A-Za-z0-9_.]*)(?:\s*<[^;=(){}<>]*(?:<[^;=(){}<>]*>[^;=(){}<>]*)*>)?(?:\s*\[[\s,]*\])*\??\s+R(?-u:\b)\s*(?:[=;,)]|in\b)",
                r"(?-u:\b)((?:bool|byte|sbyte|char|decimal|double|float|int|uint|long|ulong|short|ushort|string))\??\s+R(?-u:\b)\s*(?:[=;,)]|in\b)",
            ]),
            ("swift", &[
                r"(?-u:\b)R(?-u:\b)\s*=\s*(_*[A-Z][A-Za-z0-9_.]*)\s*(?:<[^;=(){}<>]*(?:<[^;=(){}<>]*>[^;=(){}<>]*)*>)?\s*(?:\[[\s,]*\]\s*)*\(",
                // (The call's opening `(` and what follows it are guard 6.)
                r"(?-u:\b)(?:let|var)\s+R(?-u:\b)\s*=\s*(?:try[!?]\s*|(?:try|await)\s+)+([A-Z][A-Za-z0-9_.]*)\s*(?:<[^;=(){}<>]*(?:<[^;=(){}<>]*>[^;=(){}<>]*)*>)?\s*(?:\[[\s,]*\]\s*)*",
                r"(?-u:\b)R(?-u:\b)\s*:\s*([A-Z][A-Za-z0-9_.]*)",
            ]),
            ("ruby", &[r"(?-u:\b)R(?-u:\b)\s*=\s*([A-Z][A-Za-z0-9_:]*)\.new(?-u:\b)"]),
            ("objc", &[
                r"(?-u:\b)([A-Z][A-Za-z0-9_]*)\s*(?:<[^<>;]*>\s*|[A-Z][A-Z0-9_]*\s*\([^;{}]*?\)\s*)?\*\s*(?:(?:_Nullable|_Nonnull|__strong|__weak|__unsafe_unretained|const)\s+)*R(?-u:\b)",
                r"\(\s*(?:(?:nullable|nonnull|__kindof)\s+)*([A-Z][A-Za-z0-9_]*)\s*(?:<[^<>)]*>\s*|[A-Z][A-Z0-9_]*\s*\([^;{}]*?\)\s*)?\*[^)]*\)\s*R(?-u:\b)",
                r"\(\s*(?:const\s+)?(?:[a-z_]\w*::)+([A-Z][A-Za-z0-9_]*)\s*(?:<[^<>)]*>\s*)?[*&][^)]*\)\s*R(?-u:\b)",
                r"(?-u:\b)(?:[a-z_]\w*::)+([A-Z][A-Za-z0-9_]*)(?:\s*<[^<>;]*>)?(?:\s*&\s*|\s+)R(?-u:\b)",
            ]),
            ("scala", &[
                r"(?-u:\b)R(?-u:\b)\s*=\s*(?:new\s+)?([A-Z][A-Za-z0-9_.]*)",
                r"(?-u:\b)R(?-u:\b)\s*:\s*([A-Z][A-Za-z0-9_.]*)",
            ]),
            ("dart", &[
                r"(?-u:\b)R(?-u:\b)\s*=\s*(_*[A-Z][A-Za-z0-9_.]*)\s*\(",
                r"(?-u:\b)([A-Z][A-Za-z0-9_.]*)\s+R(?-u:\b)\s*[=;,)]",
            ]),
            ("lua", &[
                r"(?-u:\b)R(?-u:\b)\s*=\s*([A-Z][A-Za-z0-9_]*)\.new(?-u:\b)",
                r"(?-u:\b)R(?-u:\b)\s*=\s*([A-Z][A-Za-z0-9_]*)\s*\(",
                r"(?-u:\b)R(?-u:\b)\s*:\s*([A-Z][A-Za-z0-9_.]*)",
            ]),
            ("r", &[r"(?-u:\b)R(?-u:\b)\s*(?:<-|<<-|=)\s*([A-Z][A-Za-z0-9_.]*)\$new(?-u:\b)"]),
            ("pascal", &[
                r"(?-u:\b)R(?-u:\b)\s*:\s*([A-Z][A-Za-z0-9_]*)",
                r"(?-u:\b)R(?-u:\b)\s*:=\s*([A-Z][A-Za-z0-9_.]*)\.Create(?-u:\b)",
            ]),
        ];
        let php_property: &[&str] = &[
            r"(?-u:\b)(?:(?:private|protected|public|readonly|static|final)(?:\(set\))?\s+)+\??([A-Za-z_\\][A-Za-z0-9_\\]*)\s+&?\$R(?-u:\b)",
            r"\$this->R(?-u:\b)\s*=\s*new\s+([A-Za-z_\\][A-Za-z0-9_\\]*)",
        ];
        let mut cases = 0usize;
        let mut check = |label: &str, pats: &[&str], affixes: &'static [ReceiverPattern]| {
            assert_eq!(affixes.len(), pats.len(), "{label}");
            for (pat, rp) in pats.iter().zip(affixes) {
                let mut matches = 0usize;
                for recv in RECEIVERS {
                    for line in LINES {
                        let expected = regex_matches(pat, line, recv);
                        matches += expected.len();
                        assert_eq!(
                            affix_matches(&rp.affix, line, recv),
                            expected,
                            "{label} {pat:?} recv={recv:?} line={line:?}"
                        );
                        cases += 1;
                    }
                }
                assert!(matches > 0, "{label} {pat:?} has no positive fixture");
            }
        };
        for (lang, pats) in originals {
            check(lang, pats, local_receiver_type_patterns(lang));
        }
        check("php property", php_property, &PHP_PROPERTY_TYPE_PATTERNS);
        assert!(cases > 3000);
    }

    /// The other split sites — declaration and member shapes — against
    /// their original patterns.
    #[test]
    fn affix_site_patterns_match_the_formatted_regexes() {
        let sites: &'static [(&str, Affix)] = Vec::leak(vec![
            (r"(?-u:\b)(?:const|let|var)\s+R\s*=", Affix::new(r"(?-u:\b)(?:const|let|var)\s+", r"\s*=", false, false, false)),
            (r"(?-u:\b)(?:const|let|var)\s+R\s*(=[\s\S]+)", Affix::new(r"(?-u:\b)(?:const|let|var)\s+", r"\s*(=[\s\S]+)", false, false, false)),
            (
                r"(?-u:\b)(?:const|let|var)\s+R\s*=\s*await\s+[A-Za-z0-9_$]+\s*\(",
                Affix::new(r"(?-u:\b)(?:const|let|var)\s+", r"\s*=\s*await\s+[A-Za-z0-9_$]+\s*\(", false, false, false),
            ),
            (r"[{,]\s*R\s*:\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*[,}]", Affix::new(r"[{,]\s*", r"\s*:\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*[,}]", false, false, false)),
            (r"(?-u:\b)type\s+R\s*=\s*([^;]+);", Affix::new(r"(?-u:\b)type\s+", r"\s*=\s*([^;]+);", false, false, false)),
            (r"(?-u:\b)R\s*:\s*([^,{}]+)", Affix::new("", r"\s*:\s*([^,{}]+)", true, false, false).lead(b":")),
            (r"(?-u:\b)R(?-u:\b)\s*=\s*([^;]+)", Affix::new("", r"\s*=\s*([^;]+)", true, true, false).lead(b"=")),
            (r"(?-u:\b)R\s+\*?([A-Za-z0-9_.]+)(?:\s*[,)]|\s*$)", Affix::new("", r"\s+\*?([A-Za-z0-9_.]+)(?:\s*[,)]|\s*$)", true, false, false)),
            (r"(?-u:\b)R\s+\*?\[?\]?([A-Za-z_][A-Za-z0-9_.]*)", Affix::new("", r"\s+\*?\[?\]?([A-Za-z_][A-Za-z0-9_.]*)", true, false, false)),
            (r"^\s*(?:pub\s*(?:\([^)]*\))?\s+)?mod\s+R\s*;", Affix::new(r"^\s*(?:pub\s*(?:\([^)]*\))?\s+)?mod\s+", r"\s*;", false, false, false)),
            (r"\$this->R(?-u:\b)\s*=\s*\$([A-Za-z0-9_]+)(?-u:\b)", Affix::new(r"\$this->", r"\s*=\s*\$([A-Za-z0-9_]+)(?-u:\b)", false, true, false)),
            (
                r"(?-u:\b)R(?-u:\b)\s*[?!]?\s*:\s*(?:readonly\s+)?typeof\s+([A-Za-z_$][A-Za-z0-9_.$]*)",
                Affix::new("", r"\s*[?!]?\s*:\s*(?:readonly\s+)?typeof\s+([A-Za-z_$][A-Za-z0-9_.$]*)", true, true, false).lead(b"?!:"),
            ),
            (
                r"(?-u:\b)R(?-u:\b)\s*[?!]?\s*:\s*(?:readonly\s+)?([A-Za-z_$][A-Za-z0-9_.$]*)",
                Affix::new("", r"\s*[?!]?\s*:\s*(?:readonly\s+)?([A-Za-z_$][A-Za-z0-9_.$]*)", true, true, false).lead(b"?!:"),
            ),
        ]);
        let extra = [
            "const user = await fetchUser(id);",
            "{ user: makeUser, x }",
            "{user,x}",
            "$this->user = $repo; $this->user = new Foo",
            "var user = (a, b) => a + b\n  , x = 1",
            "let  user  =  user  ",
            "  private user?: typeof Store; readonly x!: Foo.Bar<T>[]",
        ];
        for (pat, affix) in sites {
            for word in RECEIVERS {
                for line in LINES.iter().chain(extra.iter()) {
                    assert_eq!(affix_matches(affix, line, word), regex_matches(pat, line, word), "{pat:?} word={word:?} line={line:?}");
                }
            }
        }
    }
}
