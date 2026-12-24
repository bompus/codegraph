//! Rust-language extraction — a faithful port of `TreeSitterExtractor`'s rust
//! paths (src/extraction/tree-sitter.ts) plus languages/rust.ts. ("rustlang"
//! because `rust` alone collides with the kernel's own implementation
//! language.) Survey artifact: docs/design/rust-lang-kernel-port-checklist.md.
//!
//! Rust's shape quirks, mirrored exactly (bug-for-bug, all verified against
//! the TS reference):
//! - `isAsync` is dead code upstream: it scans DIRECT children for an `async`
//!   token, but the grammar nests it inside `function_modifiers` — every rust
//!   fn/method carries isAsync **false** (present-false, never absent).
//! - impl blocks push NO scope: members re-dispatch at file scope, so an impl
//!   associated `const` becomes a FILE-level `variable`, and the method↔owner
//!   `contains` edge is a source-order name scan (an impl ABOVE its struct
//!   gets no edge). The receiver (method QN prefix, `contains` owner,
//!   `implements` source) is the impl_item's `type` field via
//!   impl_type_name — both sides moved to the grammar's trait:/type: fields
//!   together in #1588 (the earlier positional scan qualified every
//!   parameterized impl's methods by the TRAIT).
//! - `const_item`/`static_item` ride the generic extractVariable fallback:
//!   kind is always `variable`, no signature, and EVERY direct `identifier`
//!   child mints a node (`const MAX: u32 = OTHER;` → two nodes, `MAX` + the
//!   phantom `OTHER`). Top-level initializer values are never body-walked.
//! - `mod_item` mints no module node and adds no QN prefix.
//! - Chained-call re-encode is scoped_identifier-gated (`Foo::new().bar()` →
//!   `Foo::new().bar`); a call through a field of the enclosing type keeps
//!   the owner-field shape (`self.inner.run()` → `self.inner.run`, #1585);
//!   a longer chain of fields and method calls on `self` or a name keeps
//!   that chain, calls as `name()` (`self.services.store.put()` →
//!   `self.services.store.put`, `self.store().put()` → `self.store().put`,
//!   #2836); other instance chains, parens, `?`, `.await`, and longer
//!   path-rooted chains collapse to the bare method name. A bare `self`
//!   receiver keeps `self.` (#1861). Turbofish callees drop their type
//!   arguments (`helper::<T>` → `helper`).
//! - `use` emits an import node named by the ROOT module (`crate`/`self`/…),
//!   one root `imports` ref, then one FULL-path `imports` ref per binding;
//!   `use x::*` (use_wildcard) emits nothing at all.
//! - Trait supertraits come only from `trait_bounds`; a scoped supertrait
//!   (`fmt::Debug`) matches no case and is silently dropped.
//! - Rocket `routes!`/`catchers!` are extracted ONLY inside function bodies,
//!   and only when the macro name is a bare identifier.
//! - A rust type alias emits NO ref to its aliased type (the shared code
//!   reads a `value` field; rust's field is `type`).
//! - An `attribute_item` between a doc comment and its item breaks the
//!   docstring sibling chain (`#[derive(..)]` kills the docstring).
//!
//! Files with parse errors are walked like any other (tree-sitter's recovery is canonical; buffers::parse_collapse_warning reports a collapsed parse).

mod declared_macros;
pub mod macro_calls;
mod uses;
mod refs;
use crate::buffers::{
    node_kind_index, Arena, BindingRow, BoolFlags, EmitOut,
    NodeRow, RefRow, Tables, BINDING_IMPORT, EXPORT_NONE, EXPORT_PUBLIC, FLAG_IS_ASYNC,
    FLAG_IS_EXPORTED, NONE, NONE_STR,
};
use crate::walker::named_kids;
use crate::walker::{Scope, ValueScope, Cand, scope_qualified_name};
use crate::textutil::{is_builtin_type, is_literal_receiver};
use crate::docstring::preceding_docstring;
use crate::ids;
use crate::textutil as util;
use std::collections::{HashMap, HashSet};
use tree_sitter::Node;




#[derive(Default)]
struct Extra {
    docstring: Option<String>,
    decorators: Option<String>,
    signature: Option<String>,
    return_type: Option<String>,
    qualified_name: Option<String>,
    visibility: Option<u8>,
    is_exported: Option<bool>,
    is_async: Option<bool>,
}




pub struct Walker<'t> {
    src: &'t str,
    file_path: &'t str,
    cols: util::Cols,
    arena: Arena,
    node_id_allocator: ids::NodeIdAllocator,
    tables: Tables,
    stack: Vec<Scope>,
    /// Type-like rows (struct/union/class/enum/trait) by name, in creation
    /// order: the TS owner lookups scan `this.nodes` for the FIRST
    /// earlier-in-file match of a kind set.
    type_rows: HashMap<String, Vec<(u32, &'static str)>>,
    node_ids: Vec<String>,
    defined_fn_names: HashSet<String>,
    imported_names: HashSet<String>,
    fn_ref_cands: Vec<Cand>,
    /// Those read in a macro's arguments: they queue behind the tree's own.
    macro_fn_ref_cands: Vec<Cand>,
    fs_values: HashMap<String, u32>,
    fs_value_counts: HashMap<String, u32>,
    value_scopes: Vec<ValueScope<'t>>,
    /// Markdown path refs already emitted — see markdown_refs_impl! (lib.rs).
    md_ref_keys: HashSet<String>,
    /// What expression macros' arguments use, by where the macro starts.
    macro_refs: HashMap<usize, Vec<macro_calls::MacroRef>>,
}

impl<'t> Walker<'t> {
    /// The first row named `name` whose kind is in `kinds`.
    fn first_type_row(&self, name: &str, kinds: &[&str]) -> Option<u32> {
        self.type_rows.get(name)?.iter().find(|(_, k)| kinds.contains(k)).map(|(row, _)| *row)
    }

    pub fn new(src: &'t str, file_path: &'t str) -> Self {
        Walker {
            src,
            file_path,
            cols: util::Cols::new(src),
            arena: Arena::default(),
            node_id_allocator: ids::NodeIdAllocator::default(),
            tables: Tables::default(),
            stack: Vec::new(),
            type_rows: HashMap::new(),
            node_ids: Vec::new(),
            defined_fn_names: HashSet::new(),
            imported_names: HashSet::new(),
            fn_ref_cands: Vec::new(),
            macro_fn_ref_cands: Vec::new(),
            fs_values: HashMap::new(),
            fs_value_counts: HashMap::new(),
            value_scopes: Vec::new(),
            md_ref_keys: HashSet::new(),
            macro_refs: HashMap::new(),
        }
    }
}

pub fn extract(file_path: &str, source: &str) -> Result<EmitOut, String> {
    let t0 = std::time::Instant::now();
    let tree = crate::langs::parse("rust", source)?;

    let mut w = Walker::new(source, file_path);
    for r in macro_calls::refs(&w, &tree) {
        w.macro_refs.entry(r.macro_start).or_default().push(r);
    }

    let line_count = source.bytes().filter(|b| *b == b'\n').count() as u32 + 1;
    let base_name = crate::buffers::push_file_node(&mut w.arena, &mut w.tables, file_path, line_count);
    w.node_ids.push(ids::file_node_id(file_path));
    w.stack.push(Scope { row: 0, kind: "file", name: base_name.to_string() });

    w.visit_node(tree.root_node());
    let macro_values = std::mem::take(&mut w.macro_fn_ref_cands);
    w.fn_ref_cands.extend(macro_values);
    w.flush_fn_ref_candidates();
    w.flush_value_refs(tree.root_node());
    w.stack.pop();

    Ok(crate::buffers::finish(w.arena, w.tables, tree.root_node().has_error(), file_path, t0))
}

impl<'t> Walker<'t> {
    markdown_refs_impl!();

    walker_pos_impl!();

    inside_class_like_impl!("class" | "struct" | "union" | "interface" | "trait" | "enum" | "module");

    push_ref_impl!();

    fn create_node(&mut self, kind: &'static str, name: &str, node: Node<'t>, extra: Extra) -> Option<u32> {
        if name.is_empty() {
            return None;
        }
        let start_line = self.line_of(node);
        let column = self.col_of(node);
        let id = self.node_id_allocator.generate(self.file_path, kind, name, start_line, column);
        let end_line = node.end_position().row as u32 + 1;

        let qualified = extra.qualified_name.unwrap_or_else(|| scope_qualified_name(&self.stack, name));

        let mut flags = BoolFlags::default();
        if let Some(v) = extra.is_exported {
            flags.set(FLAG_IS_EXPORTED, v);
        }
        if let Some(v) = extra.is_async {
            flags.set(FLAG_IS_ASYNC, v);
        }
        let name_ref = self.arena.put(name);
        let qn_ref = self.arena.put(&qualified);
        let id_ref = self.arena.put(&id);
        let doc_ref = self.arena.put_opt(extra.docstring.as_deref());
        let sig_ref = self.arena.put_opt(extra.signature.as_deref());
        let decorators_ref = self.arena.put_opt(extra.decorators.as_deref());
        let ret_ref = self.arena.put_opt(extra.return_type.as_deref());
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
            decorators: decorators_ref,
            type_parameters: NONE_STR,
            return_type: ret_ref,
            extra_json: NONE_STR,
        });
        if matches!(kind, "struct" | "union" | "class" | "enum" | "trait") {
            self.type_rows.entry(name.to_string()).or_default().push((row, kind));
        }
        self.node_ids.push(id);

        let parent_row = self.top_row();
        self.tables.push_contains(parent_row, row);

        if kind == "function" || kind == "method" {
            self.defined_fn_names.insert(name.to_string());
        }
        // captureValueRefScope: rust consts are kind `variable` — still targets.
        let target_kind_ok = kind == "constant" || kind == "variable";
        if target_kind_ok
            && util::utf16_len(name) >= 3
            && util::has_upper_or_underscore().is_match(name)
        {
            let parent_ok = self
                .stack
                .last()
                .map(|s| matches!(s.kind, "file" | "class" | "module" | "struct" | "union" | "enum"))
                .unwrap_or(false);
            if parent_ok {
                self.fs_values.insert(name.to_string(), row);
                *self.fs_value_counts.entry(name.to_string()).or_insert(0) += 1;
            }
        }
        if matches!(kind, "function" | "method" | "constant" | "variable") {
            self.value_scopes.push(ValueScope { row, node, name: name.to_string() });
        }
        Some(row)
    }

    extract_name_impl!();

    /// rustExtractor.getSignature: raw params text + ` -> ` + raw return type.
    fn signature_of(&self, node: Node) -> Option<String> {
        let params = node.child_by_field_name("parameters")?;
        let mut sig = self.text(params).to_string();
        if let Some(rt) = node.child_by_field_name("return_type") {
            sig.push_str(" -> ");
            sig.push_str(self.text(rt));
        }
        Some(sig)
    }

    /// rustExtractor.getVisibility: direct `visibility_modifier` child whose
    /// text contains `pub` → public, else private; none → private.
    fn visibility_of(&self, node: Node) -> u8 {
        for i in 0..node.child_count() {
            if let Some(c) = node.child(i) {
                if c.kind() == "visibility_modifier" {
                    return if self.text(c).contains("pub") { 1 } else { 2 };
                }
            }
        }
        2 // private — Rust defaults to private
    }

    /// extractRustReturnType (languages/rust.ts:14).
    fn return_type_of(&self, node: Node) -> Option<String> {
        let mut rt = node.child_by_field_name("return_type")?;
        if rt.kind() == "reference_type" {
            rt = named_kids(rt)
                .find(|c| matches!(c.kind(), "type_identifier" | "scoped_type_identifier" | "generic_type"))
                .unwrap_or(rt);
        }
        if matches!(rt.kind(), "primitive_type" | "unit_type" | "tuple_type") {
            return None;
        }
        let text = self.text(rt).trim();
        let stripped = crate::textutil::generic_args_re().replace_all(text, "");
        let last = stripped.rsplit("::").next().unwrap_or("").trim();
        if last.is_empty() || !crate::textutil::ascii_ident_re().is_match(last) {
            return None;
        }
        Some(if last == "Self" { "self".to_string() } else { last.to_string() })
    }

    /// rustImplTypeName (languages/rust.ts) — the implementing type's simple
    /// name for an impl block, from the grammar's `type` field (#1588):
    /// `impl<T> Tr for G<T>` / `impl<'a> Iterator for Parents<'a>` /
    /// `impl Tr for &Foo` / `impl Tr for m::Foo` → `G` / `Parents` / `Foo` /
    /// `Foo`. Shapes naming no single type (tuple, `dyn Tr`, pointer,
    /// primitive, fn type…) → None. Mirrored byte-for-byte — change both.
    fn impl_type_name(&self, ty: Option<Node>) -> Option<String> {
        stack_guard!();
        let ty = ty?;
        match ty.kind() {
            "type_identifier" | "identifier" => Some(self.text(ty).to_string()),
            "generic_type" => self.impl_type_name(ty.child_by_field_name("type")),
            "scoped_type_identifier" | "scoped_identifier" => {
                self.impl_type_name(ty.child_by_field_name("name"))
            }
            "reference_type" => self.impl_type_name(ty.child_by_field_name("type")),
            _ => None,
        }
    }

    /// rustExtractor.getReceiverType: parent-walk to the nearest impl_item and
    /// read its `type` field (impl_type_name). The pre-#1588 rule took the
    /// LAST direct type_identifier child, which for `impl Trait for Generic<T>`
    /// was the TRAIT — so every parameterized impl's methods were qualified by
    /// the trait.
    fn receiver_type_of(&self, node: Node) -> Option<String> {
        let mut parent = node.parent();
        while let Some(p) = parent {
            if p.kind() == "impl_item" {
                return self.impl_type_name(p.child_by_field_name("type"));
            }
            parent = p.parent();
        }
        None
    }

    fn impl_item_owner(&self, node: Node) -> Option<String> {
        let list = node.parent().filter(|p| p.kind() == "declaration_list")?;
        let imp = list.parent().filter(|p| p.kind() == "impl_item")?;
        let mut ty = imp.child_by_field_name("type")?;
        while ty.kind() == "reference_type" {
            ty = ty.child_by_field_name("type")?;
        }
        self.impl_type_name(Some(ty)).or_else(|| {
            let words: Vec<&str> =
                self.text(ty).split([' ', '\t', '\r', '\n']).filter(|w| !w.is_empty()).collect();
            Some(words.join(" "))
        })
    }

    // --- visitNode ------------------------------------------------------------

    fn visit_node(&mut self, node: Node<'t>) {
        stack_guard!();
        let kind = node.kind();
        let mut skip_children = false;

        self.maybe_capture_fn_refs(node);
        let md_owner = self.top_row();
        self.markdown_refs_from_string(node, md_owner);

        if matches!(kind, "function_item" | "function_signature_item") {
            self.extract_fn_or_method(node);
            skip_children = true;
        } else if kind == "trait_item" {
            self.extract_interface(node);
            skip_children = true;
        } else if kind == "struct_item" {
            self.extract_aggregate(node, "struct");
            skip_children = true;
        } else if kind == "union_item" {
            self.extract_aggregate(node, "union");
            skip_children = true;
        } else if kind == "enum_item" {
            self.extract_enum(node);
            skip_children = true;
        } else if kind == "type_item" {
            self.extract_type_alias(node);
            // extractTypeAlias returns false for rust (plain alias) — children
            // are visited (nothing in them has a branch).
        } else if matches!(kind, "let_declaration" | "const_item" | "static_item")
            && !self.inside_class_like()
        {
            // Inside a class-like scope the gate fails and the else-ladder
            // falls through with children VISITED — a trait const's value
            // expression emits calls refs from the trait node.
            let walked = self.extract_variable(node);
            self.scan_fn_ref_subtree(node, 0, &walked);
            skip_children = true;
        } else if kind == "use_declaration" {
            self.extract_import(node);
            self.emit_use_bindings(node);
            // importTypes branch never sets skipChildren.
        } else if kind == "call_expression" {
            self.extract_call(node);
        } else if kind == "macro_invocation" {
            self.extract_macro_arg_refs(node);
        } else if kind == "struct_expression" {
            self.extract_instantiation(node);
        } else if kind == "impl_item" {
            // Emits the implements back-reference; skipChildren stays false so
            // the declaration_list is visited at FILE scope (impl pushes
            // nothing on the stack).
            self.extract_rust_impl_item(node);
        }

        if !skip_children {
            for c in named_kids(node) {
                self.visit_node(c);
            }
        }
    }

    // --- extractors --------------------------------------------------------------

    /// extractFunction/extractMethod, decision resolved once: method iff a
    /// receiver is found (fn inside an impl — including a NESTED fn inside an
    /// impl method's body, whose parent walk passes through the outer fn) or
    /// the stack top is class-like (trait members).
    fn extract_fn_or_method(&mut self, node: Node<'t>) {
        stack_guard!();
        let receiver = self.receiver_type_of(node);
        let as_method = receiver.is_some() || self.inside_class_like();

        let name = self.extract_name(node);
        if name == "<anonymous>" {
            if let Some(body) = node.child_by_field_name("body") {
                self.visit_for_calls_and_structure(body, None);
            }
            return;
        }

        // Match the generic extractor's sibling-attribute handling for Tauri commands.
        let mut decorators = None;
        if node.kind() == "function_item" {
            let mut sibling = node.prev_named_sibling();
            while let Some(item) = sibling {
                match item.kind() {
                    "line_comment" | "block_comment" => {},
                    "attribute_item" => {
                        let name = item.named_child(0).and_then(|a| a.named_child(0));
                        if let Some(name) = name {
                            let text: String = self.src[name.byte_range()].chars()
                                .filter(|c| !c.is_whitespace()).collect();
                            if text == "tauri::command" {
                                decorators = Some("tauri::command".to_string());
                                break;
                            }
                        }
                    },
                    _ => break,
                }
                sibling = item.prev_named_sibling();
            }
        }
        let extra = Extra {
            decorators,
            docstring: preceding_docstring(node, self.src),
            signature: self.signature_of(node),
            visibility: Some(self.visibility_of(node)),
            // isAsync hook exists but never finds a direct `async` child (it
            // nests in function_modifiers) — present-false on every node.
            is_async: Some(false),
            return_type: self.return_type_of(node),
            qualified_name: receiver.as_ref().map(|r| format!("{r}::{name}")),
            ..Extra::default() // isExported hook absent → flag not set
        };
        let kind: &'static str = if as_method { "method" } else { "function" };
        let Some(row) = self.create_node(kind, &name, node, extra) else { return };

        // Contains edge from the owner: receiver present AND not class-like —
        // FIRST earlier-in-file struct/class/enum/trait of the receiver's name.
        if as_method && !self.inside_class_like() {
            if let Some(receiver) = &receiver {
                let owner_row =
                    self.first_type_row(receiver, &["struct", "union", "class", "enum", "trait"]);
                if let Some(owner_row) = owner_row {
                    self.tables.push_contains(owner_row, row);
                }
            }
        }

        self.extract_type_annotations(node, row);
        self.stack.push(Scope { row, kind, name });
        if let Some(body) = node.child_by_field_name("body") {
            self.visit_for_calls_and_structure(body, None);
        }
        self.stack.pop();
    }

    /// extractInterface — kind `trait` (interfaceKind), inheritance from
    /// trait_bounds, body children visited with the trait pushed.
    fn extract_interface(&mut self, node: Node<'t>) {
        stack_guard!();
        let name = self.extract_name(node);
        let extra = Extra {
            docstring: preceding_docstring(node, self.src),
            ..Extra::default() // no visibility/isExported on the interface path
        };
        let Some(row) = self.create_node("trait", &name, node, extra) else { return };
        self.extract_inheritance(node, row);

        self.stack.push(Scope { row, kind: "trait", name });
        let body = node.child_by_field_name("body").unwrap_or(node);
        for c in named_kids(body) {
            self.visit_node(c);
        }
        self.stack.pop();
    }

    /// Extract a Rust struct or union — the body field is OPTIONAL. A unit
    /// struct (`struct U;`) has no body and is still a complete definition,
    /// so it mints a node with no members; tuple structs' ordered_field_declaration_list
    /// is a body. Mirrors the TS reference's `allowBodilessStruct`.
    fn extract_aggregate(&mut self, node: Node<'t>, kind: &'static str) {
        stack_guard!();
        let name = self.extract_name(node);
        let extra = Extra {
            docstring: preceding_docstring(node, self.src),
            visibility: Some(self.visibility_of(node)),
            ..Extra::default()
        };
        let Some(row) = self.create_node(kind, &name, node, extra) else { return };
        self.extract_inheritance(node, row);

        // Unit structs have no body to walk — the node itself is the whole
        // definition.
        let Some(body) = node.child_by_field_name("body") else { return };

        self.stack.push(Scope { row, kind, name });
        for c in named_kids(body) {
            self.visit_node(c);
        }
        self.stack.pop();
    }

    /// extractEnum — body required; enum_variant children → enum_member nodes
    /// (name field only, payloads never walked); other children re-dispatched.
    fn extract_enum(&mut self, node: Node<'t>) {
        stack_guard!();
        let Some(body) = node.child_by_field_name("body") else { return };
        let name = self.extract_name(node);
        let extra = Extra {
            docstring: preceding_docstring(node, self.src),
            visibility: Some(self.visibility_of(node)),
            ..Extra::default()
        };
        let Some(row) = self.create_node("enum", &name, node, extra) else { return };
        self.extract_inheritance(node, row);

        self.stack.push(Scope { row, kind: "enum", name });
        for i in 0..body.named_child_count() {
            let Some(c) = body.named_child(i) else { continue };
            if c.kind() == "enum_variant" {
                if let Some(name_node) = c.child_by_field_name("name") {
                    let vname = self.text(name_node).to_string();
                    self.create_node("enum_member", &vname, c, Extra::default());
                }
            } else {
                self.visit_node(c);
            }
        }
        self.stack.pop();
    }

    /// extractTypeAlias — plain `type_alias` node. QUIRK: the alias-value ref
    /// walk reads a `value` field; rust type_item's field is `type` → no ref
    /// to the aliased type. Returns children-visited (false) like the TS.
    fn extract_type_alias(&mut self, node: Node<'t>) {
        let name = self.extract_name(node);
        if name == "<anonymous>" {
            return;
        }
        let extra = Extra {
            docstring: preceding_docstring(node, self.src),
            // Private unless `pub` (any form), as the wasm walker reads it:
            // the resolver keeps a private alias to its own module.
            visibility: Some(self.visibility_of(node)),
            qualified_name: self.impl_item_owner(node).map(|o| format!("{o}::{name}")),
            ..Extra::default()
        };
        self.create_node("type_alias", &name, node, extra);
    }

    /// extractVariable's generic fallback: kind is ALWAYS `variable` (no
    /// isConst hook), every direct `identifier` child mints a node positioned
    /// at the CHILD, docstring shared, isExported present-false, no signature,
    /// and the initializer value is never body-walked.
    fn extract_variable(&mut self, node: Node<'t>) -> Vec<usize> {
        let docstring = preceding_docstring(node, self.src);
        let name_field = node.child_by_field_name("name");
        let owner = self.impl_item_owner(node);
        let value = node.child_by_field_name("value");
        let mut declared: Option<(u32, String)> = None;
        for i in 0..node.named_child_count() {
            let Some(child) = node.named_child(i) else { continue };
            // `const MAX: u32 = OTHER` reads OTHER; it declares nothing.
            if child.kind() != "identifier" || value.is_some_and(|v| v.id() == child.id()) {
                continue;
            }
            let name = self.text(child).to_string();
            if !name.is_empty() {
                let row = self.create_node(
                    "variable",
                    &name,
                    child,
                    Extra {
                        docstring: docstring.clone(),
                        is_exported: Some(false),
                        qualified_name: owner.as_ref().map(|o| format!("{o}::{name}")),
                        ..Extra::default()
                    },
                );
                if let (Some(row), Some(nf)) = (row, name_field) {
                    if child.start_byte() == nf.start_byte() {
                        declared = Some((row, name));
                    }
                }
            }
        }
        // Walk the initializer ATTRIBUTED to the declared symbol (#693):
        // `const N: usize = compute()` and
        // `static REGISTRY: Lazy<T> = Lazy::new(|| build())` dropped every call
        // inside the initializer, so a handler table or a lazily-built
        // singleton linked to nothing.
        let mut walked = Vec::new();
        if let Some(value) = value {
            match declared {
                Some((row, name)) => {
                    self.stack.push(Scope { row, kind: "variable", name });
                    self.visit_for_calls_and_structure(value, None);
                    self.stack.pop();
                    walked.push(value.id());
                }
                None => self.visit_for_calls_and_structure(value, None),
            }
        }
        walked
    }

    /// extractCall — the rust paths of the generic else-branch (4312+).
    fn extract_call(&mut self, node: Node<'t>) {
        if let (false, Some(name)) = (self.stack.is_empty(), self.call_name(node)) {
            self.push_ref_at(self.top_row(), &name, crate::buffers::EDGE_CALLS, node);
        }
    }

    fn call_name(&self, node: Node<'_>) -> Option<String> {
        let func = node
            .child_by_field_name("function")
            .or_else(|| node.named_child(0));
        // A turbofish — `s.get::<u32>()`, `helper::<u8>()`,
        // `Store::with_capacity::<u8>(1)` — calls the function it wraps: its
        // type arguments are no part of the callee's name. Mirrors
        // TreeSitterExtractor.extractCall.
        let func = func.map(unwrap_generic_function);
        let mut callee_name = String::new();

        if let Some(func) = func {
            if func.kind() == "field_expression" {
                let property = func
                    .child_by_field_name("property")
                    .or_else(|| func.child_by_field_name("field"))
                    .or_else(|| func.named_child(1));
                if let Some(property) = property {
                    let method_name = self.text(property);
                    let receiver = func
                        .child_by_field_name("object")
                        .or_else(|| func.child_by_field_name("operand"))
                        .or_else(|| func.child_by_field_name("argument"))
                        .or_else(|| func.named_child(0));
                    if let Some(r) = receiver {
                        if is_literal_receiver(r.kind()) {
                            return None; // emit NOTHING (#1230)
                        }
                    }
                    if let Some(r) = receiver {
                        match r.kind() {
                            // rust `self` is node kind `self`, NOT `identifier` —
                            // it dodges this branch and falls to the bare-name
                            // fallthrough (same net effect as SKIP_RECEIVERS).
                            "identifier" | "simple_identifier" | "field_identifier" => {
                                let receiver_name = self.text(r);
                                if !matches!(receiver_name, "self" | "this" | "cls" | "super") {
                                    callee_name = format!("{receiver_name}.{method_name}");
                                } else {
                                    callee_name = method_name.to_string();
                                }
                            }
                            "call_expression" => {
                                // Chained-call re-encode: an associated-
                                // function chain (`Foo::new().bar()`, inner
                                // callee a scoped_identifier). A chain of
                                // fields and method calls on `self` or a name
                                // (`self.store().put()`, #2836) keeps that
                                // chain; any other instance chain the bare
                                // method name.
                                let inner_fn = r.child_by_field_name("function").map(unwrap_generic_function);
                                let reencode =
                                    inner_fn.map(|f| f.kind() == "scoped_identifier").unwrap_or(false);
                                if reencode {
                                    let inner: String = self
                                        .text(inner_fn.unwrap())
                                        .replace("->", ".")
                                        .chars()
                                        .filter(|c| !c.is_whitespace())
                                        .collect();
                                    let inner = strip_turbofish(&inner);
                                    callee_name = format!("{inner}().{method_name}");
                                } else if let Some(chain) = receiver_chain(r, self.src) {
                                    callee_name = format!("{chain}.{method_name}");
                                } else {
                                    callee_name = method_name.to_string();
                                }
                            }
                            "field_expression" => {
                                // `self.<field>.<method>()` — a call through a
                                // field of the enclosing type (#1585): keep the
                                // `self.` prefix so the resolver can type the
                                // field from the owner struct's declaration
                                // (or leave it unresolved). A longer chain of
                                // fields and method calls on `self` or a name
                                // (`self.services.store.put()`, `vis.map.get()`,
                                // #2836) keeps that chain; any other
                                // field_expression receiver the bare name.
                                let base = r.child_by_field_name("value");
                                let field = r.child_by_field_name("field");
                                match (base, field) {
                                    (Some(b), Some(f))
                                        if b.kind() == "self" && f.kind() == "field_identifier" =>
                                    {
                                        let field_name = self.text(f);
                                        callee_name = format!("self.{field_name}.{method_name}");
                                    }
                                    _ => {
                                        callee_name = match receiver_chain(r, self.src) {
                                            Some(chain) => format!("{chain}.{method_name}"),
                                            None => method_name.to_string(),
                                        }
                                    }
                                }
                            }
                            // `self.method()` — keep the `self.` prefix so the
                            // resolver can read the owner off the calling
                            // method's qualified name and resolve the method on
                            // THAT type, instead of matching a bare name by file
                            // proximity (#1861). Mirrors the wasm extractor.
                            "self" => {
                                callee_name = format!("self.{method_name}");
                            }
                            _ => {
                                // parenthesized, await_expression — bare method
                                // name.
                                callee_name = method_name.to_string();
                            }
                        }
                    } else {
                        callee_name = method_name.to_string();
                    }
                }
            } else if matches!(func.kind(), "scoped_identifier" | "scoped_call_expression") {
                // A path's turbofish is no part of the name either
                // (`Vec::<u8>::with_capacity` → `Vec::with_capacity`).
                callee_name = strip_turbofish(self.text(func));
            } else {
                // identifier (a turbofish was unwrapped above).
                callee_name = self.text(func).to_string();
            }
        }

        // Parenthesized-callee normalization — `(f)(x)` → `f`.
        if let Some(c) = util::paren_conversion().captures(&callee_name) {
            callee_name = c[1].to_string();
        }
        (!callee_name.is_empty()).then_some(callee_name)
    }

    /// Retain the Rust constructor path so an enum variant keeps its owner.
    /// Generic arguments do not participate in declaration lookup.
    fn extract_instantiation(&mut self, node: Node<'t>) {
        let ctor = node
            .child_by_field_name("constructor")
            .or_else(|| node.child_by_field_name("type"))
            .or_else(|| node.child_by_field_name("name"))
            .or_else(|| node.named_child(0));
        let Some(ctor) = ctor else { return };

        let class_name = crate::textutil::generic_args_re().replace_all(self.text(ctor), "");
        let class_name = class_name.trim().trim_end_matches("::");

        if !class_name.is_empty() {
            let from = self.top_row();
            self.push_ref_at(from, class_name, crate::buffers::EDGE_INSTANTIATES, node);
        }
    }

    fn extract_macro_arg_refs(&mut self, node: Node<'t>) {
        let from = self.top_row();
        for r in self.macro_refs.remove(&node.start_byte()).unwrap_or_default() {
            if r.kind == crate::buffers::FUNCTION_REF_CODE {
                let at = node.descendant_for_byte_range(r.start, r.start);
                self.macro_fn_ref_cands.extend(at.and_then(|at| Cand::at(from, r.name, at)));
                continue;
            }
            let (line, column) = self.cols.position(self.src, r.start);
            self.push_ref(from, &r.name, r.kind, line, column);
        }
    }

    /// extractRustRouteMacro — body-walker-only; bare `routes`/`catchers`
    /// identifiers only (`rocket::routes![…]` is skipped); identifier runs in
    /// the token tree join with `::`, flushed on `,` and at end.
    fn extract_rust_route_macro(&mut self, node: Node<'t>) {
        let Some(macro_name) = node.named_child(0) else { return };
        let name = self.text(macro_name);
        if name != "routes" && name != "catchers" {
            return;
        }
        let token_tree = named_kids(node)
            .find(|c| c.kind() == "token_tree");
        let Some(token_tree) = token_tree else { return };
        let from = self.top_row();
        let refs_kind = crate::buffers::EDGE_REFERENCES;

        let mut parts: Vec<&str> = Vec::new();
        let mut line = 0u32;
        let mut column_byte = 0usize;
        let mut row = 0usize;
        macro_rules! flush {
            () => {
                if !parts.is_empty() {
                    let joined = parts.join("::");
                    let column = self.cols.col(self.src, row, column_byte);
                    let name_ref = self.arena.put(&joined);
                    self.tables.push_ref(&RefRow {
                        from_idx: from,
                        kind: refs_kind,
                        line,
                        column,
                        reference_name: name_ref,
                        candidates: NONE_STR,
                        from_id_str: NONE_STR,
                    });
                    parts.clear();
                }
            };
        }
        for i in 0..token_tree.child_count() {
            let Some(t) = token_tree.child(i) else { continue };
            if t.kind() == "identifier" {
                if parts.is_empty() {
                    line = t.start_position().row as u32 + 1;
                    column_byte = t.start_byte();
                    row = t.start_position().row;
                }
                parts.push(self.text(t));
            } else if t.kind() == "," {
                flush!();
            }
        }
        flush!();
    }

    /// extractInheritance — the rust-reachable cases: trait_bounds
    /// (supertraits; a scoped `fmt::Debug` bound matches NO case and is
    /// dropped) and the field_declaration_list recursion. The TS Go-embedding
    /// check on field_declaration is gated to Go (and was inert here anyway —
    /// every rust field has a field_identifier).
    fn extract_inheritance(&mut self, node: Node<'t>, class_row: u32) {
        stack_guard!();
        let extends_kind = crate::buffers::EDGE_EXTENDS;
        for i in 0..node.named_child_count() {
            let Some(child) = node.named_child(i) else { continue };
            match child.kind() {
                "trait_bounds" => {
                    for j in 0..child.named_child_count() {
                        let Some(bound) = child.named_child(j) else { continue };
                        let type_node: Option<Node> = match bound.kind() {
                            "type_identifier" => Some(bound),
                            "generic_type" => named_kids(bound)
                                .find(|c| c.kind() == "type_identifier"),
                            "higher_ranked_trait_bound" => {
                                let generic = named_kids(bound)
                                    .find(|c| c.kind() == "generic_type");
                                generic
                                    .and_then(|g| {
                                        named_kids(g)
                                            .find(|c| c.kind() == "type_identifier")
                                    })
                                    .or_else(|| {
                                        named_kids(bound)
                                            .find(|c| c.kind() == "type_identifier")
                                    })
                            }
                            _ => None, // scoped_type_identifier: dropped (quirk)
                        };
                        if let Some(tn) = type_node {
                            let name = self.text(tn).to_string();
                            self.push_ref_at(class_row, &name, extends_kind, tn);
                        }
                    }
                }
                "field_declaration_list" | "class_heritage" => {
                    self.extract_inheritance(child, class_row);
                }
                _ => {}
            }
        }
    }

    /// extractRustImplItem — `impl Trait for Type` back-reference from the
    /// grammar's `trait` / `type` fields (#1588; an inherent impl has no
    /// `trait` field and emits nothing). Target = FIRST earlier node of kind
    /// struct/union/enum/class (never trait) named by impl_type_name; ref FROM
    /// the type's node, named by the trait's full text (scoped path / generic
    /// args kept), at the trait node's position.
    fn extract_rust_impl_item(&mut self, node: Node<'t>) {
        let Some(trait_node) = node.child_by_field_name("trait") else {
            return;
        };
        let trait_name = self.text(trait_node).to_string();
        let Some(type_name) = self.impl_type_name(node.child_by_field_name("type")) else {
            return;
        };

        let target_row = self.first_type_row(&type_name, &["struct", "union", "enum", "class"]);
        if let Some(target_row) = target_row {
            self.push_ref_at(target_row, &trait_name, crate::buffers::EDGE_IMPLEMENTS, trait_node);
        }
    }

    /// extractTypeAnnotations — parameters + return_type subtrees, one
    /// `references` ref per type_identifier leaf not in BUILTIN_TYPES. (The
    /// TS hook's trailing `type_annotation` lookup is omitted: the rust
    /// grammar has no such node.)
    fn extract_type_annotations(&mut self, node: Node<'t>, from_row: u32) {
        if let Some(params) = node.child_by_field_name("parameters") {
            self.extract_type_refs_from_subtree(params, from_row);
        }
        if let Some(ret) = node.child_by_field_name("return_type") {
            self.extract_type_refs_from_subtree(ret, from_row);
        }
    }

    type_refs_from_subtree_impl!();

    // --- visitFunctionBody -----------------------------------------------------


    /// `parent` is `node`'s parent, handed down by the walk (None at a body's
    /// root): `Node::parent()` walks down from the tree's root on every call.
    fn visit_for_calls_and_structure(&mut self, node: Node<'t>, parent: Option<Node<'t>>) {
        stack_guard!();
        let kind = node.kind();
        self.maybe_capture_fn_refs(node);
        let md_owner = self.top_row();
        self.markdown_refs_from_string(node, md_owner);

        // Rocket route macros: handler paths live in a raw token tree.
        if kind == "macro_invocation" {
            self.extract_rust_route_macro(node);
            self.extract_macro_arg_refs(node);
        }

        if kind == "call_expression" {
            self.extract_call(node);
        } else if kind == "struct_expression" {
            self.extract_instantiation(node);
        }
        self.extract_static_member_ref(node, parent);

        // Nested NAMED fns become their own nodes (a nested fn inside an impl
        // method walks up to the impl and indexes as a METHOD).
        if matches!(kind, "function_item" | "function_signature_item") {
            let name = self.extract_name(node);
            if name != "<anonymous>" {
                self.extract_fn_or_method(node);
                return;
            }
        }

        // Structural nodes inside bodies.
        if kind == "struct_item" {
            self.extract_aggregate(node, "struct");
            return;
        }
        if kind == "union_item" {
            self.extract_aggregate(node, "union");
            return;
        }
        if kind == "enum_item" {
            self.extract_enum(node);
            return;
        }
        if kind == "trait_item" {
            self.extract_interface(node);
            return;
        }
        // A `use` inside a body emits binding rows only — import nodes and
        // `imports` refs are module-level (visit_node) contributions.
        if kind == "use_declaration" {
            self.emit_use_bindings(node);
            return;
        }

        for c in named_kids(node) {
            self.visit_for_calls_and_structure(c, Some(node));
        }
    }

    /// extractStaticMemberRef — the rust branch (#2328): an enum variant
    /// written as a path (`Mode::A`, `mode::Mode::B`, a `Mode::C(x)` /
    /// `Mode::D { .. }` pattern, `Self::A` in an impl) references the receiver
    /// — the segment before the member, at the place it is written; the
    /// resolver keeps it only on an enum that declares the member. A lowercase
    /// receiver (module) or member (fn), a call's callee or a struct literal's
    /// name (both already linked to their member), a path's prefix and a `use`
    /// tree emit nothing. Mirrored byte-for-byte — change both.
    fn extract_static_member_ref(&mut self, node: Node<'t>, parent: Option<Node<'t>>) {
        if let (false, Some((name, at))) = (self.stack.is_empty(), self.static_member(node, parent)) {
            self.push_ref_at(self.top_row(), &name, crate::buffers::EDGE_REFERENCES, at);
        }
    }

    fn static_member<'n>(&self, node: Node<'n>, parent: Option<Node<'n>>) -> Option<(String, Node<'n>)> {
        let kind = node.kind();
        if kind != "scoped_identifier" && kind != "scoped_type_identifier" {
            return None;
        }
        // Looked up only at a body's root (a `const X: M = M::A;` value).
        let parent = parent.or_else(|| node.parent())?;
        let member_path = if kind == "scoped_identifier" {
            !matches!(
                parent.kind(),
                "scoped_identifier"
                    | "scoped_type_identifier"
                    | "use_declaration"
                    | "use_list"
                    | "scoped_use_list"
                    | "use_as_clause"
                    | "use_wildcard"
            )
        } else {
            parent.kind() == "struct_pattern"
        };
        if !member_path {
            return None;
        }
        if parent.kind() == "call_expression"
            && parent.child_by_field_name("function").map(|f| f.start_byte()) == Some(node.start_byte())
        {
            return None;
        }
        self.variant_owner(node)
    }

    /// The enum an enum variant's path names, and where: `Mode` in `m::Mode::A`.
    fn variant_owner<'n>(&self, node: Node<'n>) -> Option<(String, Node<'n>)> {
        let member = node.child_by_field_name("name")?;
        let mut recv = node.child_by_field_name("path");
        if let Some(r) = recv {
            if r.kind() == "scoped_identifier" {
                recv = r.child_by_field_name("name");
            }
        }
        let recv = recv?;
        if recv.kind() != "identifier" || !self.text(member).starts_with(|c: char| c.is_ascii_uppercase()) {
            return None;
        }
        let mut text = self.text(recv).to_string();
        if text == "Self" {
            text = self.receiver_type_of(node).unwrap_or_default();
        }
        util::capitalized_re().is_match(&text).then_some((text, recv))
    }

    // --- fn refs (RUST_SPEC) ----------------------------------------------------

    flush_fn_ref_candidates_impl!();

    // --- value refs -------------------------------------------------------------

}





fn unwrap_generic_function(func: Node<'_>) -> Node<'_> {
    if func.kind() == "generic_function" {
        func.child_by_field_name("function").unwrap_or(func)
    } else {
        func
    }
}

/// The most links a receiver chain is kept with (receiver_chain).
const RECEIVER_CHAIN_MAX_LINKS: usize = 16;

fn is_rust_ident(s: &str) -> bool {
    let mut chars = s.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// The receiver chain a method call is written on, when it is fields and
/// method calls on `self` or on a name: `self.services.store`,
/// `self.store()`, `vis.map`, `self.0`, `x.get::<u8>(1)` — each field by its
/// name or index, each call as `name()`, its arguments and turbofish
/// dropped. None for any other receiver (a path's call, a literal,
/// parentheses, `?`, `.await`, an index, a macro), and past
/// RECEIVER_CHAIN_MAX_LINKS links. Mirrors rustReceiverChain in
/// TreeSitterExtractor (#2836): both emit the same bytes.
fn receiver_chain(node: Node<'_>, src: &str) -> Option<String> {
    let mut links: Vec<String> = Vec::new();
    let mut cur = node;
    while links.len() <= RECEIVER_CHAIN_MAX_LINKS {
        if cur.kind() == "self" || cur.kind() == "identifier" {
            let root = &src[cur.byte_range()];
            if links.is_empty() || !is_rust_ident(root) {
                return None;
            }
            links.reverse();
            let mut out = root.to_string();
            for link in &links {
                out.push('.');
                out.push_str(link);
            }
            return Some(out);
        }
        let call = cur.kind() == "call_expression";
        let field_of = if call {
            unwrap_generic_function(cur.child_by_field_name("function")?)
        } else {
            cur
        };
        if field_of.kind() != "field_expression" {
            return None;
        }
        let name = field_of.child_by_field_name("field").map(|f| &src[f.byte_range()]).unwrap_or("");
        let ok = if call {
            is_rust_ident(name)
        } else {
            is_rust_ident(name) || (!name.is_empty() && name.chars().all(|c| c.is_ascii_digit()))
        };
        if !ok {
            return None;
        }
        links.push(if call { format!("{name}()") } else { name.to_string() });
        cur = field_of.child_by_field_name("value")?;
    }
    None
}

/// A callee path without its turbofish type arguments: `Vec::<u8>::new` →
/// `Vec::new`. The brackets nest (`::<Vec<u8>>`), and the `>` of a `->` is
/// no closing one (`::<fn() -> u8>`). Mirrors stripRustTurbofish in
/// TreeSitterExtractor: both emit the same bytes.
fn strip_turbofish(text: &str) -> String {
    if !text.contains("::<") {
        return text.to_string();
    }
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == ':' && i + 2 < chars.len() && chars[i + 1] == ':' && chars[i + 2] == '<' {
            let mut depth = 0i32;
            let mut j = i + 2;
            while j < chars.len() {
                let c = chars[j];
                if c == '<' {
                    depth += 1;
                } else if c == '>' && chars[j - 1] != '-' {
                    depth -= 1;
                    if depth == 0 {
                        break;
                    }
                }
                j += 1;
            }
            i = j + 1;
            continue;
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

