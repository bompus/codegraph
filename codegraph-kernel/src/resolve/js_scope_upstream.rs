//! JavaScript declaration scopes, indexed once for each immutable source file.
use super::*;
use tree_sitter::{Node, Point};

pub(super) struct JsBindingIndex {
    source: Rc<SourceFile>,
    by_name: HashMap<String, Vec<JsBindingFact>>,
    /// Each function and loop whose parameters or loop variable may bind the name.
    heads: HashMap<String, Vec<(Point, Point)>>,
}

struct JsBindingFact {
    start: Point,
    end: Point,
    scope: Option<(Point, Point)>,
    /// Of a declarator that is one plain name: where its value is written.
    value: Option<std::ops::Range<usize>>,
}

pub(super) fn binding_scope(node: Node<'_>) -> Option<(Point, Point)> {
    let loop_kind = (node.kind() == "for_in_statement")
        .then(|| node.child_by_field_name("kind")).flatten();
    if loop_kind.is_some_and(|kind| kind.kind() != "var") {
        return Some((node.start_position(), node.end_position()));
    }
    let function_scoped = loop_kind.is_some_and(|kind| kind.kind() == "var")
        || (node.kind() == "variable_declarator" && node.parent()
            .is_some_and(|p| p.kind() == "variable_declaration"));
    let mut current = node.parent();
    while let Some(scope) = current {
        let lexical = matches!(
            scope.kind(),
            "statement_block" | "for_statement" | "for_in_statement"
        );
        let function = matches!(
            scope.kind(),
            "function_declaration"
                | "function_expression"
                | "method_definition"
                | "generator_function_declaration"
                | "generator_function"
                | "arrow_function"
        );
        if function || (lexical && !function_scoped) {
            return Some((scope.start_position(), scope.end_position()));
        }
        current = scope.parent();
    }
    None
}

/// The nodes in a binding pattern that are a name it binds, and in a parameter
/// also the names its default value and its type read.
fn pattern_names(pattern: Node<'_>) -> Vec<Node<'_>> {
    let (mut found, mut names) = (Vec::new(), vec![pattern]);
    while let Some(name) = names.pop() {
        match name.kind() {
            "identifier" | "shorthand_property_identifier_pattern" => found.push(name),
            "pair_pattern" => names.extend(name.child_by_field_name("value")),
            "assignment_pattern" | "object_assignment_pattern" => names.extend(name.child_by_field_name("left")),
            _ => names.extend(super::iteration::named_children(name)),
        }
    }
    found
}

fn visible(scope: Option<(Point, Point)>, point: Point) -> bool {
    scope.is_none_or(|(start, end)| point >= start && point <= end)
}

/// jsDeclarationReachable's memoized walk result per (candidate, ref
/// language). Some(Some(s)): declarator found, scope s. Some(None):
/// found, global scope (always visible). None: no declarator — verdict
/// None.
pub(super) type JsDeclScope = Option<Option<(Point, Point)>>;

impl KernelResolver {
    /// Parse embedded scripts with the original file's byte and line positions.
    pub(super) fn js_binding_tree(&mut self, source: &Rc<SourceFile>, r: &ResolveRefIn) -> Option<Rc<tree_sitter::Tree>> {
        if !is_sfc_language(&r.language) {
            return self.parsed_tree(source, r);
        }
        let key = format!("sfc-script\0{}\0{}", r.language, r.file_path);
        if let Some((cached, tree)) = self.tree_cache.get(&key) {
            if Rc::ptr_eq(cached, source) { return tree.clone(); }
        }
        // The extractors use these same script tags and Astro line fences.
        // Mask each non-script byte while preserving newlines and UTF-8 offsets.
        let text = source.text();
        let mut bytes: Vec<u8> = text.bytes().map(|b| if matches!(b, b'\r' | b'\n') { b } else { b' ' }).collect();
        for capture in re!(r"<script(?:\s[^>]*)?>([\s\S]*?)</script>").captures_iter(text) {
            if let Some(content) = capture.get(1) {
                bytes[content.start()..content.end()].copy_from_slice(content.as_str().as_bytes());
            }
        }
        if r.language == "astro" {
            let mut offset = 0;
            let mut start = None;
            for line in text.split_inclusive('\n') {
                if let Some(from) = start {
                    if line.trim() == "---" {
                        bytes[from..offset].copy_from_slice(&text.as_bytes()[from..offset]);
                        break;
                    }
                } else if !line.trim().is_empty() {
                    if line.trim() != "---" { break; }
                    start = Some(offset + line.len());
                }
                offset += line.len();
            }
        }
        let script = String::from_utf8(bytes).ok()?;
        let tree = self.shared_trees.get_or_insert_with(super::shared_trees::SharedTrees::open).parse(&script, "typescript").map(Rc::new);
        self.tree_cache.put(key, (source.clone(), tree.clone()));
        tree
    }
    /// Parameter patterns bind names only within their enclosing function.
    pub(super) fn js_parameter_binds(&mut self, r: &ResolveRefIn, name: &str) -> bool {
        self.js_parameter_scope(r, name).is_some()
    }

    pub(super) fn js_parameter_scope(&mut self, r: &ResolveRefIn, name: &str) -> Option<(Point, Point)> {
        if !self.js_head_may_bind(r, name) { return None; }
        let source = self.read_file(&r.file_path)?;
        let tree = self.js_binding_tree(&source, r)?;
        let line = source.get((r.line - 1).max(0) as usize)?;
        let point = Point::new((r.line - 1).max(0) as usize,
            super::names::js_unit_to_byte(line, r.column.max(0) as usize));
        let mut current = tree.root_node().descendant_for_point_range(point, point);
        while let Some(node) = current {
            let parameters = node.child_by_field_name("parameters")
                .or_else(|| node.child_by_field_name("parameter"));
            if parameters.is_some_and(|p| destructured_binding_property(p, name, source.text()).is_some()) {
                return Some((node.start_position(), node.end_position()));
            }
            current = node.parent();
        }
        None
    }

    pub(super) fn js_typed_destructured_member(
        &mut self,
        r: &ResolveRefIn,
    ) -> Res<Option<Arc<KNode>>> {
        if !is_js_family(&r.language)
            || matches!(r.language.as_str(), "javascript" | "jsx")
            || r.reference_kind != "calls"
            || !re!(r"^[A-Za-z_$][\w$]*$").is_match(&r.reference_name)
            || !self.js_may_bind(&r.file_path, &r.reference_name)
            || !self.is_receiver_less_call(r)?
            || !self.js_head_may_bind(r, &r.reference_name)
        {
            return Ok(None);
        }
        let Some(source) = self.read_file(&r.file_path) else {
            return Ok(None);
        };
        let Some(tree) = self.js_binding_tree(&source, r) else {
            return Ok(None);
        };
        let Some(line) = source.get((r.line - 1).max(0) as usize) else {
            return Ok(None);
        };
        let point = Point::new(
            (r.line - 1).max(0) as usize,
            super::names::js_unit_to_byte(line, r.column.max(0) as usize),
        );
        let mut current = tree.root_node().descendant_for_point_range(point, point);
        while let Some(node) = current {
            if node
                .child_by_field_name("parameter")
                .is_some_and(|parameter| {
                    destructured_binding_property(parameter, &r.reference_name, source.text())
                        .is_some()
                })
            {
                return Ok(None);
            }
            if let Some(parameters) = node.child_by_field_name("parameters") {
                for parameter in super::iteration::named_children(parameters) {
                    let Some(pattern) = parameter
                        .child_by_field_name("pattern")
                        .or_else(|| parameter.child_by_field_name("name"))
                    else {
                        continue;
                    };
                    let Some(property) =
                        destructured_binding_property(pattern, &r.reference_name, source.text())
                    else {
                        continue;
                    };
                    let Some(property) = property else {
                        return Ok(None);
                    };
                    let key = format!("{}\0{}", r.language, r.file_path);
                    if self
                        .upstream_js_bindings
                        .get(&key)
                        .and_then(|index| index.by_name.get(&r.reference_name))
                        .is_some_and(|facts| {
                            facts.iter().any(|fact| {
                                fact.scope.is_some_and(|(start, end)| {
                                    node.start_position() <= start
                                        && end <= node.end_position()
                                        && visible(fact.scope, point)
                                })
                            })
                        })
                    {
                        return Ok(None);
                    }
                    let Some(annotation) = parameter.child_by_field_name("type") else {
                        return Ok(None);
                    };
                    let Some(ty) = annotation.named_child(0) else {
                        return Ok(None);
                    };
                    if ty.kind() != "type_identifier" {
                        return Ok(None);
                    }
                    let type_name = &source.text()[ty.start_byte()..ty.end_byte()];
                    let own: Vec<_> = self
                        .nodes_named_in_file(&r.file_path, type_name)?
                        .iter()
                        .filter(|n| {
                            n.name == type_name
                                && matches!(n.kind.as_str(), "type_alias" | "interface" | "class")
                        })
                        .cloned()
                        .collect();
                    let owner = if let [owner] = own.as_slice() {
                        Some(owner.clone())
                    } else if !own.is_empty() {
                        None
                    } else {
                        let imports = self.import_mappings(&r.file_path)?;
                        let Some(mapping) = imports
                            .iter()
                            .find(|mapping| mapping.local_name == type_name)
                        else {
                            return Ok(None);
                        };
                        if self.is_external_import(&mapping.source, &r.language, &r.file_path) {
                            return Ok(None);
                        }
                        let type_ref = r.clone().naming(type_name, "references");
                        self.resolve_via_import(&type_ref)?
                            .map(|hit| hit.node)
                            .filter(|n| {
                                matches!(n.kind.as_str(), "type_alias" | "interface" | "class")
                            })
                    };
                    let Some(owner) = owner else { return Ok(None) };
                    if !self.is_lexically_reachable(&owner, r)? {
                        return Ok(None);
                    }
                    let qualified = format!("{}::{property}", owner.qualified_name);
                    let members: Vec<_> = self
                        .nodes_by_qualified_name(&qualified)?
                        .iter()
                        .filter(|n| {
                            n.file_path == owner.file_path
                                && n.visibility.as_deref() != Some("private")
                                && matches!(n.kind.as_str(), "method" | "property" | "field")
                        })
                        .cloned()
                        .collect();
                    let members: Vec<_> = members
                        .into_iter()
                        .filter(|member| self.js_callable_type_member(member, r))
                        .collect();
                    return Ok(if let [member] = members.as_slice() {
                        Some(member.clone())
                    } else {
                        None
                    });
                }
            }
            current = node.parent();
        }
        Ok(None)
    }

    fn js_callable_type_member(&mut self, member: &KNode, r: &ResolveRefIn) -> bool {
        if member.kind == "method" {
            return true;
        }
        let Some(source) = self.read_file(&member.file_path) else {
            return false;
        };
        let site = r.clone().at(member);
        let Some(tree) = self.js_binding_tree(&source, &site) else {
            return false;
        };
        let Some(line) = source.get((member.start_line - 1).max(0) as usize) else {
            return false;
        };
        let point = Point::new(
            (member.start_line - 1).max(0) as usize,
            super::names::js_unit_to_byte(line, member.start_column.max(0) as usize),
        );
        let mut current = tree.root_node().descendant_for_point_range(point, point);
        while let Some(node) = current {
            if matches!(
                node.kind(),
                "property_signature" | "public_field_definition"
            ) {
                return node.child_by_field_name("name").is_some_and(|name| {
                    source.text()[name.start_byte()..name.end_byte()] == member.name
                }) && node
                    .child_by_field_name("type")
                    .and_then(|annotation| annotation.named_child(0))
                    .is_some_and(|ty| ty.kind() == "function_type");
            }
            current = node.parent();
        }
        false
    }

    pub(super) fn js_declaration_reachable(&mut self, n: &KNode, r: &ResolveRefIn) -> Option<bool> {
        if is_js_family(&n.language) && !matches!(n.language.as_str(), "javascript" | "jsx")
            && n.file_path != r.file_path && n.kind == "function" {
            if let Some(scan) = self.ts_scope_scan(&n.file_path) {
                if scan.blocks.iter().any(|b| b.ambient && b.contains(n.start_line, n.start_column)) { return Some(false); }
            }
        }
        if !is_js_family(&n.language)
            || n.file_path != r.file_path
            || !matches!(n.kind.as_str(), "function" | "variable" | "constant")
        {
            return None;
        }
        // The declarator walk below depends only on the candidate — the ref
        // enters only through `visible(scope, point)`. Memoize the walk so a
        // name with hundreds of same-file candidates pays the parent-chain
        // climb once, not once per ref (minified bundles are the hot case).
        // Keyed by ref language too: parsed_tree picks its parser from
        // r.language, so the same candidate walks a different tree under
        // typescript vs javascript refs (review on #566).
        // Check BEFORE the file/tree loads: a memo hit needs no tree at all,
        // and a missing or global scope needs no source either — the loads
        // were the residual cost that kept the memo from helping (#566
        // follow-up).
        let memo_key = (n.id.clone(), r.language.clone());
        if let Some(&hit) = self.js_decl_scope_memo.get(&memo_key) {
            return match hit {
                Some(None) => Some(true),
                None => None,
                Some(Some(scope)) => {
                    let source = self.read_file(&n.file_path)?;
                    let line = source.get((r.line - 1).max(0) as usize)?;
                    let point = Point::new(
                        (r.line - 1).max(0) as usize,
                        super::names::js_unit_to_byte(line, r.column.max(0) as usize),
                    );
                    Some(visible(Some(scope), point))
                }
            };
        }
        let source = self.read_file(&n.file_path)?;
        let tree = self.js_binding_tree(&source, r)?;
        let line = source.get((r.line - 1).max(0) as usize)?;
        let point = Point::new(
            (r.line - 1).max(0) as usize,
            super::names::js_unit_to_byte(line, r.column.max(0) as usize),
        );
        let line = source.get((n.start_line - 1).max(0) as usize)?;
        let declaration = Point::new(
            (n.start_line - 1).max(0) as usize,
            super::names::js_unit_to_byte(line, n.start_column.max(0) as usize),
        );
        let mut current = tree
            .root_node()
            .descendant_for_point_range(declaration, declaration);
        while let Some(node) = current {
            if matches!(
                node.kind(),
                "variable_declarator" | "function_declaration" | "generator_function_declaration"
            ) && node.start_position() <= declaration
                && declaration < node.end_position()
                && node
                    .child_by_field_name("name")
                    .is_some_and(|name| source.text()[name.start_byte()..name.end_byte()] == n.name)
            {
                let scope = binding_scope(node);
                self.js_decl_scope_memo.insert(memo_key.clone(), Some(scope));
                return Some(visible(scope, point));
            }
            current = node.parent();
        }
        self.js_decl_scope_memo.insert(memo_key, None);
        None
    }

    pub(super) fn js_source_local_binding(&mut self, r: &ResolveRefIn) -> bool {
        self.js_source_local_binding_within(r, None)
    }

    pub(super) fn js_source_local_binding_within(
        &mut self,
        r: &ResolveRefIn,
        caller: Option<&KNode>,
    ) -> bool {
        if !is_js_family(&r.language) || !re!(r"^[A-Za-z_$][\w$]*$").is_match(&r.reference_name) {
            return false;
        }
        if !self.js_may_bind(&r.file_path, &r.reference_name) { return false; }
        if self.resolve_via_import(r).ok().flatten().is_some() {
            return false;
        }
        let Some((key, point)) = self.js_binding_index(r) else { return false };
        self.upstream_js_bindings
            .get(&key)
            .and_then(|index| index.by_name.get(&r.reference_name))
            .is_some_and(|facts| {
                facts.iter().any(|fact| {
                    caller.is_none_or(|f| {
                        fact.start.row >= (f.start_line - 1).max(0) as usize
                            && fact.end.row < f.end_line.max(0) as usize
                    }) && visible(fact.scope, point)
                })
            })
    }

    /// Whether a function or a loop around the reference may bind `name` in its
    /// parameters or as its variable. False is certain, and needs no tree once
    /// the file is indexed.
    fn js_head_may_bind(&mut self, r: &ResolveRefIn, name: &str) -> bool {
        if !self.js_may_bind(&r.file_path, name) { return false; }
        let Some((key, point)) = self.js_binding_index(r) else { return false };
        self.upstream_js_bindings.get(&key).and_then(|index| index.heads.get(name))
            .is_some_and(|spans| spans.iter().any(|span| visible(Some(*span), point)))
    }

    fn js_binding_index(&mut self, r: &ResolveRefIn) -> Option<(String, Point)> {
        let source = self.read_file(&r.file_path)?;
        let key = format!("{}\0{}", r.language, r.file_path);
        if !self
            .upstream_js_bindings
            .get(&key)
            .is_some_and(|index| Rc::ptr_eq(&index.source, &source))
        {
            let tree = self.js_binding_tree(&source, r)?;
            let mut by_name: HashMap<String, Vec<JsBindingFact>> = HashMap::new();
            let mut heads: HashMap<String, Vec<(Point, Point)>> = HashMap::new();
            let mut queue = vec![tree.root_node()];
            // By id: looking a field up by its name compares it with each name of the grammar.
            let field = |name| tree.language().field_id_for_name(name).map_or(0, |id| id.get());
            let (parameters, parameter) = (field("parameters"), field("parameter"));
            while let Some(node) = queue.pop() {
                if matches!(
                    node.kind(),
                    "function_declaration"
                        | "generator_function_declaration"
                        | "function_expression"
                        | "generator_function"
                ) {
                    if let Some(name) = node.child_by_field_name("name") {
                        let scope = if matches!(
                            node.kind(),
                            "function_expression" | "generator_function"
                        ) {
                            Some((node.start_position(), node.end_position()))
                        } else {
                            binding_scope(node)
                        };
                        by_name
                            .entry(source.text()[name.start_byte()..name.end_byte()].to_string())
                            .or_default()
                            .push(JsBindingFact {
                                start: node.start_position(),
                                end: node.end_position(),
                                scope,
                                value: None,
                            });
                    }
                }
                let pattern = if node.kind() == "variable_declarator" {
                    node.child_by_field_name("name")
                } else if node.kind() == "for_in_statement" && node.child_by_field_name("kind").is_some() {
                    node.child_by_field_name("left")
                } else { None };
                if let Some(pattern) = pattern {
                        let scope = binding_scope(node);
                        let value = node.child_by_field_name("value").map(|value| value.byte_range());
                        for name in pattern_names(pattern) {
                            by_name.entry(source.text()[name.byte_range()].to_string()).or_default().push(JsBindingFact {
                                start: node.start_position(),
                                end: node.end_position(),
                                scope,
                                value: value.clone().filter(|_| name == pattern),
                            });
                        }
                }
                let head = node.child_by_field_id(parameters)
                    .or_else(|| node.child_by_field_id(parameter))
                    .or_else(|| pattern.filter(|_| node.kind() == "for_in_statement"));
                for name in head.map(pattern_names).unwrap_or_default() {
                    let spans: &mut Vec<_> = heads.entry(source.text()[name.byte_range()].to_string()).or_default();
                    let span = (node.start_position(), node.end_position());
                    if spans.last() != Some(&span) { spans.push(span); }
                }
                // A node with no children declares nothing.
                queue.extend(node.named_children(&mut node.walk()).filter(|child| child.child_count() > 0));
            }
            self.upstream_js_bindings.put(
                key.clone(),
                JsBindingIndex {
                    source: source.clone(),
                    by_name,
                    heads,
                },
            );
        }
        let line = source.get((r.line - 1).max(0) as usize)?;
        let point = Point::new(
            (r.line - 1).max(0) as usize,
            super::names::js_unit_to_byte(line, r.column.max(0) as usize),
        );
        Some((key, point))
    }

    /// The value the declarator of `root` nearest before the call, of those on
    /// the binding's line that the call sees, gives it, `let n = 0, ob = make()`, as `= make();`. The tree
    /// tells one from a comma in a pattern, an argument or a type. The outer
    /// None: the file can't be read this way.
    pub(super) fn seen_declarator_value(&mut self, binding: &KBinding, root: &str, r: &ResolveRefIn) -> Option<Option<String>> {
        if !is_js_family(&r.language) { return None; }
        let (key, call) = self.js_binding_index(r)?;
        let index = self.upstream_js_bindings.get(&key)?;
        let row = (binding.line - 1).max(0) as usize;
        let last = index.by_name.get(root).into_iter().flatten()
            .filter(|fact| fact.start.row == row && fact.scope.is_none_or(|(start, end)| call >= start && call < end))
            .filter_map(|fact| Some((fact.start, fact.value.clone()?)))
            // The last written before the call; a `var` can also be one its function gives further on.
            .max_by_key(|(start, _)| (*start <= call, *start));
        Some(last.map(|(_, value)| format!("= {};", &index.source.text()[value])))
    }

    pub(super) fn js_loop_binding(&mut self, r: &ResolveRefIn, name: &str) -> bool {
        if !self.js_loop_may_bind(&r.file_path, name) || !self.js_head_may_bind(r, name) { return false; }
        let Some(source) = self.read_file(&r.file_path) else { return false };
        let Some(tree) = self.js_binding_tree(&source, r) else { return false };
        let row = (r.line - 1).max(0) as usize;
        let Some(line) = source.get(row) else { return false };
        let point = Point::new(row, super::names::js_unit_to_byte(line, r.column.max(0) as usize));
        // A nonempty range selects the token starting here, rather than its
        // preceding sibling at a shared boundary. Convert the column only once.
        let end = Point::new(row, point.column.saturating_add(1));
        let mut scope = tree.root_node().descendant_for_point_range(point, end);
        while let Some(node) = scope {
            if node.kind() == "for_in_statement" && node.child_by_field_name("kind").is_some() {
                if let Some(left) = node.child_by_field_name("left") {
                    if destructured_binding_property(left, name, source.text()).is_some() { return true; }
                }
            }
            scope = node.parent();
        }
        false
    }

    pub(super) fn js_root_binding_scope(&mut self, r: &ResolveRefIn, name: &str) -> Option<(Point, Point)> {
        if !self.js_may_bind(&r.file_path, name) { return None; }
        let parameter = self.js_parameter_scope(r, name);
        let (key, point) = self.js_binding_index(r)?;
        self.upstream_js_bindings.get(&key).and_then(|index| index.by_name.get(name))
            .into_iter().flatten().filter_map(|fact| fact.scope)
            .filter(|scope| visible(Some(*scope), point)).chain(parameter)
            .max_by_key(|(start, _)| *start)
    }

}

fn destructured_binding_property(
    pattern: Node<'_>,
    name: &str,
    text: &str,
) -> Option<Option<String>> {
    match pattern.kind() {
        "required_parameter" | "optional_parameter" => {
            destructured_binding_property(pattern.child_by_field_name("pattern")
                .or_else(|| pattern.child_by_field_name("name"))?, name, text)
        }
        "shorthand_property_identifier_pattern"
            if &text[pattern.start_byte()..pattern.end_byte()] == name =>
        {
            Some(Some(name.to_string()))
        }
        "identifier" if &text[pattern.start_byte()..pattern.end_byte()] == name => Some(None),
        "pair_pattern" => {
            let value = pattern.child_by_field_name("value")?;
            if value.kind() == "identifier" && &text[value.start_byte()..value.end_byte()] == name {
                let key = pattern.child_by_field_name("key")?;
                Some(
                    matches!(key.kind(), "property_identifier" | "identifier")
                        .then(|| text[key.start_byte()..key.end_byte()].to_string()),
                )
            } else {
                destructured_binding_property(value, name, text).map(|_| None)
            }
        }
        "assignment_pattern" | "object_assignment_pattern" => {
            destructured_binding_property(pattern.child_by_field_name("left")?, name, text)
                .map(|_| None)
        }
        "object_pattern" | "array_pattern" | "rest_pattern" | "formal_parameters" => {
            super::iteration::named_children(pattern)
                .into_iter()
                .find_map(|child| {
                    let property = destructured_binding_property(child, name, text)?;
                    Some(if pattern.kind() == "object_pattern" {
                        property
                    } else {
                        None
                    })
                })
        }
        _ => None,
    }
}
