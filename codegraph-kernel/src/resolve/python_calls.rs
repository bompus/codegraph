//! What a Python name means at a call: the def that runs below
//! `typing.overload` stubs, a builtin, or a name the code around the call binds
//! itself.

use super::iteration::{descendant_for_position, named_children};
use super::*;

fn text_of<'a>(node: tree_sitter::Node<'_>, source: &'a str) -> &'a str {
    &source[node.start_byte()..node.end_byte()]
}

/// The modules whose `overload` marks a stub.
fn is_typing(module: &str) -> bool {
    matches!(module, "typing" | "typing_extensions")
}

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
                    is_typing(module) || imports.iter().any(|m| m.is_namespace && m.local_name == module && is_typing(&m.source))
                }
                Some(_) => false,
                // Not imported by name at all (`from typing import *`): the bare name is typing's.
                None => match imports.iter().find(|m| !m.is_namespace && m.local_name == written) {
                    Some(m) => m.exported_name == "overload" && is_typing(&m.source),
                    None => written == "overload",
                },
            }
        }))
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
            && !self.import_mappings(&r.file_path)?.iter().any(|m| m.local_name == r.reference_name)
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
        let rows = self.bindings(&r.file_path)?;
        let Some(binding) = rows
            .iter()
            .filter(|b| b.name == name && b.scope_start <= r.line && b.scope_end >= r.line && self.python_function_scope(b, &r.file_path))
            .min_by_key(|b| b.scope_end - b.scope_start)
        else {
            return Ok(false);
        };
        // `global handler` in the calling function, or in one between it and
        // the binding, makes the name the module's there.
        let Some(source) = self.read_file(&r.file_path) else { return Ok(true) };
        let file = source.python_file();
        let mut function = file.scope.get((r.line - 1).max(0) as usize).copied().flatten();
        while let Some(def) = function.filter(|def| *def as i64 + 1 >= binding.scope_start) {
            let global = |s: &str| {
                re!(r"^\s*global\s+(.+)$").captures(s).is_some_and(|m| m[1].split([',', ';']).any(|n| n.trim() == name))
            };
            if file.stmts.iter().any(|(i, s)| file.scope[*i] == Some(def) && global(s)) {
                return Ok(false);
            }
            function = file.scope[def];
        }
        Ok(match binding.kind.as_str() {
            "local" | "param" => true,
            "import" => target.file_path == r.file_path,
            _ => false,
        })
    }

    /// Whether any function around `r` binds `name`, a function or a class
    /// defined in it included.
    fn python_function_binding(&mut self, name: &str, r: &ResolveRefIn) -> Res<bool> {
        let rows = self.bindings(&r.file_path)?;
        Ok(rows.iter().any(|b| b.name == name && b.scope_start <= r.line && b.scope_end >= r.line && self.python_function_scope(b, &r.file_path)))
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
