//! What a Python call by a bare name or on `self` can mean: the def that runs
//! below `typing.overload` stubs, a member the class has or binds, a builtin,
//! or a name the code around the call binds itself.

use super::iteration::{descendant_for_position, named_children};
use super::*;

type PyNode<'t> = tree_sitter::Node<'t>;

fn text_of<'a>(node: PyNode<'_>, source: &'a str) -> &'a str {
    &source[node.start_byte()..node.end_byte()]
}

/// The modules whose `overload` marks a stub.
fn is_typing(module: &str) -> bool {
    matches!(module, "typing" | "typing_extensions")
}

/// What an attribute's value names, where it is written.
#[derive(Clone)]
pub(super) struct PythonAttributeValue {
    /// The last name of a plain `name` or `a.b.name`; empty when the value names nothing.
    name: String,
    dotted: bool,
    file: String,
    line: i64,
}

/// What the function around a call binds a name to.
pub(super) struct PythonLocalBinding {
    /// The definitions of the name in that function.
    defs: Vec<String>,
    /// Whether the name is an import there, or else whether it holds a value.
    import: bool,
    value: bool,
    param: bool,
}

/// A name looked up at a file and line, and what it is bound to there.
pub(super) type PythonLocalLookup = ((String, i64, String), Option<Rc<PythonLocalBinding>>);

impl KernelResolver {
    /// The def a call to `def` runs: below `@overload` stubs, whose bodies
    /// never run, the first def of the name in the same scope that is no stub
    /// (#2963). A stub with none below it (a `Protocol`, a `.pyi`) stays the
    /// target. Only typing's `overload` declares stubs: plum's overloads are
    /// real implementations.
    pub(super) fn python_implementation(&mut self, def: Arc<KNode>, r: &ResolveRefIn) -> Res<Arc<KNode>> {
        if def.language != "python" || !matches!(def.kind.as_str(), "function" | "method") {
            return Ok(def);
        }
        let mut scope: Vec<Arc<KNode>> = self
            .nodes_by_qualified_name(&def.qualified_name)?
            .iter()
            .filter(|n| n.kind == def.kind && n.file_path == def.file_path && n.start_line >= def.start_line)
            .cloned()
            .collect();
        if scope.len() < 2 {
            return Ok(def);
        }
        scope.sort_by_key(|n| n.start_line);
        for n in &scope {
            if !self.python_overload_stub(n, r)? {
                return Ok(n.clone());
            }
        }
        Ok(def)
    }

    /// The first def of `defs` when they are one `@overload` set.
    pub(super) fn python_overload_set(&mut self, defs: &[Arc<KNode>], r: &ResolveRefIn) -> Res<Option<Arc<KNode>>> {
        let Some(first) = defs.iter().min_by_key(|n| n.start_line) else { return Ok(None) };
        let one_scope = defs.iter().all(|n| n.qualified_name == first.qualified_name && n.file_path == first.file_path);
        Ok((one_scope && self.python_overload_stub(first, r)?).then(|| first.clone()))
    }

    fn python_overload_stub(&mut self, def: &KNode, r: &ResolveRefIn) -> Res<bool> {
        let Some(file) = self.read_file(&def.file_path) else { return Ok(false) };
        let Some(tree) = self.parsed_tree(&file, &r.clone().at(def)) else { return Ok(false) };
        let at = ((def.start_line - 1).max(0) as usize, def.start_column.max(0) as usize);
        let mut node = Some(descendant_for_position(tree.root_node(), file.text(), at));
        while node.is_some_and(|n| n.kind() != "function_definition") {
            node = node.and_then(|n| n.parent());
        }
        let Some(decorated) = node.and_then(|n| n.parent()).filter(|n| n.kind() == "decorated_definition") else {
            return Ok(false);
        };
        let imports = self.import_mappings(&def.file_path)?;
        Ok(named_children(decorated).into_iter().filter(|c| c.kind() == "decorator").any(|decorator| {
            let written: String = text_of(decorator, file.text()).trim_start_matches('@').split_whitespace().collect();
            match written.rsplit_once('.') {
                Some((module, "overload")) => {
                    is_typing(module) || imports.named(&module).any(|m| m.is_namespace && m.local_name == module && is_typing(&m.source))
                }
                Some(_) => false,
                // Not imported by name at all (`from typing import *`): the bare name is typing's.
                None => match imports.named(&written).find(|m| !m.is_namespace && m.local_name == written) {
                    Some(m) => m.exported_name == "overload" && is_typing(&m.source),
                    None => written == "overload",
                },
            }
        }))
    }

    /// Whether a `self.x()` or `cls.x()` call, recorded by its bare name, can
    /// mean `target` (#2958). A method of the class, of a project base or of a
    /// subclass is the call. When the class or a base binds `x` itself, the
    /// call is that value, and `target` only when the value names it, by its
    /// own name or an import's for it (`self.x = x` with a module-level `x`, `x = staticmethod(x)`,
    /// `self.Graph = nx.Graph`). Otherwise a module-level function or variable
    /// is out of reach, but for a function of the caller's own file, which the
    /// file can put on the class. A class stays, and so does another class's
    /// method when nothing binds `x`: a mixin calls one of the class it is
    /// mixed into.
    pub(super) fn python_self_call_reaches(&mut self, target: &KNode, r: &ResolveRefIn) -> Res<bool> {
        if r.language != "python"
            || r.reference_kind != "calls"
            || target.kind == "class"
            || !re!(r"^[A-Za-z_]\w*$").is_match(&r.reference_name)
            || !self.bare_call_receiver(r)?.is_some_and(|(_, head)| re!(r"(?:^|[^\w$.])(?:self|cls)$").is_match(&head))
        {
            return Ok(true);
        }
        let Some(owner) = self.python_enclosing_class(r)? else { return Ok(true) };
        let lineage = self.python_class_hierarchy(owner.clone())?;
        if target.kind == "method" {
            let holder = target.qualified_name.rsplit_once("::").map_or("", |(holder, _)| holder);
            let holds = |c: &KNode| c.file_path == target.file_path && c.qualified_name == holder;
            if lineage.iter().any(|c| holds(c)) {
                return Ok(true);
            }
            // A subclass's override is what the call runs on its instances.
            let class = self.nodes_by_qualified_name(holder)?.iter().find(|c| c.kind == "class" && holds(c)).cloned();
            if let Some(class) = class {
                if self.python_class_hierarchy(class)?.iter().any(|c| c.id == owner.id) {
                    return Ok(true);
                }
            }
        }
        let mut bound = false;
        for class in lineage.iter() {
            let values = self.python_attribute_values(class, r).get(&r.reference_name).cloned().unwrap_or_default();
            // Bound by an import in the class body (`from m import walk`).
            if values.is_empty() && self.python_class_rebinds(class, &r.reference_name)? {
                return Ok(true);
            }
            for value in values {
                bound = true;
                let mut site = r.clone();
                site.file_path = value.file;
                site.line = value.line;
                site.column = 0;
                // `self.x = other` where `other` is the target's name in an import (`import x as other`).
                if value.name != target.name
                    && (value.dotted || value.name.is_empty() || !self.resolve_via_import(&site.clone().naming(&value.name, "references"))?.is_some_and(|hit| hit.node.id == target.id))
                {
                    continue;
                }
                if value.dotted || !self.python_bound_in_function(&value.name, &site, target)? {
                    return Ok(true);
                }
            }
        }
        Ok(!bound && (target.qualified_name.contains("::") || (target.kind == "function" && target.file_path == r.file_path)))
    }

    /// The values `class` binds to each of its attributes `x`: `self.x = …` or
    /// `cls.x = …` anywhere in it, or `x = …` in its body.
    fn python_attribute_values(&mut self, class: &KNode, r: &ResolveRefIn) -> Rc<HashMap<String, Vec<PythonAttributeValue>>> {
        if let Some(hit) = self.python_attributes.get(&class.id) {
            return hit.clone();
        }
        let values = Rc::new(self.python_attribute_values_uncached(class, r));
        self.python_attributes.insert(class.id.clone(), values.clone());
        values
    }

    fn python_attribute_values_uncached(&mut self, class: &KNode, r: &ResolveRefIn) -> HashMap<String, Vec<PythonAttributeValue>> {
        let mut out: HashMap<String, Vec<PythonAttributeValue>> = HashMap::new();
        let Some(file) = self.read_file(&class.file_path) else { return out };
        let Some(tree) = self.parsed_tree(&file, &r.clone().at(class)) else { return out };
        let source = file.text();
        let at = ((class.start_line - 1).max(0) as usize, class.start_column.max(0) as usize);
        let mut node = descendant_for_position(tree.root_node(), source, at);
        while node.kind() != "class_definition" {
            let Some(parent) = node.parent() else { return out };
            node = parent;
        }
        let Some(body) = node.child_by_field_name("body") else { return out };
        let mut pending: Vec<(PyNode, bool)> = vec![(body, true)];
        while let Some((node, in_body)) = pending.pop() {
            if node.kind() == "assignment" {
                let bound = |target: PyNode| match target.kind() {
                    "identifier" if in_body => Some(text_of(target, source)),
                    "attribute" if target.child_by_field_name("object").is_some_and(|o| matches!(text_of(o, source), "self" | "cls")) => {
                        target.child_by_field_name("attribute").map(|a| text_of(a, source))
                    }
                    _ => None,
                };
                // `a = self.b = value` nests; every target gets the last value.
                let mut value = node.child_by_field_name("right");
                while let Some(next) = value.filter(|v| v.kind() == "assignment") {
                    value = next.child_by_field_name("right");
                }
                if let (Some(left), Some(value)) = (node.child_by_field_name("left"), value) {
                    // A tuple's element has a value nothing can name.
                    let one = bound(left);
                    let several = matches!(left.kind(), "pattern_list" | "tuple_pattern" | "list_pattern").then(|| named_children(left)).unwrap_or_default();
                    let written = if one.is_some() { named_value(value, source) } else { None };
                    let members: HashSet<&str> = one.into_iter().chain(several.into_iter().filter_map(bound)).collect();
                    for member in members {
                        out.entry(member.to_string()).or_default().push(PythonAttributeValue {
                            name: written.map(|(name, _)| name.to_string()).unwrap_or_default(),
                            dotted: written.is_some_and(|(_, dotted)| dotted),
                            file: class.file_path.clone(),
                            line: node.start_position().row as i64 + 1,
                        });
                    }
                }
            }
            let nested = in_body && !matches!(node.kind(), "function_definition" | "class_definition" | "lambda");
            pending.extend(named_children(node).into_iter().map(|c| (c, nested)));
        }
        out
    }

    /// Whether the scope of a binding declares its name `global`, which makes
    /// the function's assignment the module's.
    fn python_declares_global(&mut self, binding: &KBinding, file: &str) -> bool {
        let Some(source) = self.read_file(file) else { return false };
        let file = source.python_file();
        // (Not one of a function nested in it.)
        let Some(own) = file.scope.get((binding.line - 1).max(0) as usize).copied().flatten() else { return false };
        file.stmts.iter().filter(|(i, _)| file.scope[*i] == Some(own)).any(|(_, code)| {
            code.split(';').filter_map(|part| re!(r"^\s*global\s+(.+)$").captures(part)).any(|m| m[1].split(',').any(|n| n.trim() == binding.name))
        })
    }

    /// The import a `name = None` stands in for: the fallback beside a guarded
    /// import (`except ImportError: name = None`), or the module's placeholder
    /// for a name some function imports as `global`. A call runs the import.
    pub(super) fn python_import_behind_none(&mut self, binding: &KBinding, r: &ResolveRefIn) -> Res<Option<KBinding>> {
        let Some(file) = self.read_file(&r.file_path) else { return Ok(None) };
        // Asked for every call of a name the file binds, so what most lack is looked for first.
        let rows = self.bindings(&r.file_path)?;
        if !rows.named(&binding.name).any(|b| b.kind == "import") {
            return Ok(None);
        }
        let Some((_, code)) = file.python_file().stmt((binding.line - 1).max(0) as usize).filter(|(_, code)| code.contains("None")) else { return Ok(None) };
        // (`name = None` anywhere in it: `except ImportError: name = None`, `other = name = None`.)
        let none = Self::cached_regex(&format!(r"(?:^|[;:=])\s*{}\s*(?::[^=;]*)?=\s*(?:[A-Za-z_]\w*\s*=\s*)*(?:None|\(\s*None\s*\))\s*(?:;|$)", regex::escape(&binding.name)))?;
        if !none.is_match(code) {
            return Ok(None);
        }
        for row in rows.named(&binding.name).filter(|b| b.kind == "import") {
            let same_scope = row.scope_start == binding.scope_start && row.scope_end == binding.scope_end;
            if same_scope || (!self.python_function_scope(binding, &r.file_path) && self.python_declares_global(row, &r.file_path)) {
                return Ok(Some(row.clone()));
            }
        }
        Ok(None)
    }

    /// Whether a builtin's name can only mean the builtin (#3232): written
    /// bare, in a file that binds nothing of the name at its own level and
    /// star-imports no module that might export it, where neither the class
    /// body nor a function, a lambda or a comprehension around it binds it.
    pub(super) fn python_unbound_builtin(&mut self, r: &ResolveRefIn) -> Res<bool> {
        if !PYTHON_BUILTIN_NAMES.contains(r.reference_name.as_str()) {
            return Ok(false);
        }
        let Some(file) = self.read_file(&r.file_path) else { return Ok(false) };
        let Some(line) = file.line((r.line - 1).max(0) as usize) else { return Ok(false) };
        let at = super::names::js_unit_to_byte(line, r.column.max(0) as usize);
        if !line[at..].starts_with(&r.reference_name) || line[..at].trim_end().ends_with('.') {
            return Ok(false);
        }
        // (`import` before a `*` is a star import however it is laid out.)
        let star = file.text().contains('*') && re!(r"\bimport(?:[\s(]|\\\r?\n)*\*").is_match(file.text());
        // A reference in a class body, outside its methods, is the class's own.
        if let Some(class) = self.node_by_id(&r.from_node_id)?.filter(|n| n.kind == "class") {
            if self.python_class_body_binds(&class, &r.reference_name)? {
                return Ok(false);
            }
        }
        Ok(!star
            && !self.import_mappings(&r.file_path)?.named(&r.reference_name).any(|m| m.local_name == r.reference_name)
            && !self.python_function_binding(&r.reference_name, r)?
            && !self.python_expression_binds(&r.reference_name, r)
            && !self.python_module_binds(&r.file_path, &r.reference_name)?)
    }

    /// Whether the function around `r`, or one enclosing it, binds `name` to
    /// something other than `target`: a parameter, an assignment, a loop or
    /// `with` target, or an import, which is never `target` when that is the
    /// file's own. A class body in between binds nothing a method sees, and
    /// the module's own binding is not this.
    pub(super) fn python_bound_in_function(&mut self, name: &str, r: &ResolveRefIn, target: &KNode) -> Res<bool> {
        let binding = self.python_local_lookup(name, r)?;
        Ok(binding.is_some_and(|b| !b.defs.contains(&target.id) && if b.import { target.file_path == r.file_path } else { b.value }))
    }

    /// Whether the function around `r`, or one enclosing it, has `name` as a parameter it has not bound again.
    pub(super) fn python_bound_as_parameter(&mut self, name: &str, r: &ResolveRefIn) -> Res<bool> {
        Ok(self.python_local_lookup(name, r)?.is_some_and(|b| b.param))
    }

    fn python_local_lookup(&mut self, name: &str, r: &ResolveRefIn) -> Res<Option<Rc<PythonLocalBinding>>> {
        // Asked for each namesake of one call.
        let key = (r.file_path.clone(), r.line, name.to_string());
        if let Some((_, hit)) = self.python_local.as_ref().filter(|(at, _)| *at == key) {
            return Ok(hit.clone());
        }
        let found = self.python_local_binding(name, r)?.map(Rc::new);
        self.python_local = Some((key, found.clone()));
        Ok(found)
    }

    /// None when no function around `r` binds `name`, or its binding is the module's.
    fn python_local_binding(&mut self, name: &str, r: &ResolveRefIn) -> Res<Option<PythonLocalBinding>> {
        let rows = self.bindings(&r.file_path)?;
        let Some(innermost) = rows
            .iter()
            .filter(|b| b.name == name && b.scope_start <= r.line && b.scope_end >= r.line && self.python_function_scope(b, &r.file_path))
            .min_by_key(|b| b.scope_end - b.scope_start)
        else {
            return Ok(None);
        };
        // What that function binds the name to: a definition of it, `target`
        // or one like it in another branch, else the last binding above the
        // call. `handler = wrap(handler)` is still what the name meant before.
        let own: Vec<_> = rows.named(name).filter(|b| b.scope_start == innermost.scope_start && b.scope_end == innermost.scope_end).collect();
        let defs = own.iter().filter_map(|b| b.node_id.clone()).collect();
        let mut above: Vec<_> = own.iter().filter(|b| b.line <= r.line && !self.python_annotation_only(b, r)).collect();
        above.sort_by_key(|b| b.line);
        while above.len() > 1 && above.last().is_some_and(|b| b.kind == "local" && self.python_wraps_itself(name, b.line, r)) {
            above.pop();
        }
        let binding = above.last().map_or(innermost, |b| **b);
        // `global handler` in the calling function, or in one between it and
        // the binding, makes the name the module's there.
        let Some(source) = self.read_file(&r.file_path) else { return Ok(Some(PythonLocalBinding { defs, import: false, value: true, param: binding.kind == "param" })) };
        let file = source.python_file();
        // (A class body's holds for its own code, not for its methods'.)
        let own = file.scope.get((r.line - 1).max(0) as usize).copied().flatten();
        for scope in own.into_iter().chain(file.functions_around(own)).filter(|scope| *scope as i64 + 1 >= binding.scope_start) {
            let global = |s: &str| {
                re!(r"^\s*global\s+(.+)$").captures(s).is_some_and(|m| m[1].split([',', ';']).any(|n| n.trim() == name))
            };
            if file.stmts.iter().any(|(i, s)| file.scope[*i] == Some(scope) && global(s)) {
                return Ok(None);
            }
        }
        let value = matches!(binding.kind.as_str(), "local" | "param") || binding.node_id.is_some();
        Ok(Some(PythonLocalBinding { defs, import: binding.kind == "import", value, param: binding.kind == "param" }))
    }

    /// Whether the assignment on `line` gives `name` a call it is an argument
    /// of, at any depth: `name = wrap(name)`, `name = wrap(log(name))`.
    fn python_wraps_itself(&mut self, name: &str, line: i64, r: &ResolveRefIn) -> bool {
        let Some(file) = self.read_file(&r.file_path) else { return false };
        let Some(tree) = self.parsed_tree(&file, r) else { return false };
        let source = file.text();
        let row = (line - 1).max(0) as usize;
        let mut pending = vec![tree.root_node()];
        let mut value = None;
        while let Some(node) = pending.pop() {
            let named = |n: PyNode| text_of(n, source) == name;
            if node.kind() == "assignment" && node.start_position().row == row && node.child_by_field_name("left").is_some_and(named) {
                value = node.child_by_field_name("right");
                break;
            }
            // From the first child that reaches the row: a module has many.
            let mut cursor = node.walk();
            let mut more = cursor.goto_first_child_for_point(tree_sitter::Point::new(row, 0)).is_some() || cursor.goto_first_child();
            while more && cursor.node().start_position().row <= row {
                pending.push(cursor.node());
                more = cursor.goto_next_sibling();
            }
        }
        let mut pending: Vec<_> = value.into_iter().collect();
        while let Some(node) = pending.pop() {
            let Some(arguments) = (node.kind() == "call").then(|| node.child_by_field_name("arguments")).flatten() else { continue };
            for argument in named_children(arguments) {
                let argument = argument.child_by_field_name("value").filter(|_| argument.kind() == "keyword_argument").unwrap_or(argument);
                if argument.kind() == "identifier" && text_of(argument, source) == name {
                    return true;
                }
                pending.push(argument);
            }
        }
        false
    }

    /// Whether any function around `r` binds `name`, a function or a class
    /// defined in it included.
    fn python_function_binding(&mut self, name: &str, r: &ResolveRefIn) -> Res<bool> {
        let rows = self.bindings(&r.file_path)?;
        let bound = rows.named(name).any(|b| b.scope_start <= r.line && b.scope_end >= r.line && self.python_function_scope(b, &r.file_path));
        Ok(bound)
    }

    /// Whether a binding's scope is a function's, not a class body's or the module's.
    fn python_function_scope(&self, binding: &KBinding, file: &str) -> bool {
        self.nodes_in_file(file).is_ok_and(|nodes| {
            nodes
                .iter()
                .filter(|n| matches!(n.kind.as_str(), "function" | "method" | "class") && n.start_line <= binding.scope_start.max(1) && n.end_line >= binding.scope_end)
                .min_by_key(|n| n.end_line - n.start_line)
                .is_some_and(|n| n.kind != "class")
        })
    }
}

/// The name a value goes by, `create_app` of `create_app`, `mod.create_app` or
/// `staticmethod(create_app)`, and whether it is written through a module.
fn named_value<'a>(value: PyNode<'_>, source: &'a str) -> Option<(&'a str, bool)> {
    match value.kind() {
        "identifier" => Some((text_of(value, source), false)),
        "attribute" => {
            re!(r"^\w+(?:\s*\.\s*\w+)+$").is_match(text_of(value, source)).then(|| value.child_by_field_name("attribute").map(|a| (text_of(a, source), true)))?
        }
        "call" if value.child_by_field_name("function").is_some_and(|f| matches!(text_of(f, source), "staticmethod" | "classmethod")) => {
            let arguments = named_children(value.child_by_field_name("arguments")?);
            let [only] = arguments.as_slice() else { return None };
            named_value(*only, source)
        }
        _ => None,
    }
}
