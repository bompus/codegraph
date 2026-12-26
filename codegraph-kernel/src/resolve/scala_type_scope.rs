//! Scala live blocks and imported implicit owners.
use super::*;

#[derive(Default)]
pub(crate) struct ScalaImports {
    owners: HashSet<String>,
    members: HashSet<String>,
    values: HashSet<String>,
}
impl KernelResolver {
    pub(super) fn scala_imported_member(
        &mut self,
        owner: &str,
        name: &str,
        file: &str,
    ) -> Res<bool> {
        let imports = self.scala_imports(file)?;
        if imports.owners.contains(owner)
            || imports.members.contains(&format!("{owner}.{name}"))
            || !imports.values.is_empty()
        {
            return Ok(true);
        }
        if let Some(seen) = self.scala_imported_ancestors_memo.get(file) {
            return Ok(seen.contains(owner));
        }
        if self.scala_package_object_supers.is_none() {
            let files: Vec<_> = self
                .table()?
                .files
                .iter()
                .filter(|f| f.ends_with(".scala"))
                .cloned()
                .collect();
            let mut supers: HashMap<String, Vec<String>> = HashMap::new();
            for path in files {
                let Some(source) = self.read_file(&path) else {
                    continue;
                };
                for m in re!(r"\bpackage\s+object\s+([\w$]+)\s+extends\s+([^\{\n]+)")
                    .captures_iter(&super::awaited::strip_ts_comments(source.text()))
                {
                    supers
                        .entry(m[1].to_string())
                        .or_default()
                        .extend(scala_supers(&m[2]));
                }
            }
            self.scala_package_object_supers = Some(supers);
        }
        let mut queue: VecDeque<_> = imports.owners.iter().cloned().collect();
        if let Some(source) = self.read_file(file) {
            queue.extend(
                re!(r"(?m)^\s*package\s+([\w.]+)\s*$")
                    .captures_iter(source.text())
                    .flat_map(|m| m[1].split('.').map(str::to_string).collect::<Vec<_>>()),
            );
        }
        let mut visited = HashSet::new();
        let mut seen = HashSet::new();
        while visited.len() < 120 {
            let Some(name) = queue.pop_front() else { break };
            if !visited.insert(name.clone()) {
                continue;
            }
            let mut bases = self
                .scala_package_object_supers
                .as_ref()
                .unwrap()
                .get(&name)
                .cloned()
                .unwrap_or_default();
            for decl in self
                .nodes_by_name(&name)?
                .iter()
                .filter(|n| n.language == "scala" && super::call_shape::type_kind(&n.kind))
            {
                let Some(source) = self.read_file(&decl.file_path) else {
                    continue;
                };
                let from = (decl.start_line - 1).max(0) as usize;
                let to = ((decl.start_line + 12).max(0) as usize).min(source.len());
                let head = super::call_shape::flat_head(&source[from.min(to)..to].join(" "), true);
                if let Some((_, clause)) = head.split_once("extends") {
                    bases.extend(scala_supers(clause));
                }
            }
            for base in bases {
                if seen.insert(base.clone()) {
                    queue.push_back(base);
                }
            }
        }
        let found = seen.contains(owner);
        self.scala_imported_ancestors_memo
            .insert(file.to_string(), seen);
        Ok(found)
    }

    fn scala_imports(&mut self, file: &str) -> Res<Rc<ScalaImports>> {
        if let Some(hit) = self.scala_imports_memo.get(file) {
            return Ok(hit.clone());
        }
        let source = self
            .read_file(file)
            .map(|f| super::awaited::strip_ts_comments(f.text()))
            .unwrap_or_default();
        let mut imports = ScalaImports::default();
        for m in re!(r"(?m)^\s*import\s+([\w.$]+?)\.(?:([_*])|\{([^}]*)\}|([\w$]+))\s*$")
            .captures_iter(&source)
        {
            let owner = m[1].rsplit('.').next().unwrap_or("");
            let root = m[1].split('.').next().unwrap_or("");
            if root.starts_with(|c: char| c.is_ascii_lowercase())
                && (root == &m[1]
                    || Self::cached_regex(&format!(
                        r"\b(?:val|var|lazy\s+val)\s+{}\b|[(,]\s*{}\s*:",
                        regex::escape(root),
                        regex::escape(root)
                    ))?
                    .is_match(&source))
            {
                imports.values.insert(owner.to_string());
            }
            if m.get(2).is_some() {
                imports.owners.insert(owner.to_string());
            } else {
                for part in m
                    .get(3)
                    .or_else(|| m.get(4))
                    .map(|p| p.as_str())
                    .unwrap_or("")
                    .split(',')
                {
                    let name = part.trim().split("=>").next().unwrap_or("").trim();
                    if matches!(name, "_" | "*") {
                        imports.owners.insert(owner.to_string());
                    } else {
                        imports.members.insert(format!("{owner}.{name}"));
                    }
                }
            }
        }
        let imports = Rc::new(imports);
        self.scala_imports_memo
            .insert(file.to_string(), imports.clone());
        Ok(imports)
    }

    /// Scala `Outer.Inner(args)`: the nested `Outer::Inner` a case class's
    /// `apply` (or a nested object's) builds. Scala qualified names carry no
    /// package, so the written name is the whole lookup. Taken only when every
    /// match sits in one file — a class and its companion share the name — or
    /// else from the call site's own file; a class or trait of the name wins
    /// over its companion object before the same-file tie-break.
    pub(super) fn scala_nested_apply(
        &mut self,
        receiver: &str,
        method: &str,
        r: &ResolveRefIn,
    ) -> Res<Option<Arc<KNode>>> {
        let type_qn = format!("{}::{}", receiver.replace('.', "::"), method);
        let mut types: Vec<Arc<KNode>> = self
            .nodes_by_qualified_name(&type_qn)?
            .iter()
            .filter(|n| {
                n.language == "scala" && matches!(n.kind.as_str(), "class" | "trait" | "module")
            })
            .cloned()
            .collect();
        // Stable: classes and traits keep their file order ahead of objects.
        types.sort_by_key(|n| n.kind == "module");
        let one_file = types
            .first()
            .is_some_and(|first| types.iter().all(|n| n.file_path == first.file_path));
        Ok(if one_file {
            types.first().cloned()
        } else {
            types.iter().find(|n| n.file_path == r.file_path).cloned()
        })
    }

    /// A binder in the innermost function, or in a still-open class-body block.
    pub(super) fn scala_local_binder(&mut self, r: &ResolveRefIn) -> Res<Option<(i64, i64)>> {
        let Some(source) = self.read_file(&r.file_path) else {
            return Ok(None);
        };
        let Some(tree) = self.parsed_tree(&source, r) else {
            return Ok(None);
        };
        let call = super::iteration::descendant_for_position(
            tree.root_node(),
            source.text(),
            ((r.line - 1).max(0) as usize, r.column.max(0) as usize),
        );
        let mut at = call;
        let mut scopes = Vec::new();
        loop {
            if matches!(
                at.kind(),
                "function_definition" | "lambda_expression" | "block"
            ) {
                scopes.push(at);
            }
            if matches!(
                at.kind(),
                "class_definition" | "object_definition" | "trait_definition"
            ) {
                break;
            }
            let Some(parent) = at.parent() else { break };
            at = parent;
        }
        let name = regex::escape(&r.reference_name);
        let binder = Self::cached_regex(&format!(
            r"(?:[(,\[]\s*(?:implicit\s+|using\s+)?{name}\s*:)|(?:\b(?:val|var|def|lazy\s+val)\s+{name}\b)|(?:^|[^\w$.]){name}\s*(?:=>|<-)|\(\s*{name}\s*(?:,[^)]*)?\)\s*=>"
        ))?;
        // Nothing past the call can shadow it.
        let call_end = call.end_byte();
        for scope in scopes {
            let bound = scala_closed_binder(&source, scope, &r.reference_name, &binder)
                .is_some_and(|line| line < r.line)
                || super::iteration::children_on_row(scope, (r.line - 1).max(0) as usize)
                    .into_iter()
                    .any(|child| scala_binds_before(&source, child, call_end, &r.reference_name, &binder));
            if bound {
                return Ok(Some((
                    scope.start_position().row as i64 + 1,
                    scope.end_position().row as i64 + 1,
                )));
            }
        }
        Ok(None)
    }
}
fn scala_supers(clause: &str) -> Vec<String> {
    let flat = re!(r"\[[^\]]*\]|\([^)]*\)").replace_all(clause, "");
    flat.split("with")
        .filter_map(|s| {
            re!(r"([A-Za-z_$][\w$]*)\s*$")
                .captures(s.trim())
                .map(|m| m[1].to_string())
        })
        .collect()
}

/// The line on which the first of a scope's children that binds `name` ends. Sibling blocks aren't asked: their binders cannot shadow a later call.
fn scala_closed_binder(source: &SourceFile, scope: tree_sitter::Node<'_>, name: &str, binder: &Regex) -> Option<i64> {
    let key = (name.to_string(), node_span(scope));
    if let Some(&line) = source.scala_closed_binders.borrow().get(&key) {
        return line;
    }
    // (The binder takes the name as a word of its own.)
    let lines = source.lines_naming(name);
    let (first, last) = (scope.start_position().row, scope.end_position().row);
    let from = lines.partition_point(|&line| (line as usize) < first);
    let mut found = None;
    let mut next = 0;
    'lines: for &line in lines[from..].iter().take_while(|&&line| line as usize <= last) {
        for child in super::iteration::children_on_row(scope, line as usize) {
            // (A child of many lines is read once.)
            if child.start_byte() < next {
                continue;
            }
            next = child.end_byte();
            if !matches!(child.kind(), "block" | "function_definition" | "lambda_expression" | "call_expression")
                && binder.is_match(&source.text()[child.byte_range()])
            {
                found = Some(child.end_position().row as i64 + 1);
                break 'lines;
            }
        }
    }
    source.scala_closed_binders.borrow_mut().insert(key, found);
    found
}

/// Whether `node` binds `name` before `end`. Where its first binder stands is kept.
fn scala_binds_before(source: &SourceFile, node: tree_sitter::Node<'_>, end: usize, name: &str, binder: &Regex) -> bool {
    let (start, end) = (node.start_byte(), end.min(node.end_byte()));
    if start >= end {
        return false;
    }
    let key = (name.to_string(), node_span(node));
    let known = source.scala_binders.borrow().get(&key).copied();
    let first = known.unwrap_or_else(|| {
        let first = binder.find(&source.text()[start..node.end_byte()]).map(|m| (start + m.start(), start + m.end()));
        source.scala_binders.borrow_mut().insert(key, first);
        first
    });
    match first {
        Some((_, stop)) if stop <= end => true,
        // Cut in the middle of the binder: what is left of it may still be one.
        Some((begin, _)) if begin < end => binder.is_match(&source.text()[start..end]),
        _ => false,
    }
}
