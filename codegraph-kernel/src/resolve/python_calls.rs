//! What a Python call by name runs: the def below `typing.overload` stubs.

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
}
