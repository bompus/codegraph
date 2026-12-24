//! The extract_* family — continuation of the Walker impl (see mod.rs for the
//! porting contract). Each function mirrors its namesake in
//! src/extraction/tree-sitter.ts; TS-file line references are as of the R2
//! port. Bug-for-bug fidelity is deliberate — fix the TS side first.

use crate::walker::named_kids;
use crate::textutil as util;
use super::{
    body_of, is_data_member_name, is_host_global_root, is_object_member_function,
    is_react_hoc, is_static_object_key, is_vue_collection_name, DataMemberHolder, Extra, Scope,
    Walker, OBJECT_DATA_MEMBER_MAX_DEPTH, OBJECT_DATA_MEMBER_VALUE_CHARS,
};
use std::collections::HashSet;
use tree_sitter::Node;

/// What `constructor_member` finds (#2966): the owner's row, kind and name,
/// the method's name, and whether it is static (`Ctor.m`, not `Ctor.prototype.m`).
pub(super) struct ConstructorMember {
    row: u32,
    kind: &'static str,
    owner: String,
    name: String,
    is_static: bool,
}

impl<'t> Walker<'t> {
    // --- extractFunction --------------------------------------------------------

    pub(super) fn extract_function(&mut self, node: Node<'t>, name_override: Option<String>) {
        stack_guard!();
        // `Ctor.prototype.m = function () {…}` / `Ctor.m = function () {…}`: a
        // method of the constructor (or class) the scope declares (#2966).
        if name_override.is_none() && matches!(node.kind(), "function_expression" | "arrow_function" | "generator_function") {
            if let Some(assignment) = node.parent().filter(|p| p.kind() == "assignment_expression") {
                if let Some(member) = self.constructor_member(assignment, node) {
                    self.extract_constructor_member(node, assignment, member);
                    return;
                }
            }
        }

        let mut name = name_override
            .clone()
            .unwrap_or_else(|| self.extract_name(node));

        // Arrow/function-expression values: resolve the name from the parent
        // variable_declarator (`export const useAuth = () => {}`), or from a
        // CommonJS export assignment (`exports.getItems = async () => {}`,
        // #1675). Mirrors TreeSitterExtractor.extractFunction.
        let mut common_js_export = false;
        if name_override.is_none()
            && name == "<anonymous>"
            && matches!(node.kind(), "arrow_function" | "function_expression" | "generator_function")
        {
            if let Some(parent) = node.parent() {
                if parent.kind() == "variable_declarator" {
                    if let Some(var_name) = parent.child_by_field_name("name") {
                        name = self.text(var_name).to_string();
                    }
                } else if parent.kind() == "assignment_expression" {
                    if let Some(export_name) = self.common_js_export_name(parent, node) {
                        name = export_name;
                        common_js_export = true;
                    }
                }
            }
        }
        if name == "<anonymous>" {
            // Still walk the body: module wrappers hold named inner functions
            // and calls that would otherwise be lost (#528).
            let body = body_of(node);
            self.visit_parameter_defaults(node, body);
            if let Some(body) = body {
                self.visit_function_body(body);
            }
            return;
        }

        let exported_member = self.exported_member_fn == Some(node.id());
        let extra = Extra {
            docstring: crate::docstring::preceding_docstring(node, self.src),
            signature: self.signature_of(node),
            visibility: self.visibility_of(node),
            is_exported: Some(common_js_export || exported_member || self.is_exported(node)),
            is_async: Some(self.is_async(node)),
            is_static: self.is_static(node),
            ..Extra::default()
        };
        let Some(row) = self.create_node("function", &name, node, extra) else {
            return;
        };

        self.extract_type_annotations(node, row);
        self.extract_decorators_for(node, row);

        self.stack.push(Scope { row, kind: "function", name });
        let body = body_of(node);
        self.visit_parameter_defaults(node, body);
        if let Some(body) = body {
            self.visit_function_body(body);
        }
        self.stack.pop();
    }

    /// A parameter's default value is code the function runs, each time a
    /// call leaves that argument out (#2588). Each default, and a computed key
    /// in a destructured parameter, is walked as the body is, with the same
    /// scope on the stack; the names a parameter binds and its type annotation
    /// are not. A function with no body never runs. Mirrors
    /// TreeSitterExtractor.visitParameterDefaults.
    fn visit_parameter_defaults(&mut self, func: Node<'t>, body: Option<Node<'t>>) {
        let Some(body) = body else { return };
        // A class field holds its function: `onPick = (item = first()) => {…}`.
        let owner = if matches!(func.kind(), "public_field_definition" | "field_definition") {
            body.parent()
        } else {
            Some(func)
        };
        if let Some(params) = owner.and_then(|o| o.child_by_field_name("parameters")) {
            self.visit_pattern_defaults(params);
        }
    }

    /// The defaults in a parameter list or a destructuring pattern, in source
    /// order. Mirrors TreeSitterExtractor.visitPatternDefaults.
    fn visit_pattern_defaults(&mut self, node: Node<'t>) {
        stack_guard!();
        match node.kind() {
            "formal_parameters" | "object_pattern" | "array_pattern" | "rest_pattern" => {
                for child in crate::walker::named_kids(node) {
                    self.visit_pattern_defaults(child);
                }
            }
            "required_parameter" | "optional_parameter" => {
                if let Some(pattern) = node.child_by_field_name("pattern") {
                    self.visit_pattern_defaults(pattern);
                }
                if let Some(value) = node.child_by_field_name("value") {
                    self.visit_function_body(value);
                }
            }
            "assignment_pattern" | "object_assignment_pattern" => {
                if let Some(left) = node.child_by_field_name("left") {
                    self.visit_pattern_defaults(left);
                }
                if let Some(right) = node.child_by_field_name("right") {
                    self.visit_function_body(right);
                }
            }
            "pair_pattern" => {
                if let Some(key) = node.child_by_field_name("key").filter(|k| k.kind() == "computed_property_name") {
                    self.visit_function_body(key);
                }
                if let Some(value) = node.child_by_field_name("value") {
                    self.visit_pattern_defaults(value);
                }
            }
            _ => {}
        }
    }

    /// The property a CommonJS export assignment binds a function to —
    /// `exports.NAME = <node>` / `module.exports.NAME = <node>`, or the same
    /// with the name in quotes, `exports["NAME"] = <node>` — or None for any
    /// other assignment. The node must be the assignment's whole right-hand
    /// side. Mirrors TreeSitterExtractor.commonJsExportName.
    fn common_js_export_name(&self, assignment: Node<'t>, value: Node<'t>) -> Option<String> {
        let right = assignment.child_by_field_name("right")?;
        if right.start_byte() != value.start_byte() || right.end_byte() != value.end_byte() {
            return None;
        }
        let left = assignment.child_by_field_name("left")?;
        if !matches!(left.kind(), "member_expression" | "subscript_expression") {
            return None;
        }
        let object = left.child_by_field_name("object")?;
        if !matches!(self.text(object), "exports" | "module.exports") {
            return None;
        }
        if left.kind() == "subscript_expression" {
            return self.quoted_identifier(left.child_by_field_name("index")?).map(str::to_string);
        }
        let property = left.child_by_field_name("property")?;
        if property.kind() != "property_identifier" {
            return None;
        }
        Some(self.text(property).to_string())
    }

    /// The constructor (or class) a function assigned to `Ctor.prototype.m` or
    /// `Ctor.m` is a method of, when `Ctor` is a function or class declared in
    /// the scope the assignment is written in (#2966). None for anything else:
    /// another target, a constructor declared elsewhere or later, a generated
    /// or minified bundle. The function must be the assignment's whole
    /// right-hand side.
    pub(super) fn constructor_member(&self, assignment: Node<'t>, value: Node<'t>) -> Option<ConstructorMember> {
        if !self.owns_object_literals() {
            return None;
        }
        let right = assignment.child_by_field_name("right")?;
        if right.start_byte() != value.start_byte() || right.end_byte() != value.end_byte() {
            return None;
        }
        let left = assignment.child_by_field_name("left")?;
        if left.kind() != "member_expression" {
            return None;
        }
        let property = left.child_by_field_name("property")?;
        if property.kind() != "property_identifier" {
            return None;
        }
        let name = self.text(property);
        if name == "prototype" {
            return None;
        }
        let mut object = left.child_by_field_name("object")?;
        let mut is_static = true;
        if object.kind() == "member_expression" {
            let link = object.child_by_field_name("property")?;
            if link.kind() != "property_identifier" || self.text(link) != "prototype" {
                return None;
            }
            object = object.child_by_field_name("object")?;
            is_static = false;
        }
        if object.kind() != "identifier" {
            return None;
        }
        let owner = self.text(object).to_string();
        let &(row, kind) = self.scope_declarations.get(&(self.top_row(), owner.clone()))?;
        Some(ConstructorMember { row, kind, owner, name: name.to_string(), is_static })
    }

    /// Extract a function assigned to `Ctor.prototype.m` / `Ctor.m` as method
    /// `m` of `Ctor`: contained by it and qualified under it (`Ctor::m`), as a
    /// class's method is, static for `Ctor.m`. Its body is walked under the
    /// method.
    fn extract_constructor_member(&mut self, node: Node<'t>, assignment: Node<'t>, member: ConstructorMember) {
        let statement = assignment.parent().filter(|p| p.kind() == "expression_statement").unwrap_or(assignment);
        let extra = Extra {
            docstring: crate::docstring::preceding_docstring(statement, self.src),
            signature: self.signature_of(node),
            visibility: self.visibility_of(node),
            is_async: Some(self.is_async(node)),
            is_static: Some(member.is_static),
            ..Extra::default()
        };
        self.stack.push(Scope { row: member.row, kind: member.kind, name: member.owner });
        if let Some(row) = self.create_node("method", &member.name, node, extra) {
            self.extract_type_annotations(node, row);
            self.extract_decorators_for(node, row);
            self.stack.push(Scope { row, kind: "method", name: member.name });
            let body = body_of(node);
            self.visit_parameter_defaults(node, body);
            if let Some(body) = body {
                self.visit_function_body(body);
            }
            self.stack.pop();
        }
        self.stack.pop();
    }

    /// The name a string literal spells when it is a plain identifier: `'svc'`
    /// or `"getItems"` → the text between the quotes. None for anything else,
    /// including a string with an escape or a character no identifier can
    /// hold. Mirrors quotedIdentifier in tree-sitter.ts.
    fn quoted_identifier(&self, node: Node<'t>) -> Option<&'t str> {
        if node.kind() != "string" {
            return None;
        }
        let text = self.text(node);
        let quoted = text.len() >= 2
            && (text.starts_with('\'') || text.starts_with('"'))
            && text.ends_with(&text[..1]);
        if !quoted {
            return None;
        }
        let key = &text[1..text.len() - 1];
        let mut chars = key.chars();
        let first = chars.next()?;
        if !(first.is_ascii_alphabetic() || first == '_' || first == '$')
            || !chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$')
        {
            return None;
        }
        Some(key)
    }

    // --- reactComponentHoc / extractReactComponentNode (#841) --------------------

    /// Some(inner) when the initializer is a recognized component wrapper —
    /// inner is the inline render function, or None for `styled.x`/`memo(Ref)`.
    /// Outer None = not a component wrapper.
    fn react_component_hoc(&self, value: Node<'t>) -> Option<Option<Node<'t>>> {
        if self.is_typed_styled_template(value) {
            return Some(None);
        }
        if value.kind() != "call_expression" {
            return None;
        }
        let callee = value.child_by_field_name("function")?;
        let callee_text = self.text(callee);
        if util::styled_callee().is_match(callee_text) {
            return Some(None);
        }
        if !is_react_hoc(callee_text) {
            return None;
        }
        let mut inner: Option<Node> = None;
        if let Some(args) = value.child_by_field_name("arguments") {
            for a in named_kids(args) {
                if matches!(a.kind(), "arrow_function" | "function_expression") {
                    inner = Some(a);
                    break;
                }
            }
        }
        Some(inner)
    }

    /// A typed styled tag, `styled.div<Props>` before a template literal, which
    /// parses as comparisons: `(styled.div < Props) > template`. The leftmost
    /// operand is the `styled` tag against a `<`; the rightmost is the
    /// template_string against a `>` (`>>` when the type argument ends in its
    /// own `<…>`). Mirrors TreeSitterExtractor.isTypedStyledTemplate.
    fn is_typed_styled_template(&self, value: Node<'t>) -> bool {
        if value.kind() != "binary_expression" {
            return false;
        }
        let (mut tag_parent, mut tag) = (value, value.child_by_field_name("left"));
        while let Some(t) = tag.filter(|t| t.kind() == "binary_expression") {
            (tag_parent, tag) = (t, t.child_by_field_name("left"));
        }
        let (mut template_parent, mut template) = (value, value.child_by_field_name("right"));
        while let Some(t) = template.filter(|t| t.kind() == "binary_expression") {
            (template_parent, template) = (t, t.child_by_field_name("right"));
        }
        let (Some(tag), Some(template)) = (tag, template) else {
            return false;
        };
        let operator = |n: Node<'t>| n.child_by_field_name("operator").map(|o| o.kind()).unwrap_or("");
        let closing = operator(template_parent);
        template.kind() == "template_string"
            && operator(tag_parent) == "<"
            && !closing.is_empty()
            && closing.bytes().all(|b| b == b'>')
            && util::styled_callee().is_match(self.text(tag))
    }

    fn extract_react_component_node(
        &mut self,
        name: &str,
        declarator: Node<'t>,
        inner_fn: Option<Node<'t>>,
        extra: Extra,
    ) {
        let Some(row) = self.create_node("component", name, declarator, extra) else {
            return;
        };
        self.stack.push(Scope { row, kind: "component", name: name.to_string() });
        match inner_fn {
            Some(inner) => {
                let body = body_of(inner);
                self.visit_parameter_defaults(inner, body);
                if let Some(body) = body {
                    self.visit_function_body(body);
                }
            }
            // Without a render function, the initializer is walked instead.
            None => {
                if let Some(value) = declarator.child_by_field_name("value") {
                    self.walk_component_wrapper(value);
                }
            }
        }
        self.stack.pop();
    }

    /// A wrapper with no render function of its own (`styled.div\`…\``,
    /// `styled(Base).attrs(…)<P>\`…\``, `styled(Base)(styles)`, `memo(Base)`),
    /// walked with its component on the stack as a constant's initializer is
    /// (#693): the template's interpolations and the `.attrs()` / options /
    /// style-function / comparator arguments are the component's code. The
    /// wrapper's own chain (`styled`, `styled.div`, `.attrs`, `memo`) is not
    /// recorded, the component it wraps is left to the JSX synthesizer (it is
    /// what this one renders), and a typed tag's type operands are not walked.
    /// Mirrors TreeSitterExtractor.walkComponentWrapper.
    fn walk_component_wrapper(&mut self, link: Node<'t>) {
        stack_guard!();
        match link.kind() {
            "binary_expression" => {
                // `(styled(Base) < Props) > \`…\``: the tag is the leftmost
                // operand and the template the rightmost; between is the type.
                let mut tag = Some(link);
                while let Some(t) = tag.filter(|t| t.kind() == "binary_expression") {
                    tag = t.child_by_field_name("left");
                }
                let mut template = Some(link);
                while let Some(t) = template.filter(|t| t.kind() == "binary_expression") {
                    template = t.child_by_field_name("right");
                }
                if let Some(tag) = tag {
                    self.walk_component_wrapper(tag);
                }
                if let Some(template) = template {
                    self.visit_for_calls_and_structure(template);
                }
            }
            "call_expression" => {
                let callee = link.child_by_field_name("function");
                if let Some(c) = callee {
                    self.walk_component_wrapper(c);
                }
                let Some(args) = link.child_by_field_name("arguments") else { return };
                // A tagged template's argument is its template: the styles.
                if args.kind() != "arguments" {
                    self.visit_for_calls_and_structure(args);
                    return;
                }
                // `styled(Base)`, `memo(Base)`: the first argument is the
                // component wrapped, or a wrapper around it.
                let callee_text = callee.map(|c| self.text(c)).unwrap_or("");
                let root = callee_text == "styled" || is_react_hoc(callee_text);
                let base = args
                    .named_child(0)
                    .filter(|f| root && matches!(f.kind(), "identifier" | "member_expression"));
                for i in 0..args.named_child_count() {
                    let Some(arg) = args.named_child(i) else { continue };
                    if base.map(|b| b.start_byte() == arg.start_byte()).unwrap_or(false) {
                        continue;
                    }
                    if root && i == 0 && arg.kind() == "call_expression" && self.is_component_wrapper_call(arg) {
                        self.walk_component_wrapper(arg);
                    } else if matches!(arg.kind(), "arrow_function" | "function_expression") {
                        // A style or `.attrs()` function runs as the component's
                        // code: its body is walked, the function never named.
                        let body = body_of(arg);
                        self.visit_parameter_defaults(arg, body);
                        if let Some(body) = body {
                            self.visit_function_body(body);
                        }
                    } else {
                        self.visit_for_calls_and_structure(arg);
                    }
                }
                self.capture_wrapper_argument_refs(args, base);
            }
            "member_expression" | "subscript_expression" => {
                if let Some(object) = link.child_by_field_name("object") {
                    self.walk_component_wrapper(object);
                }
            }
            "non_null_expression" | "parenthesized_expression" | "instantiation_expression" => {
                // `styled.div<{ open: boolean }>` error-recovers into a call on
                // `non_null_expression(instantiation_expression(styled.div, …))`.
                if let Some(inner) = link.child_by_field_name("function").or_else(|| link.named_child(0)) {
                    self.walk_component_wrapper(inner);
                }
            }
            _ => {}
        }
    }

    /// A call reactComponentHoc reads as a component wrapper: `styled…(…)`,
    /// `memo(…)`, `forwardRef(…)`. Mirrors isComponentWrapperCall.
    fn is_component_wrapper_call(&self, call: Node<'t>) -> bool {
        let Some(callee) = call.child_by_field_name("function") else { return false };
        let text = self.text(callee);
        util::styled_callee().is_match(text) || is_react_hoc(text)
    }

    /// Function-as-value candidates (#756) among a wrapper call's arguments,
    /// attributed to the component — never the component the call wraps.
    /// Mirrors captureWrapperArgumentRefs.
    fn capture_wrapper_argument_refs(&mut self, args: Node<'t>, base: Option<Node<'t>>) {
        let Some(mode) = super::fnref::dispatch(args.kind()) else { return };
        if self.stack.is_empty() {
            return;
        }
        let from = self.top_row();
        for cand in super::fnref::capture(args, mode, self.src, from) {
            if base.map(|b| b.start_byte() == cand.column_byte).unwrap_or(false) {
                continue;
            }
            self.fn_ref_cands.push(cand);
        }
    }

    // --- extractClass ------------------------------------------------------------

    pub(super) fn extract_class(&mut self, node: Node<'t>) {
        stack_guard!();
        let resolved_body = body_of(node); // skipBodilessClass unset for TS/JS
        let name = self.extract_name(node);
        // A class expression's name is bound inside the expression alone:
        // never exported by it, and its head is its signature, which a
        // declaration lacks (#2499). Mirrors TreeSitterExtractor.extractClass.
        let expression = node.kind() == "class";
        let extra = Extra {
            docstring: crate::docstring::preceding_docstring(node, self.src),
            visibility: self.visibility_of(node),
            is_exported: Some(!expression && self.is_exported(node)),
            signature: if expression { resolved_body.map(|body| class_expression_head(self.src, node, body)) } else { None },
            ..Extra::default()
        };
        let Some(row) = self.create_node("class", &name, node, extra) else {
            return;
        };

        self.extract_inheritance(node, row);
        self.extract_decorators_for(node, row);

        self.stack.push(Scope { row, kind: "class", name });
        let body = resolved_body.unwrap_or(node);
        for c in named_kids(body) {
            self.visit_node(c);
        }
        self.stack.pop();
    }

    // --- extractMethod -------------------------------------------------------------

    pub(super) fn extract_method(&mut self, node: Node<'t>) {
        stack_guard!();
        if !self.inside_class_like() {
            // Object-literal methods are ephemeral: walk the body only.
            if let Some(parent) = node.parent() {
                if matches!(parent.kind(), "object" | "object_expression") {
                    let body = body_of(node);
                    self.visit_parameter_defaults(node, body);
                    if let Some(body) = body {
                        self.visit_function_body(body);
                    }
                    return;
                }
            }
            self.extract_function(node, None);
            return;
        }

        let name = self.extract_name(node);
        let extra = Extra {
            docstring: crate::docstring::preceding_docstring(node, self.src),
            signature: self.signature_of(node),
            visibility: self.visibility_of(node),
            is_async: Some(self.is_async(node)),
            is_static: self.is_static(node),
            ..Extra::default() // methods carry no isExported (mirrors extractMethod)
        };
        let Some(row) = self.create_node("method", &name, node, extra) else {
            return;
        };

        self.extract_type_annotations(node, row);
        self.extract_decorators_for(node, row);

        self.stack.push(Scope { row, kind: "method", name });
        let body = body_of(node);
        self.visit_parameter_defaults(node, body);
        if let Some(body) = body {
            self.visit_function_body(body);
        }
        self.stack.pop();
    }

    // --- extractInterface / extractEnum / members -----------------------------------

    pub(super) fn extract_interface(&mut self, node: Node<'t>) {
        stack_guard!();
        let name = self.extract_name(node);
        let extra = Extra {
            docstring: crate::docstring::preceding_docstring(node, self.src),
            is_exported: Some(self.is_exported(node)),
            ..Extra::default()
        };
        let Some(row) = self.create_node("interface", &name, node, extra) else {
            return;
        };
        self.extract_inheritance(node, row);
        self.stack.push(Scope { row, kind: "interface", name });
        let body = body_of(node).unwrap_or(node);
        for c in named_kids(body) {
            self.visit_node(c);
        }
        self.stack.pop();
    }

    pub(super) fn extract_enum(&mut self, node: Node<'t>) {
        stack_guard!();
        let Some(body) = body_of(node) else { return };
        let name = self.extract_name(node);
        let extra = Extra {
            docstring: crate::docstring::preceding_docstring(node, self.src),
            visibility: self.visibility_of(node),
            is_exported: Some(self.is_exported(node)),
            ..Extra::default()
        };
        let Some(row) = self.create_node("enum", &name, node, extra) else {
            return;
        };
        self.extract_inheritance(node, row);
        self.stack.push(Scope { row, kind: "enum", name });
        for child in crate::walker::named_kids(body) {
            if matches!(child.kind(), "property_identifier" | "enum_assignment") {
                self.extract_enum_members(child);
            } else {
                self.visit_node(child);
            }
        }
        self.stack.pop();
    }

    fn extract_enum_members(&mut self, node: Node<'t>) {
        if let Some(name_node) = node.child_by_field_name("name") {
            let name = self.text(name_node).to_string();
            self.create_node("enum_member", &name, node, Extra::default());
            return;
        }
        let mut found = false;
        for child in named_kids(node) {
            if matches!(child.kind(), "simple_identifier" | "identifier" | "property_identifier") {
                let name = self.text(child).to_string();
                self.create_node("enum_member", &name, child, Extra::default());
                found = true;
            }
        }
        if !found && node.named_child_count() == 0 {
            let name = self.text(node).to_string();
            self.create_node("enum_member", &name, node, Extra::default());
        }
    }

    // --- extractProperty (#808 property-classified class fields) ---------------------

    pub(super) fn extract_property(&mut self, node: Node<'t>) -> Option<(u32, String)> {
        let docstring = crate::docstring::preceding_docstring(node, self.src);
        let visibility = self.visibility_of(node);
        let is_static = Some(self.is_static(node).unwrap_or(false)); // `?? false` — always present

        let name_node = node
            .child_by_field_name("name")
            .or_else(|| node.child_by_field_name("property"))
            .or_else(|| {
                named_kids(node)
                    .find(|c| c.kind() == "identifier")
            })?;
        let name = self.text(name_node).to_string();

        // TS/JS field definitions carry an explicit `type` field; the generic
        // scan is for other languages (#808). A `property_signature` (an
        // interface member, #1638) carries a `type` field and no value, so it
        // reads the type field too: the generic scan's exclusion list covers
        // `identifier` but not the `property_identifier` an interface member is
        // named with, so it would stop on the name and make the signature repeat
        // it (`counts counts`) instead of naming the type. Mirrors
        // extractProperty's isTsJsField.
        let is_ts_js_field = matches!(
            node.kind(),
            "public_field_definition" | "field_definition" | "property_signature"
        );
        let type_node = if is_ts_js_field {
            node.child_by_field_name("type")
        } else {
            named_kids(node).find(|c| {
                !matches!(
                    c.kind(),
                    "modifier"
                        | "modifiers"
                        | "identifier"
                        | "accessor_list"
                        | "accessors"
                        | "equals_value_clause"
                )
            })
        };
        let type_text = type_node.map(|t| {
            let raw = self.text(t);
            raw.strip_prefix(':').unwrap_or(raw).trim_start().to_string()
        });
        let signature = match &type_text {
            Some(t) => format!("{t} {name}"),
            None => name.clone(),
        };

        let row = self.create_node(
            "property",
            &name,
            node,
            Extra { docstring, signature: Some(signature), visibility, is_static, ..Extra::default() },
        )?;
        self.extract_decorators_for(node, row);
        self.extract_type_annotations(node, row);
        self.markdown_refs_from_subtree(node, row);
        Some((row, name))
    }

    // --- extractVariable (TS/JS branch) ------------------------------------------------


    pub(super) fn extract_variable(&mut self, node: Node<'t>) -> Option<HashSet<usize>> {
        let mut walked: Option<HashSet<usize>> = None;
        let is_const = self.is_const_decl(node);
        let kind: &'static str = if is_const { "constant" } else { "variable" };
        let docstring = crate::docstring::preceding_docstring(node, self.src);
        let is_exported = self.is_exported(node); // `?? false` — always present

        for child in crate::walker::named_kids(node) {
            if child.kind() != "variable_declarator" {
                continue;
            }
            let Some(name_node) = child.child_by_field_name("name") else { continue };
            let value = child.child_by_field_name("value");

            // Destructured patterns are skipped — except RTK Query generated
            // hooks (`export const { useGetXQuery } = api`), and exported
            // bindings destructured off a factory call (`export const {
            // selectRouteData } = getRouterSelectors()`).
            if matches!(name_node.kind(), "object_pattern" | "array_pattern") {
                if name_node.kind() == "object_pattern"
                    && value.map(|v| v.kind() == "identifier").unwrap_or(false)
                {
                    self.extract_rtk_hook_bindings(name_node, is_exported);
                } else if name_node.kind() == "object_pattern"
                    && is_exported
                    && value.map(|v| v.kind() == "call_expression").unwrap_or(false)
                {
                    self.extract_factory_binding_nodes(name_node, value.unwrap(), kind, is_exported);
                }
                // The initializer (and any default in the pattern) still runs:
                // walk the declarator as a function body walks it, with the
                // enclosing scope on the stack (#2340). Mirrors
                // TreeSitterExtractor.extractVariable.
                self.visit_for_calls_and_structure(child);
                continue;
            }
            let name = self.text(name_node).to_string();

            // Arrow/function/generator values extract as functions, named by the declarator.
            if let Some(v) = value {
                if matches!(v.kind(), "arrow_function" | "function_expression" | "generator_function") {
                    self.extract_function(v, None);
                    continue;
                }
            }

            let init_signature = value.map(|v| util::init_signature(self.text(v)));

            // React HOC-wrapped components (#841), PascalCase-gated.
            if let Some(v) = value {
                if util::pascal_case().is_match(&name) {
                    if let Some(inner) = self.react_component_hoc(v) {
                        self.extract_react_component_node(
                            &name,
                            child,
                            inner,
                            Extra {
                                docstring: docstring.clone(),
                                signature: init_signature.clone(),
                                is_exported: Some(is_exported),
                                ..Extra::default()
                            },
                        );
                        if inner.is_none() {
                            walked.get_or_insert_with(HashSet::new).insert(v.id());
                        }
                        continue;
                    }
                }
            }

            let var_row = self.create_node(
                kind,
                &name,
                child,
                Extra {
                    docstring: docstring.clone(),
                    signature: init_signature.clone(),
                    is_exported: Some(is_exported),
                    ..Extra::default()
                },
            );
            if let Some(row) = var_row {
                self.extract_variable_type_annotation(child, row);
                // The literal's documented data members, as nodes of their own (#3408).
                self.extract_object_data_members(value, row, kind, &name);
            }

            // A named object literal owns its function members, exported or
            // not (#2300): `const api = { load() {…} }` gives `api::load`. The
            // rest of the literal is walked under the owner (#693). Mirrors
            // the ownedObject branch of TreeSitterExtractor.extractVariable.
            if let (Some(row), Some(obj)) = (var_row, self.owned_object_value(value)) {
                self.extract_owned_object_members(obj, row, kind, &name, true, false);
                walked.get_or_insert_with(HashSet::new).insert(obj.id());
                continue;
            }

            if let Some(row) = var_row {
                // The declarator's walk stops here (visit_node skips a
                // variable's children), so the initializer's string literals
                // are reached from this side, owned by the declared symbol.
                if let Some(v) = value {
                    self.markdown_refs_from_subtree(v, row);
                }
            }

            // Exported const object-of-functions / store shapes.
            let object_of_fns: Option<Node> = match value {
                Some(v) if matches!(v.kind(), "object" | "object_expression") => Some(v),
                Some(v) if v.kind() == "call_expression" => self.find_initializer_returned_object(v, 0),
                _ => None,
            };
            let has_inline_fns = object_of_fns
                .map(|o| self.object_has_inline_functions(o))
                .unwrap_or(false);
            // "Exported" includes the two-statement form `const useStore =
            // create(…)` … `export default useStore` (is_exported_later), the
            // shape most React Native stores are written in. Mirrors
            // TreeSitterExtractor.isExportedLater.
            let extract_object_methods =
                (is_exported || self.is_exported_later(&name)) && object_of_fns.is_some() && has_inline_fns;

            let rtk_endpoints = match value {
                Some(v) if v.kind() == "call_expression" => self.find_rtk_endpoints_object(v),
                _ => None,
            };
            let pinia_setup = match value {
                Some(v) if v.kind() == "call_expression" => self.find_pinia_setup_fn(v),
                _ => None,
            };
            let mut store_collections: Vec<Node> = Vec::new();
            if let Some(v) = value {
                if matches!(v.kind(), "call_expression" | "new_expression") {
                    store_collections.extend(self.find_vue_store_collection_objects(v));
                }
            }
            if let Some(obj) = object_of_fns {
                if !extract_object_methods
                    && is_vue_collection_name(&name)
                    && self.looks_like_vue_store_file()
                {
                    store_collections.push(obj);
                }
            }

            // Walk the initializer for calls, ATTRIBUTED to the declared symbol
            // (#693) — except the object/store shapes whose members are
            // extracted method-by-method below (walking those too would
            // double-count each member arrow's calls). Before this the walk ran
            // with only the FILE on the stack (`const cfg = load()` recorded the
            // file as load's caller) and object literals were skipped outright.
            let members_extracted_separately = extract_object_methods
                || rtk_endpoints.is_some()
                || pinia_setup.is_some()
                || !store_collections.is_empty();
            if let Some(v) = value {
                if !members_extracted_separately {
                    match var_row {
                        Some(row) => {
                            self.stack.push(Scope { row, kind, name: name.clone() });
                            self.visit_for_calls_and_structure(v);
                            self.stack.pop();
                            walked.get_or_insert_with(HashSet::new).insert(v.id());
                        }
                        None => self.visit_for_calls_and_structure(v),
                    }
                }
            }

            if extract_object_methods {
                if let Some(obj) = object_of_fns {
                    self.extract_object_literal_functions(obj);
                }
            }
            if let Some(rtk) = rtk_endpoints {
                self.extract_rtk_endpoints(rtk);
            }
            if let Some(setup) = pinia_setup {
                self.extract_pinia_setup_body(setup);
            }
            for coll in store_collections {
                self.extract_object_literal_functions(coll);
            }
        }
    walked
    }

    // --- a named object literal's data members (#3408) ----------------------------------

    /// objectLiteralOf: the object literal `value` is, through `as const`,
    /// `satisfies T` and parentheses.
    fn object_literal_of(&self, value: Option<Node<'t>>) -> Option<Node<'t>> {
        let mut node = value?;
        while matches!(node.kind(), "as_expression" | "satisfies_expression" | "parenthesized_expression") {
            let mut cursor = node.walk();
            let inner = node.named_children(&mut cursor).find(|child| child.kind() != "comment");
            node = inner?;
        }
        matches!(node.kind(), "object" | "object_expression").then_some(node)
    }

    /// commentMarks: every byte offset in the source where a comment could
    /// begin, each `//` and `/*`, in order; read once for the file. A stretch of
    /// source with none holds no comment, so a literal of plain values is told
    /// from one somebody documented without visiting a member. More than the
    /// comments (`'a//b'` in a string is one), never fewer. The `//` of
    /// `https://` is left out: no comment that documents a member follows a `:`
    /// directly, and a table of URLs is the commonest literal with a `//`.
    fn comment_marks(&self) -> &[u32] {
        self.comment_marks.get_or_init(|| {
            let src = self.src;
            let bytes = src.as_bytes();
            let mut marks = Vec::new();
            let mut from = 0usize;
            // `/`, `*` and `:` are single bytes that no longer character holds,
            // so every `from` is a character boundary.
            while let Some(found) = src[from..].find('/') {
                let at = from + found;
                match bytes.get(at + 1) {
                    Some(b'*') => {
                        marks.push(at as u32);
                        from = at + 2;
                    }
                    Some(b'/') => {
                        if at == 0 || bytes[at - 1] != b':' {
                            marks.push(at as u32);
                        }
                        from = at + 2;
                    }
                    _ => from = at + 1,
                }
            }
            marks
        })
    }

    /// mayHoldComment: whether a comment could begin in `[start, end)`.
    fn may_hold_comment(&self, start: usize, end: usize) -> bool {
        let marks = self.comment_marks();
        let at = marks.partition_point(|&mark| (mark as usize) < start);
        at < marks.len() && (marks[at] as usize) < end
    }

    /// extractObjectDataMembers: the documented data members of the literal a
    /// module-scope owner is initialized with become `field` nodes, each with
    /// the comment above it as its docstring. Only those: a node for every
    /// member of a long literal multiplied the index of a project of plain
    /// settings by seventeen (tree-sitter.ts, OBJECT_DATA_MEMBER_MAX_DEPTH).
    /// Keys that read as names, no array rows. Nodes only; the calls written in
    /// a member's value are extracted where they always were. A literal no
    /// comment is written in is left at once, its members never visited.
    fn extract_object_data_members(&mut self, value: Option<Node<'t>>, row: u32, kind: &'static str, name: &str) {
        let Some(literal) = self.object_literal_of(value) else { return };
        if !self.owns_object_literals() || !self.may_hold_comment(literal.start_byte(), literal.end_byte()) {
            return;
        }
        let rest = self.enter_owner(row, kind, name, false);
        let mut holders: Vec<DataMemberHolder<'t>> = Vec::new();
        self.walk_object_data_members(literal, 1, &mut holders);
        self.leave_owner(rest);
    }

    /// `holders` are the members between the owner and `obj` that have no node
    /// yet, outermost first: each holds the literal the next is written in. The
    /// first documented member found under them gives them their nodes, in that
    /// order, and puts them on the stack; a branch with nothing documented in
    /// it leaves no node behind.
    fn walk_object_data_members(&mut self, obj: Node<'t>, depth: usize, holders: &mut Vec<DataMemberHolder<'t>>) {
        let mut cursor = obj.walk();
        // Whether the named child before this one is a comment: what
        // prev_named_sibling would say, kept from the pass itself.
        let mut under_comment = false;
        for member in obj.named_children(&mut cursor) {
            let commented = under_comment;
            under_comment = member.kind() == "comment";
            if member.kind() != "pair" {
                continue;
            }
            // Neither a comment above it nor room for one inside it: a plain
            // value, or a literal of them. Nothing here can have a node.
            if !commented && !self.may_hold_comment(member.start_byte(), member.end_byte()) {
                continue;
            }
            if self.owned_member_function(member).is_some() {
                continue;
            }
            let Some(key) = member.child_by_field_name("key") else { continue };
            if !matches!(key.kind(), "property_identifier" | "string") {
                continue;
            }
            let name = util::object_key_name(self.text(key));
            if !is_data_member_name(&name) {
                continue;
            }
            let value = member.child_by_field_name("value");
            let nested = if depth < OBJECT_DATA_MEMBER_MAX_DEPTH { self.object_literal_of(value) } else { None };
            // The comment above the member, never the one trailing the member before it.
            let docstring = if commented {
                crate::docstring::preceding_docstring_skipping_trailing(member, self.src)
            } else {
                None
            };
            let mut held: Option<u32> = None;
            if docstring.as_deref().is_some_and(|d| !d.is_empty()) {
                for holder in holders.iter_mut() {
                    if holder.made {
                        continue;
                    }
                    let made = self.create_node(
                        "field",
                        &holder.name,
                        holder.member,
                        Extra { not_value_target: true, ..Extra::default() },
                    );
                    if let Some(holder_row) = made {
                        self.stack.push(Scope { row: holder_row, kind: "field", name: holder.name.clone() });
                    }
                    holder.made = made.is_some();
                }
                let signature = match (nested, value) {
                    (None, Some(v)) => {
                        // Only the start of the value is read: a member can hold a megabyte of rows.
                        let text = self.text(v);
                        let shown = util::slice_utf16(text, OBJECT_DATA_MEMBER_VALUE_CHARS);
                        if text.is_empty() {
                            None
                        } else if shown.len() < text.len() {
                            Some(format!("= {shown}..."))
                        } else {
                            Some(format!("= {shown}"))
                        }
                    }
                    _ => None,
                };
                held = self.create_node(
                    "field",
                    &name,
                    member,
                    Extra { docstring, signature, not_value_target: true, ..Extra::default() },
                );
            }
            let Some(nested) = nested else { continue };
            if !self.may_hold_comment(nested.start_byte(), nested.end_byte()) {
                continue;
            }
            if let Some(field_row) = held {
                self.stack.push(Scope { row: field_row, kind: "field", name: name.clone() });
                let mut under: Vec<DataMemberHolder<'t>> = Vec::new();
                self.walk_object_data_members(nested, depth + 1, &mut under);
                self.stack.pop();
            } else {
                holders.push(DataMemberHolder { member, name, made: false });
                self.walk_object_data_members(nested, depth + 1, holders);
                if holders.pop().is_some_and(|holder| holder.made) {
                    self.stack.pop();
                }
            }
        }
    }

    // --- owned object literals (#2300) ------------------------------------------------

    /// ownsObjectLiterals: a generated or minified bundle — named so or not —
    /// keeps the old shape. (Every tsjs variant is TS/JS, so only that check
    /// remains; it is computed once per file.)
    fn owns_object_literals(&self) -> bool {
        self.owns_objects
    }

    /// ownedMemberFunction: the function an owned literal's member becomes,
    /// named by its static key — `load() {…}`, `load: () => {…}`,
    /// `load: function () {…}`, `load: function* () {…}`. None for every other
    /// member (a computed key, a value, a shorthand, a spread).
    fn owned_member_function(&self, member: Node<'t>) -> Option<(Node<'t>, String)> {
        if member.kind() == "method_definition" {
            let key = member.child_by_field_name("name")?;
            if !is_static_object_key(key.kind()) {
                return None;
            }
            return Some((member, util::object_key_name(self.text(key))));
        }
        if member.kind() != "pair" {
            return None;
        }
        let key = member.child_by_field_name("key")?;
        let value = member.child_by_field_name("value")?;
        if !is_static_object_key(key.kind()) || !is_object_member_function(value.kind()) {
            return None;
        }
        Some((value, util::object_key_name(self.text(key))))
    }

    /// ownedObjectValue: `value` when it is an object literal owning at least
    /// one function member.
    pub(super) fn owned_object_value(&self, value: Option<Node<'t>>) -> Option<Node<'t>> {
        let value = value?;
        if !matches!(value.kind(), "object" | "object_expression") || !self.owns_object_literals() {
            return None;
        }
        for member in crate::walker::named_kids(value) {
            if self.owned_member_function(member).is_some() {
                return Some(value);
            }
        }
        None
    }

    /// Put an owner on the stack — on top of the file alone for one on the
    /// global object — returning what was set aside for leave_owner.
    fn enter_owner(&mut self, row: u32, kind: &'static str, name: &str, global: bool) -> Vec<Scope> {
        let rest = if global { self.stack.split_off(1) } else { Vec::new() };
        self.stack.push(Scope { row, kind, name: name.to_string() });
        rest
    }

    fn leave_owner(&mut self, rest: Vec<Scope>) {
        self.stack.pop();
        self.stack.extend(rest);
    }

    /// extractOwnedObjectMembers: each function member becomes its own node,
    /// qualified under the owner (at file scope for one on the global object).
    /// Every other member runs where the literal is written: under the owner
    /// for a module-scope declaration (`values_under_owner`, #693), under the
    /// enclosing scope for a local or an assignment. The literal's shorthand
    /// members go to the function-as-value capture the same way.
    fn extract_owned_object_members(&mut self, obj: Node<'t>, row: u32, kind: &'static str, name: &str, values_under_owner: bool, global: bool) {
        // The members of the module's export object are exported.
        let exported = self.object_path_owners.get(&row).is_some_and(|path| path == "module.exports");
        let held = values_under_owner.then(|| self.enter_owner(row, kind, name, global));
        self.maybe_capture_fn_refs(obj);
        for member in crate::walker::named_kids(obj) {
            if let Some((func, member_name)) = self.owned_member_function(member) {
                self.exported_member_fn = exported.then(|| func.id());
                if values_under_owner {
                    self.extract_function(func, Some(member_name));
                } else {
                    let rest = self.enter_owner(row, kind, name, global);
                    self.extract_function(func, Some(member_name));
                    self.leave_owner(rest);
                }
                self.exported_member_fn = None;
            } else {
                self.visit_for_calls_and_structure(member);
            }
        }
        if let Some(rest) = held {
            self.leave_owner(rest);
        }
    }

    /// extractLocalObjectOwner: `const api = { load() {…} }` in a function body
    /// or an IIFE gets the node a module-scope declaration would, with its
    /// members under it. False when the declarator holds no owned literal.
    pub(super) fn extract_local_object_owner(&mut self, declarator: Node<'t>) -> bool {
        let Some(name_node) = declarator.child_by_field_name("name") else { return false };
        if name_node.kind() != "identifier" {
            return false;
        }
        let Some(obj) = self.owned_object_value(declarator.child_by_field_name("value")) else {
            return false;
        };
        let is_const = declarator.parent().map(|d| self.is_const_decl(d)).unwrap_or(false);
        let kind: &'static str = if is_const { "constant" } else { "variable" };
        let name = self.text(name_node).to_string();
        // A local: never the target of another scope's value read.
        let extra = Extra {
            docstring: crate::docstring::preceding_docstring(declarator, self.src),
            signature: Some(util::init_signature(self.text(obj))),
            is_exported: Some(false),
            not_value_target: true,
            ..Extra::default()
        };
        let Some(row) = self.create_node(kind, &name, declarator, extra) else { return false };
        self.extract_variable_type_annotation(declarator, row);
        self.extract_owned_object_members(obj, row, kind, &name, false, false);
        true
    }

    /// extractAssignedObjectOwner: `window.App = {…}` / `App.utils = {…}` /
    /// `dw_page = {…}`. A plain identifier target is qualified like a
    /// declaration. A path's owner is named by its last link and qualified by
    /// the path as written, and so are its members (`window.App::init`); a
    /// path on the global object is global wherever it is written, so it is
    /// contained by the file. False (nothing extracted) for any other assignment.
    pub(super) fn extract_assigned_object_owner(&mut self, node: Node<'t>, module_level: bool) -> bool {
        let Some(obj) = self.owned_object_value(node.child_by_field_name("right")) else { return false };
        let Some(path) = self.object_owner_path(node.child_by_field_name("left")) else { return false };
        // A plain name assigned at module level is a global (`dw_page = {…}`);
        // in a function it is a local being reassigned.
        if path.len() == 1 && !module_level {
            return false;
        }
        let qualified_name = (path.len() > 1).then(|| path.join("."));
        let global = path.len() > 1 && is_host_global_root(&path[0]);
        let rest = if global { self.stack.split_off(1) } else { Vec::new() };
        let statement = node.parent().filter(|p| p.kind() == "expression_statement").unwrap_or(node);
        let name = path.last().cloned().unwrap_or_default();
        // `App.utils` is read as `App.utils`, never as a bare `utils`.
        let extra = Extra {
            docstring: crate::docstring::preceding_docstring(statement, self.src),
            signature: Some(util::init_signature(self.text(obj))),
            is_exported: Some(false),
            qualified_name: qualified_name.clone(),
            not_value_target: !(path.len() == 1 || global),
            ..Extra::default()
        };
        let row = self.create_node("variable", &name, node, extra);
        self.stack.extend(rest);
        let Some(row) = row else { return false };
        if let Some(qualified_name) = qualified_name {
            self.object_path_owners.insert(row, qualified_name);
        }
        self.extract_owned_object_members(obj, row, "variable", &name, false, global);
        true
    }

    /// objectOwnerPath: an assignment target's links written as plain names
    /// (`dw_page` → [dw_page], `App.utils.dom` → [App, utils, dom],
    /// `module.exports`, the module's export object, #2966), or None for
    /// anything else — `this.x`, `a[k]`, a call, another CommonJS export
    /// target (`exports.x`, `module.exports.x`), or a prototype.
    fn object_owner_path(&self, left: Option<Node<'t>>) -> Option<Vec<String>> {
        let mut path: Vec<String> = Vec::new();
        let mut cur = left?;
        while cur.kind() == "member_expression" {
            let property = cur.child_by_field_name("property")?;
            if property.kind() != "property_identifier" {
                return None;
            }
            path.push(self.text(property).to_string());
            cur = cur.child_by_field_name("object")?;
        }
        if cur.kind() != "identifier" {
            return None;
        }
        let root = self.text(cur);
        // `path` holds the links last to first here.
        let export_object = root == "module" && path.len() == 1 && path[0] == "exports";
        if !export_object && (root == "module" || root == "exports" || path.iter().any(|p| p == "prototype")) {
            return None;
        }
        path.push(root.to_string());
        path.reverse();
        Some(path)
    }

    // --- object-literal / store helpers -------------------------------------------------

    // --- extractTypeAlias + members (#359, #634) -------------------------------------

    // --- extractImport + binding refs ---------------------------------------------------

    pub(super) fn extract_import(&mut self, node: Node<'t>) {
        let import_text = self.text(node).trim().to_string();
        // typescriptExtractor.extractImport: the `source` field, quotes stripped
        // globally. A missing/empty module means the hook declined — no node.
        let Some(source_field) = node.child_by_field_name("source") else { return };
        let module_name: String = self
            .text(source_field)
            .chars()
            .filter(|c| *c != '\'' && *c != '"')
            .collect();
        if module_name.is_empty() {
            return;
        }
        self.create_node(
            "import",
            &module_name,
            node,
            Extra { signature: Some(import_text), ..Extra::default() },
        );
        let parent = self.top_row();
        self.push_ref(parent, &module_name, crate::buffers::EDGE_IMPORTS, node);
        self.emit_import_binding_refs(node, parent);
    }

    fn emit_import_binding_refs(&mut self, node: Node<'t>, from_row: u32) {
        let clause = named_kids(node)
            .find(|c| c.kind() == "import_clause");
        let Some(clause) = clause else { return }; // side-effect import

        let imports_kind = crate::buffers::EDGE_IMPORTS;
        let spec_text: String = node
            .child_by_field_name("source")
            .map(|s| self.text(s).chars().filter(|c| *c != '\'' && *c != '"').collect())
            .unwrap_or_default();
        let push = |w: &mut Self, name_node: Option<Node<'t>>, imported: &str| {
            let Some(n) = name_node else { return };
            let name = w.text(n).to_string();
            if name.is_empty() {
                return;
            }
            w.push_ref(from_row, &name, imports_kind, n);
            w.emit_import_binding(&name, &spec_text, imported, n);
        };

        for child in crate::walker::named_kids(clause) {
            match child.kind() {
                "identifier" => push(self, Some(child), "default"),
                "named_imports" => {
                    for spec in crate::walker::named_kids(child) {
                        if spec.kind() != "import_specifier" {
                            continue;
                        }
                        let original = spec.child_by_field_name("name").or_else(|| spec.named_child(0));
                        let imported = original.map(|o| self.text(o).to_string()).unwrap_or_default();
                        let n = spec.child_by_field_name("alias").or(original);
                        push(self, n, &imported);
                    }
                }
                "namespace_import" => {
                    let n = named_kids(child)
                        .find(|c| c.kind() == "identifier")
                        .or_else(|| child.named_child(0));
                    push(self, n, "*");
                }
                _ => {}
            }
        }
    }

    pub(super) fn emit_re_export_refs(&mut self, node: Node<'t>) {
        let from_row = self.top_row();
        let clause = named_kids(node)
            .find(|c| c.kind() == "export_clause");
        let spec_text: String = node
            .child_by_field_name("source")
            .map(|s| self.text(s).chars().filter(|c| *c != '\'' && *c != '"').collect())
            .unwrap_or_default();
        let Some(clause) = clause else {
            // `export * from './y'` / `export * as ns from './y'`: a wildcard
            // `reexport` row, exported as `*` or as the namespace name.
            if !spec_text.is_empty() {
                let ns = named_kids(node)
                    .find(|c| c.kind() == "namespace_export")
                    .and_then(|ne| named_kids(ne).find(|c| c.kind() == "identifier"))
                    .map(|id| self.text(id).to_string());
                self.emit_reexport_binding("*", ns.as_deref().unwrap_or("*"), &spec_text, node);
            }
            return;
        };
        let imports_kind = crate::buffers::EDGE_IMPORTS;
        for spec in crate::walker::named_kids(clause) {
            if spec.kind() != "export_specifier" {
                continue;
            }
            let name_node = spec.child_by_field_name("name").or_else(|| spec.named_child(0));
            let Some(n) = name_node else { continue };
            let name = self.text(n).to_string();
            if name.is_empty() {
                continue;
            }
            // `export { default as a } from './a'` forwards a default export:
            // no `imports` ref (nothing is named `default`), but a row so the
            // barrel chase can follow it.
            if name != "default" {
                self.push_ref(from_row, &name, imports_kind, n);
            }
            let exported_as = spec.child_by_field_name("alias").map(|a| self.text(a).to_string()).unwrap_or_else(|| name.clone());
            self.emit_reexport_binding(&name, &exported_as, &spec_text, n);
        }
    }

    // --- extractCall (TS/JS generic tail) -------------------------------------------------

    // --- extractInstantiation -----------------------------------------------------------

    // --- extractDecoratorsFor --------------------------------------------------------------

    // --- extractInheritance (TS/JS clauses) ---------------------------------------------------

    // --- type annotations (#381 — TS family only) ----------------------------------------------

}

/// A class expression's head, `class Widget extends Base`: its text up to the
/// body, trailing spaces and line breaks dropped. Mirrors classExpressionHead
/// (tree-sitter.ts).
fn class_expression_head(src: &str, node: Node<'_>, body: Node<'_>) -> String {
    src[node.start_byte()..body.start_byte()]
        .trim_end_matches(|c: char| [' ', '\t', '\r', '\n'].contains(&c))
        .to_string()
}

/// `.replace(/\s+/g, ' ')` for the tuple-contract signature.
pub(super) fn collapse_ws(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut in_ws = false;
    for c in s.chars() {
        if c.is_whitespace() {
            if !in_ws {
                out.push(' ');
                in_ws = true;
            }
        } else {
            out.push(c);
            in_ws = false;
        }
    }
    out
}
