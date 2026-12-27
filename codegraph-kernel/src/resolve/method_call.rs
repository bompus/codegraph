//! matchMethodCall and the bound-receiver claim.

use super::ts_known::TsBracketed;
use super::*;

impl KernelResolver {
    pub(super) fn csharp_extension_recursion_proven(
        &mut self,
        method: &KNode,
        r: &ResolveRefIn,
    ) -> Res<bool> {
        if r.language != "csharp" || method.id != r.from_node_id {
            return Ok(false);
        }
        let Some(source) = self.read_file(&r.file_path) else {
            return Ok(false);
        };
        let Some(tree) = self.parsed_tree(&source, r) else {
            return Ok(false);
        };
        let Some(line) = source.get((r.line - 1).max(0) as usize) else {
            return Ok(false);
        };
        let point = tree_sitter::Point::new(
            (r.line - 1).max(0) as usize,
            super::names::js_unit_to_byte(line, r.column.max(0) as usize),
        );
        let text = |node: tree_sitter::Node<'_>| &source.text()[node.start_byte()..node.end_byte()];
        let mut current = tree.root_node().descendant_for_point_range(point, point);
        let mut receiver = None;
        let mut argument_count = None;
        let mut lambda = None;
        let mut declaration = None;
        while let Some(node) = current {
            if receiver.is_none() && node.kind() == "invocation_expression" {
                if let Some(member) = node.child_by_field_name("function") {
                    if member.kind() == "member_access_expression"
                        && member
                            .child_by_field_name("name")
                            .is_some_and(|name| text(name) == method.name)
                    {
                        receiver = member
                            .child_by_field_name("expression")
                            .filter(|node| node.kind() == "identifier")
                            .map(text);
                        argument_count = node
                            .child_by_field_name("arguments")
                            .map(|arguments| arguments.named_child_count());
                    }
                }
            }
            if lambda.is_none() && node.kind() == "lambda_expression" {
                let Some(parameters) = node.child_by_field_name("parameters") else {
                    return Ok(false);
                };
                let Some(receiver) = receiver else {
                    return Ok(false);
                };
                if parameters.kind() != "implicit_parameter" || text(parameters) != receiver {
                    return Ok(false);
                }
                lambda = Some(node);
            }
            if node.kind() == "method_declaration" {
                declaration = Some(node);
                break;
            }
            current = node.parent();
        }
        let (Some(lambda), Some(declaration)) = (lambda, declaration) else {
            return Ok(false);
        };
        let Some(parameters) = declaration.child_by_field_name("parameters") else {
            return Ok(false);
        };
        let Some(first) = super::iteration::named_children(parameters)
            .into_iter()
            .find(|node| node.kind() == "parameter")
        else {
            return Ok(false);
        };
        if !re!(r"^\s*this\b").is_match(text(first)) {
            return Ok(false);
        }
        let Some(extension_type) = first.child_by_field_name("type") else {
            return Ok(false);
        };
        let Some(argument) = lambda.parent().filter(|node| node.kind() == "argument") else {
            return Ok(false);
        };
        let Some(arguments) = argument
            .parent()
            .filter(|node| node.kind() == "argument_list")
        else {
            return Ok(false);
        };
        if arguments.named_child_count() != 1 {
            return Ok(false);
        }
        let Some(select) = arguments
            .parent()
            .filter(|node| node.kind() == "invocation_expression")
        else {
            return Ok(false);
        };
        let Some(member) = select
            .child_by_field_name("function")
            .filter(|node| node.kind() == "member_access_expression")
        else {
            return Ok(false);
        };
        if !member
            .child_by_field_name("name")
            .is_some_and(|node| text(node) == "Select")
        {
            return Ok(false);
        }
        if self.nodes_by_name("Select")?.iter().any(|node| {
            node.language == "csharp" && matches!(node.kind.as_str(), "method" | "function")
        }) {
            return Ok(false);
        }
        let Some(collection) = member
            .child_by_field_name("expression")
            .filter(|node| node.kind() == "member_access_expression")
        else {
            return Ok(false);
        };
        let Some(root) = collection
            .child_by_field_name("expression")
            .filter(|node| node.kind() == "identifier")
        else {
            return Ok(false);
        };
        let Some(property) = collection.child_by_field_name("name") else {
            return Ok(false);
        };
        let mut root_type = None;
        let mut scope = select.parent();
        while let Some(node) = scope {
            if node.kind() == "if_statement"
                && node
                    .child_by_field_name("consequence")
                    .is_some_and(|branch| {
                        branch.start_byte() <= select.start_byte()
                            && select.end_byte() <= branch.end_byte()
                    })
            {
                let mut patterns: Vec<_> = node
                    .child_by_field_name("condition")
                    .filter(|condition| condition.kind() == "is_pattern_expression")
                    .map(super::iteration::named_children)
                    .unwrap_or_default();
                while let Some(pattern) = patterns.pop() {
                    if pattern.kind() == "declaration_pattern"
                        && pattern
                            .child_by_field_name("name")
                            .is_some_and(|name| text(name) == text(root))
                    {
                        root_type = pattern.child_by_field_name("type").map(text);
                        break;
                    }
                }
                if root_type.is_some() {
                    break;
                }
            }
            if node.kind() == "method_declaration" {
                break;
            }
            scope = node.parent();
        }
        let root_type = match root_type {
            Some(root_type) => root_type,
            None => {
                // No `is` pattern types the root: a lambda over the extension's
                // own `this` parameter (`value.Elements.Select(e => e.M())`)
                // recurses into it, as a value of its own type.
                let declared = text(first);
                let name = declared
                    .split_whitespace()
                    .last()
                    .unwrap_or("")
                    .trim_end_matches('?');
                return Ok(!name.is_empty() && text(root) == name);
            }
        };
        let Some(owner) = self.resolve_bound_type(root_type, r, 0)? else {
            return Ok(false);
        };
        if !self.language_type_visible(&owner, r)? {
            return Ok(false);
        }
        let fields: Vec<_> = self
            .nodes_by_qualified_name(&format!("{}::{}", owner.qualified_name, text(property)))?
            .iter()
            .filter(|node| {
                node.file_path == owner.file_path
                    && matches!(node.kind.as_str(), "property" | "field")
            })
            .cloned()
            .collect();
        let [field] = fields.as_slice() else {
            return Ok(false);
        };
        let Some(signature) = &field.signature else {
            return Ok(false);
        };
        let Some(element) = re!(r"^(?:System\.Collections\.Generic\.)?(IEnumerable|IReadOnlyList|IList|List|IReadOnlyCollection|ICollection)\s*<\s*([A-Za-z_][\w.]*)\s*>").captures(signature) else { return Ok(false) };
        if self
            .nodes_by_name(&element[1])?
            .iter()
            .any(|node| node.language == "csharp" && is_class_like(&node.kind))
        {
            return Ok(false);
        }
        let method_site = r.clone().at(method);
        let field_site = r.clone().at(field);
        let Some(expected) = self.resolve_bound_type(text(extension_type), &method_site, 0)? else {
            return Ok(false);
        };
        let Some(actual) = self.resolve_bound_type(&element[2], &field_site, 0)? else {
            return Ok(false);
        };
        if actual.id != expected.id
            || !self.language_type_visible(&expected, &method_site)?
            || !self.language_type_visible(&actual, &field_site)?
        {
            return Ok(false);
        }
        let Some(argument_count) = argument_count else {
            return Ok(false);
        };
        let mut owners = VecDeque::from([actual]);
        let mut seen = HashSet::new();
        while let Some(owner) = owners.pop_front() {
            if !seen.insert(owner.id.clone()) {
                continue;
            }
            if seen.len() > 60 {
                return Ok(false);
            }
            let instances = self
                .nodes_by_qualified_name(&format!("{}::{}", owner.qualified_name, method.name))?;
            for instance in instances.iter().filter(|node| {
                node.language == "csharp"
                    && node.kind == "method"
                    && node.file_path == owner.file_path
            }) {
                if self.csharp_instance_accepts_arity(
                    instance,
                    owner.kind == "interface",
                    argument_count,
                    r,
                ) != Some(false)
                {
                    return Ok(false);
                }
            }
            owners.extend(self.supertype_nodes(&owner.id)?);
        }
        Ok(true)
    }

    /// The br:factory tail of matchBoundReceiverCall's ESM arm — receiver's
    /// initializer ends in a call/new-factory expression whose return type
    /// carries the method.
    pub(super) fn esm_factory_tail(
        &mut self,
        binding: &KBinding,
        root: &str,
        method: &str,
        r: &ResolveRefIn,
    ) -> Res<Option<KCand>> {
        let parsed = self.factory_initializer(binding, root, r)?;
        let (awaited, callee_name, owner_name) = (parsed.awaited, parsed.callee.clone(), parsed.owner.clone());
        let Some(callee_name) = callee_name else {
            return Ok(None);
        };
        let bindings = self.bindings(&r.file_path)?;
        let callee: Option<Arc<KNode>> = if let Some(owner_name) = owner_name {
            let owner_binding =
                innermost_binding(&bindings, &owner_name, Some(binding.line)).cloned();
            let owner_id = self.binding_target_id(owner_binding.as_ref(), |s| {
                let mut ref2 = r.clone().naming(&owner_name, "references");
                ref2.line = binding.line;
                s.resolve_via_import(&ref2)
            })?;
            let owner = self.node_by_opt_id(owner_id.as_deref())?;
            let Some(owner) = owner else { return Ok(None) };
            if !matches!(owner.kind.as_str(), "class" | "interface" | "component") {
                return Ok(None);
            }
            self.nodes_by_qualified_name(&format!(
                "{}::{}",
                owner.qualified_name, callee_name
            ))?
            .iter()
            .find(|n| n.kind == "method" && n.file_path == owner.file_path)
            .cloned()
        } else {
            let factory_binding =
                innermost_binding(&bindings, &callee_name, Some(binding.line))
                    .cloned();
            let callee_id = self.binding_target_id(factory_binding.as_ref(), |s| {
                let mut ref2 = r.clone();
                ref2.line = binding.line;
                ref2.reference_name = callee_name.clone();
                s.resolve_via_import(&ref2)
            })?;
            self.node_by_opt_id(callee_id.as_deref())?
        };
        let Some(callee) = callee else { return Ok(None) };
        if callee.kind == "function" && self.is_overloaded_function(&callee, r) { return Ok(None); }
        let ret_re = re!(r"\)\s*:\s*([A-Za-z0-9_$]+(?:<[A-Za-z0-9_$]+>)?)\s*$");
        let return_type = callee.return_type.clone().or_else(|| {
            callee
                .signature
                .as_deref()
                .and_then(|s| ret_re.captures(s).map(|c| c[1].to_string()))
        });
        // `!returnType` — an empty annotation/returnType fails the same way.
        let Some(return_type) = return_type.filter(|t| !t.is_empty()) else {
            // An `async` factory hands back a Promise, not the binding it
            // returns; only `await` would unwrap it.
            if awaited || callee.is_async || callee.kind != "function" {
                return Ok(None);
            }
            return self.returned_binding_member(&callee, method, r);
        };
        let promise_re = re!(r"^Promise<(.+)>$");
        let ty = if awaited {
            promise_re
                .replace(&return_type, "$1")
                .to_string()
        } else {
            return_type
        };
        self.match_bound_type_member(&ty, method, &r.clone().at(&callee))
    }

    /// An unannotated factory whose only `return` hands back one binding —
    /// `export function useI18n() { return i18n; }` over
    /// `const i18n: I18nClass = new I18nClass()`: the binding's declared or
    /// constructed type carries the method. Any other body shape declines.
    fn returned_binding_member(&mut self, callee: &KNode, method: &str, r: &ResolveRefIn) -> Res<Option<KCand>> {
        let Some(source) = self.read_file(&callee.file_path) else {
            return Ok(None);
        };
        // Read once: a script's one line has its factory's body and all the calls on what it makes.
        let span = (callee.start_line, callee.start_column);
        let known = source.js_returned.borrow().get(&span).cloned();
        let Some((ident, line)) = known.unwrap_or_else(|| {
            let returned = returned_name(&source, callee);
            source.js_returned.borrow_mut().insert(span, returned.clone());
            returned
        }) else {
            return Ok(None);
        };
        let bindings = self.bindings(&callee.file_path)?;
        let Some(binding) = innermost_binding(&bindings, &ident, Some(line)).cloned() else {
            return Ok(None);
        };
        if binding.kind != "decl" && binding.kind != "local" {
            return Ok(None);
        }
        let mut site = r.clone().at(callee).naming(&format!("{ident}.{method}"), "calls");
        site.language = callee.language.clone();
        site.line = binding.line;
        site.from_node_id = binding.node_id.clone().unwrap_or_else(|| callee.id.clone());
        let Some(ty) = self.infer_local_receiver_type(&ident, &site, true)? else {
            return Ok(None);
        };
        if TS_PRIMITIVE_TYPES.contains(ty.as_str()) {
            return Ok(None);
        }
        self.match_bound_type_member(&ty, method, &site)
    }

    /// The factory call a binding's initializer ends in — `= f(…)` or
    /// `= new C(…).m(…)`, optionally awaited — parsed once per binding: every
    /// ref through the same binding reads the same declaration.
    fn factory_initializer(&mut self, binding: &KBinding, root: &str, r: &ResolveRefIn) -> Res<Rc<FactoryInit>> {
        let key = (r.file_path.clone(), binding.line, root.to_string(), binding.node_id.clone());
        let first = match self.factory_init_memo.get(&key) {
            Some(hit) => hit.clone(),
            None => {
                let first = self.first_declared_factory(binding, root, r)?;
                self.factory_init_memo.insert(key, first.clone());
                first
            }
        };
        // Which of its own line's declarators a call sees depends on its place in
        // the line: a function before it may have closed, with a local of the name.
        if let Some(first) = first.as_ref().filter(|_| binding.line != r.line) {
            return Ok(first.clone());
        }
        Ok(match (self.seen_declarator_value(binding, root, r), first) {
            (Some(seen), _) => Rc::new(FactoryInit::of(&seen.unwrap_or_default())),
            (None, first) => first.unwrap_or_default(),
        })
    }

    /// Of a binding whose node says its value, or which is its line's first
    /// declarator (`const root = …`). None: neither.
    fn first_declared_factory(&mut self, binding: &KBinding, root: &str, r: &ResolveRefIn) -> Res<FirstFactory> {
        let value = self.node_by_opt_id(binding.node_id.as_deref())?;
        // `\b(?:const|let|var)\s+ROOT\s*=` and its `(=…)` capture form.
        static DECLARES: LazyLock<Affix> =
            LazyLock::new(|| Affix::new(r"(?-u:\b)(?:const|let|var)\s+", r"\s*=", false, false, false));
        static DECLARED_INIT: LazyLock<Affix> =
            LazyLock::new(|| Affix::new(r"(?-u:\b)(?:const|let|var)\s+", r"\s*(=[\s\S]+)", false, false, false));
        let lines = self.read_file(&r.file_path);
        let declares_value = lines
            .as_ref()
            .and_then(|ls| ls.get((binding.line - 1) as usize))
            .is_some_and(|l| DECLARES.is_match(l, root));
        let declaration = if declares_value {
            lines.as_ref().map(|ls| {
                let lo = (binding.line - 1).max(0) as usize;
                let hi = (lo + FACTORY_DECLARATION_LINES).min(ls.len());
                ls[lo..hi].join("\n")
            })
        } else {
            None
        };
        let signature = match value.as_ref().and_then(|v| v.signature.clone()) {
            Some(s) => Some(s),
            None => declaration
                .as_deref()
                .and_then(|d| DECLARED_INIT.capture(d, root).map(str::to_string)),
        };
        if signature.is_none() && !declares_value { return Ok(None); }
        Ok(Some(Rc::new(FactoryInit::of(&signature.unwrap_or_default()))))
    }

    /// inferIterationReceiver's parse precondition — kotlin/go only, true
    /// only when the receiver's declaration can come from a range or lambda.
    pub(super) fn mc_iteration_gate(&mut self, receiver: &str, r: &ResolveRefIn) -> Res<bool> {
        if r.language != "kotlin" && r.language != "go" {
            return Ok(false);
        }
        let bindings = self.bindings(&r.file_path)?;
        let best = innermost_binding(&bindings, receiver, Some(r.line));
        let declaration = match best {
            Some(b) => self
                .read_file(&r.file_path)
                .and_then(|ls| ls.get((b.line - 1) as usize).cloned()),
            None => None,
        };
        if r.language == "go" {
            // `!declaration?.includes('range')` → null → provable miss.
            return Ok(declaration.is_some_and(|d| d.contains("range")));
        }
        // kotlin: `receiver !== 'it' && !declaration?.includes('->')` → null.
        Ok(receiver == "it" || declaration.is_some_and(|d| d.contains("->")))
    }

    /// A capitalized type name no project class or interface of the call's
    /// language family is named (isUndeclaredTypeName): the receiver's
    /// declared type is external, so the name strategies below must not guess
    /// a same-named project method.
    fn undeclared_method_owner(
        &mut self,
        name: &str,
        r: &ResolveRefIn,
    ) -> Res<bool> {
        if !name.chars().next().is_some_and(|c| c.is_ascii_uppercase()) {
            return Ok(false);
        }
        Ok(!self.nodes_by_name(name)?.iter().any(|n| {
            same_language_family(&n.language, &r.language)
                && (matches!(
                    n.kind.as_str(),
                    "class" | "struct" | "union" | "interface"
                ) || (n.language == "scala" && n.kind == "module"))
        }))
    }

    /// The un-receiver-typed c/cpp field fallback: every same-language
    /// `field` node carrying `member`'s name, resolved only when the set is
    /// a singleton. Field nodes exist only for callable function-pointer
    /// members, so any singleton is a callable member by construction.
    pub(super) fn unique_field_candidate(
        &mut self,
        member: &str,
        r: &ResolveRefIn,
    ) -> Res<Option<KCand>> {
        let fields: Vec<Arc<KNode>> = self
            .nodes_by_name(member)?
            .iter()
            .filter(|n| {
                n.kind == "field" && same_language_family(&n.language, &r.language)
            })
            .cloned()
            .collect();
        Ok(if fields.len() == 1 {
            Some(KCand {
                node: fields.into_iter().next().unwrap(),
                confidence: 0.7,
                resolved_by: "field-call",
            })
        } else {
            None
        })
    }

    /// The shared head of matchMethodCall's two arms: the PHP
    /// `$this->prop.method` declared-type path and the Rust `Self::item` path
    /// (both settle here), then the receiver/method split —
    /// `dotMatch || colonMatch || luaColonMatch || rDollarMatch`. Every shape
    /// but `::` is a receiver whose type the local declaration can name
    /// (`inferable`).
    pub(super) fn method_call_shape(&mut self, r: &ResolveRefIn) -> Res<McShape> {
        // PHP `$this->prop->method()` — exclusive declared-type path.
        if r.language == "php" {
            let re = re!(r"^(this->[A-Za-z0-9_]+)\.([A-Za-z0-9_]+)$");
            if let Some(m) = re.captures(&r.reference_name) {
                let receiver = m[1].to_string();
                let php_method = m[2].to_string();
                let Some(inferred) =
                    self.infer_local_receiver_type(&receiver, r, false)?
                else {
                    return Ok(McShape::Done(None));
                };
                // The one type the file names, its own method or what it
                // reaches through its real parents and traits.
                let qn = self.php_type_qn(&inferred, &r.file_path);
                if let Some(method) = self.php_type_method(&qn, &php_method)?.flatten() {
                    return Ok(McShape::Done(Some(KCand { node: method, confidence: 0.9, resolved_by: "instance-method" })));
                }
                // The declared type as the file names it, through its
                // namespace or `use` (`use Lib\Store as Cache;` makes `Cache`
                // `Lib\Store`): that one type, not every same-named class.
                if let Some(qn) = self.php_declared_type_qn(&inferred, &r.file_path)? {
                    return Ok(McShape::Done(self.resolve_method_on_qualified_type(
                        &qn,
                        &php_method,
                        r,
                        0.9,
                        "instance-method",
                    )?));
                }
                let fqn = self.imported_fqn_of(&inferred, r)?;
                return Ok(McShape::Done(self.resolve_method_on_type(
                    &inferred,
                    &php_method,
                    r,
                    0.9,
                    "instance-method",
                    fqn.as_deref(),
                )?));
            }
        }

        // Rust `Self::item` — associated-item path binding `Self` to the
        // caller's impl owner. Before the `!matched` bail so deeper paths
        // (`Self::Assoc::m`) reach it; a miss falls through like TS.
        if let Some(result) = self.rust_simple_self_call(r)? {
            return Ok(McShape::Done(result));
        }
        if let Some(c) = self.match_rust_self_path(r)? {
            return Ok(McShape::Done(Some(c)));
        }

        // `this.#field.method` keeps its ES private field (#1987).
        // A Go composite literal's written type carries its type arguments
        // (`Box[int]{}.Size` arrives as `Box[int].Size`, `lib.List[int]{}.Len`
        // as `lib.List[int].Len`); an indexed receiver arrives bare, so a
        // bracketed receiver here is always an instantiation.
        if r.language == "go" {
            if let Some(m) = re!(r"^([A-Za-z0-9_.]+\[[^\]]*\])\.([A-Za-z0-9_]+)$").captures(&r.reference_name) {
                return Ok(McShape::Parsed {
                    receiver: m[1].to_string(),
                    method: m[2].to_string(),
                    inferable: true,
                    dotted: true,
                });
            }
        }
        // An element of a field — `this.listeners[type].push()`, emitted as
        // `this.listeners[].push`: the element type the field's declaration
        // writes, or nothing (matchMethodCall's elementOf arm).
        if is_js_family(&r.language) {
            if let Some(m) = re!(r"^this\.(#?[A-Za-z0-9_$]+)\[\]\.([A-Za-z0-9_$]+)$").captures(&r.reference_name) {
                return Ok(McShape::Done(self.match_ts_this_field_call(&m[1], &m[2], r, true)?));
            }
        }
        let dot_re = re!(r"^((?:this\.#)?[A-Za-z0-9_.]+)\.([A-Za-z0-9_]+:?(?:[A-Za-z0-9_]+:)*)$");
        // A JS/TS method name may carry `$`, which `\w` doesn't: an RxJS-style
        // `this.organizationService.organizations$()`, vscode's RPC
        // `this._proxy.$acceptModelChanged()`. The receiver part keeps no `$`,
        // so `this.destroy$.next()` stays out of name guessing.
        let mut dot_match = if is_js_family(&r.language) {
            re!(r"^((?:this\.#)?[A-Za-z0-9_.]+)\.([A-Za-z0-9_$]+)$").captures(&r.reference_name)
        } else {
            None
        }
        .or_else(|| {
            // A Ruby method name may end in `!` or `?`: `writer.flush!`, `writer.ready?`.
            if r.language == "ruby" {
                re!(r"^([A-Za-z0-9_.]+)\.([A-Za-z0-9_]+[!?])$").captures(&r.reference_name)
            } else {
                None
            }
        })
        .or_else(|| dot_re.captures(&r.reference_name));
        if dot_match.is_none() && r.language == "cpp" {
            let op_re = re!(r"^([A-Za-z0-9_.]+)\.(operator[^A-Za-z0-9_\s.]+)$");
            dot_match = op_re.captures(&r.reference_name);
        }
        let colon_match = re!(r"^([A-Za-z0-9_]+)::([A-Za-z0-9_]+)$")
            .captures(&r.reference_name);
        // `match = dotMatch || colonMatch || luaColonMatch || rDollarMatch`;
        // every shape but `::` is a receiver whose type the local declaration
        // can name (`inferableReceiver`).
        let (receiver, method, inferable) = if let Some(m) = dot_match.as_ref() {
            (m[1].to_string(), m[2].to_string(), true)
        } else if let Some(m) = colon_match.as_ref() {
            (m[1].to_string(), m[2].to_string(), false)
        } else if let Some((recv, method)) =
            self.lua_colon_shape(r)?.or(self.r_dollar_shape(r)?)
        {
            (recv, method, true)
        } else {
            return Ok(McShape::Done(None));
        };
        Ok(McShape::Parsed { receiver, method, inferable, dotted: dot_match.is_some() })
    }

    /// A Python call on an element of a collection, like `stats[i].write()`.
    /// The collection's name says nothing of the element's class, so only the
    /// project's one method of the name will do, in a module the file has in
    /// hand: its own, or one it imports. Not a name a list or a dict has, or a
    /// dunder a container answers itself.
    pub(super) fn match_python_element_call(&mut self, r: &ResolveRefIn) -> Res<Option<KCand>> {
        let name = r.reference_name.rsplit('.').next().unwrap_or("");
        if !re!(r"^\w+$").is_match(name) || re!(r"^__\w+__$").is_match(name) || crate::resolve::call_shape::is_std_method("python", name) {
            return Ok(None);
        }
        let methods: Vec<_> = self
            .nodes_by_name(name)?
            .iter()
            .filter(|n| n.kind == "method" && n.language == "python")
            .cloned()
            .collect();
        let [method] = methods.as_slice() else { return Ok(None) };
        if self.unnamed_test_double(method, "", r) {
            return Ok(None);
        }
        let mut in_hand = method.file_path == r.file_path;
        if !in_hand {
            let mappings = self.import_mappings(&r.file_path)?;
            for mapping in mappings.iter() {
                if self.resolve_import_path(&mapping.source, &r.file_path, "python")?.as_deref() == Some(method.file_path.as_str()) {
                    in_hand = true;
                    break;
                }
            }
        }
        Ok(in_hand.then(|| KCand { node: method.clone(), confidence: 0.7, resolved_by: "instance-method" }))
    }

    /// A method a JS constructor function owns (`Ctor.prototype.m = function ()
    /// {…}`, `Ctor.m = …`): its owner is a function declared in its file.
    fn is_constructor_function_method(&mut self, method: &KNode) -> Res<bool> {
        let Some((owner, _)) = method.qualified_name.rsplit_once("::") else { return Ok(false) };
        Ok(method.kind == "method"
            && self.nodes_by_qualified_name(owner)?.iter().any(|n| n.kind == "function" && n.file_path == method.file_path))
    }

    /// Whether a JS file gives an object a function member of that name itself,
    /// `Sha256.prototype.update = function…`, inside the bundle's closure where
    /// the index holds no node for it.
    fn js_file_assigns_member(&mut self, file: &str, name: &str) -> bool {
        if let Some(hit) = self.js_assigned_members.get(file) {
            return hit.contains(name);
        }
        let mut set = HashSet::new();
        if let Some(src) = self.read_file(file) {
            for caps in re!(r"\.prototype\.([\w$]+)\s*=\s*(?:async\s+)?function\b").captures_iter(src.text()) {
                set.insert(caps[1].to_string());
            }
        }
        self.js_assigned_members.insert(file.to_string(), Rc::new(set));
        self.js_assigned_members.get(file).is_some_and(|s| s.contains(name))
    }

    /// matchMethodCall(ref, context, requireReceiverEvidence=true) — the
    /// boundReceiver evidence slice. A member miss whose supertype walk needs
    /// edges the db may not hold yet is a miss.
    pub(super) fn match_method_call(&mut self, r: &ResolveRefIn) -> Res<Option<KCand>> {
        if r.language == "python" && r.reference_kind == "calls" && re!(r"\]\.\w+$").is_match(&r.reference_name) {
            return self.match_python_element_call(r);
        }
        let (object_or_class, method_name, inferable, dotted) = match probe!(r, "mc:shape", self.method_call_shape(r)?) {
            McShape::Parsed { receiver, method, inferable, dotted } => (receiver, method, inferable, dotted),
            McShape::Done(res) => return Ok(res),
        };

        // A call on one of the browser's own objects — `window.open()`,
        // `localStorage.getItem()`, `location.reload()`, `history.back()` —
        // that the file neither binds nor imports is the browser's: no project
        // method is it, whatever the method's name or a class's resemblance to
        // the receiver (#2907). Ahead of the receiver-type reader, whose
        // backward scan has no scope and would take a `history: X` member line
        // for this name.
        if r.reference_kind == "calls" && dotted && is_js_family(&r.language)
            && self.is_browser_host_global(&object_or_class, r)? {
            return Ok(None);
        }
        if r.language == "cpp" && self.cpp_external_receiver(&object_or_class, r)? { return Ok(None); }
        // A Java call on a value a type holds in a static field,
        // `Consts.HELPER.go()`: typed by the field's declaration, or no edge
        // for a library type's field.
        if r.language == "java" && dotted {
            if let Some(result) = self.match_java_static_field_call(&object_or_class, &method_name, r)? {
                return Ok(result);
            }
        }
        if matches!(r.language.as_str(), "java" | "kotlin") {
            if let Some(hit) = self.enum_constant_call(&object_or_class, &method_name, r)? { return Ok(Some(hit)); }
        }
        let binding = self.receiver_binding(&object_or_class, r)?;
        if r.language == "python" {
            if let Some(b) = binding.as_ref().filter(|b| b.kind == "local" && b.line > r.line) {
                if b.scope_start >= self.enclosing_scope_start_line(&r.file_path, &r.language, r.line)? {
                    return Ok(None);
                }
            }
        }
        // Java: what the receiver's declaration says, read below as its
        // declaration writes it, with the package or outer class the member
        // reader drops (`PauseTest.Suite`, `io.kestra...HttpRequest`).
        let mut java_declared: Option<super::java_receiver_type::JavaDeclared> = None;
        let mut local_inferred = false;

        if inferable {
            if r.language == "go" {
                // `Box[int]`/`lib.List[int]` is the written type of the
                // composite literal the call selects on — the type's method
                // answers, or nothing does; no local inference applies.
                if let Some(base) = object_or_class.strip_suffix(']').and_then(|s| s.split('[').next()) {
                    if re!(r"^\*?[A-Za-z_]\w*(\.[A-Za-z_]\w*)?$").is_match(base) {
                        return self.go_method_on_declared_type(base, &r.file_path, &method_name, r);
                    }
                }
                if let Some(verdict) = self.go_asserted_member(&object_or_class, &method_name, r)? {
                    if verdict.is_none() { self.go_mc_terminal = true; }
                    return Ok(verdict);
                }
                // A package-level value's spec types its method calls
                // (`var level = Level(2)` → `level.Label()` on Level).
                if !object_or_class.contains('.') {
                    if let Some(verdict) = self.match_go_package_value_call(&object_or_class, &method_name, r)? {
                        return Ok(verdict);
                    }
                    // The declared type settles the call when it is readable:
                    // a literal (`[]Gomega`) or a type no project package
                    // declares methods on means no project method answers.
                    if let Some(decl) = self.go_local_declaration_at(
                        object_or_class.clone(), r.file_path.clone(), r.line, r.column)?
                    {
                        if let Some(text) = &decl.declared_type {
                            if Self::go_named_type(text).is_none()
                                || matches!(self.go_written_type(text, r)?, Some(super::go_asserted::GoAsserted::Outside))
                            {
                                self.go_mc_terminal = true;
                                return Ok(None);
                            }
                        }
                    }
                }
            }
            // A PHP `instanceof` branch narrows the receiver inside its body.
            if let Some(t) = probe!(r, "mc:guarded", self.infer_guarded_receiver(&object_or_class, r)?) {
                return self.match_bound_type_member(&t, &method_name, r);
            }
            // A lambda parameter hides the same-named field or outer local
            // the binding rows name (lambda parameters have no row). Only a
            // Kotlin `x.let { v -> … }` or a typed Java `(Foo f) ->` still
            // types it.
            if let Some(b) = binding.as_ref().filter(|b| b.kind != "import") {
                if (r.language == "java" || r.language == "kotlin")
                    && self.lambda_param_shadows(&object_or_class, r, b.line)?
                {
                    if r.language == "kotlin" {
                        if let Some(hit) = self.iteration_receiver_in_tree(&object_or_class, r)? {
                            return self.match_bound_type_member(&hit.ty, &method_name, &hit.site);
                        }
                    }
                    // `(Foo f) -> f.bar()` declares its parameter's type.
                    if r.language == "java" {
                        if let Some(ty) = self.java_lambda_param_type(&object_or_class, r)? {
                            return self.match_bound_type_member(&ty, &method_name, r);
                        }
                    }
                    return Ok(None);
                }
            }
            let mut site = r.clone();
            if let Some(b) = &binding {
                if b.kind != "import" {
                    site.line = b.line;
                    if let Some(nid) = &b.node_id {
                        site.from_node_id = nid.clone();
                    }
                }
            }
            // TS passes requireReceiverEvidence (=true) as preserveQualifiedName
            // to both inferrers here — qualified names stay intact.
            let mut go_type_file: Option<String> = None;
            let mut inferred = if matches!(r.language.as_str(), "java" | "kotlin" | "csharp") && self.explicit_this_receiver(&object_or_class, &method_name, r) {
                self.infer_declared_member_receiver_type(&format!("this.{object_or_class}"), r)?
            } else if r.language == "cpp" {
                self.infer_cpp_receiver_type(&object_or_class, r, 0, true)?
            } else if r.language == "python" && object_or_class.contains('.') {
                None
            } else {
                let local = if r.language == "go" && !object_or_class.contains('.') {
                    match self.go_local_receiver_written(&object_or_class, r)? {
                        Some((t, f)) => { go_type_file = Some(f); Some(t) }
                        None => None,
                    }
                } else {
                    None
                };
                probe!(r, "mc:infer-local", match local {
                    Some(_) => Ok(local),
                    None => self.infer_local_receiver_type(&object_or_class, &site, true),
                }?)
            };
            // A JVM `var name = Method()` takes the method's return type
            // (`var userRegistry = make()` is a Registry), which no text
            // pattern in local_receiver_type_patterns reads.
            if inferred.is_none() && matches!(r.language.as_str(), "java" | "csharp" | "kotlin") {
                inferred = self.jvm_var_initializer_type(&object_or_class, r)?;
            }
            if r.language == "objc" && inferred.is_none() {
                inferred = self.objc_member_receiver_type(&object_or_class, r)?;
            }
            // A local an Eloquent model's static factory gives is that model.
            if inferred.is_none() && r.language == "php" && dotted {
                inferred = self.php_model_factory_local_type(&object_or_class, r)?;
            }
            if inferred.is_none() && r.language == "python" && !object_or_class.contains('.') {
                if let Some(hit) = self.python_global_receiver_call(&object_or_class, &method_name, r)? { return Ok(Some(hit)); }
            }
            if inferred.is_none() { if let Some(verdict)=self.python_fixture_member(&object_or_class,&method_name,r)? { return Ok(verdict); } }
if inferred.is_none() && r.language == "dart" {
    inferred = self.infer_dart_field_receiver_type(&object_or_class, r)?;
}
            // A Java field the class around the call declares is read below as
            // its declaration writes it; the member reader still types a field
            // the class inherits.
            if inferred.is_none() && dotted && r.language == "java" {
                java_declared = self.java_receiver_declared_type(&object_or_class, r)?;
            }
            if inferred.is_none() && java_declared.is_none() { inferred = self.infer_declared_member_receiver_type(&object_or_class, r)?; }
            if inferred.is_none() && r.language == "go" {
                if let Some(c) = self.match_go_factory_receiver(&object_or_class, &method_name, r)? {
                    return Ok(Some(c));
                }
            }
            if inferred.is_none() {
                if let Some(hit) = probe!(r, "mc:iteration", self.infer_iteration_receiver(&object_or_class, r)?) {
                    return self.match_bound_type_member(&hit.ty, &method_name, &hit.site);
                }
                if is_esm_family(&r.language) {
                    if let Some(a) =
                        probe!(r, "mc:await", self.infer_esm_awaited_call_type(&object_or_class, r)?)
                    {
                        return match a.name {
                            Some(t) if !TS_PRIMITIVE_TYPES.contains(t.as_str()) => {
                                let mut tsite = r.clone();
                                tsite.file_path = a.file_path;
                                tsite.line = a.line;
                                self.match_bound_type_member(&t, &method_name, &tsite)
                            }
                            _ => Ok(None),
                        };
                    }
                }
                // `recv->fp(...)` / `x.fp(...)` with an unrecoverable
                // receiver type: the member is still provable when exactly
                // one same-language callable `field` carries its name.
                // Ambiguous or absent → fall through to the name arms (and
                // ultimately unresolved), never a guess.
                if r.language == "c" || r.language == "cpp" {
                    if let Some(hit) = self.unique_field_candidate(&method_name, r)? {
                        return Ok(Some(hit));
                    }
                }
            }
            if let Some(t) = inferred.take() {
                if r.language == "java" {
                    local_inferred = true;
                    // A type parameter goes to its bound, which is the type
                    // whose method the call runs (`TState extends State`).
                    if let Some(bound) = self.inferred_member_type_bound(&t, r)? {
                        if let Some(hit) = self.java_typed_receiver(&bound, &method_name, r)? {
                            return Ok(hit);
                        }
                    }
                } else {
                // A C# keyword type (`int year`, `string text`) names no
                // project class: an extension method is the only project
                // method it has.
                if r.language == "csharp" && t.chars().next().is_some_and(|c| c.is_ascii_lowercase()) {
                    return self.csharp_extension_call(&t, &method_name, r);
                }
                let Some(mut t) = self.inferred_member_type_bound(&t, r)? else { return Ok(None) };
                if is_esm_family(&r.language) && t.ends_with(']') {
                    match self.ts_bracketed_type(&t, &method_name, r)? {
                        TsBracketed::Settled(hit) => return Ok(hit),
                        TsBracketed::Type(name) => t = name,
                    }
                }
                if is_esm_family(&r.language) {
                    let name = t.split('<').next().unwrap_or(&t).trim().to_string();
                    let simple = name.rsplit('.').next().unwrap_or(&name).to_string();
                    match self.ts_typed_local_known(&name, &simple, &method_name, r)? {
                        TsTypedLocal::NoProjectMethod => return Ok(None),
                        TsTypedLocal::Hit(hit) => return Ok(Some(hit)),
                        TsTypedLocal::Pass(_) => {}
                    }
                }
                let mut bsite = r.clone();
                if let Some(b) = &binding {
                    bsite.line = b.line;
                }
                // A Go type the written source read names the file that
                // knows its package (`model := query.Query().Session` —
                // Session lives in query/, not the call's).
                if let Some(f) = &go_type_file {
                    bsite.file_path = f.clone();
                }
                let mut member = self.match_bound_type_member(&t, &method_name, &bsite)?;
                // A Scala call never lands on another language's constructor
                // here: a `def f(): T = T.Inner(...)` return annotation reads
                // as `T`'s type and hands `Inner::Inner` over. Falling through
                // lets the Scala type lookup answer it.
                if r.language == "scala"
                    && member
                        .as_ref()
                        .is_some_and(|m| is_other_language_constructor(&m.node, &r.language))
                {
                    member = None;
                }
                // A "type" no declaration makes a type — the `load` a
                // local-declaration scan takes from `Checker.load()` — is not
                // the receiver's declared type; the property and chain reader
                // in the tail still gets its turn.
                if r.language == "kotlin"
                    && self.inferred_member_type_bound(&t, r)?.is_none()
                {
                    member = None;
                }
                if member.is_none() && r.language == "go" {
                    // A Go standard method name the declared type lacks is no
                    // other type's (`err.Error()`, `context.Done()`); any
                    // other name goes on to name matching, as one on a
                    // receiver of unread type does.
                    if super::call_shape::is_std_method("go", &method_name) {
                        self.go_mc_terminal = true;
                        return Ok(None);
                    }
                } else if member.is_none() && r.language == "kotlin" {
                    // An extension function is no member of the receiver's class, and in a
                    // package its qualified name does not say which class it extends.
                    let hit = super::kotlin_receiver::KotlinReceiverHit { ty: t.clone(), site: bsite, heuristic: false };
                    return Ok(self.kotlin_extension_member(&hit, &method_name, r)?
                        .map(|node| KCand { node, confidence: 0.9, resolved_by: "instance-method" }));
                }
                return Ok(member);
                }
            }
        }

        // Java: a field receiver — `mRepo`, `this.mRepo`,
        // `Outer.this.mRepo`, or a chain of fields `mState.menu` — resolves
        // on its declared type, and a library type (`Handler`, `Context`)
        // gets NO edge rather than the name-only guesses below.
        if r.language == "java" && dotted && !local_inferred {
            let declared = match java_declared.take() {
                Some(d) => Some(d),
                None => self.java_receiver_declared_type(&object_or_class, r)?,
            };
            match declared {
                Some(super::java_receiver_type::JavaDeclared::External) => return Ok(None),
                Some(super::java_receiver_type::JavaDeclared::Type(ty)) => {
                    if let Some(hit) = self.resolve_on_java_type(&ty, &method_name, r)? {
                        return Ok(Some(hit));
                    }
                    let last = ty.name.rsplit("::").next().unwrap_or(&ty.name).to_string();
                    if self.is_undeclared_type_name(&last, r)? {
                        return Ok(None);
                    }
                }
                None => {
                    // A lambda's parameter is typed by the method the lambda is
                    // passed to: `tb -> tb.process()` handed to a
                    // `Consumer<Builder>`.
                    if let Some(declared) = self.java_lambda_parameter_type(&object_or_class, r)? {
                        if let Some(written) = Self::java_type_name(&declared) {
                            if let Some(ty) = self.java_type_ref(&written, &r.file_path, r)? {
                                if let Some(hit) = self.resolve_on_java_type(&ty, &method_name, r)? {
                                    return Ok(Some(hit));
                                }
                            }
                        }
                    }
                }
            }
        }

        // Go 2-hop field chain — exclusive branch; its miss is terminal.
        if r.language == "go" && dotted && object_or_class.contains('.') {
            let hit = self.match_go_field_chain_call(&object_or_class, &method_name, r)?;
            if hit.is_none() { self.go_mc_terminal = true; }
            return Ok(hit);
        }
        // rust field/self arms: rust is unmigrated — dead.
        // this.field arms: `this.` receivers are excluded by the claim gate —
        // dead inside boundReceiver.

        // Kotlin: a receiver whose type is known — a local bound to a call
        // (`val lease = HardwareLock.tryBegin()`, typed by the callee's
        // declared return type), a local constructor call, or a property —
        // resolves on that type. A type the project does not declare (`Regex`,
        // a JDK or Android class) has none of the project's methods, so the
        // call gets NO edge instead of the name-only guesses below, which bind
        // it to whatever project class declares a method of the same name.
        if r.language == "kotlin"
            && dotted
            && !object_or_class.contains('.')
            && !local_inferred
        {
            match self.kotlin_receiver_declared_type(&object_or_class, r)? {
                Some(super::kotlin_property_type::KotlinDeclared::External) => return Ok(None),
                Some(super::kotlin_property_type::KotlinDeclared::Type(declared)) => {
                    if let Some(hit) = self.resolve_method_on_type(
                        &declared,
                        &method_name,
                        r,
                        0.9,
                        "instance-method",
                        None,
                    )? {
                        return Ok(Some(hit));
                    }
                    if !self.is_project_type(&declared, r)? {
                        return Ok(None);
                    }
                }
                None => {}
            }
        }

        // Kotlin (Java's fields are read in the branch above): receiver may be
        // a field whose name doesn't match the type by Kotlin's convention.
        if r.language == "kotlin" && dotted {
            if let Some(hit) = self.jvm_field_receiver(&object_or_class, &method_name, r)? {
                return Ok(Some(hit));
            }
        }

        // mc-literal — OBJECT_LITERAL_LANGUAGES is the ESM set.
        if dotted && !object_or_class.contains('.') && is_object_literal_language(&r.language) {
            match self.resolve_object_path_member(&object_or_class,&method_name,r,None)? {
                js_objects_upstream::ObjectPathMatch::Found(hit) => return Ok(Some(hit)),
                js_objects_upstream::ObjectPathMatch::Refused => return Ok(None),
                js_objects_upstream::ObjectPathMatch::NoHolder => {}
            }
        }

        if r.language == "java" && dotted {
            // A name two on-demand imports both supply is ambiguous, which
            // javac rejects, so no class's method is meant.
            match self.java_receiver_class(&object_or_class, r)? {
                Some(None) => return Ok(None),
                Some(Some(class)) => {
                    if let Some(hit) = self.java_class_member_call(class, &method_name, r)? {
                        return Ok(Some(hit));
                    }
                }
                None => {}
            }
        }

        // Strategy 1 — under requireReceiverEvidence the first candidate
        // passing the binding filter returns matchBoundTypeMember(receiver).
        let owners = self.cpp_translation_unit_owners(self.nodes_by_name(&object_or_class)?.iter().cloned().collect(), r)?;
        let class_candidates = prefer_call_site_file(owners, &r.file_path);
        for c in &class_candidates {
            if let Some(b) = &binding {
                if b.node_id.as_deref() != Some(c.id.as_str()) {
                    continue;
                }
            }
            return self.match_bound_type_member(&object_or_class, &method_name, r);
        }
        // `chunk, _ := s.Recv()` where `s` is a parameter of a generic type
        // from a package the project does not index: the method's result is
        // that type argument, which the written type names (`[Resp]`). The
        // free strategies then answer the call from the method's name, as
        // upstream leaves it (#2543). A value an outside package hands out
        // (`http.NewRequest`, `ctx.Err()`) stays refused.
        if r.language == "go" && !object_or_class.contains('.')
            && self
                .go_local_declaration_at(object_or_class.clone(), r.file_path.clone(), r.line, r.column)?
                .is_some_and(|d| d.declared_type.is_none())
            && self.go_generic_parameter_initializer(&object_or_class, r)?
        {
            self.go_mc_untyped_local = true;
        }
        Ok(None)
    }

    /// Whether `name`'s short-var initializer calls a method on a parameter
    /// whose written type is a generic of an outside package
    /// (`chunk, _ := s.Recv()` on `s grpc.ServerStreamingClient[Resp]`).
    fn go_generic_parameter_initializer(&mut self, name: &str, r: &ResolveRefIn) -> Res<bool> {
        let Some(binding) = self.receiver_binding(name, r)? else { return Ok(false) };
        let Some(lines) = self.read_file(&r.file_path) else { return Ok(false) };
        let Some(line) = lines.get((binding.line - 1).max(0) as usize) else { return Ok(false) };
        let pattern = Self::cached_regex(&format!(
            r"\b{}\s*:?[^=]*=\s*([A-Za-z_]\w*)\.([A-Za-z_]\w*)\s*\(",
            regex::escape(name)
        ))?;
        let Some(caps) = pattern.captures(line) else { return Ok(false) };
        // Only the streaming read the rule exists for — `Recv`/`RecvMsg` hand
        // back the type argument; `Header` and its like do not.
        if !matches!(&caps[2], "Recv" | "RecvMsg") {
            return Ok(false);
        }
        let root = caps[1].to_string();
        // The receiver must still be the parameter at the initializer.
        if !self.receiver_binding(&root, r)?.is_some_and(|b| b.kind == "param") {
            return Ok(false);
        }
        let Some(caller) = self.node_by_id(&r.from_node_id)? else { return Ok(false) };
        let signature = caller.signature.clone().unwrap_or_default();
        let parameter = Self::cached_regex(&format!(r"\b{}\s+([A-Za-z_][\w.\[\]]*)", regex::escape(&root)))?;
        Ok(parameter.captures(&signature).is_some_and(|m| m[1].contains('[') && m[1].contains('.')))
    }

    /// The type a JVM `var name = Method()` local holds: the return type the
    /// one project method named `Method` declares. None for any other shape.
    fn jvm_var_initializer_type(&mut self, name: &str, r: &ResolveRefIn) -> Res<Option<String>> {
        let Some(binding) = self.receiver_binding(name, r)? else { return Ok(None) };
        let Some(lines) = self.read_file(&r.file_path) else { return Ok(None) };
        let Some(line) = lines.get((binding.line - 1).max(0) as usize) else { return Ok(None) };
        let pattern = Self::cached_regex(&format!(
            r"\bvar\s+{}\s*=\s*([A-Za-z_]\w*)\s*\(",
            regex::escape(name)
        ))?;
        let Some(caps) = pattern.captures(line) else { return Ok(None) };
        let callee = caps[1].to_string();
        let hits: Vec<_> = self
            .nodes_by_name(&callee)?
            .iter()
            .filter(|n| matches!(n.kind.as_str(), "method" | "function") && n.return_type.is_some())
            .cloned()
            .collect();
        let same_file: Vec<_> = hits.iter().filter(|n| n.file_path == r.file_path).cloned().collect();
        let pick = if same_file.len() == 1 { same_file.into_iter().next() } else if hits.len() == 1 { hits.into_iter().next() } else { None };
        Ok(pick.and_then(|n| n.return_type.clone()))
    }

    /// isReactLifecycleMethod (#2589): a lifecycle method (`render`,
    /// `componentDidMount`, …) of a class whose head extends React's
    /// `Component`/`PureComponent` — such calls are React's, never a
    /// receiver's untyped guess.
    fn is_react_lifecycle_method(&mut self, n: &KNode) -> Res<bool> {
        if n.kind != "method" || !REACT_LIFECYCLE_METHODS.contains(&n.name.as_str()) {
            return Ok(false);
        }
        let Some(owner_name) = n
            .qualified_name
            .rsplit_once("::")
            .map(|(owner, _)| owner.rsplit("::").next().unwrap_or(owner).to_string())
        else {
            return Ok(false);
        };
        let Some(owner) = self
            .nodes_named_in_file(&n.file_path, &owner_name)?
            .iter()
            .find(|c| c.kind == "class" && c.name == owner_name && c.start_line <= n.start_line && c.end_line >= n.end_line)
            .cloned()
        else {
            return Ok(false);
        };
        let head = self.declaration_head(&owner, 4);
        let head = head.split('{').next().unwrap_or("");
        Ok(re!(r"(?-u:\b)extends\s+(?:React\s*\.\s*)?(?:Pure)?Component(?-u:\b)").is_match(head))
    }

    /// Whether the bound-receiver miss is a local the index cannot type —
    /// upstream's strategy-3 name match runs for it (`ctx`, bound from an
    /// assertion to a type a function declares); every other miss —
    /// terminal arms included — is refused. Clears both markers either way.
    fn take_go_mc_untyped(&mut self) -> bool {
        self.go_mc_terminal = false;
        std::mem::take(&mut self.go_mc_untyped_local)
    }

    /// matchMethodCall(ref, context, requireReceiverEvidence=false) — the
    /// member-tail arm of matchReference, reached by refs the boundReceiver
    /// claim never took (`this.`/`self.` roots, non-call kinds, deep
    /// receivers). Same pattern prelude and unconditional sub-arms as the
    /// bound path; the evidence-gated arms (mc-guarded, gofactory, iteration,
    /// the btm terminal) never run here — inferred types terminal-match via
    /// rmot, and the name-similarity strategies close the arm.
    pub(super) fn match_method_call_free(&mut self, r: &ResolveRefIn) -> Res<Option<KCand>> {
        // A route owns the handler's calls but has no receiver type of its
        // own. Keep proven members; a name-similarity fallback can invent a
        // call to another type's private implementation.
        if r.language == "swift" && r.reference_kind == "calls"
            && self.node_by_id(&r.from_node_id)?.is_some_and(|n| n.kind == "route") {
            return self.match_method_call(r);
        }
        // A Kotlin call on a library type the file imports resolves to the
        // project's own extension of that type when the file can see one
        // (`fun Modifier.pad()`); the type's own members stay outside.
        if r.language == "kotlin"
            && r.reference_kind == "calls"
            && self.java_outside_import(r)?
        {
            if let Some(c) = probe!(r, "mc:kt-ext-import", self.kotlin_extension_on_imported_type(r)?) {
                return Ok(Some(c));
            }
        }
        // A C# call on a literal (`"hi".Shout()`): an extension method of its
        // type, or nothing.
        if r.language == "csharp" && r.reference_kind == "calls" {
            if let Some((literal, method)) = super::csharp_extensions::csharp_literal_call(&r.reference_name) {
                return self.csharp_extension_call(literal, method, r);
            }
        }
        // PHP `$this->prop.method` takes the declared-type path in both
        // modes (inside method_call_shape).
        let (object_or_class, method_name, inferable, dotted) = match self.method_call_shape(r)? {
            McShape::Parsed { receiver, method, inferable, dotted } => (receiver, method, inferable, dotted),
            McShape::Done(res) => return Ok(res),
        };
        // A Java call on a value a type holds in a static field,
        // `Consts.HELPER.go()`: typed by the field's declaration, or no edge
        // for a library type's field.
        if r.language == "java" && dotted {
            if let Some(result) = self.match_java_static_field_call(&object_or_class, &method_name, r)? {
                return Ok(result);
            }
        }
        if matches!(r.language.as_str(), "java" | "kotlin") {
            if let Some(hit) = self.enum_constant_call(&object_or_class, &method_name, r)? { return Ok(Some(hit)); }
        }
        let mut java_declared: Option<super::java_receiver_type::JavaDeclared> = None;
        let mut local_inferred = false;
        // A PHP declaration read for the receiver: its name names no class.
        let mut php_declared_receiver = false;
        if inferable {
            if r.language == "go" {
                if let Some(verdict) = self.go_asserted_member(&object_or_class, &method_name, r)? { return Ok(verdict); }
            }
            // No binding anchor under requireReceiverEvidence=false — the
            // inferrers run at the ref's own site with qualified names
            // normalized (preserveQualifiedName=false).
            let cpp_alias = if r.language == "cpp" { self.cpp_receiver_alias(&object_or_class, r)? } else { None };
            let mut go_type_file: Option<String> = None;
            let inferred = if let Some(alias) = &cpp_alias {
                match &alias.raw {
                    Some(raw) => match self.cpp_type_owner(raw, &alias.site, 0, false)? {
                        Some(owner) => Some(owner.qualified_name.clone()),
                        None => Some(raw.clone()),
                    },
                    None => None,
                }
            } else if r.language == "cpp" {
                self.infer_cpp_receiver_type(&object_or_class, r, 0, false)?
            } else if r.language == "python" && object_or_class.contains('.') {
                None
            } else if r.language == "go" && !object_or_class.contains('.') {
                match self.go_local_receiver_written(&object_or_class, r)? {
                    Some((t, f)) => { go_type_file = Some(f); Some(t) }
                    None => self.infer_local_receiver_type(&object_or_class, r, true)?,
                }
            } else {
                self.infer_local_receiver_type(&object_or_class, r, r.language == "go")?
            };
            // guarded/gofactory/iteration are evidence-gated in TS and
            // never run here; mc-await still does.
            let mut inferred = if matches!(r.language.as_str(), "java" | "kotlin" | "csharp") && self.explicit_this_receiver(&object_or_class, &method_name, r) {
                self.infer_declared_member_receiver_type(&format!("this.{object_or_class}"), r)?
            } else { inferred };
            if r.language == "objc" && inferred.is_none() {
                inferred = self.objc_member_receiver_type(&object_or_class, r)?;
            }
            if inferred.is_none() && r.language == "python" && !object_or_class.contains('.') {
                if let Some(hit) = self.python_global_receiver_call(&object_or_class, &method_name, r)? { return Ok(Some(hit)); }
            }
            if inferred.is_none() { if let Some(verdict)=self.python_fixture_member(&object_or_class,&method_name,r)? { return Ok(verdict); } }
if inferred.is_none() && r.language == "dart" {
    inferred = self.infer_dart_field_receiver_type(&object_or_class, r)?;
}
            // A Java field the class around the call declares is read as its
            // declaration writes it, with the package or outer class the
            // member reader drops; the member reader still types an inherited
            // field.
            if inferred.is_none() && dotted && r.language == "java" {
                java_declared = self.java_receiver_declared_type(&object_or_class, r)?;
            }
            if inferred.is_none() && cpp_alias.is_none() && java_declared.is_none() { inferred = self.infer_declared_member_receiver_type(&object_or_class, r)?; }
            let mut awaited_file: Option<String> = None;
            if inferred.is_none() && is_esm_family(&r.language) {
                if let Some(a) = self.infer_esm_awaited_call_type(&object_or_class, r)? {
                    match a.name {
                        Some(t) if !TS_PRIMITIVE_TYPES.contains(t.as_str()) => {
                            inferred = Some(t);
                            awaited_file = Some(a.file_path);
                        }
                        _ => return Ok(None),
                    }
                }
            }
            // Same unique-field fallback as the bound arm — `recv->fp(...)`
            // proves its field member when exactly one exists.
            if inferred.is_none() && cpp_alias.is_none() && (r.language == "c" || r.language == "cpp") {
                if let Some(hit) = self.unique_field_candidate(&method_name, r)? {
                    return Ok(Some(hit));
                }
            }
            // A bare Ruby name that is a method of the class around the call,
            // taking no arguments and handing back what one class makes
            // (`@jar ||= Jar.build(…)`), types the call on it.
            if inferred.is_none() && r.language == "ruby" && !object_or_class.contains('.') {
                inferred = self.ruby_bare_method_return_type(&object_or_class, r)?;
            }
            // Ruby: the receiver's class as written (`x = Other::Sub.new`),
            // found by constant lookup from the site, settles the call on it
            // or its ancestry; a known class with no such method is no
            // namesake's.
            if inferred.is_some() && r.language == "ruby" {
                if let Some(raw) = self.infer_local_receiver_type(&object_or_class, r, true)? {
                    let scope = self.ruby_scope_at(r)?;
                    let looked = self.ruby_constant_qn(&raw, &scope)?;
                    let known = self.nodes_by_qualified_name(&looked)?.iter().any(|n| {
                        n.language == "ruby" && matches!(n.kind.as_str(), "class" | "module")
                    });
                    if known || self.nodes_by_name(raw.rsplit("::").next().unwrap_or(&raw))?.iter().any(|n| {
                        n.language == "ruby" && matches!(n.kind.as_str(), "class" | "module")
                    }) {
                        return Ok(self
                            .ruby_instance_method_of(&raw, &method_name, r)?
                            .map(|node| KCand { node, confidence: 0.9, resolved_by: "instance-method" }));
                    }
                }
            }
            if let Some(t) = inferred {
                if r.language == "java" {
                    local_inferred = true;
                    // A type parameter goes to its bound, which is the type
                    // whose method the call runs (`TState extends State`).
                    if let Some(bound) = self.inferred_member_type_bound(&t, r)? {
                        if let Some(hit) = self.java_typed_receiver(&bound, &method_name, r)? {
                            return Ok(hit);
                        }
                    }
                } else if r.language == "kotlin" && self.inferred_member_type_bound(&t, r)?.is_none() {
                    // A "type" no declaration makes a type — the `load` a
                    // local-declaration scan takes from `Checker.load()` — is
                    // not the receiver's declared type; the property and
                    // chain reader further down still gets its turn.
                } else {
                // A C# keyword type names no project class: an extension
                // method is the only project method it has.
                if r.language == "csharp" && t.chars().next().is_some_and(|c| c.is_ascii_lowercase()) {
                    return self.csharp_extension_call(&t, &method_name, r);
                }
                // A PHP type is the class its name means in the file, and its
                // supertypes are read from source: the first pass has no
                // `extends` edges yet, so `EntityInterface $entity` found no
                // `access()` and went on to guess.
                if r.language == "php" {
                    let qn = self.php_type_qn(&t, &r.file_path);
                    let on_type = self.php_type_method(&qn, &method_name)?;
                    if let Some(method) = on_type.as_ref().and_then(|m| m.as_ref()) {
                        return Ok(Some(KCand { node: method.clone(), confidence: 0.9, resolved_by: "instance-method" }));
                    }
                    if on_type.is_some() {
                        php_declared_receiver = true;
                        let leaves = self.php_ancestry(vec![qn.clone()])?.1;
                        let has_call = self.php_type_method(&qn, "__call")?.flatten().is_some();
                        if !leaves && !has_call { return Ok(None); }
                    } else if t.chars().next().is_some_and(|c| c.is_ascii_uppercase()) {
                        // A PHP type written by name is the class the file's
                        // namespace or `use` gives it; a bare name of another
                        // namespace's class is no project guess (Phase 2b).
                        return Ok(None);
                    }
                }
                let Some(mut t) = self.inferred_member_type_bound(&t, r)? else { return Ok(None) };
                if is_esm_family(&r.language) && awaited_file.is_none() && t.ends_with(']') {
                    match self.ts_bracketed_type(&t, &method_name, r)? {
                        TsBracketed::Settled(hit) => return Ok(hit),
                        TsBracketed::Type(name) => t = name,
                    }
                }
                if matches!(r.language.as_str(), "java" | "kotlin" | "csharp") && t.contains('.') {
                    let own = self.match_bound_type_member(&t, &method_name, r)?;
                    return if own.is_some() { Ok(own) } else { self.csharp_extension_call(&t, &method_name, r) };
                }
                // Java/Kotlin: the file's import pins WHICH same-named class.
                let mut fqn = if r.language == "java" || r.language == "kotlin" {
                    self.imported_fqn_of(&t, r)?
                } else {
                    None
                };
                // TS/JS: the file declaring the class the file imports under
                // that name. A type imported from a package outside the
                // project has no project method, whatever project class
                // shares its name, unless a project file declares the package.
                // The class the file names decides through its own supertypes;
                // only a method found counts here, since a local's type is
                // read by an unscoped scan that can find another function's
                // `agent: IAgent`.
                if is_esm_family(&r.language) && awaited_file.is_none() {
                    let raw = self.infer_local_receiver_type(&object_or_class, r, true)?.unwrap_or_else(|| t.clone());
                    match self.ts_typed_local_known(&raw, &t, &method_name, r)? {
                        TsTypedLocal::NoProjectMethod => return Ok(None),
                        TsTypedLocal::Hit(hit) => return Ok(Some(hit)),
                        TsTypedLocal::Pass(file) => fqn = file,
                    }
                }
                // An awaited type resolves from the file that declares it,
                // and a hit on that type itself must live there. A Go type
                // the written source read names that file the same way.
                let mut site = r.clone();
                if let Some(f) = awaited_file.as_ref().or(go_type_file.as_ref()) {
                    site.file_path = f.clone();
                }
                match self.resolve_method_on_type(
                    &t,
                    &method_name,
                    &site,
                    0.9,
                    "instance-method",
                    fqn.as_deref(),
                )? {
                    Some(c) => {
                        if let Some(f) = &awaited_file {
                            if c.node.qualified_name.starts_with(&format!("{t}::")) && &c.node.file_path != f {
                                return Ok(None);
                            }
                        }
                        // A Scala call never lands on another language's
                        // constructor here: a `def f(): T = T.Inner(...)`
                        // return annotation reads as `T`'s type and hands
                        // `Inner::Inner` over. Fall through to the Scala type
                        // lookup below.
                        if !(r.language == "scala"
                            && is_other_language_constructor(&c.node, &r.language))
                        {
                            return Ok(Some(c));
                        }
                    }
                    None if r.language == "objc" => return Ok(None),
                    None if awaited_file.is_some() => return Ok(None),
                    // A Kotlin receiver typed by a project class that lacks
                    // the method gets no name-only guess (#2805). A "type"
                    // no project class is named is not the receiver's
                    // declared type at all (`Checker.load()` reads as
                    // `load`), so the property and chain reader further down
                    // still gets its turn.
                    None if r.language == "kotlin" => {
                        if self.resolve_bound_type(&t, r, 0)?.is_some() {
                            return Ok(None);
                        }
                    }
                    None if matches!(r.language.as_str(), "java" | "csharp") => {
                        return self.csharp_extension_call(&t, &method_name, r);
                    }
                    // A C# or Ruby receiver whose type is a project class
                    // that carries no such method (nor do its supertypes)
                    // is not a call on whichever class does: the name
                    // strategies below would guess one. A C# extension
                    // method is the one exception.
                    None if matches!(r.language.as_str(), "csharp" | "ruby")
                        && self.resolve_bound_type(&t, r, 0)?.is_some() =>
                    {
                        return self.csharp_extension_call(&t, &method_name, r);
                    }
                    None => {
                        // A known builtin/primitive receiver is external when
                        // it has no project method — TS returns null here
                        // rather than letting Strategy 3 guess an unrelated
                        // `get`/`split`/`has`.
                        if is_esm_family(&r.language)
                            && (JS_BUILT_INS.contains(t.as_str())
                                || TS_PRIMITIVE_TYPES.contains(t.as_str()))
                        {
                            return Ok(None);
                        }
                        // A Pascal receiver's declared type the project
                        // doesn't declare is an outside type: no same-named
                        // project method is a guess worth making (#3065's
                        // `List.Clear` on a `TStringList`). Other languages
                        // keep their own outside-type rules above.
                        if r.language == "pascal" {
                            let last = t.rsplit('.').next().unwrap_or(&t).to_string();
                            if self.undeclared_method_owner(&last, r)? {
                                return Ok(None);
                            }
                        }
                    }
                }
                }
            }
            if let Some(alias) = &cpp_alias {
                let dot = self.cpp_receiver_operator_is(&object_or_class, ".", r);
                let template = match &alias.raw { Some(raw) => self.cpp_alias_names_template(raw, &alias.site, r)?, None => false };
                if !template && (alias.pointer || dot) { return Ok(None); }
            }
        }

        // Go 2-hop field chain — EXCLUSIVE for chained Go receivers.
        if r.language == "go" && dotted && object_or_class.contains('.') {
            return self.match_go_field_chain_call(&object_or_class, &method_name, r);
        }
        // Rust `self.<field>.<method>` — EXCLUSIVE: validated field-type
        // inference or nothing (a null is the ref's verdict, not a fall-
        // through — the bare-name strategies fabricate this shape).
        if r.language == "rust" && dotted && object_or_class.starts_with("self.") {
            return self.match_rust_self_field_call(
                &object_or_class["self.".len()..],
                &method_name,
                r,
            );
        }
        // Rust `self.<method>` — EXCLUSIVE for the same reason: the owner
        // is the enclosing impl type on the caller's qualified name.
        if r.language == "rust" && dotted && object_or_class == "self" {
            return self.match_rust_self_call(&method_name, r);
        }

        // TS/JS `this.field.method` — EXCLUSIVE; the field's declared type
        // off the enclosing class, validated by rmot, or nothing. An element
        // of a field — `this.listeners[type].push()`, emitted as
        // `this.listeners[].push` — resolves on the element's type.
        if matches!(r.language.as_str(), "typescript" | "javascript" | "tsx" | "jsx")
            && dotted
            && object_or_class.starts_with("this.")
        {
            let field = &object_or_class["this.".len()..];
            let (field, element) = field.strip_suffix("[]").map_or((field, false), |f| (f, true));
            return self.match_ts_this_field_call(field, &method_name, r, element);
        }

        // Java: a field receiver — `mRepo`, `this.mRepo`,
        // `Outer.this.mRepo`, or a chain of fields — resolves on its declared
        // type, and a library type gets NO edge rather than the name-only
        // guesses below.
        if r.language == "java" && dotted && !local_inferred {
            let declared = match java_declared.take() {
                Some(d) => Some(d),
                None => self.java_receiver_declared_type(&object_or_class, r)?,
            };
            match declared {
                Some(super::java_receiver_type::JavaDeclared::External) => return Ok(None),
                Some(super::java_receiver_type::JavaDeclared::Type(ty)) => {
                    if let Some(hit) = self.resolve_on_java_type(&ty, &method_name, r)? {
                        return Ok(Some(hit));
                    }
                    let last = ty.name.rsplit("::").next().unwrap_or(&ty.name).to_string();
                    if self.is_undeclared_type_name(&last, r)? {
                        return Ok(None);
                    }
                }
                None => {
                    // A lambda's parameter is typed by the method the lambda is
                    // passed to: `tb -> tb.process()` handed to a
                    // `Consumer<Builder>`.
                    if let Some(declared) = self.java_lambda_parameter_type(&object_or_class, r)? {
                        if let Some(written) = Self::java_type_name(&declared) {
                            if let Some(ty) = self.java_type_ref(&written, &r.file_path, r)? {
                                if let Some(hit) = self.resolve_on_java_type(&ty, &method_name, r)? {
                                    return Ok(Some(hit));
                                }
                            }
                        }
                    }
                }
            }
        }

        // Kotlin: a receiver whose type is known — a local bound to a call
        // (`val lease = HardwareLock.tryBegin()`, typed by the callee's
        // declared return type), a local constructor call, or a property —
        // resolves on that type. A type the project does not declare (`Regex`,
        // a JDK or Android class) has none of the project's methods, so the
        // call gets NO edge instead of the name-only guesses below, which bind
        // it to whatever project class declares a method of the same name.
        if r.language == "kotlin"
            && dotted
            && !object_or_class.contains('.')
            && !local_inferred
        {
            match self.kotlin_receiver_declared_type(&object_or_class, r)? {
                Some(super::kotlin_property_type::KotlinDeclared::External) => return Ok(None),
                Some(super::kotlin_property_type::KotlinDeclared::Type(declared)) => {
                    if let Some(hit) = self.resolve_method_on_type(
                        &declared,
                        &method_name,
                        r,
                        0.9,
                        "instance-method",
                        None,
                    )? {
                        return Ok(Some(hit));
                    }
                    if !self.is_project_type(&declared, r)? {
                        return Ok(None);
                    }
                }
                None => {}
            }
        }

        // Kotlin (Java's fields are read in the branch above): receiver may be
        // a field whose name doesn't match the type by Kotlin's convention.
        // Non-exclusive (a miss still reaches the name strategies, as in TS).
        if r.language == "kotlin" && dotted {
            if let Some(hit) = self.jvm_field_receiver(&object_or_class, &method_name, r)? {
                return Ok(Some(hit));
            }
        }

        // Object-literal namespace receiver — same-file const/variable
        // holders; under requireReceiverEvidence=false there is no binding
        // filter — every holder gets its object-literal member scan.
        if dotted && !object_or_class.contains('.') && is_object_literal_language(&r.language) {
            match self.resolve_object_path_member(&object_or_class,&method_name,r,None)? {
                js_objects_upstream::ObjectPathMatch::Found(hit) => return Ok(Some(hit)),
                js_objects_upstream::ObjectPathMatch::Refused => return Ok(None),
                js_objects_upstream::ObjectPathMatch::NoHolder => {}
            }
        }


        // A built-in method called on a value the file binds — a parameter or
        // local, which shadows any class of that name — is the built-in's
        // (#1987): `list.map()`, `cache.get()`. Constructed, imported, typed
        // and object-literal receivers resolved above; a class receiver is
        // validated by the strategy below before the name-only scan.
        if r.reference_kind == "calls" && is_js_family(&r.language)
            && JS_BUILTIN_METHODS.contains(method_name.as_str()) {
            let root = object_or_class.split('.').next().unwrap_or(&object_or_class);
            let value_bound = match self.receiver_binding(root, r)? {
                Some(b) if matches!(b.kind.as_str(), "param" | "local") => {
                    self.binding_shadows_call(&b, root, r)?
                }
                _ => false,
            };
            if value_bound { return Ok(None); }
        }

        // A VB.NET receiver the file declares as a variable (`Dim logger As
        // New FileLogger()`) is a value; that its spelling matches a type
        // (`Logger`, names being case-insensitive) says nothing of its type.
        let vb_value_receiver =
            r.language == "vbnet" && self.vb_declares_variable(&r.file_path, &object_or_class.to_ascii_lowercase())?;

        // A Ruby constant is the class Ruby's lookup finds where the call is
        // written, as the calling file's run declares it, never a namesake.
        let ruby_constant = if r.language == "ruby" && re!(r"^[A-Z]\w*$").is_match(&object_or_class) {
            self.ruby_constant_call(&object_or_class, &method_name, r)?
        } else {
            None
        };
        if let Some(Some(node)) = ruby_constant {
            return Ok(Some(KCand { node, confidence: 0.85, resolved_by: "qualified-name" }));
        }

        // Strategy 1 — direct class-name match, call site's file first.
        if !vb_value_receiver && ruby_constant.is_none() {
            if let Some(hit) = self.class_method_scan(&object_or_class, &method_name, r, 0.85, "qualified-name")? {
                return Ok(Some(hit));
            }
        }

        // A built-in method name is not evidence of a project member (#1987).
        // The direct class-name strategy above validates a class, whatever its
        // spelling; the name-similarity strategies below — a capitalized
        // receiver, a `$`-suffixed receiver, a unique method name — are
        // guesses, so a built-in name stops here, except on `this`/`super`,
        // whose member belongs to the enclosing class.
        if r.reference_kind == "calls" && is_js_family(&r.language)
            && JS_BUILTIN_METHODS.contains(method_name.as_str()) {
            let root = object_or_class.split('.').next().unwrap_or(&object_or_class);
            if root != "this" && root != "super" {
                return Ok(None);
            }
        }

        if r.language == "csharp" {
            if let Some(alias) = self.csharp_alias_at(&object_or_class, r) {
                let name = alias.rsplit('.').next().unwrap_or(&alias);
                let owners: Vec<_> = self.nodes_by_name(name)?.iter().filter(|n| n.language == "csharp"
                    && is_class_like(&n.kind) && n.qualified_name.replace("::", ".") == alias).cloned().collect();
                return match owners.as_slice() {
                    [only] => self.resolve_method_on_qualified_type(&only.qualified_name, &method_name, r, 0.9, "instance-method"),
                    _ => Ok(None),
                };
            }
        }

        // An unbound type name from outside the project cannot name a project method.
        let type_name = re!(r"^[A-Z][A-Za-z0-9_]*$").is_match(&object_or_class)
            && !matches!(r.language.as_str(), "go" | "c" | "cpp" | "cuda" | "metal")
            && (r.language != "rust" || (object_or_class != "Self" && object_or_class.chars().any(|c| c.is_ascii_lowercase())))
            && (r.language != "pascal" || re!(r"^(?:[TEI][A-Z]\w*|Exception)$").is_match(&object_or_class));
        if type_name && !self.nodes_by_name(&object_or_class)?.iter().any(|n| {
            same_language_family(&n.language, &r.language)
                && (!matches!(r.language.as_str(), "csharp" | "java" | "rust")
                    || is_class_like(&n.kind) || matches!(n.kind.as_str(), "enum" | "namespace" | "module" | "trait" | "type_alias"))
        }) { return Ok(None); }
        if r.language == "rust" && r.reference_name.contains("::") && re!(r"^[a-z_]\w*(?:::[a-z_]\w*)*$").is_match(&object_or_class) { return Ok(None); }
        if r.language == "csharp" && matches!(object_or_class.as_str(), "string" | "object" | "int" | "long" | "short" | "byte" | "bool" | "char" | "double" | "float" | "decimal" | "uint" | "ulong" | "ushort" | "sbyte") { return Ok(None); }

        // Strategy 2 — capitalized receiver (`permissionEngine` →
        // `PermissionEngine`) against the same class scan.
        let capitalized = capitalize_first(&object_or_class);
        if capitalized != object_or_class && !vb_value_receiver && !php_declared_receiver {
            if let Some(hit) = self.class_method_scan(&capitalized, &method_name, r, 0.8, "instance-method")? {
                if r.language != "csharp" || hit.node.id != r.from_node_id
                    || self.same_owner_receiver_proven(&hit.node, r) {
                    return Ok(Some(hit));
                }
            }
        }

        // Scala `Outer.Inner(args)`: a case-class / companion `apply` on the
        // nested Scala type `Outer::Inner` (Scala qualified names carry no
        // package), before the receiver-word guesses hand it a same-named
        // constructor or method of another class.
        if r.language == "scala"
            && dotted
            && method_name
                .chars()
                .next()
                .is_some_and(|c| c.is_ascii_uppercase())
        {
            if let Some(chosen) = self.scala_nested_apply(&object_or_class, &method_name, r)? {
                return Ok(Some(KCand {
                    node: chosen,
                    confidence: 0.85,
                    resolved_by: "qualified-name",
                }));
            }
        }

        // Strategy 3 — methods by name across the codebase, scored by
        // receiver-word overlap with the containing class name.
        if !method_name.is_empty() {
            let method_candidates = self.nodes_by_name(&method_name)?;
            // Ubiquitous-method ceiling: bail before the O(K) work.
            if method_candidates.len() as i64 > self.ambiguous_ceiling {
                return Ok(None);
            }
            // A Python receiver chain can only mean a member of what it
            // names last (`self.client.login()` is not a test case's `login`).
            let python_owner = (r.language == "python")
                .then(|| object_or_class.rsplit('.').next().unwrap_or(""))
                .filter(|last| !matches!(*last, "self" | "cls"));
            let methods: Vec<Arc<KNode>> = method_candidates
                .iter()
                .filter(|n| n.kind == "method" && n.name == method_name)
                .filter(|n| python_owner.is_none_or(|last| name_scope::python_owner_fits(n, last)))
                .cloned()
                .collect();
            // Where the caller's language has a method of the name, only its own
            // count. `.tsx` is the language `.ts` is, and `.jsx` the one `.js` is
            // (#3443): told apart, a `.tsx` component's `scene.mutateElement()`
            // takes the one `.tsx` class with the method past a `.ts` `Scene`.
            let mut target = methods;
            if target.iter().any(|m| m.language == r.language) { target.retain(|m| same_script_language(&m.language, &r.language)); }
            // A receiver the file imports (`import CameraManager from
            // './ExpoCameraManager'`) is another module's value, never a
            // method declared in the calling file. Ruling the caller's file
            // out may reject a guess; it never makes the one method left a
            // likelier one, so a narrowed set takes no unique-name shortcut.
            let mut narrowed = false;
            if is_js_family(&r.language) && self.is_import_bound_receiver(&object_or_class, r)? {
                let before = target.len();
                target.retain(|m| m.file_path != r.file_path);
                narrowed = target.len() != before;
            }
            let before = target.len();
            target.retain(|m| {
                let owner = m.qualified_name.rsplit_once("::").map(|(o,_)| o.rsplit([':', '.']).next().unwrap_or("")).unwrap_or("");
                !(matches!(m.name.as_str(), "get"|"post"|"put"|"patch"|"delete"|"head"|"options"|"index"|"show"|"store"|"update"|"destroy"|"create"|"edit"|"list"|"retrieve"|"partial_update") && re!(r"(?:View|ViewSet|APIView|Controller|Endpoint|ViewMixin)$").is_match(owner))
            });
            narrowed |= target.len() != before;
            // A PHP variable named after a class imported from outside the
            // project holds that one, so not a project class of the same name,
            // nor what that class inherits.
            if r.language == "php" && self.php_imported_class(&capitalized, &r.file_path)?.is_some_and(|c| c.is_empty()) {
                let namesakes = self.php_types_of_name(&capitalized)?;
                let reached = self.php_ancestry(namesakes)?.0;
                let before = target.len();
                target.retain(|m| m.qualified_name.rsplit_once("::").is_none_or(|(owner, _)| !reached.contains(owner)));
                narrowed |= target.len() != before;
            }
            if !is_test_path(&r.file_path) { target.retain(|n| !super::resolver_upstream::test_suite_path(&n.file_path)); }
            // The methods another Ruby suite's out leaves are scored, never taken
            // as the one method of the name.
            let before = target.len();
            target.retain(|m| !super::ruby_suites::ruby_hidden(m, r));
            let ruby_suite_narrowed = target.len() != before;
            let mut visible=Vec::new();for n in target {if self.language_type_visible(&n,r)? {visible.push(n);}}target=visible;
            // Nor is it a method of a class another function declares: a
            // guess by the receiver's name is all that remains, never the
            // only method of the name. A Kotlin object expression's member
            // out of reach leaves no likelier a guess than before it was
            // one (its overrides were local functions, never candidates):
            // okhttp's `it.isReady()` is still the SerialTask interface's.
            let mut kept=Vec::with_capacity(target.len());
            let mut scoped_out=false;
            for n in target {
                if self.is_lexically_reachable(&n,r)? {kept.push(n);}
                else if !(n.language=="kotlin" && super::names::is_anonymous_member(&n)) {scoped_out=true;}
            }
            target=kept;
            // A Vue component's own method is reached as `this.m()` inside it —
            // never as `e.preventDefault()` on an event, nor
            // `this.editor.setValue()` on something the component holds. The
            // extractors emit `this.m()` as a bare `m`, which the exact-name
            // arm filters, so every receiver that reaches this strategy is
            // something else and a component's own method is dropped; the
            // `this` test mirrors upstream's matchMethodCall.
            if is_js_family(&r.language) {
                let before = target.len();
                target.retain(|m| {
                    !php_scope::is_vue_component_method(m) || (object_or_class == "this" && m.file_path == r.file_path)
                });
                // A React class component's `render()` and lifecycle methods
                // are React's to call (#2589): an untyped `root.render(<App/>)`
                // is no error boundary's `render`, whatever holds the root.
                if object_or_class != "this" && object_or_class != "super" {
                    let mut kept = Vec::new();
                    for n in target { if !self.is_react_lifecycle_method(&n)? { kept.push(n); } }
                    target = kept;
                }
                // A test file's own constructor (`function Server () {}`,
                // `Server.prototype.close = …`) is that file's helper, never
                // another file's `server.close()`.
                let mut kept = Vec::with_capacity(target.len());
                for n in target {
                    if n.file_path == r.file_path || !is_test_path(&n.file_path) || !self.is_constructor_function_method(&n)? { kept.push(n); }
                }
                target = kept;
                narrowed |= target.len() != before;
            }
            if super::call_shape::is_std_method(&r.language, &method_name)
                && !matches!(object_or_class.as_str(), "self" | "Self" | "this" | "base") {
                let mut kept=Vec::new();
                let link = super::call_shape::receiver_link(&object_or_class);
                for n in target {
                    if if r.language == "ruby" { ruby_receiver_names_owner(link, &n) } else { self.dart_receiver_names_owner(link, &n)? } { kept.push(n); }
                }
                target=kept;
            }
            let target = &target;
            // Nothing types a Ruby, CFML or Objective-C receiver here: the one
            // method must also belong to something the receiver is named after
            // (`web_push_request.legacy_encrypt` → WebPushRequest), or
            // rubocop's `node.loc` lands on the project's one `loc` and ObjC's
            // `image.respondsToSelector:` on a proxy's override. An ObjC
            // receiver may instead name or declare a class that inherits the
            // method. CFML's `variables.m()` is a call on the component itself.
            //
            // The PHP arm (upstream #2152) is dormant: the Phase 2b
            // bound-receiver claim (is_binding_receiver_call) takes every PHP
            // receiver call first and its refusal is terminal, so an untyped
            // `$page->save()` or `Page::save()` never reaches strategy 3 (see
            // docs/design/resolution-binding-model-plan.md). It is kept so
            // the rule is in place, receiver named for the class or its
            // ancestry, if that gate ever lets PHP calls through.
            let untyped_unnamed = match target.first() {
                Some(m) if target.len() == 1 && matches!(r.language.as_str(), "ruby" | "cfml" | "cfscript" | "objc" | "php") => {
                    !re!(r"(?i)^(?:self|self\.class|this|super|variables|weak_?self|strong_?self)$").is_match(&object_or_class)
                        && !shares_receiver_word(&object_or_class, m)
                        && !(r.language == "objc" && self.objc_receiver_reaches(&object_or_class, m)?)
                        && !(r.language == "php" && self.php_receiver_reaches(&object_or_class, m)?)
                }
                // A JS constructor function's method is the one of that name
                // only for a receiver that names its constructor: an example's
                // `User.all` is no `app.all()`.
                Some(m) if target.len() == 1 && is_js_family(&r.language) && m.file_path != r.file_path => {
                    !matches!(object_or_class.as_str(), "this" | "self" | "super")
                        && !shares_receiver_word(&object_or_class, m)
                        && self.is_constructor_function_method(m)?
                }
                _ => false,
            };
            // A Lua call through a standard or host library table, or a
            // string method on a value, is the library's.
            let lua_library = target.len() == 1
                && matches!(r.language.as_str(), "lua" | "luau")
                && is_lua_library_call(&object_or_class, &method_name, r, &target[0]);
            if target.len() == 1 && !narrowed && !ruby_suite_narrowed && !(r.language == "kotlin" && scoped_out) && target[0].language == r.language && !untyped_unnamed && !lua_library
                // A file that gives an object a method of this name itself takes
                // no lone guess from elsewhere.
                && !(is_js_family(&r.language)
                    && target[0].file_path != r.file_path
                    && self.js_file_assigns_member(&r.file_path, &method_name))
                && !self.unnamed_test_double(&target[0], &object_or_class, r)
                && (target[0].id != r.from_node_id || self.same_owner_receiver_proven(&target[0], r)) {
                return Ok(Some(KCand {
                    node: target[0].clone(),
                    confidence: 0.7,
                    resolved_by: "instance-method",
                }));
            }
            // Not for a Ruby name ending in `!` or `?` called on a value:
            // `key?`, `empty?`, `respond_to?`, `is_a?` and `merge!` are what the
            // core classes answer on nearly every receiver, and the receiver's
            // words can't tell which project method of the name, if any, is
            // meant. A constant receiver (`MarshalWithFallback.dumped?`) still
            // names its owner.
            let ruby_bang_or_predicate = r.language == "ruby"
                && method_name.ends_with(['!', '?'])
                && super::call_shape::receiver_link(&object_or_class).starts_with(|c: char| c.is_ascii_lowercase() || c == '_');
            if (target.len() > 1 || (target.len() == 1 && !narrowed && (ruby_suite_narrowed || (r.language == "kotlin" && scoped_out))))
                && !ruby_bang_or_predicate
            {
                let receiver_words = split_camel_case(super::call_shape::receiver_link(&object_or_class));
                // Same-file candidates first, so a score tie resolves to the
                // call site's own file (`score > bestScore` keeps first seen).
                let ordered = prefer_call_site_file(self.within_cpp_translation_unit(target.clone(), r, false)?, &r.file_path);
                let mut best: Option<Arc<KNode>> = None;
                let mut best_score = 0i64;
                let mut tied = Vec::new();
                for m in &ordered {
                    if r.language == "ruby" && super::call_shape::is_std_method("ruby", &method_name)
                        && !ruby_receiver_names_owner(super::call_shape::receiver_link(&object_or_class), m) {
                        continue;
                    }
                    let owner = m.qualified_name.rsplit_once("::").map(|(p, _)| p.rsplit([':', '.']).next().unwrap_or("")).unwrap_or("");
                    let class_words = split_camel_case(owner);
                    let double = re!(r"(?i)\b(?:fake|mock|mocked|stub|dummy|spy)\b");
                    if double.is_match(&class_words.join(" ")) && !receiver_words.iter().any(|w| double.is_match(w)) && !self.read_file(&r.file_path).is_some_and(|s| s.text().contains(owner)) { continue; }
                    let mut score = receiver_words
                        .iter()
                        .filter(|w| {
                            class_words
                                .iter()
                                .any(|cw| cw.eq_ignore_ascii_case(w))
                        })
                        .count() as i64;
                    if receiver_words.last().zip(class_words.last()).is_some_and(|(a, b)| a.eq_ignore_ascii_case(b)) { score += 1; }
                    if same_script_language(&m.language, &r.language) {
                        score += 1;
                    }
                    if score > best_score {
                        best_score = score;
                        best = Some(m.clone());
                        tied.clear();
                        tied.push(m.clone());
                    } else if score == best_score { tied.push(m.clone()); }
                }
                if r.language == "vbnet" && best_score >= 2 && tied.len() > 1 { best = self.vb_break_tie(tied, r); }
                // The arguments pick a C# extension method's overload before the caller is
                // ruled out: inside one overload, the call can run another.
                if let Some(bm) = best.take().filter(|_| best_score >= 2) {
                    let Some(chosen) = self.csharp_extension_overload(bm, r)? else { return Ok(None) };
                    best = Some(chosen);
                }
                if let Some(bm) = best {
                    // `.ts` and `.tsx` compete as one language, but in the other kind of
                    // file one shared word is no evidence: an `editorState.read()` in a
                    // `.tsx` file is no `.ts` `EditorResource`'s.
                    let other_kind = is_js_family(&r.language) && bm.language != r.language && same_script_language(&bm.language, &r.language);
                    if best_score >= if other_kind { 3 } else { 2 } && (bm.id != r.from_node_id || self.same_owner_receiver_proven(&bm,r)) {
                        return Ok(Some(KCand {
                            node: bm,
                            confidence: 0.65,
                            resolved_by: "instance-method",
                        }));
                    }
                }
            }
        }
        Ok(None)
    }

    /// The type a C# method's first parameter declares, when that parameter
    /// is its `this` parameter: the declaration is read past its attributes,
    /// the parameter list past wrapping and the parameter past its own
    /// attributes and `ref`/`in`/`out` (`[NotNullWhen(false)] this string? s`).
    fn csharp_this_parameter_type(&mut self, method: &KNode) -> Option<String> {
        let lines = self.read_file(&method.file_path)?;
        let from = ((method.start_line - 1).max(0) as usize).min(lines.len());
        let to = (method.end_line.max(0) as usize).clamp(from, lines.len());
        let source = lines[from..to].join("\n");
        let start = super::member_scope::csharp_past_attributes(&source, 0);
        let rest = &source[start.min(source.len())..];
        let pattern = Self::cached_regex(&format!(r"(?-u:\b){}\s*(?:<[^<>()]*>)?\s*\(", regex::escape(&method.name))).ok()?;
        let open = pattern.find(rest)?.end();
        let bytes = rest.as_bytes();
        let mut depth = 1i32;
        let mut end = None;
        let mut i = open;
        while i < bytes.len() {
            match bytes[i] {
                b'"' | b'\'' => {
                    let quote = bytes[i];
                    i += 1;
                    while i < bytes.len() && bytes[i] != quote {
                        if bytes[i] == b'\\' { i += 1; }
                        i += 1;
                    }
                }
                b'(' | b'[' | b'{' => depth += 1,
                b')' | b']' | b'}' => {
                    depth -= 1;
                    if depth == 0 { end = Some(i); break; }
                }
                _ => {}
            }
            i += 1;
        }
        let first = &rest[open..end?];
        let first = &first[super::member_scope::csharp_past_attributes(first, 0)..];
        let mut is_this = false;
        let mut ty = None;
        for token in first.split_whitespace() {
            let token = token.trim_start_matches('[');
            match token {
                "this" => { is_this = true; }
                "ref" | "in" | "out" | "params" | "scoped" | "readonly" => {}
                _ => { ty = Some(token.trim_end_matches(',').to_string()); break; }
            }
        }
        if !is_this { return None; }
        ty.map(|t| t.trim_end_matches('?').to_string())
    }

    pub(super) fn is_csharp_extension_method(&mut self, method: &KNode) -> bool {
        self.csharp_this_parameter_type(method).is_some()
    }

    /// isImportBinding (name-matcher.ts): is the root of a member call's
    /// receiver (`CameraManager` in `CameraManager.x`) one of the file's
    /// imports? Used only to rule candidates out, never to pick one.
    fn is_import_bound_receiver(&mut self, receiver: &str, r: &ResolveRefIn) -> Res<bool> {
        let root = receiver.split('.').next().unwrap_or("");
        Ok(!root.is_empty() && self.import_mappings(&r.file_path)?.named(&root).any(|i| i.local_name == root))
    }

    /// Java/Kotlin field receiver inference — non-exclusive: `Some` settles
    /// the ref, `None` lets the name strategies run, exactly like TS.
    pub(super) fn jvm_field_receiver(&mut self, receiver: &str, method: &str, r: &ResolveRefIn) -> Res<Option<KCand>> {
        // A local or parameter of the same name hides the field, unless the
        // call names it as `this.field`.
        let bindings = self.bindings(&r.file_path)?;
        if innermost_binding(&bindings, receiver, Some(r.line)).is_some_and(|b| b.kind == "local" || b.kind == "param") {
            let call = format!("{receiver}.{method}(");
            let explicit_this = self
                .read_file(&r.file_path)
                .and_then(|ls| ls.get((r.line - 1) as usize).cloned())
                .is_some_and(|l| {
                    let mut hits = l.match_indices(&call).map(|(i, _)| &l[..i]).peekable();
                    hits.peek().is_some() && hits.all(|before| before.ends_with("this."))
                });
            if !explicit_this {
                return Ok(None);
            }
        }
        let Some(inferred) = self.infer_java_field_receiver_type(receiver, r)? else {
            return Ok(None);
        };
        let fqn = self.imported_fqn_of(&inferred, r)?;
        self.resolve_method_on_type(&inferred, method, r, 0.9, "instance-method", fqn.as_deref())
    }

    /// matchMethodCall's class scan (Strategies 1 and 2): a same-language
    /// class, struct, union, interface or Scala object named `class_name`, call site's file
    /// first, whose file holds a method `method` qualified under it.
    pub(super) fn class_method_scan(
        &mut self,
        class_name: &str,
        method: &str,
        r: &ResolveRefIn,
        confidence: f64,
        resolved_by: &'static str,
    ) -> Res<Option<KCand>> {
        let owners = self.cpp_translation_unit_owners(self.nodes_by_name(class_name)?.iter().cloned().collect(), r)?;
        let candidates = prefer_call_site_file(owners, &r.file_path);
        let candidates = if r.language == "vbnet" { self.vb_prefer(candidates, r) } else { candidates };
        let type_ref=r.clone().naming(class_name,"references");
        let mut visible=Vec::new();for c in candidates {if self.language_type_visible(&c,&type_ref)? {visible.push(c);}}
        let mut candidates=visible;
        // Nor another Ruby test suite's class.
        candidates.retain(|c| !super::ruby_suites::ruby_hidden(c, r));
        // A PHP class name is the one its namespace or a `use` gives it.
        if r.language == "php" && candidates.len() > 1 {
            let mut named = Vec::new();
            let mut rest = Vec::new();
            for c in candidates {
                if self.php_file_names_class(&c, &r.file_path)? { named.push(c); } else { rest.push(c); }
            }
            named.extend(rest);
            candidates = named;
        }
        // A name the file's `use` imports is that class, never a namesake, and
        // one from outside the project leaves none: `$url` under `use
        // Drupal\Core\Url;` is no views field plugin `Url`. A variable is only
        // named after it, so there the class must have the method.
        if r.language == "php" {
            if let Some(meant) = self.php_imported_class(class_name, &r.file_path)? {
                let mut has_method = meant.is_empty() || resolved_by == "qualified-name";
                for c in &meant {
                    has_method = has_method || self.php_type_method(&c.qualified_name, method)?.flatten().is_some();
                }
                if has_method { candidates = meant; }
            }
        }
        for c in &candidates {
            let class_like = matches!(c.kind.as_str(), "class" | "struct" | "union" | "interface")
                || (c.language == "scala" && c.kind == "module");
            if !class_like || c.language != r.language {
                continue;
            }
            // C++'s `Outer::Count()` is the member C++ looks up in `Outer`: its own, else one a
            // base declares, never one of a class nested in it, like `Outer::Inner::Count` beside
            // an inherited `Base::Count`.
            if c.language == "cpp" && resolved_by == "qualified-name" {
                let Some(found) = self.cpp_method_of(c, method, r, 0, &mut HashSet::new())? else { continue };
                let own = found.qualified_name == format!("{}::{method}", c.qualified_name);
                return Ok(Some(KCand { node: found, confidence: if own { 0.85 } else { 0.8 }, resolved_by }));
            }
            // A call on a Ruby class or module constant takes the class
            // method (`def self.m`) when it and `def m` share the qualified
            // name, then the owner's Ruby ancestry (#2834).
            if c.language == "ruby" {
                // A written class name is a call on the class (`Company.create`,
                // class methods); a capitalized value receiver is an instance.
                let kind = if resolved_by == "qualified-name" { "class" } else { "value" };
                if let Some((found, own)) = self.ruby_method_of(&c.qualified_name, method, r, kind)? {
                    return Ok(Some(KCand { node: found, confidence: if own { confidence } else { 0.8 }, resolved_by }));
                }
                continue;
            }
            // A PHP class name is found the way PHP finds one: its own method
            // or what its real parents and traits declare, and a class the
            // calling file can't name is only a word.
            if c.language == "php" {
                if resolved_by == "qualified-name" {
                    if let Some(forwarded) = self.php_facade_method(c, method)? {
                        return Ok(Some(KCand { node: forwarded, confidence: 0.85, resolved_by: "qualified-name" }));
                    }
                }
                let named = self.php_file_names_class(c, &r.file_path)?;
                let only_of_name = candidates.iter().filter(|x| x.language == "php" && is_class_like(&x.kind)).count() == 1;
                let found = if named || resolved_by == "qualified-name" {
                    match self.php_own_method(c, method)? {
                        Some(own) => Some(own),
                        None => self.php_ancestor_method(c, method, &mut HashSet::new())?,
                    }
                } else {
                    self.php_unnamed_class_method(c, method, only_of_name)?
                };
                if let Some(found) = found {
                    // Inside the class a variable is named after, it is another
                    // instance of that class by name alone, for what the class
                    // declares or its traits give, not what it inherits: `$view`
                    // in the views area plugin `View` holds a `ViewExecutable`.
                    let inside = resolved_by == "instance-method" && c.file_path == r.file_path
                        && c.start_line <= r.line && c.end_line >= r.line;
                    if inside && !self.php_declares_or_uses(c, &found)? { continue; }
                    return Ok(Some(KCand { node: found, confidence, resolved_by }));
                }
                continue;
            }
            let in_file = self.nodes_named_in_file(&c.file_path, method)?;
            if let Some(mn) = in_file
                .iter()
                // An owner segment equal to the class name: `Loud` is not
                // `Loudspeaker`. In C and C++, only a method of exactly that
                // class: protobuf's `arena.get()` is not `Arena::UniquePtr::get`.
                .find(|n| {
                    n.kind == "method" && n.name == method && if matches!(c.language.as_str(), "c" | "cpp" | "python" | "r") {
                        n.qualified_name == format!("{}::{method}", c.qualified_name)
                    } else {
                        n.qualified_name.split([':', '.']).any(|s| s == c.name)
                    }
                })
            {
                return Ok(Some(KCand { node: mn.clone(), confidence, resolved_by }));
            }
        }
        // A PHP class method the named class doesn't declare is no bare-name
        // namesake's: the facade and the real ancestry above answered, or
        // nothing did.
        if r.language == "php" {
            return Ok(None);
        }
        for c in &candidates {
            if c.language == r.language && is_class_like(&c.kind) {
                if let Some(node) = self.inherited_class_method(c,method)? { return Ok(Some(KCand{node,confidence,resolved_by})); }
            }
        }
        Ok(None)
    }

    /// matchMethodCall's `luaColonMatch` — Lua/Luau method calls use a single
    /// colon (`lg:log`); recognized so receiver-type inference applies to
    /// them (#1108). `(receiver, method)`; `None` for every other language.
    pub(super) fn lua_colon_shape(&mut self, r: &ResolveRefIn) -> Res<Option<(String, String)>> {
        if r.language != "lua" && r.language != "luau" {
            return Ok(None);
        }
        let re = re!(r"^([A-Za-z0-9_.]+):([A-Za-z0-9_]+)$");
        Ok(re
            .captures(&r.reference_name)
            .map(|c| (c[1].to_string(), c[2].to_string())))
    }

    /// matchMethodCall's `rDollarMatch` — R member access is `lg$log`.
    pub(super) fn r_dollar_shape(&mut self, r: &ResolveRefIn) -> Res<Option<(String, String)>> {
        if r.language != "r" {
            return Ok(None);
        }
        let re = re!(r"^([A-Za-z0-9_.]+)\$([A-Za-z0-9_]+)$");
        Ok(re
            .captures(&r.reference_name)
            .map(|c| (c[1].to_string(), c[2].to_string())))
    }

    pub(super) fn bound_receiver_claim(&mut self, r: &ResolveRefIn) -> Res<Option<KCand>> {
        // `^(.+)\.([\w$]+)$` is guaranteed by the gate — split at the LAST dot.
        let dot = r.reference_name.rfind('.').unwrap();
        let receiver = &r.reference_name[..dot];
        let method = &r.reference_name[dot + 1..];
        let root = receiver.split('.').next().unwrap_or(receiver);
        let bindings = self.bindings(&r.file_path)?;
        // Svelte/Astro markup and a second script sit outside the rows'
        // scopes but still see a script's top-level import.
        let binding = probe!(r, "brc:recv-binding", self.receiver_binding(root, r)?)
            .or_else(|| {
                is_sfc_scoped_script(&r.language)
                    .then(|| sfc_top_level_binding(&bindings, root).filter(|b| b.kind == "import").cloned())
                    .flatten()
            });

        if !is_esm_family(&r.language) {
            // `binding?.kind === 'import' && !phpVariable` → br:import;
            // anything else is matchMethodCall receiver inference (source).
            let php_variable =
                r.language == "php" && self.ref_line_starts_with_dollar(r);
            if binding.as_ref().is_some_and(|b| b.kind == "import") && !php_variable {
                // java/kotlin bound-type resolution runs before the import
                // descent: an owner means btm owns the ref (or refuses a
                // deeper receiver); a miss falls through to br:import.
                if (r.language == "java" || r.language == "kotlin" || r.language == "python") && self.resolve_bound_type(root, r, 0)?.is_some() {
                    return if receiver == root { self.match_bound_type_member(root, method, r) } else { self.enum_constant_call(receiver, method, r) };
                }
                let via_import = probe!(r, "brc:via-import", self.resolve_via_import_member(r)?).filter(|c| {
                    // A Go `pkg.Name` can name any exported package member —
                    // `pkg.Type(…)` conversions included; edge-kind rewriting
                    // decides calls-vs-references downstream.
                    let go_member = r.language == "go"
                        && matches!(c.node.kind.as_str(),
                            "struct" | "interface" | "type_alias" | "variable" | "constant");
                    go_member || matches!(
                        c.node.kind.as_str(),
                        "function" | "method" | "class" | "component"
                    )
                });
                return Ok(match via_import {
                    Some(c) => Some(c),
                    // Kotlin lets the project extend an imported library type:
                    // `fun Modifier.pad()` is the project's, and `Modifier.pad()`
                    // reaches it when the call site can see the extension.
                    None if r.language == "kotlin" => {
                        probe!(r, "brc:kt-ext-import", self.kotlin_extension_on_imported_type(r)?)
                    }
                    // A Go `pkg.Type{}.M`/`pkg.Type[args]{}.M` keeps the
                    // composite literal's written type — `pkg.Type`'s method
                    // or nothing.
                    None if r.language == "go" => {
                        match re!(r"^([A-Za-z_]\w*\.[A-Za-z_]\w*)\[[^\]]*\]$")
                            .captures(receiver)
                            .or_else(|| re!(r"^([A-Za-z_]\w*\.[A-Za-z_]\w*)$").captures(receiver))
                        {
                            Some(m) => probe!(r, "brc:go-tail", self.go_method_on_declared_type(&m[1], &r.file_path, method, r)?),
                            None => None,
                        }
                    }
                    None => None,
                });
            }
            let hit = probe!(r, "brc:match_method_call", self.match_method_call(r)?);
            if hit.is_none() && r.language == "go" && self.take_go_mc_untyped() {
                return probe!(r, "brc:mc-free", self.match_method_call_free(r));
            }
            // A PHP variable receiver reaches matchMethodCall's one pass,
            // whose name strategies and declared-type arms the free arm holds.
            if hit.is_none() && r.language == "php" {
                return probe!(r, "brc:mc-free", self.match_method_call_free(r));
            }
            // A Kotlin receiver a property or chain types, or one nothing
            // types at all (`helper` from a library base class), is answered
            // by the free strategies and the declared-type arms there, as
            // matchMethodCall's single pass does upstream. A parameter or a
            // name an enclosing lambda binds is not: it shadows every property
            // the class declares, and the claim model keeps its miss
            // terminal. A type name (an uppercase receiver) is no property
            // name either.
            if hit.is_none()
                && r.language == "kotlin"
                && root.chars().next().is_some_and(|c| c.is_ascii_lowercase() || c == '_')
                && binding.as_ref().is_none_or(|b| b.kind != "param")
                && !self.kotlin_lambda_binds(root, r)?
            {
                return probe!(r, "brc:mc-free", self.match_method_call_free(r));
            }
            // No binding claims a lowercase Kotlin receiver — a parameter the
            // index never recorded, an unknown variable — so the ref is no
            // bound call at all: matchMethodCall's name strategies answer it
            // upstream (the anon-member filter there keeps an object
            // expression's override out of the running). A name the body
            // itself declares is bound with or without a row: its refusal
            // stays terminal. `it` is a lambda's implicit parameter and never
            // an unbound value.
            // `it` is a lambda's implicit parameter: it is answered only when
            // the lambda's call passes a project type. A `let` on a value of
            // an outside type (`Any`, `Object`) leaves it untyped, and the
            // name strategies must not guess a project method of that name.
            let it_untyped = root == "it"
                && match self.infer_iteration_receiver(root, r)? {
                    Some(hit) => self.is_undeclared_type_name(
                        hit.ty.rsplit('.').next().unwrap_or(&hit.ty),
                        r,
                    )?,
                    None => false,
                };
            if hit.is_none()
                && r.language == "kotlin"
                && root.chars().next().is_some_and(|c| c.is_ascii_lowercase() || c == '_')
                && !it_untyped
                && binding.is_none()
                && !self.body_binds_receiver(root, r)?
            {
                return probe!(r, "brc:unbound-recv", self.match_method_call_free(r));
            }
            return Ok(hit);
        }

        if binding.as_ref().is_some_and(|b| b.kind == "import") {
            // The import resolver descends one member — a deeper receiver
            // must not mistake the first member for the call.
            if receiver.contains('.') {
                // A Go `pkg.Type{}.M`/`pkg.Type[args]{}.M` keeps the
                // literal's written type — `pkg.Type`'s method or nothing.
                if r.language == "go" {
                    if let Some(m) = re!(r"^([A-Za-z_]\w*\.[A-Za-z_]\w*)\[[^\]]*\]$")
                        .captures(receiver)
                        .or_else(|| re!(r"^([A-Za-z_]\w*\.[A-Za-z_]\w*)$").captures(receiver))
                    {
                        return self.go_method_on_declared_type(&m[1], &r.file_path, method, r);
                    }
                }
                return Ok(None);
            }
            return Ok(match self.resolve_via_import_member(r)? {
                Some(c) => {
                    // A call on an imported constant or variable (`LIST.includes(x)`,
                    // `store.get(k)`) lands on that constant, as the callee is a
                    // member of it that the graph has no node for. A shadowed name
                    // never gets here: `receiver_binding` returns the parameter or
                    // local, not the import.
                    if matches!(
                        c.node.kind.as_str(),
                        "function" | "method" | "class" | "component" | "constant" | "variable"
                    ) {
                        Some(c)
                    } else {
                        None
                    }
                }
                None => None,
            });
        }
        let Some(binding) = binding else {
            return Ok(None);
        };
        if receiver.contains('.') {
            let parts: Vec<&str> = receiver.split('.').collect();
            if parts.len() != 2 {
                return Ok(None);
            }
            // br:fieldinfer — root's declared type anchored at the binding
            // site (preserve qualified names), then the field on that owner.
            let mut site = r.clone();
            site.line = binding.line;
            if let Some(nid) = &binding.node_id {
                site.from_node_id = nid.clone();
            }
            let Some(ty) = probe!(r, "brc:fieldinfer", self.infer_local_receiver_type(root, &site, true)?) else {
                return Ok(None);
            };
            let type_binding = innermost_binding(
                &bindings,
                ty.split('.').next().unwrap_or(&ty),
                Some(binding.line),
            )
            .cloned();
            let owner_id = self.binding_target_id(type_binding.as_ref(), |s| {
                // `{ ...ref, referenceName: type, 'references' }` — the
                // ORIGINAL ref, not the anchored site.
                let ref2 = r.clone().naming(&ty, "references");
                if ty.contains('.') {
                    s.resolve_via_import_member(&ref2)
                } else {
                    s.resolve_via_import(&ref2)
                }
            })?;
            let owner = self.node_by_opt_id(owner_id.as_deref())?;
            return Ok(match owner {
                Some(o)
                    if matches!(
                        o.kind.as_str(),
                        "class" | "interface" | "component" | "type_alias"
                    ) =>
                {
                    self.match_ts_field_call_bound(o.as_ref(), parts[1], method, r)?
                }
                _ => None,
            });
        }
        if let Some(c) = probe!(r, "brc:match_method_call", self.match_method_call(r)?) {
            return Ok(Some(c));
        }
        if r.language == "go" && self.take_go_mc_untyped() {
            return probe!(r, "brc:mc-free", self.match_method_call_free(r));
        }
        // A Kotlin receiver a property or chain types, or one nothing types
        // at all (`helper` from a library base class), is answered by the free
        // strategies and the declared-type arms there, as matchMethodCall's
        // single pass does upstream.
        if r.language == "kotlin" {
            return probe!(r, "brc:mc-free", self.match_method_call_free(r));
        }
        // A Java/Scala/C# local whose `var` or inferred declaration says
        // nothing of the value is like an unannotated JS binding: the free
        // strategies answer it, and their standard-method gate keeps a
        // library name from binding by name alone (#2915).
        if matches!(r.language.as_str(), "java" | "scala" | "csharp" | "kotlin")
            && binding.kind == "local"
            && self.infer_local_receiver_type(root, r, true)?.is_none()
        {
            return probe!(r, "brc:untyped-jvm", self.match_method_call_free(r));
        }
        if binding.kind == "param" {
            // An unannotated parameter bound the name but says nothing of
            // its value — matchMethodCall (#2589) lets the name strategies
            // answer it: `items.forEach((root) => root.render())` guesses the
            // one `render`. An annotated one (`store: any`) claims the name:
            // the claim model keeps it terminal.
            if self.js_param_unannotated(&binding, root, r)? {
                return self.match_method_call_free(r);
            }
            return Ok(None);
        }
        // An awaited binding reassigned before the call no longer holds its
        // initializer's value: the factory must not revive that type.
        if is_esm_family(&r.language) && self.infer_esm_awaited_call_type(root, r)?.is_some_and(|a| a.rebound) {
            return Ok(None);
        }
        // `Model.insertMany()` beside `Model.insertMany = function () {…}`: the
        // constructor function's own static method.
        if binding.kind == "decl" && is_js_family(&r.language) {
            if let Some(owner) = self.node_by_opt_id(binding.node_id.as_deref())?.filter(|n| n.kind == "function") {
                let own = self.nodes_by_qualified_name(&format!("{}::{method}", owner.qualified_name))?.iter()
                    .find(|m| m.kind == "method" && m.is_static && m.file_path == owner.file_path).cloned();
                if let Some(node) = own {
                    return Ok(Some(KCand { node, confidence: 0.85, resolved_by: "qualified-name" }));
                }
            }
        }
        if let Some(hit) = probe!(r, "brc:factory-tail", self.esm_factory_tail(&binding, root, method, r)?) {
            return Ok(Some(hit));
        }
        // A declaration that says nothing of the value — an unreadable
        // initializer or `new` of a non-class binding — leaves the receiver
        // untyped (#2589): the free strategies answer it.
        if self.js_binding_says_nothing(&binding, root, r)? {
            return self.match_method_call_free(r);
        }
        Ok(None)
    }

    /// Whether `name`'s first occurrence on `line` carries a `name:` type
    /// annotation — `jsParameterReading`/`jsDeclarationReading`'s `name:`
    /// anchored at the binding site (#2589). A destructured leaf (`{ root }:
    /// { root: any }`) reads its own position: followed by ` }`, it is
    /// unannotated; only a plain `name: T` pins a type.
    fn js_name_annotated(&mut self, line: &str, name: &str) -> Res<bool> {
        let first = occurrences(line, name, 0).find(|at| {
            !line[..*at].chars().next_back().is_some_and(|c| c.is_alphanumeric() || matches!(c, '_' | '$')) && word_boundary_at(line, at + name.len())
        });
        Ok(first.is_some_and(|at| re!(r"^[!?]?\s*:").is_match(&line[at + name.len()..])))
    }

    /// Whether a `param`/`local` row whose line scope contains the call was
    /// declared in the call's own function. Binding rows carry lines, not
    /// columns, so a one-line function and a sibling on the same line share
    /// every line; a name inside the caller's own span (its signature, or its
    /// body before the call) is the caller's, while a name before that span
    /// belongs to the sibling and does not shadow a class of the same name.
    fn binding_shadows_call(&mut self, b: &KBinding, root: &str, r: &ResolveRefIn) -> Res<bool> {
        if b.line != r.line { return Ok(true); }
        let Some(caller) = self.node_by_id(&r.from_node_id)? else { return Ok(true) };
        if caller.start_line != r.line { return Ok(true); }
        let Some(line) = self.read_file(&r.file_path).and_then(|lines| lines.get((r.line - 1) as usize).cloned()) else {
            return Ok(true);
        };
        let start = caller.start_column.max(0) as usize;
        let call = r.column.max(0) as usize;
        Ok(line.get(start..call).is_some_and(|span| span_names_identifier(span, root)))
    }

    /// A `param` binding says nothing when its own position carries no
    /// annotation — `(root)`, `{ root }: { root: any }` — where `name: T`,
    /// even `name: any`, does (the claim model pins annotated receivers).
    fn js_param_unannotated(&mut self, binding: &KBinding, name: &str, r: &ResolveRefIn) -> Res<bool> {
        let Some(source) = self.read_file(&r.file_path) else { return Ok(false) };
        let Some(line) = source.get((binding.line - 1).max(0) as usize) else { return Ok(false) };
        Ok(!self.js_name_annotated(line, name)?)
    }

    /// jsBindingReading's "the binding says nothing of the value" (#2589): a
    /// `name: T` annotation or a whole-value `= new C()` where `C` binds to a
    /// function/class — or to nothing — says something; every other
    /// declaration does not, and the name strategies still answer for it.
    fn js_binding_says_nothing(&mut self, binding: &KBinding, name: &str, r: &ResolveRefIn) -> Res<bool> {
        let Some(source) = self.read_file(&r.file_path) else { return Ok(true) };
        let Some(line) = source.get((binding.line - 1).max(0) as usize) else { return Ok(true) };
        if line.len() <= LONG_LINE { return self.js_line_says_nothing(&source, line, binding, name, r); }
        let key = (name.to_string(), binding.line, r.line, self.node_view());
        if let Some(hit) = source.js_says_nothing.borrow().get(&key) { return Ok(*hit); }
        let nothing = self.js_line_says_nothing(&source, line, binding, name, r)?;
        source.js_says_nothing.borrow_mut().insert(key, nothing);
        Ok(nothing)
    }

    fn js_line_says_nothing(&mut self, source: &SourceFile, line: &str, binding: &KBinding, name: &str, r: &ResolveRefIn) -> Res<bool> {
        if self.js_name_annotated(line, name)? {
            return Ok(false);
        }
        // A `name = factory(…)` binding is typed when the factory's return
        // annotation is known — upstream's jsDeclarationReading (#2589) —
        // even though the binding itself carries none.
        if self
            .untyped_local_call_type(source, (binding.line - 1).max(0) as usize, name, r, false)?
            .is_some()
        {
            return Ok(false);
        }
        if !line.contains("new") { return Ok(false); }
        if let Some(cls) = js_constructed_class(line, name) {
            return Ok(match self.receiver_binding(cls, r)? {
                None => false,
                Some(b) => match b.kind.as_str() {
                    "import" => false,
                    "decl" => !b.node_id.as_deref()
                        .and_then(|id| self.node_by_id(id).ok().flatten())
                        .is_some_and(|n| matches!(n.kind.as_str(), "function" | "class" | "component" | "method")),
                    _ => true,
                },
            });
        }
        // Every other declaration claims the receiver's name — a call result
        // the project declares (checked above) or anything else the claim
        // model pins. Only a `new C()` whose `C` is no class says nothing.
        Ok(false)
    }
}

/// The first name of the class in the first `name … = new Class.Path(` of `line`.
/// Reads each part of the line once: a minified one can be the whole file.
fn js_constructed_class<'a>(line: &'a str, name: &str) -> Option<&'a str> {
    re!(r"=\s*new\s+([A-Za-z_$][\w$]*)(?:\s*\.\s*[A-Za-z_$][\w$]*)*\s*(?:<[^;(){}]*>\s*)?\(").captures_iter(line).find_map(|value| {
        let before = &line[..value.get(0)?.start()];
        let declared = &before[before.rfind(['=', ';']).map_or(0, |at| at + 1)..];
        occurrences(declared, name, 0)
            .any(|at| !declared[..at].ends_with(|c: char| c.is_alphanumeric() || matches!(c, '_' | '$')))
            .then(|| value.get(1).map(|class| class.as_str()))?
    })
}

/// parensEnd — UTF-16 unit index one past the ')' that closes the '('
/// at `from - 1`, or -1 when it never closes (JS string indexing).
/// Whether `span` contains `name` as a whole identifier. `$` and `_` are
/// identifier characters in JS.
fn span_names_identifier(span: &str, name: &str) -> bool {
    if name.is_empty() { return false; }
    let bytes = span.as_bytes();
    let ident = |i: Option<usize>| {
        i.and_then(|i| bytes.get(i))
            .is_some_and(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'$'))
    };
    let mut from = 0;
    while let Some(pos) = span[from..].find(name) {
        let at = from + pos;
        if !ident(at.checked_sub(1)) && !ident(Some(at + name.len())) {
            return true;
        }
        from = at + name.len();
    }
    false
}

fn parens_end(s: &str, from: usize) -> i64 {
    let mut depth = 1i64;
    let mut units = 0usize;
    for ch in s.chars() {
        let start = units;
        units += ch.len_utf16();
        if start < from {
            continue;
        }
        if ch == '(' {
            depth += 1;
        } else if ch == ')' {
            depth -= 1;
            if depth == 0 {
                return units as i64;
            }
        }
    }
    -1
}
/// ^[ \t]*(?:;|\r?\n(?![ \t]*[.(\[?])) — the lookahead is emulated:
/// `;` always ends the initializer; a newline does unless a chained
/// `.`/`(`/`[`/`?` follows its leading whitespace.
fn ends_initializer(init_s: &str, call_end: i64) -> bool {
    if call_end < 0 {
        return false;
    }
    let tail = js_slice(init_s, call_end as usize);
    if tail.is_empty() {
        return true;
    }
    let t = tail.trim_start_matches([' ', '\t']);
    if t.starts_with([';', ',', '}']) {
        return true;
    }
    if let Some(rest) = t.strip_prefix("\r\n").or_else(|| t.strip_prefix('\n')) {
        return !rest
            .trim_start_matches([' ', '\t'])
            .chars()
            .next()
            .is_some_and(|c| matches!(c, '.' | '(' | '[' | '?'));
    }
    false
}

/// Lines of a declaration read for its factory initializer — enough to reach
/// the closing paren of a multi-line call, which the tail rule needs
/// (name-matcher.ts FACTORY_DECLARATION_LINES).
const FACTORY_DECLARATION_LINES: usize = 40;

/// REACT_LIFECYCLE_METHODS (#2589): method names React itself calls on a
/// class component — a guess must never claim them for an untyped receiver.
const REACT_LIFECYCLE_METHODS: &[&str] = &[
    "render", "componentDidMount", "componentDidUpdate", "componentWillUnmount",
    "shouldComponentUpdate", "getSnapshotBeforeUpdate", "componentDidCatch",
    "componentWillMount", "componentWillReceiveProps", "componentWillUpdate",
    "UNSAFE_componentWillMount", "UNSAFE_componentWillReceiveProps", "UNSAFE_componentWillUpdate",
];

/// A name, and the line that returns it.
pub(super) type ReturnedName = Option<(String, i64)>;

/// What a function's only `return` hands back, where that is a name.
fn returned_name(source: &SourceFile, callee: &KNode) -> ReturnedName {
    let first = (callee.start_line - 1).max(0) as usize;
    let end = (callee.end_line.max(callee.start_line) as usize).min(source.len());
    if first >= end {
        return None;
    }
    // The function's own text: another can stand on its first line or its last.
    let mut lines: Vec<&str> = source[first..end].iter().map(String::as_str).collect();
    if callee.end_column > 0 {
        let last = lines.len() - 1;
        lines[last] = names::js_prefix(lines[last], callee.end_column as usize);
    }
    lines[0] = names::js_slice(lines[0], callee.start_column.max(0) as usize);
    let return_kw = re!(r"(?-u:\b)return(?-u:\b)");
    // `return x;` as a line of its own or after the `{` of a one-line body.
    let return_ident = re!(r"(?:^|[{;])\s*return\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(;|\})?\s*\}?\s*(?://.*)?$");
    // Without a `;` the statement runs on when the next line continues
    // the expression (`return plain\n  .clone()`), as JavaScript's ASI does.
    let continues = re!(r"^\s*(?:[.?(\[+\-*/%&|^<>=,:`]|(?:as|satisfies|instanceof|in)(?-u:\b))");
    let own_lines = own_return_lines(&lines.join("\n"));
    let mut returned: Option<(String, i64)> = None;
    for (i, line) in lines.iter().enumerate() {
        // A `return` inside a nested callback returns from the callback.
        if !return_kw.is_match(line) || !own_lines.contains(&i) {
            continue;
        }
        let m = return_ident.captures(line)?;
        if m.get(2).is_none() {
            let next = lines[i + 1..].iter().find(|l| !l.trim().is_empty());
            if next.is_some_and(|l| continues.is_match(l)) {
                return None;
            }
        }
        if returned.is_some() {
            return None;
        }
        returned = Some((m[1].to_string(), (first + i + 1) as i64));
    }
    returned
}

/// See `first_declared_factory`.
pub(super) type FirstFactory = Option<Rc<FactoryInit>>;

/// A binding initializer's factory call (see factory_initializer).
#[derive(Default)]
pub(super) struct FactoryInit {
    awaited: bool,
    callee: Option<String>,
    owner: Option<String>,
}

/// The 0-based lines of `body` (a function's source) holding a `return` of
/// that function itself: no function body opens between the outermost
/// brace and the `return` (`=> {`, `function … {`, `name(…) {` that is not
/// `if`/`for`/`while`/`switch`/`catch`/`with`). Control-flow blocks count.
pub(super) fn own_return_offsets(body: &str) -> HashSet<usize> {
    let code = super::awaited::blank_string_contents(&super::awaited::strip_ts_comments(body));
    let return_kw = re!(r"(?-u:\b)return(?-u:\b)");
    let returns: Vec<usize> = return_kw.find_iter(&code).map(|m| m.start()).collect();
    let mut own = HashSet::new();
    let mut stack: Vec<bool> = Vec::new();
    let mut next = 0;
    for (i, b) in code.bytes().enumerate() {
        if next < returns.len() && returns[next] == i {
            if !stack.iter().skip(1).any(|&is_fn| is_fn) {
                own.insert(i);
            }
            next += 1;
        }
        match b {
            b'{' => stack.push(opens_function_body(&code[..i])),
            b'}' => {
                stack.pop();
            }
            _ => {}
        }
    }
    own
}

fn own_return_lines(body: &str) -> HashSet<usize> {
    let code = super::awaited::blank_string_contents(&super::awaited::strip_ts_comments(body));
    let mut offsets: Vec<usize> = own_return_offsets(&code).into_iter().collect();
    offsets.sort_unstable();
    let (mut from, mut line) = (0, 0);
    offsets.into_iter().map(|at| {
        line += code[from..at].bytes().filter(|b| *b == b'\n').count();
        from = at;
        line
    }).collect()
}

/// Does a `{` after `prefix` open a function body rather than a block or
/// an object literal?
fn opens_function_body(prefix: &str) -> bool {
    let p = prefix.trim_end();
    // `function name(…): T {` — the keyword after the last statement or brace.
    let tail = &p[p.rfind(['{', '}', ';']).map_or(0, |k| k + 1)..];
    if p.ends_with("=>") || re!(r"(?:^|[^A-Za-z0-9_$])function(?-u:\b)").is_match(tail) {
        return true;
    }
    let Some(head) = p.strip_suffix(')') else {
        return false;
    };
    let mut depth = 1;
    let mut open = None;
    for (k, c) in head.char_indices().rev() {
        match c {
            ')' => depth += 1,
            '(' => {
                depth -= 1;
                if depth == 0 {
                    open = Some(k);
                    break;
                }
            }
            _ => {}
        }
    }
    let Some(open) = open else { return false };
    let word = head[..open].trim_end();
    let word = &word[word.rfind(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '$')).map_or(0, |k| k + 1)..];
    !word.is_empty() && !matches!(word, "if" | "for" | "while" | "switch" | "catch" | "with")
}

/// sharesReceiverWord (name-matcher.ts): whether a receiver is named after
/// the owner of `method`, case aside — the receiver's last segment is the
/// owner's name (`cbsecurity` → CBSecurity), or they share a word of three
/// letters or more (`web_push_request` → WebPushRequest, `executor1` →
/// Executor, `decodedImage` → UIImage). Two-letter words are class
/// prefixes (`SD`, `NS`, `UI`), not names.
pub(super) fn shares_receiver_word(receiver: &str, method: &KNode) -> bool {
    let Some(cut) = method.qualified_name.rfind("::") else { return false };
    let owner_qn = &method.qualified_name[..cut];
    let flat = |w: &str| -> String {
        let alnum: String = w.chars().filter(|c| c.is_ascii_alphanumeric()).collect();
        alnum.trim_end_matches(|c: char| c.is_ascii_digit()).to_ascii_lowercase()
    };
    let receiver_last = receiver.rsplit('.').next().unwrap_or("");
    let owner_last = re!(r"::|\.").split(owner_qn).last().unwrap_or("");
    if flat(receiver_last) == flat(owner_last) {
        return true;
    }
    let owner: HashSet<String> = split_camel_case(owner_qn).iter().map(|w| flat(w)).filter(|w| w.len() > 2).collect();
    split_camel_case(receiver).iter().any(|w| owner.contains(&flat(w)))
}

/// receiverNamesOwner's Ruby arm: a receiver word names the class's own
/// last-word only, not a module around it — `Sinatra::Cookies::Jar` is no
/// `bad_cookies`.
pub(super) fn ruby_receiver_names_owner(receiver: &str, method: &KNode) -> bool {
    let Some(cut) = method.qualified_name.rfind("::") else { return false };
    let owner = &method.qualified_name[..cut];
    let flat = |w: &str| -> String {
        w.chars().filter(|c| c.is_ascii_alphanumeric()).collect::<String>().to_ascii_lowercase()
    };
    let owner_last = re!(r"::|\.").split(owner).last().unwrap_or("");
    let receiver_last = receiver.rsplit('.').next().unwrap_or("");
    // The core method name says nothing of a value: only a receiver named
    // after the owner itself is it — `bad_cookies` is no `Jar`, and
    // `options` no `InheritableOptions`.
    flat(receiver_last) == flat(owner_last)
}

/// isOtherLanguageConstructor (name-matcher.ts): a constructor node of
/// another language — a method named like its owner
/// (`pkg::Outer::Inner::Inner`), which is how the Java/Kotlin extractors
/// record an explicit constructor.
pub(super) fn is_other_language_constructor(node: &KNode, language: &str) -> bool {
    if node.language == language {
        return false;
    }
    let segs: Vec<&str> = node.qualified_name.split("::").collect();
    segs.len() >= 2 && segs[segs.len() - 1] == segs[segs.len() - 2]
}

/// Lua's standard and host libraries: a call through one of these tables is
/// the library's, never the one project method that shares its name (busted's
/// `assert.truthy` went to a condition helper 987 times, `string.find` to a
/// picker's `find`, Neovim's `vim.split` to a build module's).
pub(super) const LUA_LIBRARY_TABLES: &[&str] = &[
    "string", "table", "math", "io", "os", "coroutine", "debug", "utf8", "package", "bit", "bit32", "jit", "ffi",
    "vim", "ngx", "assert", "spy", "stub", "mock", "love",
];

/// Lua string methods, reached with `s:find(…)` on any string.
const LUA_STRING_METHODS: &[&str] =
    &["find", "match", "gmatch", "gsub", "sub", "format", "upper", "lower", "len", "rep", "byte", "reverse"];

/// isLuaLibraryCall (name-matcher.ts): whether a Lua call is a library's
/// rather than `candidate` — through a library table the project doesn't
/// patch itself (kong's globalpatches do define `ngx.sleep`), or a string
/// method on a value.
fn is_lua_library_call(receiver: &str, method: &str, r: &ResolveRefIn, candidate: &KNode) -> bool {
    let root = receiver.split(['.', ':']).next().unwrap_or("");
    if LUA_LIBRARY_TABLES.contains(&root) {
        let cand_root = candidate.qualified_name.split("::").next().unwrap_or("").split('.').next().unwrap_or("");
        return cand_root != root;
    }
    LUA_STRING_METHODS.contains(&method) && r.reference_name.ends_with(&format!(":{method}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_constructed_class_is_read_after_its_name() {
        for (line, class) in [
            ("const a = new Foo();", Some("Foo")), ("let a: X = new ns.Foo<T>(1)", Some("ns")), ("b = 1; a = new Foo()", Some("Foo")),
            ("const ba = new No(), a = new Foo()", Some("Foo")), ("a; a = new Foo ()", Some("Foo")),
            ("const ba = new Foo()", None), ("const $a = new Foo()", None), ("a = b; c = new Foo()", None), ("a = make(new Foo())", None), ("a = newFoo()", None),
            ("a == new Foo()", None), ("a = b = new Foo()", None), ("c = new No(); a = new Foo()", Some("Foo")),
        ] {
            assert_eq!(super::js_constructed_class(line, "a"), class, "{line}");
        }
        let long = format!("x=[{}]; const b = new Foo()", "\"a\",".repeat(50_000));
        assert_eq!(super::js_constructed_class(&long, "a"), None);
        assert_eq!(super::js_constructed_class(&long, "b"), Some("Foo"));
    }

    fn own(body: &str) -> Vec<usize> {
        let mut v: Vec<usize> = own_return_lines(body).into_iter().collect();
        v.sort();
        v
    }

    #[test]
    fn own_returns_skip_nested_function_bodies() {
        assert_eq!(own("function f() {\n  onMount(() => {\n    return i;\n  });\n}"), Vec::<usize>::new());
        assert_eq!(own("function f() {\n  if (x) {\n    return i;\n  }\n}"), vec![2]);
        assert_eq!(own("function f() {\n  const o = { m() {\n    return 1;\n  } };\n  return i;\n}"), vec![4]);
        assert_eq!(own("function f({ a }: { a: T }): R {\n  const g = function () {\n    return 1;\n  };\n  return i;\n}"), vec![4]);
        assert_eq!(own("function f() {\n  const re = /\\}/;\n  return i;\n}"), vec![2]);
    }
}

/// What the class a TS/JS typed local's file names settles for the call.
pub(super) enum TsTypedLocal {
    /// The type comes from a package outside the project: no project method.
    NoProjectMethod,
    /// The method of the class the file names, or of its supertypes.
    Hit(KCand),
    /// Nothing settled; the file declaring the imported class, when known.
    Pass(Option<String>),
}

impl KernelResolver {
    /// The class a TS/JS typed local's file names, through its own
    /// supertypes (tsKnownTypeCall), before any same-named class elsewhere.
    /// Only a method found counts: a local's type is read by an unscoped scan
    /// that can find another function's `agent: IAgent`, so one without the
    /// method mustn't rule out what follows, as a field's does.
    pub(super) fn ts_typed_local_known(&mut self, written: &str, ty: &str, method: &str, r: &ResolveRefIn) -> Res<TsTypedLocal> {
        let mut file = self.ts_imported_type_file(written, r)?;
        if file.is_none() {
            match self.ts_outside_type_declaration(written, ty, r)? {
                Some(None) => return Ok(TsTypedLocal::NoProjectMethod),
                Some(declared) => file = declared,
                // A package's type, which no manifest need list for the
                // import to leave the project: it names no project class,
                // whatever class in this file shares its last name.
                None if self.ts_imports_package(written, r)? => return Ok(TsTypedLocal::NoProjectMethod),
                None => {}
            }
        }
        if let Some(Some(hit)) = self.ts_known_type_call(ty, file.as_deref().unwrap_or(&r.file_path), method, r, 0.9)? {
            return Ok(TsTypedLocal::Hit(hit));
        }
        Ok(TsTypedLocal::Pass(file))
    }
}

/// matchNewReceiverCall (name-matcher.ts): `new Runner(args).run()`, encoded
/// by the extractor as `new Runner().run`. The receiver is an instance of the
/// class written at the call, so this shape resolves only through that class.
fn new_receiver_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^new ([\w$.]+)\(\)\.([\w$]+)$").unwrap())
}

impl KernelResolver {
    /// matchNewReceiverCall — the class a `new C().m` ref constructs, as the
    /// name its declaration carries: `ns.Runner` → `Runner`, an aliased named
    /// import `R` → `Runner`. A JS/TS built-in (`RegExp`, `Map`, `Date`…)
    /// counts only when the file imports or declares a class of that name —
    /// otherwise a project class that merely shares the name would take
    /// every `new Map().get()` in the repo.
    pub(super) fn match_new_receiver_call(&mut self, r: &ResolveRefIn) -> Res<Option<KCand>> {
        let Some(m) = new_receiver_re().captures(&r.reference_name) else { return Ok(None) };
        let written = m.get(1).unwrap().as_str();
        let method = m.get(2).unwrap().as_str();
        let last = written.rsplit('.').next().unwrap_or(written);
        let mut cls = last.to_string();
        if !written.contains('.') {
            let imported = self
                .import_mappings(&r.file_path)?
                .named(&written)
                .find(|i| i.local_name == written)
                .cloned();
            if let Some(imp) = imported {
                if !imp.is_default
                    && !imp.is_namespace
                    && crate::textutil::ascii_ident_re().is_match(&imp.exported_name)
                {
                    cls = imp.exported_name;
                }
            } else if JS_BUILT_INS.contains(last)
                && !self.nodes_named_in_file(&r.file_path, last)?.iter().any(|n| n.kind == "class" && n.name == last)
            {
                return Ok(None);
            }
        }
        if r.language == "java" || r.language == "csharp" {
            return self.match_java_csharp_new_receiver_call(&cls, written, method, r);
        }
        let file = self.ts_imported_type_file(written, r)?;
        if let Some(hit) = self.resolve_method_on_type(&cls, method, r, 0.9, "instance-method", file.as_deref())? {
            return Ok(Some(hit));
        }
        // An ES5 constructor function (`function Params() {}`) keeps its
        // methods as functions assigned onto its prototype in its own file.
        let ctors: Vec<Arc<KNode>> = self
            .nodes_by_name(&cls)?
            .iter()
            .filter(|n| n.kind == "function" && same_language_family(&n.language, &r.language))
            .cloned()
            .collect();
        let [ctor] = ctors.as_slice() else { return Ok(None) };
        let lines = self.read_file(&ctor.file_path);
        let on_proto: Vec<Arc<KNode>> = self
            .nodes_named_in_file(&ctor.file_path, method)?
            .iter()
            .filter(|n| {
                n.name == method
                    && (n.kind == "function" || n.kind == "method")
                    && lines
                        .as_ref()
                        .and_then(|l| l.get((n.start_line - 1).max(0) as usize))
                        .is_some_and(|line| line.contains("prototype"))
            })
            .cloned()
            .collect();
        Ok(match on_proto.as_slice() {
            [only] => Some(KCand { node: only.clone(), confidence: 0.8, resolved_by: "instance-method" }),
            _ => None,
        })
    }

    /// matchJavaCsharpNewReceiverCall — a Java or C# `new Foo().bar()`. With
    /// one project class of the name, its method or an inherited one, as for
    /// any typed call. With several, the class the language picks, or none:
    /// Java's written package or outer class (`new a.b.Foo()`,
    /// `new Outer.Foo()`), the file's single-type import, else the caller's
    /// own package; C#'s one type the file's namespaces and usings can see
    /// (isCsharpTypeVisible). Then that class's own method, or for Java one
    /// it inherits.
    fn match_java_csharp_new_receiver_call(
        &mut self,
        cls: &str,
        written: &str,
        method: &str,
        r: &ResolveRefIn,
    ) -> Res<Option<KCand>> {
        let twins: Vec<Arc<KNode>> = self
            .nodes_by_name(cls)?
            .iter()
            .filter(|n| (n.kind == "class" || n.kind == "struct") && same_language_family(&n.language, &r.language))
            .cloned()
            .collect();
        if twins.len() <= 1 {
            return self.resolve_method_on_type(cls, method, r, 0.9, "instance-method", None);
        }
        let dir_of = |file: &str| file.rsplit('/').skip(1).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join("/");
        let mut chosen: Option<Arc<KNode>> = None;
        if r.language == "csharp" {
            // isCsharpTypeVisible (name-matcher.ts): `ns::Type` is visible
            // from a file whose own namespaces cover `ns` or whose usings
            // name it. A `new X().m` ref never matches a using alias, so that
            // arm does not apply.
            let own = self.csharp_namespaces_at(r).unwrap_or_default();
            let usings = self.csharp_namespace_usings_at(r);
            let mut visible = Vec::new();
            for n in &twins {
                let ns = n.qualified_name.split("::").next().unwrap_or("");
                if own.iter().any(|o| o == ns || o.starts_with(&format!("{ns}.")))
                    || usings.contains(ns)
                {
                    visible.push(n.clone());
                }
            }
            if visible.len() == 1 {
                chosen = Some(visible.remove(0));
            }
        } else if let Some(class) = self.java_receiver_class(written, r)? {
            chosen = class;
        } else {
            let fqn = if written.contains('.') {
                Some(written.to_string())
            } else {
                self.imported_fqn_of(cls, r)?
            };
            if let Some(fqn) = fqn {
                let path = fqn.replace('.', "/");
                chosen = twins
                    .iter()
                    .find(|n| n.language == "java" && super::java_receiver_type::java_type_fqn(n) == fqn)
                    .or_else(|| twins.iter().find(|n| n.file_path.strip_suffix(".java").unwrap_or(&n.file_path).ends_with(&format!("/{path}"))))
                    .cloned();
            } else {
                let own_dir = dir_of(&r.file_path);
                let own: Vec<&Arc<KNode>> = twins.iter().filter(|n| dir_of(&n.file_path) == own_dir).collect();
                if own.len() == 1 {
                    chosen = Some(own[0].clone());
                }
            }
        }
        let Some(chosen) = chosen else { return Ok(None) };
        if chosen.language == "java" && r.language == "java" {
            return self.java_class_member_call(chosen, method, r);
        }
        let want_qn = format!("{}::{}", chosen.qualified_name, method);
        Ok(self
            .nodes_named_in_file(&chosen.file_path, method)?
            .iter()
            .find(|n| n.kind == "method" && n.name == method && n.qualified_name == want_qn)
            .map(|node| KCand { node: node.clone(), confidence: 0.9, resolved_by: "instance-method" }))
    }
}

impl FactoryInit {
    /// Read from an initializer's text, its `=` included.
    fn of(init: &str) -> Self {
        let awaited_re = re!(r"^=\s*await(?-u:\b)");
        let awaited = awaited_re.is_match(init);
        let mut callee_name: Option<String> = None;
        let mut owner_name: Option<String> = None;
        let factory_re =
            re!(r"^=\s*(await\s+)?([A-Za-z0-9_$]+)\s*(?:<[^>]+>)?\s*\(");
        if let Some(fm) = factory_re.captures(init) {
            let end = parens_end(init, utf16_len(&init[..fm.get(0).unwrap().end()]));
            if ends_initializer(init, end) {
                callee_name = fm.get(2).map(|g| g.as_str().to_string());
            }
        }
        if callee_name.is_none() {
            let ctor_re = re!(r"^=\s*(?:await\s+)?new\s+([A-Za-z0-9_$]+)\s*(?:<[^>]+>)?\s*\(");
            if let Some(cm) = ctor_re.captures(init) {
                let ctor_end =
                    parens_end(init, utf16_len(&init[..cm.get(0).unwrap().end()]));
                if ctor_end >= 0 {
                    let member_re = re!(r"^\s*\.\s*([A-Za-z0-9_$]+)\s*(?:<[^>]+>)?\s*\(");
                    let tail = js_slice(init, ctor_end as usize);
                    if let Some(mm) = member_re.captures(tail) {
                        let m_end = parens_end(
                            init,
                            ctor_end as usize
                                + utf16_len(&tail[..mm.get(0).unwrap().end()]),
                        );
                        if ends_initializer(init, m_end) {
                            owner_name = cm.get(1).map(|g| g.as_str().to_string());
                            callee_name = mm.get(1).map(|g| g.as_str().to_string());
                        }
                    }
                }
            }
        }
        FactoryInit { awaited, callee: callee_name, owner: owner_name }
    }
}
