//! Calls, instantiations, static member references, inheritance and type references.

use super::*;

impl<'t> Walker<'t> {
    pub(super) fn bare_call_name(&self, node: Node<'t>) -> Option<String> {
        if node.kind() == "selector" {
            let mut cursor = node.walk();
            let has_arg_part = node.named_children(&mut cursor).any(|c| c.kind() == "argument_part");
            if !has_arg_part {
                return None;
            }
            // Past comments: `box.grow /* by */ (3)` calls `box.grow`.
            let prev = prev_named(node)?;
            return self.callee_name(prev);
        }

        // A generic call the grammar read as two comparisons
        // (`ref.read<Repo>(p)`), named at its `<`, where a parsed call's
        // argument part starts.
        if node.kind() == "relational_operator" {
            let (callee, _) = self.misparsed_generic_call(node)?;
            return self.callee_name(callee);
        }

        // new_expression arm — DEAD in practice (the INSTANTIATION branch
        // fires first in the body walker); ported for fidelity.
        if node.kind() == "new_expression" {
            let mut cursor = node.walk();
            let found = node
                .named_children(&mut cursor)
                .find(|c| c.kind() == "type_identifier")
                .map(|t| self.text(t).to_string());
            return found;
        }

        // const EdgeInsets.all(8.0) — const constructor call.
        if node.kind() == "const_object_expression" {
            let mut c1 = node.walk();
            let type_id = node.named_children(&mut c1).find(|c| c.kind() == "type_identifier");
            let mut c2 = node.walk();
            let name_id = node.named_children(&mut c2).find(|c| c.kind() == "identifier");
            return match (type_id, name_id) {
                (Some(t), Some(n)) => Some(format!("{}.{}", self.text(t), self.text(n))),
                (Some(t), None) => Some(self.text(t).to_string()),
                _ => None,
            };
        }

        // `=> BlocProvider<CounterCubit>.value(…)` — a constructor called
        // with type arguments, as most expressions parse it. The type is the
        // LAST type_identifier: an import prefix (`p.X<T>.named`) is one too.
        if node.kind() == "constructor_invocation" {
            let mut c1 = node.walk();
            let type_id = node.named_children(&mut c1).filter(|c| c.kind() == "type_identifier").last();
            let mut c2 = node.walk();
            let name_id = node.named_children(&mut c2).find(|c| c.kind() == "identifier");
            return match (type_id, name_id) {
                (Some(t), Some(n)) => Some(format!("{}.{}", self.text(t), self.text(n))),
                (Some(t), None) => Some(self.text(t).to_string()),
                _ => None,
            };
        }

        None
    }

    /// dartCalleeOfArgPart (dart.ts:100-116).
    pub(super) fn callee_of_arg_part(&self, arg_part: Node<'t>) -> Option<String> {
        let prev = prev_named(arg_part)?;
        if prev.kind() == "identifier" {
            return Some(self.text(prev).to_string());
        }
        if prev.kind() == "selector" {
            let mut pc = prev.walk();
            let accessor = prev.named_children(&mut pc).find(|c| {
                matches!(
                    c.kind(),
                    "unconditional_assignable_selector" | "conditional_assignable_selector"
                )
            });
            let method_id = accessor.and_then(|a| {
                let mut ac = a.walk();
                let found = a.named_children(&mut ac).find(|c| c.kind() == "identifier");
                found
            });
            if let Some(method_id) = method_id {
                let accessor_prev = prev_named(prev);
                if let Some(ap) = accessor_prev {
                    if ap.kind() == "identifier" {
                        return Some(format!("{}.{}", self.text(ap), self.text(method_id)));
                    }
                    if let Some(type_name) = self.type_arguments_receiver(ap) {
                        return Some(format!("{}.{}", type_name, self.text(method_id)));
                    }
                }
                return Some(self.text(method_id).to_string());
            }
        }
        None
    }

    pub(super) fn extract_instantiation(&mut self, node: Node<'t>) {
        let from_row = self.top_row();
        let ctor = node
            .child_by_field_name("constructor")
            .or_else(|| node.child_by_field_name("type"))
            .or_else(|| node.child_by_field_name("name"))
            .or_else(|| node.named_child(0));
        let Some(ctor) = ctor else { return };
        let class_name = crate::textutil::strip_generic_and_qualifier(self.text(ctor));
        if class_name.is_empty() {
            return;
        }
        self.push_ref_at(from_row, &class_name, crate::buffers::EDGE_INSTANTIATES, node);
    }

    pub(super) fn extract_static_member_ref(&mut self, node: Node<'t>) {
        if self.stack.is_empty() {
            return;
        }
        let owner_row = self.top_row();
        if node.kind() != "selector" {
            return;
        }
        let mut cursor = node.walk();
        if node.named_children(&mut cursor).any(|c| c.kind() == "argument_part") {
            return;
        }
        // So is `Map` in `List<Map<K, V>>.from(m)` when the grammar split the
        // call into comparisons: the body walker references the call's types.
        if let Some(parent) = node.parent().filter(|p| p.kind() == "relational_expression") {
            if self.misparsed_ctor_in(parent, node) {
                return;
            }
        }
        let prev = self.receiver_of(node);
        if let Some(prev) =
            prev.filter(|p| p.kind() == "identifier" && crate::textutil::capitalized_re().is_match(self.text(*p)))
        {
            // `Map` in `x.read<Map<K, V>>(y)` parsed as comparisons is a type
            // argument, which the body walker references as a type.
            if let Some(before) = prev.prev_named_sibling() {
                if before.kind() == "relational_operator" && self.misparsed_generic_call(before).is_some() {
                    return;
                }
            }
            let name = self.text(prev).to_string();
            // NO callee-of-call skip — `ConfigT.load()` double-emits
            // (references + calls). Position = the IDENTIFIER (receiver).
            self.push_ref_at(owner_row, &name, crate::buffers::EDGE_REFERENCES, prev);
            return;
        }
        // The type a `<…>` follows is referenced as a type, `_Box` and `$Box`
        // in `_Box<T>.named(…)` too, and `Box` after an import prefix in
        // `p.Box<T>.named(…)`.
        if let Some(type_node) = self.type_arguments_type(node).filter(|t| self.is_type_name_dart(*t)) {
            let name = self.text(type_node).to_string();
            self.push_ref_at(owner_row, &name, crate::buffers::EDGE_REFERENCES, type_node);
        }
    }

    pub(super) fn receiver_of(&self, selector: Node<'t>) -> Option<Node<'t>> {
        let prev = prev_named(selector);
        let body = prev
            .filter(|p| p.kind() == "function_expression")
            .and_then(|p| p.named_child(p.named_child_count().checked_sub(1)?));
        match body {
            Some(body) if body.kind() == "function_expression_body" => {
                // The arrow can end on an operator's operand, which is the
                // receiver: `(s) => s.id == context.read<Cubit>().id` comes
                // out as `((s) => s.id == context).read<Cubit>()…`.
                let mut end = body.named_child(body.named_child_count().checked_sub(1)?);
                while let Some(e) = end.filter(|e| is_operator_expression(e.kind())) {
                    end = e.named_child(e.named_child_count().checked_sub(1)?);
                }
                end
            }
            _ => prev,
        }
    }

    pub(super) fn callee_name(&self, prev: Node<'t>) -> Option<String> {
        if prev.kind() == "identifier" {
            return Some(self.text(prev).to_string());
        }
        if prev.kind() == "selector" {
            let mut pc = prev.walk();
            let accessor = prev.named_children(&mut pc).find(|c| {
                matches!(
                    c.kind(),
                    "unconditional_assignable_selector" | "conditional_assignable_selector"
                )
            });
            if let Some(accessor) = accessor {
                let mut ac = accessor.walk();
                let method_id = accessor.named_children(&mut ac).find(|c| c.kind() == "identifier");
                if let Some(method_id) = method_id {
                    let accessor_prev = self.receiver_of(prev);
                    if let Some(ap) = accessor_prev {
                        if ap.kind() == "identifier" {
                            return Some(format!("{}.{}", self.text(ap), self.text(method_id)));
                        }
                        // A constructor called with type arguments names
                        // its type all the same (`BlocProvider<T>.value`).
                        if let Some(type_name) = self.type_arguments_receiver(ap) {
                            return Some(format!("{}.{}", type_name, self.text(method_id)));
                        }
                        // Chained static-factory: the receiver is itself
                        // a call — re-encode `<inner>().<method>` when
                        // the chain starts capitalized (#750).
                        if ap.kind() == "selector" {
                            let mut apc = ap.walk();
                            if ap.named_children(&mut apc).any(|c| c.kind() == "argument_part") {
                                if let Some(inner) = self.callee_of_arg_part(ap) {
                                    if crate::textutil::starts_upper_re().is_match(&inner) {
                                        return Some(format!("{}().{}", inner, self.text(method_id)));
                                    }
                                }
                            }
                        }
                    }
                    return Some(self.text(method_id).to_string());
                }
            }
        }
        // super.method() / this.method(): prev is a bare accessor.
        if matches!(
            prev.kind(),
            "unconditional_assignable_selector" | "conditional_assignable_selector"
        ) {
            let mut pc = prev.walk();
            let id = prev.named_children(&mut pc).find(|c| c.kind() == "identifier");
            if let Some(id) = id {
                return Some(self.text(id).to_string());
            }
        }
        None
    }

    pub(super) fn misparsed_generic_call(&self, lt: Node<'t>) -> Option<(Node<'t>, Node<'t>)> {
        if lt.kind() != "relational_operator" || lt.child(0)?.kind() != "<" {
            return None;
        }
        let inner = lt.parent()?;
        let outer = inner.parent()?;
        if inner.kind() != "relational_expression" || outer.kind() != "relational_expression" {
            return None;
        }
        let left = outer.named_child(0)?;
        if left.start_byte() != inner.start_byte() || left.end_byte() != inner.end_byte() {
            return None;
        }
        let gt = outer.named_child(1)?;
        if gt.kind() != "relational_operator" || gt.child(0)?.kind() != ">" {
            return None;
        }
        let args = outer.named_child(2)?;
        if !matches!(args.kind(), "parenthesized_expression" | "record_literal") || args.start_byte() != gt.end_byte() {
            return None;
        }
        // A comment against the `<` (`ref.read /* c */<Repo>(p)`) is a
        // sibling of its own, so the callee is not against it.
        let before = lt.prev_named_sibling()?;
        if is_comment(before) || before.end_byte() != lt.start_byte() {
            return None;
        }
        // The type argument: `T`, `p.T`, `T<…>` or `p.T<…>`, and nothing else.
        let head = lt.next_named_sibling()?;
        if head.kind() != "identifier" {
            return None;
        }
        let mut type_name = head;
        let mut rest = head.next_named_sibling();
        if let Some(sel) = rest {
            let accessor = sel.named_child(0).filter(|a| a.kind() == "unconditional_assignable_selector");
            if sel.kind() == "selector" {
                if let Some(accessor) = accessor {
                    let mut ac = accessor.walk();
                    let name = accessor.named_children(&mut ac).find(|c| c.kind() == "identifier");
                    type_name = name?;
                    rest = sel.next_named_sibling();
                }
            }
        }
        if let Some(sel) = rest {
            let only_type_args = sel.named_child_count() == 1
                && sel.named_child(0).map(|t| t.kind() == "type_arguments").unwrap_or(false);
            if sel.kind() == "selector" && only_type_args {
                rest = sel.next_named_sibling();
            }
        }
        if rest.is_some() {
            return None;
        }
        let name = self.text(type_name);
        if !is_upper_camel(name) && !is_lowercase_type(name) {
            return None;
        }
        // `await repo.load<User>(id)` and `-x.size<int>(y)` put the callee
        // under the prefix.
        let mut callee = before;
        while is_prefixed(callee.kind()) {
            let count = callee.named_child_count();
            callee = callee.named_child(count.checked_sub(1)?)?;
        }
        Some((callee, type_name))
    }

    pub(super) fn in_misparsed_generic_call(
        &self,
        receiver: Node<'t>,
        next: Option<Node<'t>>,
        parent: Option<Node<'t>>,
    ) -> bool {
        let mut after = next;
        let mut up = parent;
        while after.is_none() {
            let Some(u) = up.filter(|u| is_prefixed(u.kind())) else { break };
            after = u.next_named_sibling();
            up = if after.is_some() { None } else { u.parent() };
        }
        if let Some(a) = after.filter(|a| a.kind() == "relational_operator") {
            if self.misparsed_generic_call(a).is_some() {
                return true;
            }
            // `p.Box<int>.named(…)`, under an `await` too: the `<` after the prefix.
            if let Some(rel) = a.parent() {
                if self.misparsed_ctor_in(rel, receiver) {
                    return true;
                }
            }
        }
        let Some(parent) = parent.filter(|p| p.kind() == "relational_expression") else {
            return false;
        };
        let in_generic_call = receiver
            .prev_named_sibling()
            .map(|b| b.kind() == "relational_operator" && self.misparsed_generic_call(b).is_some())
            .unwrap_or(false);
        // So do the import prefix and a prefixed type argument of a misparsed
        // generic constructor call.
        in_generic_call || self.misparsed_ctor_in(parent, receiver)
    }

    pub(super) fn type_arguments_receiver(&self, selector: Node<'t>) -> Option<&'t str> {
        self.type_arguments_type(selector).map(|t| self.text(t))
    }

    /// dartTypeArgumentsType (dart.ts) — the identifier naming the type that
    /// the type-arguments-only `selector` follows: `BlocProvider` in
    /// `BlocProvider<CounterCubit>.value(…)`, and `Box` in
    /// `p.Box<int>.named(…)`, whose import prefix reads as a receiver.
    pub(super) fn type_arguments_type(&self, selector: Node<'t>) -> Option<Node<'t>> {
        if selector.kind() != "selector" || selector.named_child_count() != 1 {
            return None;
        }
        if selector.named_child(0)?.kind() != "type_arguments" {
            return None;
        }
        let type_node = prev_named(selector)?;
        if type_node.kind() == "identifier" {
            return Some(type_node);
        }
        self.prefixed_type_name(type_node)
    }

    /// dartPrefixedTypeName (dart.ts) — the type `X` that the selector `.X`
    /// names after an import prefix, when a type's `<…>` follows it: a member
    /// access to an UpperCamelCase name, on a plain name.
    fn prefixed_type_name(&self, selector: Node<'t>) -> Option<Node<'t>> {
        if selector.kind() != "selector" || selector.named_child_count() != 1 {
            return None;
        }
        let accessor = selector.named_child(0)?;
        if accessor.kind() != "unconditional_assignable_selector" {
            return None;
        }
        let mut ac = accessor.walk();
        let name = accessor.named_children(&mut ac).find(|c| c.kind() == "identifier")?;
        if !is_upper_camel(self.text(name)) {
            return None;
        }
        (prev_named(selector)?.kind() == "identifier").then_some(name)
    }

    /// dartTypeArgPart (dart.ts) — a type argument the grammar read as an
    /// expression, starting at `node`: `T`, `p.T`, `T<…>` or `p.T<…>`. The
    /// identifier naming the type, and the node after the argument (None at
    /// the end of its parent). A type is UpperCamelCase, or one of Dart's
    /// lowercase built-ins (`int`, `void`).
    fn type_arg_part(&self, node: Option<Node<'t>>) -> Option<(Node<'t>, Option<Node<'t>>)> {
        let node = node.filter(|n| n.kind() == "identifier")?;
        let mut name = node;
        let mut rest = node.next_named_sibling();
        if let Some(sel) = rest {
            let accessor = sel.named_child(0).filter(|a| a.kind() == "unconditional_assignable_selector");
            if sel.kind() == "selector" && sel.named_child_count() == 1 {
                if let Some(accessor) = accessor {
                    let mut ac = accessor.walk();
                    let id = accessor.named_children(&mut ac).find(|c| c.kind() == "identifier");
                    name = id?;
                    rest = sel.next_named_sibling();
                }
            }
        }
        if let Some(sel) = rest {
            let only_type_args = sel.named_child_count() == 1
                && sel.named_child(0).map(|t| t.kind() == "type_arguments").unwrap_or(false);
            if sel.kind() == "selector" && only_type_args {
                rest = sel.next_named_sibling();
            }
        }
        let text = self.text(name);
        if !is_upper_camel(text) && !is_lowercase_type(text) {
            return None;
        }
        Some((name, rest))
    }

    /// dartCtorCallee (dart.ts) — the type a misparsed generic constructor
    /// call names, from the `<` that opens its type arguments inside `rel`:
    /// `X` in `X<T>`, or `p.X` with its import prefix. The callee is all of
    /// `rel` before the `<`, under an `await` or a prefix operator too, and
    /// the `<` is written against it.
    fn ctor_callee(&self, rel: Node<'t>, lt: Node<'t>) -> Option<(Node<'t>, Node<'t>)> {
        let before = lt.prev_named_sibling()?;
        if before.end_byte() != lt.start_byte() {
            return None;
        }
        // `await Future<void>.delayed(d)` and `await p.Box<int>.named(…)` put
        // the callee under the `await`.
        let mut last = before;
        if is_prefixed(before.kind()) {
            if rel.named_child(0)? != before {
                return None;
            }
            while is_prefixed(last.kind()) {
                last = last.named_child(last.named_child_count().checked_sub(1)?)?;
            }
        }
        let (head, type_name) = if last.kind() == "selector" {
            // `p.X<T>.named(…)`: the import prefix, then the type.
            let accessor = last.named_child(0)?;
            if last.named_child_count() != 1 || accessor.kind() != "unconditional_assignable_selector" {
                return None;
            }
            let mut ac = accessor.walk();
            let type_name = accessor.named_children(&mut ac).find(|c| c.kind() == "identifier")?;
            (last.prev_named_sibling()?, type_name)
        } else {
            (last, last)
        };
        if head.kind() != "identifier" {
            return None;
        }
        // Written as it is, the callee is all of `rel` before the `<`.
        if last == before && rel.named_child(0)? != head {
            return None;
        }
        if !is_upper_camel(self.text(type_name)) {
            return None;
        }
        Some((head, type_name))
    }

    /// dartCtorTypeArgsStart (dart.ts) — the `<` of a relational expression
    /// that opens a misparsed call's type arguments: its only operator.
    fn ctor_type_args_start(&self, rel: Node<'t>) -> Option<Node<'t>> {
        if rel.kind() != "relational_expression" {
            return None;
        }
        let mut cursor = rel.walk();
        let mut ops = rel.named_children(&mut cursor).filter(|c| c.kind() == "relational_operator");
        let op = ops.next()?;
        if ops.next().is_some() || op.child(0)?.kind() != "<" {
            return None;
        }
        Some(op)
    }

    /// dartPrevListedExpression (dart.ts) — the expression before the one
    /// `expr` stands for in a list of arguments, list or map elements, or
    /// record fields, where tree-sitter-dart splits a generic constructor
    /// call at the comma between its type arguments.
    fn prev_listed_expression(&self, expr: Node<'t>) -> Option<Node<'t>> {
        let parent = expr.parent();
        let item = match parent {
            Some(p) if matches!(p.kind(), "argument" | "record_field") => p,
            _ => expr,
        };
        if !is_dart_list(item.parent()?.kind()) {
            return None;
        }
        let prev = prev_named(item)?;
        match prev.kind() {
            "pair" => prev.child_by_field_name("value"),
            "argument" | "record_field" | "named_argument" => {
                prev.named_child(prev.named_child_count().checked_sub(1)?)
            }
            _ => Some(prev),
        }
    }

    /// dartMisparsedCtor (dart.ts) — a generic constructor call
    /// tree-sitter-dart parsed as comparisons and a dot shorthand, found from
    /// the relational expression `tail` that holds its `>`: `(Future < void) >
    /// .delayed(d)`, or, with two type arguments in a list, `Map < String`
    /// then `int > .of(m)` in the next item. Recovered when laid out as a call:
    /// `<` against the type, a type in each argument, `>` against the `.name`.
    pub(super) fn misparsed_ctor(&self, tail: Node<'t>) -> Option<MisparsedCtor<'t>> {
        if tail.kind() != "relational_expression" {
            return None;
        }
        let mut cursor = tail.walk();
        let kids: Vec<Node<'t>> = tail.named_children(&mut cursor).collect();
        let dot_at = kids.iter().position(|c| c.kind() == "dot_shorthand")?;
        if dot_at < 2 {
            return None;
        }
        let dot = kids[dot_at];
        let gt = kids[dot_at - 1];
        if gt.kind() != "relational_operator" || gt.child(0)?.kind() != ">" || gt.end_byte() != dot.start_byte() {
            return None;
        }
        let call = kids.get(dot_at + 1)?;
        let mut cc = call.walk();
        if call.kind() != "selector" || !call.named_children(&mut cc).any(|c| c.kind() == "argument_part") {
            return None;
        }
        let name = dot.named_child(0).filter(|n| n.kind() == "identifier" && dot.named_child_count() == 1)?;
        let first = kids[0];
        // One type argument: `(X < T) > .name(…)`.
        if dot_at == 2 && first.kind() == "relational_expression" {
            let lt = self.ctor_type_args_start(first)?;
            let (head, type_name) = self.ctor_callee(first, lt)?;
            let (arg, next) = self.type_arg_part(lt.next_named_sibling())?;
            if next.is_some() {
                return None;
            }
            return Some(MisparsedCtor { head, type_name, name, type_args: [Some(arg), None], gt, start: first });
        }
        // Two, split at their comma: `X < A`, then `B > .name(…)` in the next item.
        let (last, last_next) = self.type_arg_part(Some(first))?;
        if last_next != Some(gt) {
            return None;
        }
        let start = self.prev_listed_expression(tail)?;
        let lt = self.ctor_type_args_start(start)?;
        let (head, type_name) = self.ctor_callee(start, lt)?;
        let (arg, next) = self.type_arg_part(lt.next_named_sibling())?;
        if next.is_some() {
            return None;
        }
        Some(MisparsedCtor { head, type_name, name, type_args: [Some(arg), Some(last)], gt, start })
    }

    /// dartMisparsedCtorIn (dart.ts) — whether the relational expression `rel`
    /// holds part of a misparsed generic constructor call before its `>`,
    /// where `node` is: its import prefix and a prefixed type argument read no
    /// member, and the call's types are referenced by the body walker.
    fn misparsed_ctor_in(&self, rel: Node<'t>, node: Node<'t>) -> bool {
        if let Some(own) = self.misparsed_ctor(rel) {
            return node.end_byte() <= own.gt.start_byte();
        }
        // The `X < T` of `(X < T) > .name(…)`, or the `X < A` a split call
        // starts with: laid out as one before looking up from it
        // (`a.length < b.length` is not).
        let Some(lt) = self.ctor_type_args_start(rel) else { return false };
        if self.ctor_callee(rel, lt).is_none() {
            return false;
        }
        match self.type_arg_part(lt.next_named_sibling()) {
            Some((_, None)) => {}
            _ => return false,
        }
        if let Some(outer) = rel.parent().filter(|o| o.kind() == "relational_expression") {
            if outer.named_child(0) == Some(rel) {
                return self.misparsed_ctor(outer).map(|c| c.start == rel).unwrap_or(false);
            }
        }
        self.next_listed_ctor(rel).is_some()
    }

    /// dartNextListedCtor (dart.ts) — the split constructor call that `start`
    /// begins (`X < A`), from the next item of its list.
    fn next_listed_ctor(&self, start: Node<'t>) -> Option<MisparsedCtor<'t>> {
        self.ctor_type_args_start(start)?;
        let item = match start.parent() {
            Some(p) if matches!(p.kind(), "pair" | "argument" | "record_field" | "named_argument") => p,
            _ => start,
        };
        let next = next_named(item)?;
        let tail = if matches!(next.kind(), "argument" | "record_field") { next.named_child(0)? } else { next };
        if tail.kind() != "relational_expression" {
            return None;
        }
        self.misparsed_ctor(tail).filter(|c| c.start == start)
    }
}
