//! C# calls whose target the receiver's type or the arguments pick: a call on
//! what a bare call returns, and which of an extension method's overloads.

use super::*;

/// A C# parameter as a call binds to it.
struct CsharpParameter {
    name: String,
    /// How an argument is passed: `out`, `ref`, `in`, `ref readonly`, empty by value.
    passing: &'static str,
    receiver: bool,
    optional: bool,
    variadic: bool,
}

/// A C# method's modifiers and its parameters, `this` among them.
struct CsharpSignature {
    modifiers: Vec<String>,
    params: Vec<CsharpParameter>,
}

impl KernelResolver {
    fn csharp_signature(&mut self, method: &KNode, r: &ResolveRefIn) -> Option<CsharpSignature> {
        let source = self.read_file(&method.file_path)?;
        let tree = self.parsed_tree(&source, &r.clone().at(method))?;
        let row = (method.start_line - 1).max(0) as usize;
        let column = super::names::js_unit_to_byte(source.get(row)?, method.start_column.max(0) as usize);
        let point = tree_sitter::Point::new(row, column);
        let mut node = tree.root_node().descendant_for_point_range(point, point)?;
        while node.kind() != "method_declaration" {
            node = node.parent()?;
        }
        let text = |n: tree_sitter::Node<'_>| source.text()[n.start_byte()..n.end_byte()].to_string();
        let modifiers_of = |n: tree_sitter::Node<'_>| -> Vec<String> {
            super::iteration::named_children(n).into_iter().filter(|c| c.kind() == "modifier").map(text).collect()
        };
        let list = node.child_by_field_name("parameters")?;
        let mut params = Vec::new();
        let mut cursor = list.walk();
        // The grammar puts a `params` array's tokens in the list itself, with no `parameter` around them.
        let mut in_array = false;
        for child in list.children(&mut cursor) {
            match child.kind() {
                "params" => in_array = true,
                "," => in_array = false,
                "identifier" if in_array => {
                    params.retain(|p: &CsharpParameter| !p.variadic);
                    params.push(CsharpParameter { name: text(child), passing: "", receiver: false, optional: false, variadic: true });
                }
                "parameter" => {
                    let modifiers = modifiers_of(child);
                    let has = |m: &str| modifiers.iter().any(|x| x == m);
                    params.push(CsharpParameter {
                        name: child.child_by_field_name("name").map(text).unwrap_or_default(),
                        passing: match () {
                            _ if has("out") => "out",
                            _ if has("ref") && has("readonly") => "ref readonly",
                            _ if has("ref") => "ref",
                            _ if has("in") => "in",
                            _ => "",
                        },
                        receiver: has("this"),
                        optional: (0..child.child_count()).any(|i| child.child(i as _).is_some_and(|c| c.kind() == "=")),
                        variadic: false,
                    });
                }
                _ => {}
            }
        }
        Some(CsharpSignature { modifiers: modifiers_of(node), params })
    }

    /// Whether a call of `count` arguments on a value can run the instance method.
    pub(super) fn csharp_instance_accepts_arity(
        &mut self,
        method: &KNode,
        interface: bool,
        count: usize,
        r: &ResolveRefIn,
    ) -> Option<bool> {
        let CsharpSignature { modifiers, params } = self.csharp_signature(method, r)?;
        let has = |m: &str| modifiers.iter().any(|x| x == m);
        if has("static") || has("private") || (!interface && !has("public") && !has("internal")) {
            return Some(false);
        }
        Some(count_fits(&params, count))
    }

    /// Of a C# extension method's overloads (its class's methods of its name),
    /// the one the call's arguments fit, by count and by the `out`, `ref` and
    /// `in` they write. The `this` parameter is the receiver of
    /// `path.NormalizePath('/')`; through the class or bare inside it
    /// (`PathExtensions.NormalizePath(path, '/')`) it is the first argument.
    /// Of several that fit, `picked` stays, since the arguments say nothing
    /// more; None when no overload fits, or several do and `picked` is none
    /// of them.
    pub(super) fn csharp_extension_overload(&mut self, picked: Arc<KNode>, r: &ResolveRefIn) -> Res<Option<Arc<KNode>>> {
        if picked.language != "csharp" || picked.kind != "method" || r.language != "csharp" || r.reference_kind != "calls" {
            return Ok(Some(picked));
        }
        let overloads: Vec<Arc<KNode>> = self
            .nodes_by_qualified_name(&picked.qualified_name)?
            .iter()
            .filter(|n| n.kind == "method" && n.file_path == picked.file_path)
            .cloned()
            .collect();
        if overloads.len() < 2 || !self.is_csharp_extension_method(&picked) {
            return Ok(Some(picked));
        }
        let Some(args) = self.call_arguments(r, &picked.name) else { return Ok(Some(picked)) };
        let owner = picked.qualified_name.rsplit_once("::").map_or("", |(o, _)| o.rsplit([':', '.']).next().unwrap_or(o));
        // The receiver is written before the name, unless it is the class itself, by name or through a `using` alias.
        let through_value = match r.reference_name.rsplit_once('.') {
            Some((receiver, _)) if receiver.rsplit('.').next() != Some(owner) => {
                !self.csharp_alias_at(receiver, r).is_some_and(|alias| alias.rsplit('.').next() == Some(owner))
            }
            _ => false,
        };
        let mut fitting = Vec::new();
        for n in overloads {
            let Some(CsharpSignature { params, .. }) = self.csharp_signature(&n, r) else { return Ok(Some(picked)) };
            let extension = params.first().is_some_and(|p| p.receiver);
            if through_value && !extension {
                continue;
            }
            if arguments_fit(&params[usize::from(through_value)..], &args) {
                fitting.push(n);
            }
        }
        if let [only] = fitting.as_slice() {
            return Ok(Some(only.clone()));
        }
        Ok(fitting.iter().any(|n| n.id == picked.id).then_some(picked))
    }

    /// A call on what a bare call returns (`GetMailer().Send("c")`, `this.` or
    /// `base.` before it or not): the bare call is one of a method of the types
    /// around it or their bases, or of a `using static` type, and the receiver
    /// is the type that method's declaration returns. None when no such method
    /// is found, or the ones found don't declare one return type.
    pub(super) fn csharp_call_result_call(&mut self, inner: &str, method: &str, r: &ResolveRefIn) -> Res<Option<KCand>> {
        let Some(m) = re!(r"^((?:this|base)\s*\.\s*)?([A-Za-z_]\w*)(?:<[\s\S]*>)?$").captures(inner) else { return Ok(None) };
        let on_self = m.get(1).is_some();
        let mut returned: Option<String> = None;
        for n in self.nodes_by_name(&m[2])?.iter().filter(|n| n.language == "csharp" && n.kind == "method") {
            let Some(ret) = n.return_type.as_deref().filter(|t| !t.is_empty()) else { continue };
            let Some((owner, _)) = n.qualified_name.rsplit_once("::") else { continue };
            let owner = owner.rsplit([':', '.']).next().unwrap_or(owner);
            let reached = self.csharp_types_around(owner, r)? == Some(true) || (!on_self && self.csharp_static_usings(&r.file_path)?.contains(owner));
            if !reached {
                continue;
            }
            if returned.as_deref().is_some_and(|known| known != ret) {
                return Ok(None);
            }
            returned = Some(ret.to_string());
        }
        match returned {
            Some(ret) => self.resolve_method_on_type(&ret, method, r, 0.85, "instance-method", None),
            None => Ok(None),
        }
    }

    /// `csharp_extension_overload` on a name match.
    pub(super) fn fit_csharp_extension(&mut self, hit: Option<KCand>, r: &ResolveRefIn) -> Res<Option<KCand>> {
        let Some(mut hit) = hit else { return Ok(None) };
        let Some(node) = self.csharp_extension_overload(hit.node.clone(), r)? else { return Ok(None) };
        hit.node = node;
        Ok(Some(hit))
    }
}

fn count_fits(params: &[CsharpParameter], count: usize) -> bool {
    let variadic = params.last().is_some_and(|p| p.variadic);
    let required = params.iter().filter(|p| !p.optional && !p.variadic).count();
    count >= required && (variadic || count <= params.len())
}

/// Whether arguments as written can bind to `params`: as many as it takes, each
/// passed the way its parameter declares. A named argument (`separator: out
/// var s`) binds by its name.
fn arguments_fit(params: &[CsharpParameter], args: &[String]) -> bool {
    count_fits(params, args.len())
        && args.iter().enumerate().all(|(i, arg)| {
            let named = re!(r"^([A-Za-z_]\w*)\s*:\s*([^:].*)$").captures(arg);
            let (param, value) = match &named {
                Some(m) => (params.iter().find(|p| p.name == m[1]), m.get(2).map_or("", |v| v.as_str())),
                None => (params.get(i).or(params.last()), arg.as_str()),
            };
            let Some(param) = param else { return false };
            match value.split_whitespace().next() {
                Some("out") => param.passing == "out",
                Some("ref") => param.passing.starts_with("ref"),
                Some("in") => matches!(param.passing, "in" | "ref readonly"),
                _ => !matches!(param.passing, "out" | "ref"),
            }
        })
}
