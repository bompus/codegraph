//! What a Python loop, comprehension or `with` target holds: an element of
//! what is iterated, or what the context manager hands to `as` (#3445, #3446).
//! Anything not written out in the source is unknown, never a guess.

use super::*;

/// Containers whose one type argument is what iterating them gives.
const ELEMENT_CONTAINERS: &[&str] = &[
    "list", "List", "set", "Set", "frozenset", "FrozenSet", "deque", "Deque", "Sequence", "MutableSequence", "Iterable", "Iterator",
    "Collection", "AbstractSet", "MutableSet", "AsyncIterable", "AsyncIterator", "Reversible", "KeysView", "ValuesView",
];

/// The elements a list, tuple or set display writes; None with a starred one, or none at all.
fn display_elements(node: PyNode<'_>) -> Option<Vec<PyNode<'_>>> {
    let elements: Vec<_> = children(node).into_iter().filter(|c| c.kind() != "comment").collect();
    let plain = !elements.is_empty() && elements.len() <= 32 && !elements.iter().any(|e| e.kind() == "list_splat");
    (matches!(node.kind(), "list" | "tuple" | "set" | "expression_list") && plain).then_some(elements)
}

/// A value without the parentheses around it.
fn unwrapped(mut node: PyNode<'_>) -> PyNode<'_> {
    while node.kind() == "parenthesized_expression" {
        let Some(inner) = node.named_child(0) else { break };
        node = inner;
    }
    node
}

/// The place of `name` in a `with` target: `Some(None)` when it is the target,
/// `Some(Some(1))` in `(out, name)`; None in any other shape.
fn place_in_target(target: PyNode, name: &str, source: &str) -> Option<Option<usize>> {
    let target = unwrapped(target.named_child(0)?);
    if target.kind() == "identifier" {
        return (text(target, source) == name).then_some(None);
    }
    let names = display_elements(target)?;
    let mut places = names.iter().enumerate().filter(|(_, n)| text(**n, source) == name);
    let (place, _) = places.next()?;
    (places.next().is_none() && names.iter().all(|n| n.kind() == "identifier")).then_some(Some(place))
}

/// The nodes of `kinds` in `root` that start on `row` (0-based).
fn starting_on<'t>(root: PyNode<'t>, row: usize, kinds: &[&str]) -> Vec<PyNode<'t>> {
    let mut found = Vec::new();
    let mut pending = vec![root];
    while let Some(node) = pending.pop() {
        if node.start_position().row == row && kinds.contains(&node.kind()) {
            found.push(node);
        }
        pending.extend(children(node).into_iter().filter(|c| c.start_position().row <= row && c.end_position().row >= row));
    }
    found
}

/// The reference site at a node: names are read as they are bound there.
fn site_at(node: PyNode, r: &ResolveRefIn) -> ResolveRefIn {
    let mut site = r.clone();
    site.line = node.start_position().row as i64 + 1;
    site.column = node.start_position().column as i64;
    site
}

impl KernelResolver {
    /// The innermost def around `r` that binds `name`: its line, and what it
    /// binds the name to. None for a `global` one, or when no def binds it.
    pub(super) fn python_binding_scope(&mut self, name: &str, r: &ResolveRefIn) -> Res<Option<(usize, Rc<ScopeState>)>> {
        let Some(src) = self.read_file(&r.file_path) else { return Ok(None) };
        let file = src.python_file();
        let at = (r.line - 1).max(0) as usize;
        let start = match file.stmt(at) {
            Some((s, code)) if re!(r"^\s*(?:async\s+)?def\b").is_match(code) => Some(*s),
            _ => file.scope.get(at).copied().flatten(),
        };
        for def in file.functions_around(start) {
            let state = self.python_scope_state(&r.file_path, def, name)?;
            if state.0.is_none() && state.1.iter().any(|b| matches!(b, PyBinding::Global)) {
                return Ok(None);
            }
            if state.0.is_some() || !state.1.is_empty() {
                return Ok(Some((def, state)));
            }
        }
        Ok(None)
    }

    /// What `name` holds when a comprehension around `r` binds it; None when none does.
    pub(super) fn python_comprehension_answer(&mut self, name: &str, r: &ResolveRefIn, read: &mut HashSet<String>) -> Res<Option<Answer>> {
        let Some(file) = self.read_file(&r.file_path) else { return Ok(None) };
        let Some(tree) = self.parsed_tree(&file, r) else { return Ok(None) };
        let source = file.text();
        let leaf = super::super::super::iteration::descendant_for_position(
            tree.root_node(),
            source,
            ((r.line - 1).max(0) as usize, r.column.max(0) as usize),
        );
        let inside = |n: PyNode| n.start_byte() <= leaf.start_byte() && leaf.start_byte() < n.end_byte();
        let mut current = Some(leaf);
        while let Some(node) = current {
            current = node.parent();
            if matches!(node.kind(), "function_definition" | "class_definition") {
                break;
            }
            if !matches!(node.kind(), "list_comprehension" | "set_comprehension" | "dictionary_comprehension" | "generator_expression") {
                continue;
            }
            let clauses: Vec<_> = children(node).into_iter().filter(|c| c.kind() == "for_in_clause").collect();
            // The first iterable is evaluated outside the comprehension, and
            // another one, or a condition, where the clauses before it alone
            // have bound a name.
            let iterable = clauses.iter().position(|c| c.child_by_field_name("right").is_some_and(inside)).or_else(|| {
                children(node).into_iter().any(|c| c.kind() == "if_clause" && inside(c))
                    .then(|| clauses.iter().filter(|c| c.start_byte() < leaf.start_byte()).count())
            });
            if iterable == Some(0) {
                continue;
            }
            let (before, after) = clauses.split_at(iterable.unwrap_or(clauses.len()));
            if after.iter().filter_map(|c| c.child_by_field_name("left")).any(|left| super::super::bare_word(text(left, source), name)) {
                return Ok(Some(Answer::Unknown));
            }
            for clause in before.iter().rev() {
                let (Some(left), Some(right)) = (clause.child_by_field_name("left"), clause.child_by_field_name("right")) else { continue };
                if left.kind() == "identifier" && text(left, source) == name {
                    return self.python_within_targets(|this| this.python_element_answer(right, source, r, read)).map(Some);
                }
                if left.kind() != "identifier" && super::super::bare_word(text(left, source), name) {
                    return Ok(Some(Answer::Unknown));
                }
            }
        }
        Ok(None)
    }

    /// What the `for` or `with` statement on line `row` (0-based) gives its target `name`.
    pub(super) fn python_target_answer(&mut self, name: &str, row: usize, r: &ResolveRefIn, read: &mut HashSet<String>) -> Res<Answer> {
        let Some(file) = self.read_file(&r.file_path) else { return Ok(Answer::Unknown) };
        let Some(tree) = self.parsed_tree(&file, r) else { return Ok(Answer::Unknown) };
        let source = file.text();
        let statements = starting_on(tree.root_node(), row, &["for_statement", "with_statement"]);
        let [statement] = statements.as_slice() else { return Ok(Answer::Unknown) };
        if statement.kind() == "for_statement" {
            let Some(iterable) = statement.child_by_field_name("right") else { return Ok(Answer::Unknown) };
            return self.python_within_targets(|this| this.python_element_answer(iterable, source, r, read));
        }
        let is_async = text(*statement, source).starts_with("async");
        let items = children(*statement).into_iter().filter(|c| c.kind() == "with_clause").flat_map(children).filter_map(|item| item.named_child(0));
        for pattern in items.filter(|p| p.kind() == "as_pattern") {
            let (Some(manager), Some(target)) = (pattern.named_child(0), pattern.child_by_field_name("alias")) else { continue };
            let Some(place) = place_in_target(target, name, source) else { continue };
            if manager.kind() == "call" {
                if let Some(generator) = self.python_within_targets_opt(|this| this.python_called_def(manager, source, &site_at(manager, r), read))? {
                    let yielded = self.python_within_targets_opt(|this| this.python_yielded_answer(&generator, place, r, read).map(Some))?;
                    match yielded {
                        Some(Some(answer)) => return Ok(answer),
                        None => return Ok(Answer::Unknown),
                        // (No contextmanager: what the call returns is entered.)
                        Some(None) => {}
                    }
                }
            }
            return if place.is_none() { self.python_entered_answer(text(manager, source), is_async, r, read) } else { Ok(Answer::Unknown) };
        }
        Ok(Answer::Unknown)
    }

    /// `f`, unless targets are being read for targets too many times over: a
    /// generator can yield what a `with` on itself gives.
    fn python_within_targets(&mut self, f: impl FnOnce(&mut Self) -> Res<Answer>) -> Res<Answer> {
        self.python_within_targets_opt(|this| f(this).map(Some)).map(|a| a.unwrap_or(Answer::Unknown))
    }

    fn python_within_targets_opt<T>(&mut self, f: impl FnOnce(&mut Self) -> Res<Option<T>>) -> Res<Option<T>> {
        if self.python_target_depth >= 4 {
            return Ok(None);
        }
        self.python_target_depth += 1;
        let answer = f(self);
        self.python_target_depth -= 1;
        answer
    }

    /// The class of each element of `iterable`: of a display or comprehension,
    /// written in place or as the one value of a local, whose elements all make
    /// one class; or what an annotation says iterating gives, a parameter's
    /// `items: list[T]` or the `-> list[T]` of the def a call runs.
    fn python_element_answer(&mut self, iterable: PyNode, source: &str, r: &ResolveRefIn, read: &mut HashSet<String>) -> Res<Answer> {
        let iterable = unwrapped(iterable);
        let site = site_at(iterable, r);
        if iterable.kind() == "call" {
            return self.python_returned_element(iterable, source, &site, read);
        }
        if iterable.kind() != "identifier" {
            return self.python_written_elements(iterable, source, r, read);
        }
        let name = text(iterable, source);
        if self.python_expression_binds(name, &site) {
            return Ok(Answer::Unknown);
        }
        let Some(lines) = self.read_file(&r.file_path) else { return Ok(Answer::Unknown) };
        let file = lines.python_file();
        let Some((def, state)) = self.python_binding_scope(name, &site)? else { return Ok(Answer::Unknown) };
        let (annotation, row) = match (&state.0, state.1.as_slice()) {
            (Some(Some(annotation)), []) => (Some(annotation.clone()), 0),
            (None, [PyBinding::Assign { ty, line, .. }]) => (ty.clone(), *line),
            _ => return Ok(Answer::Unknown),
        };
        if let Some(annotation) = annotation {
            return match self.python_element_annotation(&annotation, &site)? {
                Some(element) => self.python_ann_answer(&element, &site, read),
                None => Ok(Answer::Unknown),
            };
        }
        let Some(tree) = self.parsed_tree(&lines, r) else { return Ok(Answer::Unknown) };
        let assigned = starting_on(tree.root_node(), row, &["assignment"]);
        let [assignment] = assigned.as_slice() else { return Ok(Answer::Unknown) };
        let Some(value) = assignment.child_by_field_name("right").map(unwrapped) else { return Ok(Answer::Unknown) };
        if value.kind() == "call" {
            return self.python_returned_element(value, source, &site_at(value, r), read);
        }
        // Elements added later can be anything.
        let changed = Self::cached_regex(&format!(
            r"(?:^|[^\w.]){}\s*(?:\.\s*(?:append|extend|insert|add|update|appendleft|extendleft)\b|\[[^\]]*\]\s*=[^=])",
            regex::escape(name)
        ))?;
        let end = self.python_scope_end(&r.file_path, file, def).min(file.code.len().saturating_sub(1));
        if (def..=end).any(|i| file.code[i].1.contains(name) && changed.is_match(&file.code[i].1)) {
            return Ok(Answer::Unknown);
        }
        self.python_written_elements(value, source, r, read)
    }

    /// The one class every element of a display or comprehension makes.
    fn python_written_elements(&mut self, value: PyNode, source: &str, r: &ResolveRefIn, read: &mut HashSet<String>) -> Res<Answer> {
        let elements = if matches!(value.kind(), "list_comprehension" | "set_comprehension" | "generator_expression") {
            value.child_by_field_name("body").map(|body| vec![body])
        } else {
            display_elements(value)
        };
        let Some(elements) = elements else { return Ok(Answer::Unknown) };
        let mut answers = Vec::new();
        for element in elements {
            answers.push(self.python_made_answer(element, source, &site_at(element, r), read)?);
        }
        Ok(agree(answers))
    }

    /// What an expression makes, unless a name it calls is bound around it (`[cls() for cls in kinds]`).
    fn python_made_answer(&mut self, value: PyNode, source: &str, site: &ResolveRefIn, read: &mut HashSet<String>) -> Res<Answer> {
        for callee in python_value_callees(text(value, source)) {
            let root = callee.split('.').next().unwrap_or(&callee);
            if self.python_expression_binds(root, site) || self.python_binds_locally(root, &site.file_path, site.line, false)? {
                return Ok(Answer::Unknown);
            }
        }
        self.python_value_text_answer(text(value, source), site, read, 0)
    }

    /// The type an annotation says iterating gives: `T` of `list[T]`,
    /// `Iterator[T]`, `tuple[T, ...]` or `Generator[T, None, None]`. None for a
    /// dict, a union, and a project class that takes type arguments.
    fn python_element_annotation(&mut self, written: &str, site: &ResolveRefIn) -> Res<Option<String>> {
        let written = written.trim().trim_matches(['\'', '"']).trim();
        // (`list[A] | list[B]` ends in a bracket that is not the first one's.)
        if !python_expr_shape(written).is_some_and(|shape| re!(r"^[A-Za-z_][\w.]* ?\[\]$").is_match(&shape)) {
            return Ok(None);
        }
        let Some((container, arguments)) = written.strip_suffix(']').and_then(|w| w.split_once('[')) else { return Ok(None) };
        let arguments = super::super::super::overloads_upstream::split_top_level(arguments.trim_end().trim_end_matches(','));
        let arguments: Vec<&str> = arguments.iter().map(|a| a.trim()).collect();
        let head = container.trim().rsplit('.').next().unwrap_or("");
        let element = match arguments.as_slice() {
            [only] if ELEMENT_CONTAINERS.contains(&head) => *only,
            [each, "..."] if matches!(head, "tuple" | "Tuple") => *each,
            [yielded, ..] if matches!(head, "Generator" | "AsyncGenerator") => *yielded,
            _ => return Ok(None),
        };
        Ok(self.python_ref_class(container.trim(), site)?.is_none().then(|| element.to_string()))
    }

    /// An element of what a call returns, by the `-> list[T]` of the def it
    /// runs. None of an `async def`, which returns a coroutine, nor under a
    /// decorator that can return something else.
    fn python_returned_element(&mut self, call: PyNode, source: &str, site: &ResolveRefIn, read: &mut HashSet<String>) -> Res<Answer> {
        let Some(called) = self.python_called_def(call, source, site, read)? else { return Ok(Answer::Unknown) };
        let at = site.clone().at(&called);
        let returns = self.python_with_def(&called, &at, |def, source| {
            let same = python_decorators(def, source).iter().all(|d| {
                re!(r"(?s)^(?:staticmethod|classmethod|(?:abc\.)?abstractmethod|(?:typing\.|typing_extensions\.|t\.)?(?:override|final)|(?:functools\.)?(?:cache|lru_cache)(?:\(.*\))?)$").is_match(d)
            });
            (same && !text(def, source).starts_with("async")).then(|| def.child_by_field_name("return_type").map(|t| text(t, source).to_string())).flatten()
        });
        let Some(returns) = returns else { return Ok(Answer::Unknown) };
        match self.python_element_annotation(&returns, &at)? {
            Some(element) => self.python_ann_answer(&element, &at, read),
            None => Ok(Answer::Unknown),
        }
    }

    /// The project def a call runs: a function by its
    /// name, `mod.f()`, a method on `self`, on a class or on a local of one.
    fn python_called_def(&mut self, call: PyNode, source: &str, site: &ResolveRefIn, read: &mut HashSet<String>) -> Res<Option<Arc<KNode>>> {
        let Some(function) = call.child_by_field_name("function") else { return Ok(None) };
        let callee = text(function, source);
        if !simple_name(callee) {
            return Ok(None);
        }
        let head = callee.split('.').next().unwrap_or(callee);
        let (path, last) = callee.rsplit_once('.').unwrap_or(("", callee));
        let owner = if matches!(head, "self" | "cls") {
            if path != head {
                return Ok(None);
            }
            self.python_enclosing_class(site)?
        } else if self.python_expression_binds(head, site) {
            if path != head || self.python_lambda_parameter_named(head, site)? {
                return Ok(None);
            }
            match self.python_comprehension_answer(head, site, read)? {
                Some(Answer::Class(class) | Answer::Declared(class)) => Some(class),
                _ => return Ok(None),
            }
        } else if self.python_binds_locally(head, &site.file_path, site.line, false)? {
            if path != head || self.python_via_local {
                return Ok(None);
            }
            let mut site = site.clone();
            site.reference_name = callee.to_string();
            self.python_via_local = true;
            let answer = self.python_local_class(head, &site, read);
            self.python_via_local = false;
            match answer? {
                Some(Answer::Class(class) | Answer::Declared(class)) => Some(class),
                _ => return Ok(None),
            }
        } else if path.rsplit('.').next().is_some_and(|leaf| leaf.starts_with(|c: char| c.is_ascii_uppercase())) {
            match self.python_named_answer(path, site, read)? {
                Answer::Class(class) => Some(class),
                _ => return Ok(None),
            }
        } else {
            let function = self.python_factory_function(callee, site)?;
            read.extend(function.iter().map(|f| f.file_path.clone()));
            return Ok(function);
        };
        let Some(owner) = owner else { return Ok(None) };
        let mut walked = std::collections::HashMap::new();
        let members = self.python_strict_members(&owner, last, site, &mut walked)?;
        read.extend(walked.into_values());
        let [only] = members.as_slice() else { return Ok(None) };
        Ok((only.kind == "method").then(|| only.clone()))
    }

    /// The def a name is bound to where `site` reads it, one of the file's own
    /// or one it imports; None when it is bound to anything else there, or in
    /// more places than one of that scope, each of which may be what ran.
    fn python_bound_def(&mut self, name: &str, binding: &KBinding, site: &ResolveRefIn) -> Res<Option<Arc<KNode>>> {
        let rows = self.bindings(&site.file_path)?;
        let same = rows.iter().filter(|b| b.name == name && b.scope_start == binding.scope_start && b.scope_end == binding.scope_end);
        if same.filter(|b| !self.python_annotation_only(b, site)).count() > 1 {
            return Ok(None);
        }
        let named = match &binding.node_id {
            Some(id) => self.node_by_id(id)?,
            // (An import never means the file's own def of that name.)
            None if binding.kind == "import" => self.python_factory_function(name, site)?.filter(|n| n.file_path != site.file_path),
            None => None,
        };
        Ok(named.filter(|n| matches!(n.kind.as_str(), "function" | "method")))
    }

    /// The project `def` a plain receiver names where a call reads it, one of
    /// the file's own or one it imports.
    pub(super) fn python_def_named(&mut self, receiver: &str, r: &ResolveRefIn) -> Res<Option<Arc<KNode>>> {
        let Some(binding) = self.receiver_binding(receiver, r)? else { return Ok(None) };
        // Asked for every call on a name: what each binding names is kept.
        let key = (r.file_path.clone(), receiver.to_string(), binding.line);
        let hit = self.python_receiver_defs.get(&key).cloned();
        let named = match hit {
            Some(named) => named,
            // (What a lambda or comprehension binds says nothing of the binding.)
            None if self.python_expression_binds(receiver, r) => return Ok(None),
            None => {
                let named = self.python_bound_def(receiver, &binding, r)?.filter(|n| n.kind == "function");
                self.python_receiver_defs.insert(key, named.clone());
                named
            }
        };
        Ok(if named.is_some() && self.python_expression_binds(receiver, r) { None } else { named })
    }

    /// The project function a decorator names where it is written.
    fn python_decorator_def(&mut self, name: &str, site: &ResolveRefIn) -> Res<Option<Arc<KNode>>> {
        if !simple_name(name) {
            return Ok(None);
        }
        let root = name.split('.').next().unwrap_or(name);
        match self.receiver_binding(root, site)? {
            Some(binding) if root == name => self.python_bound_def(name, &binding, site),
            // (A parameter or a local: what it holds isn't read.)
            Some(binding) if binding.kind != "import" && binding.node_id.is_none() => Ok(None),
            _ => self.python_factory_function(name, site),
        }
    }

    /// What a decorator makes of a def: the class the `-> T` of its one
    /// decorator names, a project function written without arguments (#3445).
    /// None when that can't be read, and with no decorator.
    pub(super) fn python_decorated_answer(&mut self, def: &KNode, r: &ResolveRefIn, read: &mut HashSet<String>) -> Res<Option<Answer>> {
        let mut at = r.clone().at(def);
        let written = self.python_with_def(def, &at, |node, source| {
            Some((python_decorators(node, source), node.parent().map_or(0, |decorated| decorated.start_position().row)))
        });
        let Some((decorators, row)) = written else { return Ok(None) };
        let [name] = decorators.as_slice() else { return Ok(None) };
        // (From its own line: the def's binds the def's parameters.)
        at.line = row as i64 + 1;
        at.column = 0;
        let Some(decorator) = self.python_decorator_def(name, &at)? else { return Ok(None) };
        let at = r.clone().at(&decorator);
        let returns = self.python_with_def(&decorator, &at, |node, source| {
            node.child_by_field_name("return_type").filter(|_| !text(node, source).starts_with("async")).map(|t| text(t, source).to_string())
        });
        let Some(returns) = returns else { return Ok(None) };
        read.extend([def.file_path.clone(), decorator.file_path.clone()]);
        Ok(Some(self.python_ann_answer(&returns, &at, read)?).filter(|made| !matches!(made, Answer::Unknown | Answer::Absent)))
    }

    /// `f` of the syntax tree node of a def, and its file's text.
    fn python_with_def<T>(&mut self, def: &KNode, at: &ResolveRefIn, f: impl FnOnce(PyNode, &str) -> Option<T>) -> Option<T> {
        let file = self.read_file(&def.file_path)?;
        let tree = self.parsed_tree(&file, at)?;
        f(named_definition(tree.root_node(), "function_definition", &def.name, def.start_line, file.text())?, file.text())
    }

    /// Whether a def's decorators make it a contextlib `contextmanager`, under
    /// any name it is imported by, beside `staticmethod` or `classmethod` at most.
    /// `site` is where the decorators are written.
    fn python_contextmanager(&mut self, decorators: &[String], site: &ResolveRefIn) -> Res<bool> {
        let file = site.file_path.as_str();
        let others: Vec<_> = decorators.iter().filter(|d| !matches!(d.as_str(), "staticmethod" | "classmethod")).collect();
        let [decorator] = others.as_slice() else { return Ok(false) };
        if !simple_name(decorator) {
            return Ok(false);
        }
        let (root, path) = decorator.split_once('.').map_or((decorator.as_str(), None), |(root, path)| (root, Some(path)));
        let Some(import) = self.import_mappings(file)?.iter().find(|m| m.local_name == root).cloned() else { return Ok(false) };
        // (Nor one a class or a def around it binds.)
        if self.receiver_binding(root, site)?.is_some_and(|binding| binding.kind != "import") { return Ok(false); }
        let name = path.map_or(import.exported_name.as_str(), |path| path.rsplit('.').next().unwrap_or(path));
        // (Not a project function called that.)
        Ok(matches!(name, "contextmanager" | "asynccontextmanager") && self.python_module_path(&import.source, file)?.is_none())
    }

    /// What a `contextmanager` generator hands to `as`, or the `place`th of the
    /// tuple it hands over: by its `-> Iterator[…]` where that says it, else by
    /// its `yield` statements. None for a def that is no `contextmanager`.
    fn python_yielded_answer(&mut self, generator: &KNode, place: Option<usize>, r: &ResolveRefIn, read: &mut HashSet<String>) -> Res<Option<Answer>> {
        let at = r.clone().at(generator);
        let Some(file) = self.read_file(&generator.file_path) else { return Ok(Some(Answer::Unknown)) };
        let Some(tree) = self.parsed_tree(&file, &at) else { return Ok(Some(Answer::Unknown)) };
        let source = file.text();
        let Some(def) = named_definition(tree.root_node(), "function_definition", &generator.name, generator.start_line, source) else {
            return Ok(Some(Answer::Unknown));
        };
        // (From their own line: the def's binds the def's parameters.)
        let mut decorated = at.clone();
        decorated.line = def.parent().map_or(0, |around| around.start_position().row) as i64 + 1;
        decorated.column = 0;
        if !self.python_contextmanager(&python_decorators(def, source), &decorated)? {
            return Ok(None);
        }
        if let Some(returns) = def.child_by_field_name("return_type") {
            let mut yielded = self.python_element_annotation(text(returns, source), &at)?;
            if let Some(place) = place {
                yielded = yielded.and_then(|whole| {
                    let parts = re!(r"(?s)^(?:[A-Za-z_]\w*\.)*[Tt]uple\s*\[(.*)\]$").captures(whole.trim_matches(['\'', '"']).trim())?;
                    let parts = super::super::super::overloads_upstream::split_top_level(&parts[1]);
                    if parts.iter().any(|p| p.trim() == "...") { None } else { parts.get(place).map(|p| p.trim().to_string()) }
                });
            }
            if let Some(yielded) = yielded {
                let answer = self.python_ann_answer(&yielded, &at, read)?;
                if !matches!(answer, Answer::Unknown | Answer::Absent) {
                    return Ok(Some(answer));
                }
            }
        }
        let mut answers = Vec::new();
        let mut pending: Vec<_> = def.child_by_field_name("body").into_iter().collect();
        while let Some(node) = pending.pop() {
            if matches!(node.kind(), "function_definition" | "class_definition" | "lambda") {
                continue;
            }
            if node.kind() != "yield" {
                pending.extend(children(node));
                continue;
            }
            // A `yield` used as an expression, and `yield from`, are not read.
            let whole = text(node, source);
            if node.parent().is_none_or(|p| p.kind() != "expression_statement") || re!(r"^yield\s+from\b").is_match(whole) {
                return Ok(Some(Answer::Unknown));
            }
            let mut value = node.named_child(0).map(unwrapped);
            if let Some(place) = place {
                value = value.and_then(display_elements).and_then(|parts| parts.get(place).copied());
                if value.is_none() {
                    return Ok(Some(Answer::Unknown));
                }
            }
            let Some(value) = value.filter(|v| v.kind() != "none") else {
                answers.push(Answer::Runtime);
                continue;
            };
            let mut site = site_at(value, &at);
            answers.push(if value.kind() == "identifier" {
                site.reference_name = format!("{}.yielded", text(value, source));
                self.python_local_class(text(value, source), &site, read)?.unwrap_or(Answer::Unknown)
            } else {
                self.python_made_answer(value, source, &site, read)?
            });
        }
        Ok(Some(agree(answers)))
    }
}

/// The decorators written above a def, without their `@`.
fn python_decorators(def: PyNode, source: &str) -> Vec<String> {
    let Some(parent) = def.parent().filter(|p| p.kind() == "decorated_definition") else { return Vec::new() };
    children(parent).into_iter().filter(|c| c.kind() == "decorator").map(|d| text(d, source).trim_start_matches('@').trim().to_string()).collect()
}
