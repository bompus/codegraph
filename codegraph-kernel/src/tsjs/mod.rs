//! TypeScript / TSX / JavaScript / JSX extraction — a faithful Rust port of
//! `TreeSitterExtractor`'s TS/JS paths (src/extraction/tree-sitter.ts) plus
//! the typescript/javascript LanguageExtractor configs.
//!
//! Porting contract: behavior parity with the generic TypeScript extractor,
//! checked by the kernel parity tests — including
//! bug-for-bug fidelity where the TS code has quirks. Every function notes the
//! TS function it mirrors; if you change one side, change the other or the
//! parity gate fails. Positions are emitted in UTF-16 code units (what
//! web-tree-sitter reports), see util::Cols.

mod exports;
mod bindings;
mod calls;
mod tstypes;
mod frameworks;
mod extractors;
mod fnref;
use crate::walker::named_kids;
use crate::walker::{Scope, ValueScope};
use crate::textutil::{is_builtin_type, is_literal_receiver};
use crate::textutil as util;

use crate::buffers::{
    BindingRow, BINDING_DECL, BINDING_IMPORT, BINDING_LOCAL, BINDING_REEXPORT, EXPORT_CJS, EXPORT_CJS_OBJECT, EXPORT_ESM,
    EXPORT_ESM_DEFAULT, EXPORT_ESM_LATER, EXPORT_NONE, EXPORT_PUBLIC, node_kind_index, Arena, BoolFlags, EmitOut, NodeRow,
    RefRow, StrRef, Tables, FLAG_IS_ASYNC, FLAG_IS_EXPORTED, FLAG_IS_STATIC,
    NONE, NONE_STR,
};
use crate::ids;
use std::collections::{HashMap, HashSet};
use tree_sitter::Node;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Variant {
    Typescript,
    Tsx,
    Javascript,
    Jsx,
}

impl Variant {
    /// ArkTS rides the TypeScript rules: its own grammar parses the file
    /// (`langs::grammar_for("arkts")`) and this walker supplies its binding
    /// rows for the generic extractor, which owns its nodes.
    pub fn from_language(language: &str) -> Option<Variant> {
        match language {
            "typescript" | "arkts" => Some(Variant::Typescript),
            "tsx" => Some(Variant::Tsx),
            "javascript" => Some(Variant::Javascript),
            "jsx" => Some(Variant::Jsx),
            _ => None,
        }
    }
    /// TS-family (typescript/tsx): type annotations, interfaces, enums,
    /// aliases, visibility. The JS family lacks all of those hooks.
    fn is_ts(self) -> bool {
        matches!(self, Variant::Typescript | Variant::Tsx)
    }
}

/// typescriptExtractor.methodTypes / javascriptExtractor.methodTypes.
fn is_method_type(v: Variant, kind: &str) -> bool {
    kind == "method_definition"
        || (v.is_ts() && matches!(kind, "method_signature" | "abstract_method_signature"))
        // A JavaScript file can hold a TSX tree (langs::parse).
        || kind == "public_field_definition"
        || (!v.is_ts() && kind == "field_definition")
}

/// typescriptExtractor.propertyTypes. The interface counterpart of
/// `public_field_definition`: it carries no value, so it is always a property
/// and never goes through classify_ts_class_member (#1638).
fn is_property_type(v: Variant, kind: &str) -> bool {
    v.is_ts() && kind == "property_signature"
}

/// Method node types that spell a SIGNATURE — a declaration with no body (#1638).
///
/// They are a method of whatever type declares them and nothing on their own, so
/// they must not take `extract_method`'s "no class-like parent, so treat it as a
/// free function" fallback. The other method types can: a `method_definition`
/// outside a class really is a function. This one appears outside a class only
/// inside a type literal (`type Handle = { stop(): void }`), whose members
/// `extract_ts_type_alias_members` already extracts and attaches to the alias
/// (#359) — take the fallback and the file gains a phantom top-level
/// `function stop` beside the real `Handle::stop`. Mirrors the TS extractor's
/// SIGNATURE_METHOD_NODE_TYPES (extraction/tree-sitter.ts).
fn is_signature_method_type(kind: &str) -> bool {
    matches!(kind, "method_signature" | "abstract_method_signature")
}

/// A block that narrows a binding's scope: a statement block or class body
/// (an ArkTS component's body is a `struct_body`), but not the body of
/// `declare global { }` or a `namespace X { }`, whose declarations are
/// module-level for every purpose the rows serve.
pub(super) fn is_scope_block(node: Node) -> bool {
    match node.kind() {
        "class_body" | "struct_body" => true,
        "statement_block" => !matches!(
            node.parent().map(|p| p.kind()).unwrap_or(""),
            "ambient_declaration" | "internal_module" | "module" | "program"
        ),
        _ => false,
    }
}

pub(super) fn is_function_type(kind: &str) -> bool {
    matches!(kind, "function_declaration" | "generator_function_declaration" | "arrow_function" | "function_expression" | "generator_function")
}

fn is_class_type(v: Variant, kind: &str) -> bool {
    kind == "class_declaration" || kind == "class" || (v.is_ts() && kind == "abstract_class_declaration")
}

/// Whether `node` is a class to extract: a class declaration, or a class
/// expression (`class`) with a name, `register(class Widget extends Base
/// {…})` (#2499); an anonymous one is passed over. Mirrors
/// TreeSitterExtractor.isClassTypeNode.
fn is_class_node(v: Variant, node: Node) -> bool {
    let kind = node.kind();
    is_class_type(v, kind) && (kind != "class" || node.child_by_field_name("name").is_some())
}

fn is_variable_type(kind: &str) -> bool {
    matches!(kind, "lexical_declaration" | "variable_declaration")
}



/// REACT_COMPONENT_HOCS (tree-sitter.ts, #841).
fn is_react_hoc(callee: &str) -> bool {
    matches!(callee, "forwardRef" | "memo" | "React.forwardRef" | "React.memo")
}

fn is_vue_collection_name(name: &str) -> bool {
    matches!(name, "actions" | "mutations" | "getters")
}

/// OBJECT_MEMBER_FUNCTION_TYPES (tree-sitter.ts, #2300): the function values an
/// owned object literal's member can hold.
fn is_object_member_function(kind: &str) -> bool {
    matches!(kind, "arrow_function" | "function_expression" | "generator_function")
}

/// STATIC_OBJECT_KEY_TYPES (tree-sitter.ts, #2300): keys that name a member — a
/// computed `[expr]` key names nothing static.
fn is_static_object_key(kind: &str) -> bool {
    matches!(kind, "property_identifier" | "string" | "number")
}

/// How deep a named literal's data members are followed (a bound on the
/// recursion, nothing a person writes), and how much of a member's value its
/// signature shows (#3408).
const OBJECT_DATA_MEMBER_MAX_DEPTH: usize = 32;
const OBJECT_DATA_MEMBER_VALUE_CHARS: usize = 60;

/// A member that holds the literal a documented member was found in, and has
/// no node until one is (walk_object_data_members).
struct DataMemberHolder<'t> {
    member: Node<'t>,
    name: String,
    made: bool,
}

/// A key that reads as a name: `timeoutMs`, `'timeout_ms'`; not `'en-US'`,
/// `'/checkout'` or `42`.
fn is_data_member_name(name: &str) -> bool {
    let plain = |b: u8| b.is_ascii_alphanumeric() || b == b'_' || b == b'$';
    name.bytes().all(plain) && name.bytes().next().is_some_and(|b| !b.is_ascii_digit())
}

/// HOST_GLOBAL_ROOTS (tree-sitter.ts, #2300): `window.App = {…}` defines the
/// global `App`. (`self` is usually `var self = this` in page code, not the global.)
fn is_host_global_root(name: &str) -> bool {
    matches!(name, "window" | "globalThis")
}


/// Extra node properties, per-extract-site (mirrors createNode's `extra`).
#[derive(Default)]
struct Extra {
    docstring: Option<String>,
    signature: Option<String>,
    visibility: Option<u8>,
    is_exported: Option<bool>,
    is_async: Option<bool>,
    is_static: Option<bool>,
    qualified_name: Option<String>,
    /// Never a value-read target: a local, or an object hung on a dotted path
    /// (createNode's `valueTarget = false`, #2300).
    not_value_target: bool,
}


pub type RequireBinding = (String, String);

struct Walker<'t> {
    src: &'t str,
    file_path: &'t str,
    variant: Variant,
    cols: util::Cols,
    arena: Arena,
    node_id_allocator: ids::NodeIdAllocator,
    tables: Tables,
    stack: Vec<Scope>,
    /// Node id string per row. Rows are unique but IDS COLLIDE for same
    /// (kind, name, line) nodes — routine in minified one-line files — and the
    /// TS extractor's fn-ref dedupe and value-ref self-checks key on the ID,
    /// so parity requires comparing ids, not rows.
    node_ids: Vec<String>,
    /// Function/method names defined in this file (fn-ref flush gate).
    defined_fn_names: HashSet<String>,
    /// Simple names from `imports` refs (fn-ref flush gate).
    imported_names: HashSet<String>,
    fn_ref_cands: Vec<crate::walker::Cand>,
    // Value-reference bookkeeping (flushValueRefs).
    fs_values: HashMap<String, u32>,
    fs_value_counts: HashMap<String, u32>,
    value_scopes: Vec<ValueScope<'t>>,
    vue_store_file: Option<bool>,
    /// `${from}|${name}|${line}|${column}` for markdown path refs already
    /// emitted. A string inside a declaration's value is reached twice — by the
    /// declaration's own subtree scan and by the general walk — and the TS side
    /// collapses that in `addReference`'s referenceKeys. Scoped to these refs
    /// because they are the only kernel path that reaches one node twice.
    md_ref_keys: HashSet<String>,
    /// Names exported by a LATER top-level statement (`export { a, b as c }`,
    /// `export default NAME`): name → (exported-as, form). Collected from the
    /// AST before the walk, replacing the old anchored-regex `is_exported_later`
    /// (docs/design/resolution-binding-model-plan.md, Phase 1).
    later_exports: HashMap<String, (String, u8)>,
    line_count: u32,
    /// Line → (name, spec) of module-level `require()` declarators, so the
    /// walk's decl row becomes an `import` row. Keyed by line: the lookup is
    /// per declaration and a `(String, u32)` key would cost an allocation each.
    import_decls: HashMap<u32, Vec<(String, RequireBinding)>>,
    /// Line → names whose binding row the pre-walk already emitted.
    scoped_rows: HashMap<u32, Vec<String>>,
    /// `exports.x = function () {}` / `module.exports.x = () => …`: (x, line),
    /// consumed by the AST-only decl pass (the walker names such nodes itself).
    cjs_fn_exports: Vec<(String, u32)>,
    /// An object literal hung on a path (`window.App = {…}`) is qualified by
    /// the path, and so is what it holds (#2300): row → that qualified name.
    /// Mirrors TreeSitterExtractor.objectPathOwners.
    object_path_owners: HashMap<u32, String>,
    /// ownsObjectLiterals: false for a generated or minified bundle (#2300).
    owns_objects: bool,
    /// Every byte offset where a comment could begin, in order, read from the
    /// source the first time a literal asks (#3408).
    comment_marks: std::cell::OnceCell<Vec<u32>>,
    /// The functions and classes each scope declares, by (scope row, name):
    /// what a `Ctor.prototype.m = function () {…}` or `Ctor.m = function () {…}`
    /// written in that scope hangs its method on (#2966).
    scope_declarations: HashMap<(u32, String), (u32, &'static str)>,
    /// The function of a `module.exports = {…}` member being extracted: the
    /// module exports it (#2966).
    exported_member_fn: Option<usize>,
}


pub fn extract(file_path: &str, source: &str, language: &str) -> Result<EmitOut, String> {
    let variant = Variant::from_language(language)
        .ok_or_else(|| format!("tsjs walker does not handle language: {language}"))?;
    let t0 = std::time::Instant::now();
    let tree = crate::langs::parse(language, source)?;

    // Files with parse errors are extracted from the recovered native tree.

    let mut w = Walker::new(source, file_path, variant);

    // File node (TreeSitterExtractor.extract): id `file:<path>`, endLine =
    // newline count + 1, isExported explicitly false.
    let line_count = w.line_count;
    let base_name = crate::buffers::push_file_node(&mut w.arena, &mut w.tables, file_path, line_count);
    w.node_ids.push(ids::file_node_id(file_path));
    w.stack.push(Scope { row: 0, kind: "file", name: base_name.to_string() });
    w.collect_later_exports(tree.root_node());
    w.collect_scoped_bindings(tree.root_node());

    w.visit_node(tree.root_node());

    // End-of-file passes, in the TS extract() order.
    w.flush_fn_ref_candidates();
    w.flush_value_refs(tree.root_node());
    w.stack.pop();

    Ok(crate::buffers::finish(w.arena, w.tables, tree.root_node().has_error(), file_path, t0))
}

impl<'t> Walker<'t> {
    fn new(source: &'t str, file_path: &'t str, variant: Variant) -> Walker<'t> {
        let cols = util::Cols::new(source);
        Walker {
            src: source,
            file_path,
            variant,
            line_count: cols.line_count(),
            cols,
            arena: Arena::default(),
            node_id_allocator: ids::NodeIdAllocator::default(),
            tables: Tables::default(),
            stack: Vec::new(),
            node_ids: Vec::new(),
            defined_fn_names: HashSet::new(),
            imported_names: HashSet::new(),
            fn_ref_cands: Vec::new(),
            fs_values: HashMap::new(),
            fs_value_counts: HashMap::new(),
            value_scopes: Vec::new(),
            vue_store_file: None,
            object_path_owners: HashMap::new(),
            owns_objects: !util::is_generated_file(file_path) && !util::is_minified_content(file_path, source),
            comment_marks: std::cell::OnceCell::new(),
            md_ref_keys: HashSet::new(),
            later_exports: HashMap::new(),
            import_decls: HashMap::new(),
            scoped_rows: HashMap::new(),
            cjs_fn_exports: Vec::new(),
            scope_declarations: HashMap::new(),
            exported_member_fn: None,
        }
    }

    // --- small helpers --------------------------------------------------------

    walker_pos_impl!();

    inside_class_like_impl!("class" | "struct" | "interface" | "trait" | "enum" | "module");

    fn push_ref(&mut self, from_row: u32, name: &str, kind_code: u8, node: Node) {
        let name_ref = self.arena.put(name);
        self.tables.push_ref(&RefRow {
            from_idx: from_row,
            kind: kind_code,
            line: self.line_of(node),
            column: self.col_of(node),
            reference_name: name_ref,
            candidates: NONE_STR,
            from_id_str: NONE_STR,
        });
        if kind_code == crate::buffers::EDGE_IMPORTS {
            // Feed the fn-ref flush gate the same way flushFnRefCandidates
            // derives importedNames from `imports` refs.
            if util::simple_name().is_match(name) {
                self.imported_names.insert(name.to_string());
            } else if let Some(c) = util::qualified_import().captures(name) {
                self.imported_names.insert(c[1].to_string());
            }
        }
    }


    fn push_call_ref(&mut self, name: &str, node: Node) {
        self.push_ref(self.top_row(), name, crate::buffers::EDGE_CALLS, node);
    }

    markdown_refs_impl!();

    // --- createNode -----------------------------------------------------------

    /// createNode (tree-sitter.ts): id, qualified name from the scope stack,
    /// contains edge from the parent scope, value-ref bookkeeping.
    fn create_node(&mut self, kind: &'static str, name: &str, node: Node<'t>, extra: Extra) -> Option<u32> {
        if name.is_empty() {
            return None;
        }
        let start_line = self.line_of(node);
        let column = self.col_of(node);
        let id = self.node_id_allocator.generate(self.file_path, kind, name, start_line, column);
        let value_target = !extra.not_value_target;

        // endLine body extension: resolveBody only (TS/JS: function-valued
        // class fields whose body nests in the arrow / HOF-wrapped arrow).
        let mut end_line = node.end_position().row as u32 + 1;
        if (kind == "function" || kind == "method") && matches!(node.kind(), "public_field_definition" | "field_definition")
        {
            if let Some(body) = resolve_field_body(node) {
                let be = body.end_position().row as u32 + 1;
                if be > end_line {
                    end_line = be;
                }
            }
        }

        let qualified = extra.qualified_name.unwrap_or_else(|| {
            let mut parts: Vec<&str> = Vec::new();
            for s in &self.stack {
                // A path-hung object literal qualifies what it holds by its
                // path (`window.App::init`), which carries its own scope.
                if let Some(path) = self.object_path_owners.get(&s.row) {
                    parts.clear();
                    parts.push(path);
                    continue;
                }
                if s.kind != "file" {
                    parts.push(&s.name);
                }
            }
            let mut qn = parts.join("::");
            if !qn.is_empty() {
                qn.push_str("::");
            }
            qn.push_str(name);
            qn
        });

        let mut flags = BoolFlags::default();
        if let Some(v) = extra.is_exported {
            flags.set(FLAG_IS_EXPORTED, v);
        }
        if let Some(v) = extra.is_async {
            flags.set(FLAG_IS_ASYNC, v);
        }
        if let Some(v) = extra.is_static {
            flags.set(FLAG_IS_STATIC, v);
        }

        let name_ref = self.arena.put(name);
        let qn_ref = self.arena.put(&qualified);
        let id_ref = self.arena.put(&id);
        let doc_ref = self.arena.put_opt(extra.docstring.as_deref());
        let sig_ref = self.arena.put_opt(extra.signature.as_deref());
        let row = self.tables.push_node(&NodeRow {
            kind: node_kind_index(kind).unwrap(),
            visibility: extra.visibility.unwrap_or(0),
            flags,
            start_line,
            end_line,
            start_column: self.col_of(node),
            end_column: self.end_col_of(node),
            name: name_ref,
            qualified_name: qn_ref,
            id: id_ref,
            docstring: doc_ref,
            signature: sig_ref,
            decorators: NONE_STR,
            type_parameters: NONE_STR,
            return_type: NONE_STR,
            extra_json: NONE_STR,
        });

        // Containment edge from the current scope.
        let parent_row = self.top_row();
        self.tables.push_contains(parent_row, row);
        if kind == "function" || kind == "class" {
            self.scope_declarations.insert((parent_row, name.to_string()), (row, kind));
        }

        self.node_ids.push(id);
        if kind == "function" || kind == "method" {
            self.defined_fn_names.insert(name.to_string());
        }
        self.emit_decl_binding(kind, name, row, node, extra.is_exported == Some(true));
        self.capture_value_ref_scope(kind, name, row, node, value_target);
        Some(row)
    }

    // --- bindings (resolution-binding-model-plan.md §2.1) --------------------------

    // --- value references (captureValueRefScope / flushValueRefs) --------------

    // --- function-as-value refs (#756) -----------------------------------------

    flush_fn_ref_candidates_impl!();

    // --- the dispatcher (visitNode) --------------------------------------------

    fn visit_node(&mut self, node: Node<'t>) {
        stack_guard!();
        let kind = node.kind();
        let mut skip_children = false;

        // Function-as-value capture — independent of the dispatch ladder.
        self.maybe_capture_fn_refs(node);
        let owner = self.top_row();
        self.markdown_refs_from_string(node, owner);

        // `window.App = {…}` / `App.utils = {…}`: the object's functions are
        // the path's members (#2300). Its whole subtree is handled there.
        if kind == "assignment_expression" && self.extract_assigned_object_owner(node, true) {
            return;
        }

        if is_function_type(kind) {
            // (the isInsideClassLike + methodTypes overlap is Python/Ruby-only)
            self.extract_function(node, None);
            skip_children = true;
        } else if kind == "function_signature" && self.variant.is_ts() && is_ambient_function_signature(node, self.file_path) {
            // A bodiless function that no implementation follows: a
            // `declare function`, a function in a `declare module` body or a `.d.ts`.
            self.extract_function(node, None);
            skip_children = true;
        } else if is_class_node(self.variant, node) {
            self.extract_class(node);
            skip_children = true;
        } else if is_method_type(self.variant, kind)
            && (!is_signature_method_type(kind) || self.inside_class_like())
        {
            if classify_ts_class_member(node) == Member::Property {
                let prop = self.extract_property(node);
                // The initializer walked under the property took its own
                // candidates; the scan covers the rest of the field.
                let mut walked: Option<HashSet<usize>> = None;
                if let (Some((row, name)), Some(value)) = (prop, node.child_by_field_name("value")) {
                    self.stack.push(Scope { row, kind: "property", name });
                    self.visit_for_calls_and_structure(value);
                    self.stack.pop();
                    walked = Some(HashSet::from([value.id()]));
                }
                self.scan_fn_ref_subtree(node, 0, walked.as_ref());
            } else {
                self.extract_method(node);
            }
            skip_children = true;
        } else if self.variant.is_ts() && kind == "interface_declaration" {
            self.extract_interface(node);
            skip_children = true;
        } else if self.variant.is_ts() && kind == "enum_declaration" {
            self.extract_enum(node);
            skip_children = true;
        } else if self.variant.is_ts() && kind == "type_alias_declaration" {
            skip_children = self.extract_type_alias(node);
        } else if is_variable_type(kind) && !self.inside_class_like() {
            // An initializer extract_variable walked under the symbol it
            // declares (a constant's, a component wrapper's) captured its own
            // candidates; the scan skips it.
            let walked = self.extract_variable(node);
            self.scan_fn_ref_subtree(node, 0, walked.as_ref());
            skip_children = true;
        } else if kind == "import_statement" {
            self.extract_import(node);
        } else if kind == "export_statement" && node.child_by_field_name("source").is_some() {
            // Re-export: `export { X } from './y'`, `export * from './y'`. It
            // imports the module as `import … from` does (an import node and a
            // reference to the module), then links each re-exported name.
            let nodes_before = self.tables.node_count;
            self.extract_import(node);
            self.tables.reexport_imports += self.tables.node_count - nodes_before;
            self.emit_re_export_refs(node);
        } else if kind == "export_statement" && self.looks_like_vue_store_file() {
            // Vuex MODULE default export (`export default { actions: {…} }`).
            if let Some(exported) = node.child_by_field_name("value") {
                if matches!(exported.kind(), "object" | "object_expression") {
                    self.extract_store_collection_methods(exported);
                    skip_children = true;
                }
            }
        } else if kind == "call_expression" {
            self.extract_call(node);
        } else if kind == "new_expression" {
            self.extract_instantiation(node);
        } else if is_property_type(self.variant, kind) && self.inside_class_like() {
            // NOTE: `property_signature` / `method_signature` used to be handled
            // here together, hanging their type annotations off the ENCLOSING
            // INTERFACE — the only anchor available while the members themselves
            // went unextracted. Since #1638 `method_signature` is a method type
            // and `property_signature` a property type, so the method branch
            // above claims the first (under the same inside_class_like guard
            // this branch had) and this one extracts the second as a real node.
            // The `references` edges survive — extract_method and
            // extract_property each call extract_type_annotations — but now hang
            // off the member, the more precise anchor: `Api::fetch → PageId`
            // says which member wants the type, where `Api → PageId` only said
            // the file did.
            self.extract_property(node);
            self.scan_fn_ref_subtree(node, 0, None);
            skip_children = true;
        }

        if !skip_children {
            for c in named_kids(node) {
                self.visit_node(c);
            }
        }
    }

    // --- visitFunctionBody ------------------------------------------------------

    fn visit_function_body(&mut self, body: Node<'t>) {
        self.visit_for_calls_and_structure(body);
    }

    fn visit_for_calls_and_structure(&mut self, node: Node<'t>) {
        stack_guard!();
        let kind = node.kind();
        self.maybe_capture_fn_refs(node);

        // A named object literal in a body (an IIFE's `const App = {…}`) owns
        // its function members as one at module scope does, and so does
        // `window.App = {…}` written in here (#2300). Each handles its subtree.
        if kind == "variable_declarator" && self.extract_local_object_owner(node) {
            return;
        }
        if kind == "assignment_expression" && self.extract_assigned_object_owner(node, false) {
            return;
        }

        if kind == "call_expression" {
            self.extract_call(node);
        } else if kind == "new_expression" {
            self.extract_instantiation(node);
        }

        // Local variable type annotations (TS family only).
        if self.variant.is_ts() && kind == "variable_declarator" {
            let owner = self.top_row();
            self.extract_variable_type_annotation(node, owner);
        }

        let md_owner = self.top_row();
        self.markdown_refs_from_string(node, md_owner);

        // Nested NAMED functions become their own nodes — and so does the
        // function a React handler hook binds a name to (`const onPress =
        // useCallback(() => {…}, [])`). Mirrors TreeSitterExtractor's
        // reactHookBoundName.
        if is_function_type(kind) {
            let name = self.extract_name(node);
            if name != "<anonymous>" {
                self.extract_function(node, None);
                return;
            }
            if let Some(bound) = self.react_hook_bound_name(node) {
                self.extract_function(node, Some(bound));
                return;
            }
            // `const run = Effect.fn("Session.run")(function* () {…})` (#1747):
            // the same declarator binding through a curried wrapper. Mirrors
            // TreeSitterExtractor's curriedWrapperBoundName.
            if let Some(bound) = self.curried_wrapper_bound_name(node) {
                self.extract_function(node, Some(bound));
                return;
            }
            // `const handleClear = () => {…}` inside a body (#1669): named by
            // its declarator, like at module scope. Mirrors
            // TreeSitterExtractor's declaratorBoundFunction.
            if self.declarator_bound_function(node) {
                self.extract_function(node, None);
                return;
            }
            // `Ctor.prototype.m = function () {…}` in a body — a module
            // wrapper, a factory — is a method of the constructor declared
            // beside it (#2966).
            let constructor_member = node
                .parent()
                .filter(|p| p.kind() == "assignment_expression")
                .is_some_and(|assignment| self.constructor_member(assignment, node).is_some());
            if constructor_member {
                self.extract_function(node, None);
                return;
            }
        }

        if is_class_node(self.variant, node) {
            self.extract_class(node);
            return;
        }
        if self.variant.is_ts() && kind == "enum_declaration" {
            self.extract_enum(node);
            return;
        }
        if self.variant.is_ts() && kind == "interface_declaration" {
            self.extract_interface(node);
            return;
        }

        for c in named_kids(node) {
            self.visit_for_calls_and_structure(c);
        }
    }

    // --- name / signature / modifier helpers ------------------------------------

    /// Whether an anonymous function is the whole value of a
    /// `variable_declarator` with a plain identifier name —
    /// `const NAME = () => {…}` / `= function () {…}`.
    fn declarator_bound_function(&self, node: Node<'t>) -> bool {
        if !matches!(node.kind(), "arrow_function" | "function_expression") {
            return false;
        }
        let Some(declarator) = node.parent() else { return false };
        if declarator.kind() != "variable_declarator" {
            return false;
        }
        let Some(value) = declarator.child_by_field_name("value") else { return false };
        if value.start_byte() != node.start_byte() || value.end_byte() != node.end_byte() {
            return false;
        }
        declarator
            .child_by_field_name("name")
            .map(|n| n.kind() == "identifier")
            .unwrap_or(false)
    }

    /// The declarator name a React handler hook binds an anonymous function
    /// to — `const NAME = useCallback(<node>, [...])` (also `React.useCallback`,
    /// `useEffectEvent`, `useEvent`) — or None for any other shape. The node
    /// must be the call's FIRST argument and the call's value must be bound
    /// directly by a `variable_declarator`.
    fn react_hook_bound_name(&self, node: Node<'t>) -> Option<String> {
        if !matches!(node.kind(), "arrow_function" | "function_expression") {
            return None;
        }
        let args = node.parent()?;
        if args.kind() != "arguments" {
            return None;
        }
        let first = args.named_child(0)?;
        if first.start_byte() != node.start_byte() || first.end_byte() != node.end_byte() {
            return None;
        }
        let call = args.parent()?;
        if call.kind() != "call_expression" {
            return None;
        }
        let callee = call.child_by_field_name("function")?;
        let callee_text = self.text(callee);
        let hook = callee_text.strip_prefix("React.").unwrap_or(callee_text);
        if !matches!(hook, "useCallback" | "useEffectEvent" | "useEvent") {
            return None;
        }
        let declarator = call.parent()?;
        if declarator.kind() != "variable_declarator" {
            return None;
        }
        let name_node = declarator.child_by_field_name("name")?;
        if name_node.kind() != "identifier" {
            return None;
        }
        Some(self.text(name_node).to_string())
    }

    /// The declarator name for an anonymous function passed to a CURRIED
    /// wrapper call — `const NAME = factory(...)(function () {…})` — or the
    /// property key when the call is an object member, `{ NAME: factory(...)(fn) }`;
    /// else None.
    ///
    /// `react_hook_bound_name` above names a function through the declarator
    /// that binds it; the shape is general, but that method is bounded to the
    /// three React handler hooks. This is the same shape with a different,
    /// equally decidable bound: the callee is itself a call, i.e. a factory
    /// that returns the wrapper (#1747). Requiring that keeps it narrow —
    /// `useMemo(|| …, [])` and `arr.map(…)` are single calls and stay
    /// anonymous, exactly as before.
    ///
    /// Generators are admitted here and not in `react_hook_bound_name`: a
    /// React handler is never a generator, while `function*` is the common
    /// form in the ecosystem this shape comes from.
    ///
    /// Mirrors TreeSitterExtractor's curriedWrapperBoundName.
    pub(super) fn curried_wrapper_bound_name(&self, node: Node<'t>) -> Option<String> {
        if !matches!(
            node.kind(),
            "arrow_function" | "function_expression" | "generator_function"
        ) {
            return None;
        }
        let args = node.parent()?;
        if args.kind() != "arguments" {
            return None;
        }
        let first = args.named_child(0)?;
        if first.start_byte() != node.start_byte() || first.end_byte() != node.end_byte() {
            return None;
        }
        let call = args.parent()?;
        if call.kind() != "call_expression" {
            return None;
        }
        // The bound that replaces the hook allowlist: the thing being called
        // is itself a call, so this is a curried wrapper's second application.
        let callee = call.child_by_field_name("function")?;
        if callee.kind() != "call_expression" {
            return None;
        }
        let binder = call.parent()?;
        // `{ getMode: Effect.fn("…")(function* () {…}) }`: an object member is
        // named by its property key, as extract_object_literal_functions names
        // `key: () => {}`.
        if binder.kind() == "pair" {
            let key = binder.child_by_field_name("key")?;
            let value = binder.child_by_field_name("value")?;
            if value.start_byte() != call.start_byte() || value.end_byte() != call.end_byte() {
                return None;
            }
            return Some(util::object_key_name(self.text(key)));
        }
        if binder.kind() != "variable_declarator" {
            return None;
        }
        let name_node = binder.child_by_field_name("name")?;
        if name_node.kind() != "identifier" {
            return None;
        }
        Some(self.text(name_node).to_string())
    }

    /// extractName / extractNameRaw for the TS/JS configs.
    fn extract_name(&self, node: Node) -> String {
        // javascriptExtractor.resolveName: field_definition names its key the
        // `property` field.
        if !self.variant.is_ts() && node.kind() == "field_definition" {
            if let Some(prop) = node.child_by_field_name("property") {
                return self.text(prop).to_string();
            }
        }
        if let Some(name_node) = node.child_by_field_name("name") {
            return self.text(name_node).to_string();
        }
        if matches!(node.kind(), "arrow_function" | "function_expression" | "generator_function") {
            return "<anonymous>".to_string();
        }
        for c in named_kids(node) {
            if matches!(c.kind(), "identifier" | "type_identifier" | "simple_identifier" | "constant") {
                return self.text(c).to_string();
            }
        }
        "<anonymous>".to_string()
    }

    /// typescriptExtractor.getSignature / javascriptExtractor.getSignature.
    fn signature_of(&self, node: Node) -> Option<String> {
        let params = node.child_by_field_name("parameters")?;
        let mut sig = self.text(params).to_string();
        if self.variant.is_ts() {
            if let Some(ret) = node.child_by_field_name("return_type") {
                let ret_text = self.text(ret);
                let stripped = ret_text.strip_prefix(':').unwrap_or(ret_text).trim_start();
                sig.push_str(": ");
                sig.push_str(stripped);
            }
        }
        Some(sig)
    }

    /// typescriptExtractor.getVisibility (TS only — JS has no hook).
    fn visibility_of(&self, node: Node) -> Option<u8> {
        if !self.variant.is_ts() {
            return None;
        }
        for i in 0..node.child_count() {
            let child = node.child(i)?;
            if child.kind() == "accessibility_modifier" {
                return match self.text(child) {
                    "public" => Some(1),
                    "private" => Some(2),
                    "protected" => Some(3),
                    _ => None,
                };
            }
        }
        None
    }

    /// The `export_statement` ancestor, when there is one.
    fn export_statement_of(&self, node: Node<'t>) -> Option<Node<'t>> {
        let mut cur = node.parent();
        while let Some(p) = cur {
            if p.kind() == "export_statement" {
                return Some(p);
            }
            cur = p.parent();
        }
        None
    }

    /// The line range of the innermost function, method or `catch` enclosing
    /// `node`; failing that, of a module-level block or class body; None at
    /// module scope. Mirrors the scoped pre-walk's scope rule.
    pub(super) fn enclosing_scope(&self, node: Node<'t>) -> Option<(u32, u32)> {
        let mut block: Option<Node<'t>> = None;
        let mut cur = node.parent();
        while let Some(p) = cur {
            let k = p.kind();
            if is_function_type(k) || k == "method_definition" || k == "catch_clause" {
                return Some((p.start_position().row as u32 + 1, p.end_position().row as u32 + 1));
            }
            if is_scope_block(p) {
                block = Some(p);
            }
            cur = p.parent();
        }
        block.map(|b| (b.start_position().row as u32 + 1, b.end_position().row as u32 + 1))
    }

    /// Inside a `declare global { … }` ambient block.
    fn in_declare_global(&self, node: Node) -> bool {
        let mut cur = node.parent();
        while let Some(p) = cur {
            if p.kind() == "ambient_declaration" && self.has_keyword_child(p, "global") {
                return true;
            }
            cur = p.parent();
        }
        false
    }

    /// isExported: walk the parent chain for an export_statement.
    fn is_exported(&self, node: Node) -> bool {
        let mut cur = node.parent();
        while let Some(p) = cur {
            if p.kind() == "export_statement" {
                return true;
            }
            cur = p.parent();
        }
        is_ambient_export(node)
    }

    fn has_keyword_child(&self, node: Node, kw: &str) -> bool {
        for c in crate::walker::kids(node) {
            if c.kind() == kw {
                return true;
            }
        }
        false
    }

    fn is_async(&self, node: Node) -> bool {
        self.has_keyword_child(node, "async")
    }

    /// A member's own `static` keyword: the isStatic hook TS and JS share
    /// (hasStaticModifier, #2761).
    fn is_static(&self, node: Node) -> Option<bool> {
        Some(self.has_keyword_child(node, "static"))
    }

    fn is_const_decl(&self, node: Node) -> bool {
        node.kind() == "lexical_declaration" && self.has_keyword_child(node, "const")
    }

    // (extract_* functions continue in impl blocks below)
}

/// classifyTsClassMember (#808): a class field is a METHOD only when its value
/// is callable (arrow / function expression / HOF call wrapping one).
#[derive(PartialEq)]
enum Member {
    Method,
    Property,
}

fn classify_ts_class_member(node: Node) -> Member {
    if !matches!(node.kind(), "public_field_definition" | "field_definition") {
        return Member::Method;
    }
    for child in crate::walker::named_kids(node) {
        if matches!(child.kind(), "arrow_function" | "function_expression") {
            return Member::Method;
        }
        if child.kind() == "call_expression" {
            if let Some(args) = child.child_by_field_name("arguments") {
                for arg in named_kids(args) {
                    if matches!(arg.kind(), "arrow_function" | "function_expression") {
                        return Member::Method;
                    }
                }
            }
        }
    }
    Member::Property
}

/// typescriptExtractor.resolveBody / javascriptExtractor.resolveBody: the body
/// of a function-valued class field, nested in the arrow / HOF-wrapped arrow.
fn resolve_field_body(node: Node) -> Option<Node> {
    if !matches!(node.kind(), "public_field_definition" | "field_definition") {
        return None;
    }
    for i in 0..node.named_child_count() {
        let child = node.named_child(i)?;
        if matches!(child.kind(), "arrow_function" | "function_expression") {
            return child.child_by_field_name("body");
        }
        if child.kind() == "call_expression" {
            if let Some(args) = child.child_by_field_name("arguments") {
                for arg in named_kids(args) {
                    if matches!(arg.kind(), "arrow_function" | "function_expression") {
                        return arg.child_by_field_name("body");
                    }
                }
            }
        }
    }
    None
}

/// resolveBody ?? getChildByField(node, 'body') — the body-walk resolution.
fn body_of(node: Node) -> Option<Node> {
    resolve_field_body(node).or_else(|| node.child_by_field_name("body"))
}

/// isAmbientExport (languages/typescript.ts): declared in a `declare module
/// 'x' { … }` or `declare global { … }` body, which TypeScript exports without
/// an `export` keyword unless the body holds an export declaration of its own.
fn is_ambient_export(node: Node) -> bool {
    let mut cur = node.parent();
    while let Some(p) = cur {
        if p.kind() == "statement_block" && has_export_declaration(p) {
            return false;
        }
        if p.kind() == "ambient_declaration" {
            // `declare global` is the keyword and a bare block, with no field names.
            for i in 0..p.child_count() {
                if p.child(i).is_some_and(|c| c.kind() == "global") {
                    return true;
                }
            }
            if let Some(declared) = p.named_child(0) {
                if declared.kind() == "module"
                    && declared.child_by_field_name("name").is_some_and(|n| n.kind() == "string")
                {
                    return true;
                }
            }
        }
        cur = p.parent();
    }
    false
}

/// isAmbientFunctionSignature (languages/typescript.ts): a bodiless
/// `function_signature` that is a function's declaration, not an overload of
/// an implementation that follows it — a `declare function`, one in a
/// `declare global` body, a declaration file's (`.d.ts`, `.d.mts`, `.d.cts`)
/// own, and one a declaration file's `declare module 'x'` body declares.
/// Never a namespace's (`declare namespace`, `module Foo {}`), nor one in an
/// ordinary module file's `declare module` body, an augmentation.
fn is_ambient_function_signature(node: Node, file_path: &str) -> bool {
    if node.kind() != "function_signature" {
        return false;
    }
    let lower = file_path.to_ascii_lowercase();
    let declaration_file = lower.ends_with(".d.ts") || lower.ends_with(".d.mts") || lower.ends_with(".d.cts");
    let mut ambient = false;
    let mut cur = node.parent();
    while let Some(p) = cur {
        match p.kind() {
            "internal_module" => return false,
            // `declare module 'x'`; `module Foo {}` is a namespace.
            "module" => {
                return declaration_file
                    && p.child_by_field_name("name").is_some_and(|n| n.kind() == "string");
            }
            "ambient_declaration" => ambient = true,
            _ => {}
        }
        cur = p.parent();
    }
    ambient || declaration_file
}

/// hasExportDeclaration: a statement that exports by name or by assignment
/// (`export {…}`, `export =`, `export default x`), not by declaring.
fn has_export_declaration(block: Node) -> bool {
    for statement in crate::walker::named_kids(block) {
        if statement.kind() == "export_statement" && statement.child_by_field_name("declaration").is_none() {
            return true;
        }
    }
    false
}
