//! What a TS/JS receiver holds at a call, where its own declaration doesn't
//! write it but the checker knows it: a local takes what the called function
//! returns, a callback's parameter what its callee declares for it, and a type
//! guard narrows either. Read from syntax trees, exactly or not at all: one
//! project function that is no overload, one type, no assignment in between.
use super::awaited::strip_ts_comments;
use super::iteration::named_children;
use super::method_call::TsTypedLocal;
use super::ts_known::TsNamedType;
use super::*;
use tree_sitter::Node;

type Span = (usize, usize);

/// How many functions' returns and pass-through calls one value's type is followed through.
const VALUE_DEPTH: usize = 12;
/// A file with a longer line is minified or generated.
const MAX_LINE: usize = 10_000;
/// Types whose members are another type's: a lookup by their own name finds nothing.
const UTILITY_TYPES: &[&str] =
    &["Pick", "Omit", "Partial", "Required", "Readonly", "NonNullable", "Extract", "Exclude", "Awaited", "ReturnType", "InstanceType", "Parameters"];

/// A type as a project file writes it, and every file read to find it.
#[derive(Clone)]
pub(super) struct TsRead {
    raw: String,
    file: String,
    language: String,
    line: i64,
    from: Vec<String>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum BindKind {
    Param,
    Variable,
    Function,
    /// A name a parameter's object pattern takes straight from its argument.
    Taken,
    /// A name no reader types: destructured otherwise, a class, a loop variable.
    Other,
}

#[derive(Clone, Copy)]
struct Bind {
    /// Where the name means this declaration.
    scope: Span,
    /// The parameter, declarator or function declaration.
    node: Span,
    /// The innermost function around it, or the file.
    function: Span,
    kind: BindKind,
}

/// An `if` whose whole condition is a call that can be a type guard.
struct Guard {
    at: usize,
    /// Where the tested name has passed the guard.
    holds: Span,
    /// `x.method()`, or `function(x)`.
    method: bool,
    callee: String,
}

/// One pass over a file's tree: its declarations, assignments and guards by name.
pub(super) struct FlowFile {
    path: String,
    language: String,
    source: Rc<SourceFile>,
    tree: Rc<tree_sitter::Tree>,
    binds: HashMap<String, Vec<Bind>>,
    /// Where each name is assigned, and the innermost function around that; `build` sorts them out into `given`.
    assigns: HashMap<String, Vec<(usize, Span)>>,
    /// The same by the declaration each means, by where that starts.
    given: HashMap<usize, Vec<(usize, Span)>>,
    guards: HashMap<String, Vec<Guard>>,
    functions: Vec<Span>,
    /// An import is named `require`, so a call of it loads no module.
    imports_require: bool,
    /// Where each line starts.
    lines: Vec<usize>,
}

fn is_function(kind: &str) -> bool {
    matches!(
        kind,
        "arrow_function" | "function_expression" | "function_declaration" | "generator_function" | "generator_function_declaration"
            | "method_definition"
    )
}

fn span(node: Node) -> Span {
    (node.start_byte(), node.end_byte())
}

fn holds(outer: Span, at: usize) -> bool {
    outer.0 <= at && at < outer.1
}

fn children<'t>(node: Node<'t>) -> Vec<Node<'t>> {
    named_children(node).into_iter().filter(|n| n.kind() != "comment").collect()
}

/// A function's parameters without a leading `this`, which no argument fills.
fn parameters<'t>(function: Node<'t>, text: &str) -> Vec<Node<'t>> {
    if let Some(lone) = function.child_by_field_name("parameter") {
        return vec![lone];
    }
    let mut params = function.child_by_field_name("parameters").map(children).unwrap_or_default();
    if params.first().is_some_and(|p| re!(r"^this\s*[?:]").is_match(&text[p.byte_range()])) {
        params.remove(0);
    }
    params
}

fn is_rest(param: Node) -> bool {
    param.kind() == "rest_pattern" || param.child_by_field_name("pattern").is_some_and(|p| p.kind() == "rest_pattern")
}

/// A type past its annotation's colon, parentheses, and `null` or `undefined` beside it.
fn one_type(node: Node) -> Option<Node> {
    match node.kind() {
        "type_annotation" | "parenthesized_type" => one_type(*children(node).first()?),
        "union_type" => {
            let nullish = |n: &Node| n.kind() == "literal_type" && children(*n).first().is_some_and(|c| matches!(c.kind(), "null" | "undefined"));
            let parts: Vec<Node> = children(node).into_iter().filter(|n| !nullish(n)).collect();
            if let [only] = parts.as_slice() { one_type(*only) } else { None }
        }
        _ => Some(node),
    }
}

/// The name of the one type `node` writes, its type arguments off; None for a
/// union of two, an array, an object or a utility type.
fn type_name(node: Node, text: &str) -> Option<String> {
    let node = one_type(node)?;
    let named = if node.kind() == "generic_type" { node.child_by_field_name("name")? } else { node };
    if !matches!(named.kind(), "type_identifier" | "nested_type_identifier") {
        return None;
    }
    let name: String = text[named.byte_range()].split_whitespace().collect();
    (!UTILITY_TYPES.contains(&name.as_str())).then_some(name)
}

fn type_parameters(node: Node, text: &str) -> HashSet<String> {
    let list = node.child_by_field_name("type_parameters").map(children).unwrap_or_default();
    list.into_iter().filter_map(|p| p.child_by_field_name("name")).map(|n| text[n.byte_range()].to_string()).collect()
}

fn pattern_names(node: Node, text: &str, out: &mut Vec<String>) {
    if matches!(node.kind(), "identifier" | "shorthand_property_identifier_pattern") {
        out.push(text[node.byte_range()].to_string());
    }
    for child in children(node) {
        pattern_names(child, text, out);
    }
}

/// What a part of an object pattern takes, and the name it gives it: `scene`,
/// `scene: thing`, or either with a default.
fn taken_name(part: Node) -> Option<(Node, Node)> {
    fn past_default(n: Node) -> Option<Node> {
        if n.kind().ends_with("assignment_pattern") { n.child_by_field_name("left") } else { Some(n) }
    }
    let (key, name) = if part.kind() == "pair_pattern" {
        (part.child_by_field_name("key")?, past_default(part.child_by_field_name("value")?)?)
    } else {
        let name = past_default(part)?;
        (name, name)
    };
    matches!(name.kind(), "identifier" | "shorthand_property_identifier_pattern").then_some((key, name))
}

/// `Name`, `ns.Name` or `Name<…>`, without the type arguments: they don't change
/// which declaration a member call reaches. None for a union or any other type.
fn one_named_type(written: &str) -> Option<&str> {
    let written = written.trim();
    let name = re!(r"^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*").find(written)?.as_str();
    let arguments = written[name.len()..].trim_start();
    let mut depth = 0usize;
    let mut previous = ' ';
    for (at, c) in arguments.char_indices() {
        match c {
            '<' => depth += 1,
            '>' if previous != '=' => depth = depth.checked_sub(1)?,
            _ => {}
        }
        if depth == 0 && at + c.len_utf8() < arguments.len() { return None; }
        previous = c;
    }
    (depth == 0).then_some(name)
}

/// The value past `(…)`.
fn bare(mut node: Node) -> Node {
    while node.kind() == "parenthesized_expression" {
        let Some(inner) = children(node).first().copied() else { break };
        node = inner;
    }
    node
}

impl FlowFile {
    fn build(path: String, language: String, source: Rc<SourceFile>, tree: Rc<tree_sitter::Tree>) -> Self {
        let mut at = 0;
        let lines = source.iter().map(|line| { let start = at; at += line.len() + 1; start }).collect();
        let mut file = FlowFile {
            lines,
            path, language, source, tree: tree.clone(),
            binds: HashMap::new(), assigns: HashMap::new(), given: HashMap::new(), guards: HashMap::new(), functions: Vec::new(), imports_require: false,
        };
        let root = tree.root_node();
        // (node, the innermost block around it, the innermost function's extent)
        let mut stack = vec![(root, span(root), span(root))];
        while let Some((node, block, function)) = stack.pop() {
            let (inner, body) = file.visit(node, block, function);
            stack.extend(children(node).into_iter().rev().map(|child| (child, inner, body)));
        }
        for (name, all) in std::mem::take(&mut file.assigns) {
            for (at, function) in all {
                let Some(bind) = file.bind_at(&name, at) else { continue };
                file.given.entry(bind.node.0).or_default().push((at, function));
            }
        }
        file
    }

    fn bind(&mut self, name: &str, scope: Span, node: Node, kind: BindKind, function: Span) {
        self.binds.entry(name.to_string()).or_default().push(Bind { scope, node: span(node), kind, function });
    }

    fn bind_pattern(&mut self, pattern: Node, scope: Span, node: Node, plain: BindKind, function: Span) {
        let source = self.source.clone();
        if pattern.kind() == "identifier" {
            self.bind(&source.text()[pattern.byte_range()], scope, node, plain, function);
            return;
        }
        let mut names = Vec::new();
        pattern_names(pattern, source.text(), &mut names);
        for name in names {
            self.bind(&name, scope, node, BindKind::Other, function);
        }
    }

    /// Record what `node` declares, assigns or tests; the block and function its children are in.
    fn visit(&mut self, node: Node, block: Span, function: Span) -> (Span, Span) {
        let source = self.source.clone();
        let text = source.text();
        let here = span(node);
        let kind = node.kind();
        if matches!(kind, "function_declaration" | "generator_function_declaration" | "function_signature") {
            if let Some(name) = node.child_by_field_name("name") {
                self.bind(&text[name.byte_range()], block, node, BindKind::Function, function);
            }
        }
        if is_function(kind) {
            self.functions.push(here);
            if kind == "function_expression" {
                if let Some(name) = node.child_by_field_name("name") {
                    self.bind(&text[name.byte_range()], here, node, BindKind::Other, here);
                }
            }
            for param in parameters(node, text) {
                let pattern = param.child_by_field_name("pattern").unwrap_or(param);
                if pattern.kind() == "object_pattern" {
                    for part in children(pattern) {
                        match taken_name(part) {
                            Some((_, name)) => self.bind(&text[name.byte_range()], here, name, BindKind::Taken, here),
                            None => self.bind_pattern(part, here, param, BindKind::Other, here),
                        }
                    }
                    continue;
                }
                self.bind_pattern(pattern, here, param, BindKind::Param, here);
            }
            return (here, here);
        }
        match kind {
            "statement_block" | "for_statement" | "switch_body" | "class_static_block" => return (here, function),
            "catch_clause" => {
                if let Some(parameter) = node.child_by_field_name("parameter") {
                    self.bind_pattern(parameter, here, node, BindKind::Other, function);
                }
                return (here, function);
            }
            "for_in_statement" => {
                if let Some(left) = node.child_by_field_name("left") {
                    match node.child_by_field_name("kind") {
                        Some(word) => {
                            let scope = if word.kind() == "var" { function } else { here };
                            self.bind_pattern(left, scope, node, BindKind::Other, function);
                        }
                        None => self.assign(left, function),
                    }
                }
                return (here, function);
            }
            "variable_declarator" => {
                if let Some(name) = node.child_by_field_name("name") {
                    let var = node.parent().is_some_and(|p| p.kind() == "variable_declaration");
                    self.bind_pattern(name, if var { function } else { block }, node, BindKind::Variable, function);
                }
            }
            "class_declaration" | "abstract_class_declaration" | "enum_declaration" | "internal_module" => {
                if let Some(name) = node.child_by_field_name("name") {
                    self.bind(&text[name.byte_range()], block, node, BindKind::Other, function);
                }
            }
            "assignment_expression" | "augmented_assignment_expression" => {
                if let Some(left) = node.child_by_field_name("left") { self.assign(left, function); }
            }
            "update_expression" => {
                if let Some(argument) = node.child_by_field_name("argument") { self.assign(argument, function); }
            }
            "if_statement" => self.guard(node),
            // `import require = require('./x')`, which has no import row.
            "import_require_clause" => self.imports_require |= children(node).first().is_some_and(|n| &text[n.byte_range()] == "require"),
            _ => {}
        }
        (block, function)
    }

    fn assign(&mut self, target: Node, function: Span) {
        if matches!(target.kind(), "member_expression" | "subscript_expression") {
            return;
        }
        let source = self.source.clone();
        let mut names = Vec::new();
        pattern_names(target, source.text(), &mut names);
        for name in names {
            self.assigns.entry(name).or_default().push((target.start_byte(), function));
        }
    }

    /// `if (x.m()) {…}`, `if (f(x)) {…}`, or either negated above a lone `return` or `throw`.
    fn guard(&mut self, node: Node) {
        let source = self.source.clone();
        let text = source.text();
        let (Some(condition), Some(then)) = (node.child_by_field_name("condition"), node.child_by_field_name("consequence")) else { return };
        let mut test = bare(condition);
        let negated = test.kind() == "unary_expression" && text[test.byte_range()].starts_with('!');
        if negated {
            let Some(argument) = test.child_by_field_name("argument") else { return };
            test = bare(argument);
        }
        if test.kind() != "call_expression" || test.child_by_field_name("type_arguments").is_some() {
            return;
        }
        let (Some(callee), Some(arguments)) = (test.child_by_field_name("function"), test.child_by_field_name("arguments")) else { return };
        let arguments = children(arguments);
        let (name, method, callee) = match (callee.kind(), arguments.as_slice()) {
            ("member_expression", []) => {
                let (Some(object), Some(property)) = (callee.child_by_field_name("object"), callee.child_by_field_name("property")) else { return };
                (object, true, property)
            }
            ("identifier", [argument]) => (*argument, false, callee),
            _ => return,
        };
        if name.kind() != "identifier" {
            return;
        }
        let holds = if negated {
            let leaves = |n: Node| matches!(n.kind(), "return_statement" | "throw_statement");
            let exits = leaves(then) || (then.kind() == "statement_block" && matches!(children(then).as_slice(), [only] if leaves(*only)));
            if !exits || node.child_by_field_name("alternative").is_some() {
                return;
            }
            // What follows in the same list of statements has passed it; after an `else if`,
            // another statement's body without braces or another `case`, nothing has.
            let Some(list) = node.parent().filter(|p| matches!(p.kind(), "statement_block" | "program" | "switch_case" | "switch_default")) else { return };
            (node.end_byte(), list.end_byte())
        } else {
            span(then)
        };
        let guard = Guard { at: test.start_byte(), holds, method, callee: text[callee.byte_range()].to_string() };
        self.guards.entry(text[name.byte_range()].to_string()).or_default().push(guard);
    }

    /// The declaration of a binding; of a name an object pattern takes from a
    /// parameter, that parameter and the property it takes.
    fn parameter_of(&self, bind: Bind) -> Option<(Node<'_>, Option<String>)> {
        let mut part = self.node(bind.node)?;
        if bind.kind != BindKind::Taken { return Some((part, None)); }
        while part.parent()?.kind() != "object_pattern" { part = part.parent()?; }
        let taken = taken_name(part).map(|(key, _)| self.source.text()[key.byte_range()].to_string());
        let pattern = part.parent()?;
        let param = pattern.parent().filter(|p| matches!(p.kind(), "required_parameter" | "optional_parameter"));
        Some((param.unwrap_or(pattern), taken))
    }

    /// The type a function type gives its parameter at `position`, or, of an
    /// object type written there, its property `taken`; none for a type parameter.
    fn function_type_parameter(&self, function: Node, position: usize, taken: Option<&str>, mut generic: HashSet<String>) -> Option<TsRead> {
        let text = self.source.text();
        generic.extend(type_parameters(function, text));
        let all = parameters(function, text);
        let upto = all.get(..=position)?;
        if upto.iter().any(|p| is_rest(*p)) { return None; }
        let mut written = upto[position].child_by_field_name("type")?;
        if let Some(key) = taken {
            let object = one_type(written).filter(|t| t.kind() == "object_type")?;
            let property = children(object).into_iter().find(|p| p.kind() == "property_signature" && p.child_by_field_name("name").is_some_and(|n| &text[n.byte_range()] == key))?;
            written = property.child_by_field_name("type")?;
        }
        let name = type_name(written, text).filter(|n| !generic.contains(n.split('.').next().unwrap_or(n)))?;
        Some(self.read(name, function, vec![self.path.clone()]))
    }

    /// The class, interface or alias a graph node stands for.
    fn type_declaration(&self, node: &KNode) -> Option<Node<'_>> {
        let at = ((node.start_line - 1).max(0) as usize, node.start_column.max(0) as usize);
        let mut found = super::iteration::descendant_for_position(self.tree.root_node(), self.source.text(), at);
        loop {
            match found.kind() {
                "class_declaration" | "abstract_class_declaration" | "class" | "interface_declaration" | "type_alias_declaration" if found.is_named() => return Some(found),
                "export_statement" => found = found.child_by_field_name("declaration")?,
                _ => found = found.parent()?,
            }
        }
    }

    fn node(&self, at: Span) -> Option<Node<'_>> {
        let mut node = self.tree.root_node().descendant_for_byte_range(at.0, at.1)?;
        // An only child covers the same bytes; the declaration is the outermost.
        while let Some(parent) = node.parent().filter(|p| span(*p) == at && p.kind() != "program") {
            node = parent;
        }
        Some(node)
    }

    /// The declaration `name` means at `at`; of a function and a namespace merged with it, the function.
    fn bind_at(&self, name: &str, at: usize) -> Option<Bind> {
        self.binds.get(name)?.iter().filter(|b| holds(b.scope, at))
            .min_by_key(|b| (b.scope.1 - b.scope.0, b.kind != BindKind::Function)).copied()
    }

    /// Whether a call of `name` runs the function `bind` declares: no other of
    /// the name beside it, an overload, and nothing assigned to the name.
    fn is_one_function(&self, name: &str, bind: Bind) -> bool {
        bind.kind == BindKind::Function && !self.given.contains_key(&bind.node.0)
            && self.binds[name].iter().filter(|b| b.scope == bind.scope && b.kind == BindKind::Function).count() == 1
    }

    /// Whether something else gives the variable a value before `to`, from
    /// `from` on: a second `var` of its name, an assignment in between, or one
    /// in another function, which may run at any time.
    fn given_between(&self, name: &str, bind: Bind, from: usize, to: usize) -> bool {
        self.binds[name].iter().any(|b| b.scope == bind.scope && b.node != bind.node)
            || self.given.get(&bind.node.0).is_some_and(|all| all.iter().any(|(at, function)| *function != bind.function || (*at >= from && *at < to)))
    }

    fn function_at(&self, at: usize) -> Option<Span> {
        self.functions.iter().filter(|f| holds(**f, at)).min_by_key(|f| f.1 - f.0).copied()
    }

    fn read(&self, raw: String, at: Node, from: Vec<String>) -> TsRead {
        TsRead { raw, file: self.path.clone(), language: self.language.clone(), line: at.start_position().row as i64 + 1, from }
    }

    /// The type a declaration itself says: its annotation, or the class it constructs.
    fn own_type(&self, bind: Bind) -> Option<TsRead> {
        let node = self.node(bind.node)?;
        let text = self.source.text();
        if let Some(written) = node.child_by_field_name("type") {
            return Some(self.read(type_name(written, text)?, node, Vec::new()));
        }
        let value = bare(node.child_by_field_name("value").filter(|_| bind.kind == BindKind::Variable)?);
        let class = value.child_by_field_name("constructor").filter(|_| value.kind() == "new_expression")?;
        Some(self.read(self.class_name(class)?, node, Vec::new()))
    }

    /// `const { X } = require('./x')`, or `await import('./x')`, by its declarator.
    fn is_required(&self, declarator: Node) -> bool {
        let mut value = declarator.child_by_field_name("value").map(bare);
        while let Some(next) = value.filter(|v| matches!(v.kind(), "await_expression" | "member_expression")) {
            value = next.child_by_field_name("object").or_else(|| children(next).first().copied()).map(bare);
        }
        let callee = value.filter(|v| v.kind() == "call_expression").and_then(|v| v.child_by_field_name("function"));
        callee.is_some_and(|f| f.kind() == "import" || (!self.imports_require && &self.source.text()[f.byte_range()] == "require"))
    }

    /// `X` or `ns.X` after `new`, unless a parameter or local holds that name.
    fn class_name(&self, class: Node) -> Option<String> {
        let name: String = self.source.text()[class.byte_range()].split_whitespace().collect();
        let named = re!(r"^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$").is_match(&name);
        let held = self.bind_at(name.split('.').next().unwrap_or(""), class.start_byte())
            .is_some_and(|b| match b.kind {
                BindKind::Param | BindKind::Variable | BindKind::Taken => true,
                BindKind::Function => false,
                // A class, an enum, a namespace or what a `require` hands out is what
                // the name means; another destructured value isn't.
                BindKind::Other => !self.node(b.node).is_some_and(|n| n.kind().ends_with("class_declaration") || matches!(n.kind(), "enum_declaration" | "internal_module") || self.is_required(n)),
            });
        (named && !held).then_some(name)
    }
}

impl KernelResolver {
    fn flow_file(&mut self, path: &str, language: &str, r: &ResolveRefIn) -> Option<Rc<FlowFile>> {
        let source = self.read_file(path)?;
        if let Some((read, file)) = self.ts_flow_files.get(path) {
            if Rc::ptr_eq(read, &source) { return file.clone(); }
        }
        // A bundle's names are nothing a person declares a receiver with.
        if source.iter().any(|line| line.len() > MAX_LINE) {
            self.ts_flow_files.put(path.to_string(), (source, None));
            return None;
        }
        let at = ResolveRefIn { file_path: path.to_string(), language: language.to_string(), ..r.clone() };
        let tree = probe!(r, "ts_flow_parse", self.parsed_tree(&source, &at))?;
        let mut file = probe!(r, "ts_flow_build", FlowFile::build(path.to_string(), language.to_string(), source.clone(), tree));
        file.imports_require |= self.import_mappings(path).is_ok_and(|m| m.iter().any(|i| i.local_name == "require"));
        let file = Rc::new(file);
        self.ts_flow_files.put(path.to_string(), (source, Some(file.clone())));
        Some(file)
    }

    /// The one project function a bare call's name means at `at`: the
    /// declaration in scope, or the file's import of it. None for an overload,
    /// whose signature for the call can't be told, or any other binding.
    fn called_function(&mut self, file: &Rc<FlowFile>, name: &str, at: usize, r: &ResolveRefIn) -> Res<Option<(Rc<FlowFile>, Span)>> {
        if let Some(bind) = file.bind_at(name, at) {
            return Ok(file.is_one_function(name, bind).then(|| (file.clone(), bind.node)));
        }
        if !self.import_mappings(&file.path)?.named(&name).any(|m| m.local_name == name) {
            return Ok(None);
        }
        let mut site = r.clone().naming(name, "calls");
        site.file_path = file.path.clone();
        site.language = file.language.clone();
        site.line = file.lines.partition_point(|start| *start <= at) as i64;
        Ok(match self.resolve_via_import(&site)? {
            Some(hit) => self.declared_function(&hit.node, r),
            None => None,
        })
    }

    /// Where the function an import names is written, unless a call of it can't be told to run it.
    fn declared_function(&mut self, function: &KNode, r: &ResolveRefIn) -> Option<(Rc<FlowFile>, Span)> {
        if function.kind != "function" || !is_ts_flow_language(&function.language) {
            return None;
        }
        let target = self.flow_file(&function.file_path, &function.language, r)?;
        let line = |b: &Bind| target.node(b.node).map(|n| n.start_position().row as i64 + 1);
        let bind = target.binds.get(&function.name)?.iter().find(|b| b.kind == BindKind::Function && line(b) == Some(function.start_line)).copied()?;
        target.is_one_function(&function.name, bind).then(|| (target.clone(), bind.node))
    }

    /// The file `require('./x')` loads and the function it hands out, in `require('./x')()`.
    fn required_function(&mut self, file: &Rc<FlowFile>, required: Node, r: &ResolveRefIn) -> Res<Option<(String, Rc<FlowFile>, Span)>> {
        let text = file.source.text();
        let (Some(callee), Some(arguments)) = (required.child_by_field_name("function"), required.child_by_field_name("arguments")) else { return Ok(None) };
        let [module] = children(arguments)[..] else { return Ok(None) };
        if &text[callee.byte_range()] != "require" || module.kind() != "string" || file.imports_require || file.bind_at("require", required.start_byte()).is_some() {
            return Ok(None);
        }
        let module = text[module.byte_range()].trim_matches(['\'', '"']);
        let Some(path) = self.resolve_import_path(module, &file.path, &file.language)?.filter(|p| self.known_file(p)) else { return Ok(None) };
        let want = ExportWant { is_default: true, is_namespace: false, exported_name: "default".to_string(), member_name: None };
        let found = self.find_exported_symbol(&path, &want, &file.language, &mut HashSet::new(), 0)?;
        Ok(found.and_then(|function| self.declared_function(&function, r)).map(|(target, function)| (path, target, function)))
    }

    /// What a project function returns: the type it writes, or, with none
    /// written, the type of its one `return`.
    fn returned_type(&mut self, file: &Rc<FlowFile>, function: Span, r: &ResolveRefIn, depth: usize) -> Res<Option<TsRead>> {
        let text = file.source.text();
        let Some(node) = file.node(function) else { return Ok(None) };
        let generic = type_parameters(node, text);
        let from = vec![file.path.clone()];
        if let Some(written) = node.child_by_field_name("return_type") {
            // A type predicate says what a boolean means.
            let name = (written.kind() == "type_annotation").then(|| type_name(written, text)).flatten();
            return Ok(name.filter(|n| !generic.contains(n.split('.').next().unwrap_or(n))).map(|n| file.read(n, node, from)));
        }
        let is_async = node.child(0).is_some_and(|c| c.kind() == "async");
        if !generic.is_empty() || is_async || node.kind() != "function_declaration" {
            return Ok(None);
        }
        let Some(body) = node.child_by_field_name("body") else { return Ok(None) };
        let mut returns = Vec::new();
        let mut stack = vec![body];
        while let Some(next) = stack.pop() {
            if next.kind() == "return_statement" { returns.push(next); }
            stack.extend(children(next).into_iter().filter(|c| !is_function(c.kind())));
        }
        let [only] = returns.as_slice() else { return Ok(None) };
        let Some(value) = children(*only).first().copied().filter(|_| only.parent() == Some(body)) else { return Ok(None) };
        let read = self.value_type(file, value, r, depth, false)?;
        Ok(read.map(|mut read| { read.from.splice(0..0, from); read }))
    }

    /// The type of the value `value` is: a call of one project function, a
    /// call of a member that says what it returns, or its argument, or, below the top,
    /// `new X()`, which a declaration's own reader has there.
    fn value_type(&mut self, file: &Rc<FlowFile>, value: Node, r: &ResolveRefIn, depth: usize, top: bool) -> Res<Option<TsRead>> {
        let value = bare(value);
        if depth >= VALUE_DEPTH { return Ok(None); }
        if value.kind() == "new_expression" && !top {
            let class = value.child_by_field_name("constructor").and_then(|c| file.class_name(c));
            return Ok(class.map(|name| file.read(name, value, Vec::new())));
        }
        if value.kind() != "call_expression" || value.child_by_field_name("type_arguments").is_some() {
            return Ok(None);
        }
        let (Some(callee), Some(arguments)) = (value.child_by_field_name("function"), value.child_by_field_name("arguments")) else { return Ok(None) };
        let text = file.source.text();
        if callee.kind() == "identifier" {
            let Some((target, function)) = self.called_function(file, &text[callee.byte_range()], value.start_byte(), r)? else { return Ok(None) };
            return self.returned_type(&target, function, r, depth + 1);
        }
        if callee.kind() == "call_expression" {
            let Some((path, target, function)) = self.required_function(file, callee, r)? else { return Ok(None) };
            // The module's own file too: it may hand on another's function.
            let read = self.returned_type(&target, function, r, depth + 1)?;
            return Ok(read.map(|mut read| { read.from.push(path); read }));
        }
        let (Some(object), Some(member)) = (callee.child_by_field_name("object"), callee.child_by_field_name("property")) else { return Ok(None) };
        if object.kind() != "identifier" { return Ok(None); }
        let (holder, member) = (&text[object.byte_range()], &text[member.byte_range()]);
        let Some(bind) = file.bind_at(holder, value.start_byte()) else { return Ok(None) };
        let Some(held) = file.own_type(bind).filter(|_| !file.given_between(holder, bind, bind.node.1, value.start_byte())) else { return Ok(None) };
        if let (Some(owner), [argument]) = (self.read_type_node(&held, r)?.filter(|n| n.kind == "class"), &children(arguments)[..]) {
            if let Some(method) = self.ts_method_up_chain(&owner, member, &r.clone().at(&owner), 0)?.0 {
                if self.returns_its_argument(&method, r) {
                    let read = self.value_type(file, *argument, r, depth + 1, false)?;
                    return Ok(read.map(|mut read| { read.from.extend([owner.file_path.clone(), method.file_path.clone()]); read }));
                }
            }
        }
        let Some((owner, alias)) = self.read_member_owner(&held, r)? else { return Ok(None) };
        let read = self.member_returns(&owner, member, r, &mut HashSet::new())?.flatten();
        Ok(read.map(|mut read| { read.from.extend(alias); read }))
    }

    /// The class or interface a read type names, itself or through an alias,
    /// or the alias of an object type, whose members are its own.
    fn read_member_owner(&mut self, read: &TsRead, r: &ResolveRefIn) -> Res<Option<(Arc<KNode>, Option<String>)>> {
        if let Some(node) = self.read_type_node(read, r)? { return Ok(Some((node, None))); }
        let at = read.site(r);
        let Some(alias) = self.named_alias(&read.raw, &at)? else { return Ok(None) };
        let file = Some(alias.file_path.clone());
        Ok(Some((self.ts_aliased_type(&alias.name, &alias.file_path, &at)?.unwrap_or(alias), file)))
    }

    /// The type alias `written` names where `at` is: the one its import leads
    /// to, whatever that file calls it, or one the file itself declares.
    fn named_alias(&mut self, written: &str, at: &ResolveRefIn) -> Res<Option<Arc<KNode>>> {
        let head = written.split('.').next().unwrap_or(written);
        let (file, name) = if self.import_mappings(&at.file_path)?.named(&head).any(|i| i.local_name == head) {
            let Some(hit) = self.resolve_via_import(&at.clone().naming(written, "references"))? else { return Ok(None) };
            (hit.node.file_path.clone(), hit.node.name.clone())
        } else {
            (at.file_path.clone(), written.to_string())
        };
        Ok(self.nodes_named_in_file(&file, &name)?.iter().find(|n| n.name == name && n.kind == "type_alias").cloned())
    }

    /// What the member `name` of a type says it returns, its own or else the
    /// one its supertypes agree on: a method's return type, or that of a
    /// property's function type. `None` where no project type declares it,
    /// `Some(None)` unless it is one declaration, not generic, of one type.
    fn member_returns(&mut self, owner: &Arc<KNode>, name: &str, r: &ResolveRefIn, seen: &mut HashSet<String>) -> Res<Option<Option<TsRead>>> {
        if seen.len() >= 64 { return Ok(Some(None)); }
        if !seen.insert(owner.id.clone()) { return Ok(None); }
        let Some(file) = self.flow_file(&owner.file_path, &owner.language, r) else { return Ok(None) };
        let text = file.source.text();
        let Some(declaration) = file.type_declaration(owner) else { return Ok(None) };
        let body = declaration.child_by_field_name("body").or_else(|| declaration.child_by_field_name("value").and_then(one_type).filter(|v| v.kind() == "object_type"));
        let Some(body) = body else { return Ok(None) };
        let named = |n: &Node| n.child_by_field_name("name").is_some_and(|m| &text[m.byte_range()] == name);
        let marked = |n: &Node, word: &str| (0..n.child_count()).filter_map(|i| n.child(i as _)).any(|c| c.kind() == word);
        let members: Vec<Node> = children(body).into_iter().filter(|n| named(n) && !marked(n, "static")).collect();
        if let [member] = members[..] {
            let returned = match member.kind() {
                "method_definition" | "method_signature" | "abstract_method_signature" if !marked(&member, "get") && !marked(&member, "set") => Some(member),
                "property_signature" | "public_field_definition" => member.child_by_field_name("type").and_then(one_type).filter(|t| t.kind() == "function_type"),
                _ => None,
            };
            let returned = returned.filter(|f| type_parameters(*f, text).is_empty()).and_then(|f| f.child_by_field_name("return_type"));
            let generic = type_parameters(declaration, text);
            let name = returned.and_then(|t| type_name(t, text)).filter(|n| !generic.contains(n));
            return Ok(Some(name.map(|n| file.read(n, member, vec![owner.file_path.clone()]))));
        }
        if !members.is_empty() { return Ok(Some(None)); }
        if !matches!(owner.kind.as_str(), "class" | "interface") { return Ok(None); }
        let mut agreed: Option<TsRead> = None;
        for written in self.ts_head_supertypes(owner).unwrap_or_default() {
            // A package's or the platform's type leaves the member to the others.
            let TsNamedType::Node(base) = self.ts_named_type(&written, owner, r)? else { continue };
            let Some(given) = self.member_returns(&base, name, r, seen)? else { continue };
            let Some(mut read) = given else { return Ok(Some(None)) };
            if let Some(first) = agreed.take() {
                let same = (&first.file, &first.raw) == (&read.file, &read.raw)
                    || self.read_type_node(&first, r)?.is_some_and(|a| matches!(self.read_type_node(&read, r), Ok(Some(b)) if a.id == b.id));
                if !same { return Ok(Some(None)); }
                let more = std::mem::replace(&mut read, first).from;
                read.from.extend(more);
            }
            agreed = Some(read);
        }
        Ok(agreed.map(|mut read| { read.from.push(owner.file_path.clone()); Some(read) }))
    }

    /// `add<T extends IDisposable>(o: T): T`.
    fn returns_its_argument(&mut self, method: &KNode, r: &ResolveRefIn) -> bool {
        let Some(file) = self.flow_file(&method.file_path, &method.language, r) else { return false };
        let text = file.source.text();
        let at = ((method.start_line - 1).max(0) as usize, method.start_column.max(0) as usize);
        let mut node = super::iteration::descendant_for_position(file.tree.root_node(), text, at);
        while !matches!(node.kind(), "method_definition" | "method_signature" | "abstract_method_signature") {
            let Some(parent) = node.parent() else { return false };
            node = parent;
        }
        let given = match parameters(node, text)[..] {
            [only] if !is_rest(only) => only.child_by_field_name("type").and_then(|t| type_name(t, text)),
            _ => None,
        };
        let returned = node.child_by_field_name("return_type").and_then(|t| type_name(t, text));
        given.is_some_and(|name| returned.as_ref() == Some(&name) && type_parameters(node, text).contains(&name))
    }

    /// A callback's untyped parameter, by the function type its callee
    /// declares for that argument.
    fn callback_parameter_type(&mut self, file: &Rc<FlowFile>, param: Span, r: &ResolveRefIn) -> Res<Option<TsRead>> {
        let text = file.source.text();
        let Some(node) = file.node(param) else { return Ok(None) };
        if node.child_by_field_name("value").is_some() { return Ok(None); }
        let mut function = node;
        while !is_function(function.kind()) {
            let Some(parent) = function.parent() else { return Ok(None) };
            function = parent;
        }
        let own = parameters(function, text);
        let Some(position) = own.iter().position(|p| span(*p) == param) else { return Ok(None) };
        if !matches!(function.kind(), "arrow_function" | "function_expression") || own[..position].iter().any(|p| is_rest(*p)) {
            return Ok(None);
        }
        let Some(arguments) = function.parent().filter(|p| p.kind() == "arguments") else { return Ok(None) };
        let Some(call) = arguments.parent().filter(|c| c.kind() == "call_expression" && c.child_by_field_name("type_arguments").is_none()) else { return Ok(None) };
        let Some(callee) = call.child_by_field_name("function").filter(|c| c.kind() == "identifier") else { return Ok(None) };
        let given = children(arguments);
        let Some(index) = given.iter().position(|a| *a == function) else { return Ok(None) };
        if given[..index].iter().any(|a| a.kind() == "spread_element") { return Ok(None); }
        let Some((target, declared)) = self.called_function(file, &text[callee.byte_range()], call.start_byte(), r)? else { return Ok(None) };
        let text = target.source.text();
        let Some(declared) = target.node(declared) else { return Ok(None) };
        let at = |list: &[Node<'_>], index: usize| -> Option<Span> {
            let upto = list.get(..=index)?;
            if upto.iter().any(|p| is_rest(*p)) { return None; }
            upto[index].child_by_field_name("type").map(span)
        };
        let Some(callback) = at(&parameters(declared, text), index).and_then(|t| target.node(t)).and_then(one_type) else { return Ok(None) };
        if callback.kind() != "function_type" { return Ok(None); }
        let mut generic = type_parameters(declared, text);
        generic.extend(type_parameters(callback, text));
        let name = at(&parameters(callback, text), position).and_then(|t| target.node(t)).and_then(|t| type_name(t, text));
        Ok(name.filter(|n| !generic.contains(n.split('.').next().unwrap_or(n))).map(|n| target.read(n, declared, vec![target.path.clone()])))
    }

    /// The parameter of a function that is the whole value of a variable
    /// written with a function type, by that type: `const onChange: OnChange =
    /// ({ scene }) => …`, where `OnChange` is `(props: { scene: Scene }) => void`.
    fn declared_parameter_type(&mut self, file: &Rc<FlowFile>, bind: Bind, r: &ResolveRefIn) -> Res<Option<TsRead>> {
        let text = file.source.text();
        let Some((param, taken)) = file.parameter_of(bind) else { return Ok(None) };
        if param.child_by_field_name("type").is_some() { return Ok(None); }
        let mut function = param;
        while !is_function(function.kind()) {
            let Some(parent) = function.parent() else { return Ok(None) };
            function = parent;
        }
        let own = parameters(function, text);
        let Some(position) = own.iter().position(|p| span(*p) == span(param)) else { return Ok(None) };
        if own[..=position].iter().any(|p| is_rest(*p)) { return Ok(None); }
        let mut holder = function.parent();
        while holder.is_some_and(|h| h.kind() == "parenthesized_expression") { holder = holder.and_then(|h| h.parent()); }
        let Some(written) = holder.filter(|h| h.kind() == "variable_declarator").and_then(|h| h.child_by_field_name("type")).and_then(one_type) else { return Ok(None) };
        if written.kind() == "function_type" {
            return Ok(file.function_type_parameter(written, position, taken.as_deref(), HashSet::new()));
        }
        // One alias of a function type, which this file declares or imports.
        let Some(name) = type_name(written, text) else { return Ok(None) };
        let site = file.read(name.clone(), written, Vec::new()).site(r);
        let Some(alias) = self.named_alias(&name, &site)? else { return Ok(None) };
        let Some(target) = self.flow_file(&alias.file_path, &alias.language, r) else { return Ok(None) };
        let Some(declaration) = target.type_declaration(&alias) else { return Ok(None) };
        let value = declaration.child_by_field_name("value").and_then(one_type).filter(|v| v.kind() == "function_type");
        let generic = type_parameters(declaration, target.source.text());
        Ok(value.and_then(|v| target.function_type_parameter(v, position, taken.as_deref(), generic)))
    }

    /// The class or interface a read type names, in the file that writes it.
    fn read_type_node(&mut self, read: &TsRead, r: &ResolveRefIn) -> Res<Option<Arc<KNode>>> {
        let at = read.site(r);
        Ok(match self.ts_named_type_in(&read.raw, &read.file, &read.language, "", &at)? {
            TsNamedType::Node(node) => Some(node),
            _ => None,
        })
    }

    /// The type the guards before the call narrow the receiver to, each from
    /// the type the ones before it leave: the one its predicate names, when
    /// that is narrower. Any other test of the receiver changes nothing.
    fn narrowed_type(&mut self, file: &Rc<FlowFile>, name: &str, bind: Bind, at: usize, held: Option<&TsRead>, r: &ResolveRefIn) -> Res<Option<TsRead>> {
        let Some(guards) = file.guards.get(name) else { return Ok(None) };
        let mut held_node = match held {
            Some(read) => match self.read_type_node(read, r)? { Some(node) => Some(node), None => return Ok(None) },
            None => None,
        };
        let mut from = held.map(|h| h.from.clone()).unwrap_or_default();
        let mut narrowed = None;
        // What a guard says of one type is asked once.
        let mut asked: HashSet<(bool, &str)> = HashSet::new();
        for guard in guards.iter().filter(|g| holds(g.holds, at)) {
            if asked.contains(&(guard.method, guard.callee.as_str())) { continue; }
            let same_binding = file.bind_at(name, guard.at).is_some_and(|b| b.node == bind.node);
            if !same_binding || file.function_at(guard.at) != file.function_at(at) || file.given_between(name, bind, guard.at, at) { continue; }
            asked.insert((guard.method, guard.callee.as_str()));
            let Some(read) = self.guard_type(file, guard, held_node.as_ref(), r)? else { continue };
            let Some(node) = self.read_type_node(&read, r)? else { continue };
            if let Some(held_node) = &held_node {
                if held_node.id == node.id { continue; }
                let Some(files) = self.subtype_files(&node, held_node, r)? else { continue };
                from.extend(read.from.iter().cloned().chain(files));
            } else {
                // The type's own file too: an edit there can change what it extends.
                from.extend(read.from.iter().cloned().chain([node.file_path.clone()]));
            }
            held_node = Some(node);
            narrowed = Some(read);
            asked.clear();
        }
        Ok(narrowed.map(|read| TsRead { from, ..read }))
    }

    /// The type the predicate of a guard's function, or of a method of `held`, names.
    fn guard_type(&mut self, file: &Rc<FlowFile>, guard: &Guard, held: Option<&Arc<KNode>>, r: &ResolveRefIn) -> Res<Option<TsRead>> {
        // The guard's signature past its parameters, and the word its predicate is about.
        let (path, language, line, predicate) = if guard.method {
            let Some(owner) = held else { return Ok(None) };
            let Some(method) = self.ts_method_up_chain(owner, &guard.callee, &r.clone().at(owner), 0)?.0 else { return Ok(None) };
            let signature = strip_ts_comments(method.signature.as_deref().unwrap_or(""));
            let named = re!(r"^\s*\(\s*\)\s*:\s*this\s+is\s+([\s\S]+)$").captures(&signature).map(|m| m[1].to_string());
            (method.file_path.clone(), method.language.clone(), method.start_line, named)
        } else {
            let Some((target, function)) = self.called_function(file, &guard.callee, guard.at, r)? else { return Ok(None) };
            let text = target.source.text();
            let Some(node) = target.node(function) else { return Ok(None) };
            let first = parameters(node, text).first().and_then(|p| p.child_by_field_name("pattern")).map(|p| &text[p.byte_range()]);
            let written = node.child_by_field_name("return_type").map(|t| strip_ts_comments(&text[t.byte_range()]));
            let named = match (first, written) {
                (Some(first), Some(written)) if type_parameters(node, text).is_empty() => {
                    Self::cached_regex(&format!(r"^\s*:\s*{}\s+is\s+([\s\S]+)$", regex::escape(first)))?.captures(&written).map(|m| m[1].to_string())
                }
                _ => None,
            };
            (target.path.clone(), target.language.clone(), node.start_position().row as i64 + 1, named)
        };
        let Some(raw) = predicate.as_deref().and_then(one_named_type).filter(|n| !UTILITY_TYPES.contains(n)) else { return Ok(None) };
        Ok(Some(TsRead { raw: raw.to_string(), file: path.clone(), language, line, from: vec![path] }))
    }

    /// The files of the types passed on the way from `sub` up to `sup`, through
    /// what each head names; none when `sub` doesn't extend or implement it.
    fn subtype_files(&mut self, sub: &Arc<KNode>, sup: &KNode, r: &ResolveRefIn) -> Res<Option<Vec<String>>> {
        let mut seen: HashSet<String> = HashSet::new();
        let mut files = Vec::new();
        let mut todo = vec![sub.clone()];
        while let Some(next) = todo.pop() {
            files.push(next.file_path.clone());
            if next.id == sup.id { return Ok(Some(files)); }
            if seen.len() >= 64 || !seen.insert(next.id.clone()) { continue; }
            for written in self.ts_head_supertypes(&next).unwrap_or_default() {
                if let TsNamedType::Node(base) = self.ts_named_type(&written, &next, r)? { todo.push(base); }
            }
        }
        Ok(None)
    }

    /// `receiver.method()` where the receiver's type is known only through
    /// another declaration. `Some(None)` links nothing; `None` leaves the call
    /// to the readers that follow. The files read are kept for the outcome
    /// (`ts_type_from`), so a sync re-reads the call when one of them changes.
    pub(super) fn ts_flow_receiver_call(&mut self, r: &ResolveRefIn) -> Res<Option<Option<KCand>>> {
        if r.reference_kind != "calls" || !is_ts_flow_language(&r.language) || r.generated == Some(true) { return Ok(None); }
        let Some((receiver, method)) = r.reference_name.split_once('.') else { return Ok(None) };
        let word = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_alphanumeric() || c == '_' || c == '$');
        if !word(receiver) || !word(method) || matches!(receiver, "this" | "super") { return Ok(None); }
        // An imported receiver, `Effect.succeed()`, has no declaration here to read.
        if !self.js_may_bind(&r.file_path, receiver) { return Ok(None); }
        let Some(file) = self.flow_file(&r.file_path, &r.language, r) else { return Ok(None) };
        let Some(line) = file.source.get((r.line - 1).max(0) as usize) else { return Ok(None) };
        let at = file.line_start(r.line) + names::js_unit_to_byte(line, r.column.max(0) as usize);
        let Some(bind) = file.bind_at(receiver, at) else { return Ok(None) };
        if !matches!(bind.kind, BindKind::Param | BindKind::Variable | BindKind::Taken) { return Ok(None); }
        let own = file.own_type(bind);
        let elsewhere = if own.is_some() || file.given_between(receiver, bind, bind.node.1, at) { None } else { self.read_elsewhere(&file, bind, r)? };
        let held = own.as_ref().or(elsewhere.as_ref());
        let typed = file.parameter_of(bind).is_some_and(|(n, _)| n.child_by_field_name("type").is_some());
        // A type written but not read as one name says nothing a guard can narrow.
        let narrowed = if held.is_none() && typed { None } else { self.narrowed_type(&file, receiver, bind, at, held, r)? };
        let Some(read) = narrowed.or(elsewhere) else { return Ok(None) };
        // In the order read: a call that links nothing waits for the first, the callee's file.
        let mut seen = HashSet::new();
        self.ts_type_from = read.from.iter().filter(|f| **f != r.file_path && seen.insert(f.as_str())).cloned().collect();
        self.member_of_read(&read, method, r)
    }

    /// The type of a binding with none of its own, read once.
    fn read_elsewhere(&mut self, file: &Rc<FlowFile>, bind: Bind, r: &ResolveRefIn) -> Res<Option<TsRead>> {
        let key = (file.path.clone(), bind.node.0);
        if let Some(known) = self.ts_flow_reads.get(&key) { return Ok(known.clone()); }
        let read = match (bind.kind, file.node(bind.node)) {
            (_, Some(node)) if node.child_by_field_name("type").is_some() => None,
            (BindKind::Param, _) => match self.callback_parameter_type(file, bind.node, r)? {
                Some(read) => Some(read),
                None => self.declared_parameter_type(file, bind, r)?,
            },
            (BindKind::Taken, _) => self.declared_parameter_type(file, bind, r)?,
            (BindKind::Variable, Some(node)) => match node.child_by_field_name("value") {
                Some(value) => self.value_type(file, value, r, 0, true)?,
                None => None,
            },
            _ => None,
        };
        // The type's own file too: an edit there can change what it extends.
        let read = match read {
            Some(mut read) => { read.from.extend(self.read_type_node(&read, r)?.map(|n| n.file_path.clone())); Some(read) }
            None => None,
        };
        self.ts_flow_reads.insert(key, read.clone());
        Ok(read)
    }

    fn member_of_read(&mut self, read: &TsRead, method: &str, r: &ResolveRefIn) -> Res<Option<Option<KCand>>> {
        let at = read.site(r);
        let Some(ty) = self.normalize_inferred_type_name(&read.raw)? else { return Ok(None) };
        let file = match self.ts_typed_local_known(&read.raw, &ty, method, &at)? {
            TsTypedLocal::NoProjectMethod => return Ok(Some(None)),
            TsTypedLocal::Hit(hit) => return Ok(Some(Some(hit))),
            TsTypedLocal::Pass(file) => file.unwrap_or_else(|| read.file.clone()),
        };
        // An object type's own members: `type Action = Base & { perform: () => void }`.
        if self.nodes_named_in_file(&file, &ty)?.iter().any(|n| n.kind == "type_alias" && n.name == ty) {
            let member = format!("{ty}::{method}");
            if let Some(node) = self.nodes_qualified_in_file(&file, &member)?.iter().find(|n| n.kind == "method" && n.qualified_name == member).cloned() {
                return Ok(Some(Some(KCand { node, confidence: 0.9, resolved_by: "instance-method" })));
            }
        }
        // A name the file neither imports nor any project file declares is the
        // platform's (`MouseEvent`), which has no project method.
        let platform = !read.raw.contains('.')
            && !self.import_mappings(&read.file)?.named(&read.raw).any(|m| m.local_name == read.raw)
            && !self.nodes_by_name(&ty)?.iter().any(|n| matches!(n.kind.as_str(), "class" | "interface" | "type_alias" | "enum"));
        Ok(platform.then_some(None))
    }

    /// Whether a function's file declares its name more than once in one
    /// block: an overload, whose signature for a call can't be told.
    pub(super) fn is_overloaded_function(&mut self, function: &KNode, r: &ResolveRefIn) -> bool {
        if !is_ts_flow_language(&function.language) { return false; }
        if let Some(known) = self.ts_overloaded_memo.get(&function.id) { return *known; }
        let overloaded = self.declared_twice(function, r);
        self.ts_overloaded_memo.insert(function.id.clone(), overloaded);
        overloaded
    }

    fn declared_twice(&mut self, function: &KNode, r: &ResolveRefIn) -> bool {
        let Some(file) = self.flow_file(&function.file_path, &function.language, r) else { return false };
        let at = file.line_start(function.start_line) + function.start_column.max(0) as usize;
        let Some(bind) = file.bind_at(&function.name, at) else { return false };
        bind.kind == BindKind::Function && !file.is_one_function(&function.name, bind)
    }
}

impl TsRead {
    /// A reference standing where the type is written.
    fn site(&self, r: &ResolveRefIn) -> ResolveRefIn {
        ResolveRefIn { file_path: self.file.clone(), language: self.language.clone(), line: self.line, column: 0, ..r.clone() }
    }
}

impl FlowFile {
    fn line_start(&self, line: i64) -> usize {
        self.lines.get((line - 1).max(0) as usize).copied().unwrap_or(self.source.text().len())
    }
}

fn is_ts_flow_language(language: &str) -> bool {
    matches!(language, "typescript" | "tsx" | "javascript" | "jsx")
}
