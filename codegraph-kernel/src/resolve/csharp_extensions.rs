//! C# calls whose target the receiver's type or the arguments pick: a call on
//! what a bare call returns, an extension method by the type its `this`
//! parameter takes, and which of its overloads.

use super::*;

/// A C# parameter as a call binds to it.
struct CsharpParameter {
    name: String,
    /// The type as written: empty for a `params` array.
    ty: String,
    /// How an argument is passed: `out`, `ref`, `in`, `ref readonly`, empty by value.
    passing: &'static str,
    receiver: bool,
    optional: bool,
    variadic: bool,
}

/// A C# method's modifiers and its parameters, `this` among them.
struct CsharpSignature {
    modifiers: Vec<String>,
    type_params: Vec<String>,
    params: Vec<CsharpParameter>,
    /// Declared in one part of a `partial` class.
    partial: bool,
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
                    params.push(CsharpParameter { name: text(child), ty: String::new(), passing: "", receiver: false, optional: false, variadic: true });
                }
                "parameter" => {
                    let modifiers = modifiers_of(child);
                    let has = |m: &str| modifiers.iter().any(|x| x == m);
                    params.push(CsharpParameter {
                        name: child.child_by_field_name("name").map(text).unwrap_or_default(),
                        ty: child.child_by_field_name("type").map(text).unwrap_or_default(),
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
        let type_params = node
            .child_by_field_name("type_parameters")
            .map(super::iteration::named_children)
            .unwrap_or_default()
            .into_iter()
            .map(|p| text(p.child_by_field_name("name").unwrap_or(p)))
            .collect();
        let partial = node
            .parent()
            .and_then(|body| body.parent())
            .is_some_and(|class| modifiers_of(class).iter().any(|m| m == "partial"));
        Some(CsharpSignature { modifiers: modifiers_of(node), type_params, params, partial })
    }

    /// Whether a call of `count` arguments on a value can run the instance method.
    pub(super) fn csharp_instance_accepts_arity(
        &mut self,
        method: &KNode,
        interface: bool,
        count: usize,
        r: &ResolveRefIn,
    ) -> Option<bool> {
        let CsharpSignature { modifiers, params, .. } = self.csharp_signature(method, r)?;
        let has = |m: &str| modifiers.iter().any(|x| x == m);
        if has("static") || has("private") || (!interface && !has("public") && !has("internal")) {
            return Some(false);
        }
        Some(count_fits(&params, count))
    }

    /// Of a C# extension method's overloads (its class's methods of its name,
    /// in every file of a `partial` class), the one the call's arguments fit,
    /// by count and by the `out`, `ref` and `in` they write. The `this` parameter is the receiver of
    /// `path.NormalizePath('/')`; through the class or bare inside it
    /// (`PathExtensions.NormalizePath(path, '/')`) it is the first argument.
    /// Of several that fit, `picked` stays, since the arguments say nothing
    /// more; None when no overload fits, or several do and `picked` is none
    /// of them.
    pub(super) fn csharp_extension_overload(&mut self, picked: Arc<KNode>, r: &ResolveRefIn) -> Res<Option<Arc<KNode>>> {
        if picked.language != "csharp" || picked.kind != "method" || r.language != "csharp" || r.reference_kind != "calls" {
            return Ok(Some(picked));
        }
        let mut overloads: Vec<Arc<KNode>> =
            self.nodes_by_qualified_name(&picked.qualified_name)?.iter().filter(|n| n.kind == "method").cloned().collect();
        if overloads.len() < 2 || !self.is_csharp_extension_method(&picked) {
            return Ok(Some(picked));
        }
        // Another file's class of the name is this one only when both are `partial`, in one project.
        if overloads.iter().any(|n| n.file_path != picked.file_path) {
            let split = self.csharp_signature(&picked, r).is_some_and(|s| s.partial);
            let project = self.csharp_project_of(pos_dirname(&picked.file_path));
            overloads.retain(|n| {
                n.file_path == picked.file_path
                    || (split
                        && self.csharp_project_of(pos_dirname(&n.file_path)) == project
                        && self.csharp_signature(n, r).is_some_and(|s| s.partial))
            });
            if overloads.len() < 2 {
                return Ok(Some(picked));
            }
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

    /// Whether the static class of an extension method is in a namespace the
    /// call can see: the global one, one the file is in or around, or one a
    /// `using` of the file or of its project brings in.
    fn csharp_extension_visible(&mut self, method: &KNode, r: &ResolveRefIn) -> Res<bool> {
        let segments: Vec<&str> = method.qualified_name.split("::").collect();
        // `using static` brings a class's extension methods in as well.
        if segments.len() < 3 {
            return Ok(true);
        }
        let class = segments[..segments.len() - 1].join(".");
        if self.csharp_static_usings(&r.file_path)?.iter().any(|used| *used == class || (used.contains('.') && class.ends_with(&format!(".{used}")))) {
            return Ok(true);
        }
        let namespace = segments[..segments.len() - 2].join(".");
        // Nested blocks (`namespace A { namespace B {`) are the one namespace `A.B`.
        let inside = self.csharp_namespaces_at(r).is_none_or(|own| format!("{}.", own.join(".")).starts_with(&format!("{namespace}.")));
        // (`demand` holds the project's own: `global using`s and the project file's `<Using>` items.)
        Ok(inside || self.csharp_namespace_usings_at(r).contains(&namespace) || self.language_file_scope(&r.file_path, "csharp")?.demand.contains(&namespace))
    }

    /// The extension method a C# call means on a receiver of known type that
    /// has no method of the name itself: of those the file can see and whose
    /// parameters past `this` the arguments fit, the one that takes the type
    /// itself, then one that takes a type it derives from, then one that takes
    /// `object` or a type parameter of its own. An extension of a type the
    /// index doesn't hold (`IEnumerable<T>`) is taken only when it is the only
    /// one left. None when nothing fits: a keyword type's methods are .NET's.
    pub(super) fn csharp_extension_call(&mut self, receiver_type: &str, method: &str, r: &ResolveRefIn) -> Res<Option<KCand>> {
        if r.language != "csharp" {
            return Ok(None);
        }
        let receiver = csharp_simple_type(receiver_type);
        let named = csharp_keyword_alias(receiver).unwrap_or(receiver);
        let ancestors = self.csharp_ancestor_names(receiver)?;
        let args = self.call_arguments(r, method);
        let mut tiers: [Vec<(bool, Arc<KNode>)>; 4] = Default::default();
        for n in self.nodes_by_name(method)?.iter().filter(|n| n.kind == "method" && n.language == "csharp") {
            if !self.is_csharp_extension_method(n) || !self.csharp_extension_visible(n, r)? {
                continue;
            }
            let Some(CsharpSignature { type_params, params, .. }) = self.csharp_signature(n, r) else { continue };
            let Some((this, rest)) = params.split_first() else { continue };
            if this.ty.trim_end_matches('?').ends_with(']') || args.as_ref().is_some_and(|args| !arguments_fit(rest, args)) {
                continue;
            }
            let ty = csharp_simple_type(&this.ty);
            let own_type_parameter = !this.ty.contains('<') && type_params.iter().any(|p| p == ty);
            let tier = match () {
                _ if own_type_parameter || matches!(ty, "object" | "Object") => 2,
                _ if csharp_keyword_alias(ty).unwrap_or(ty) == named => 0,
                _ if ancestors.contains(ty) => 1,
                _ if self.nodes_by_name(ty)?.iter().any(|d| d.language == "csharp" && super::member_scope::is_csharp_type_kind(&d.kind)) => continue,
                // (`string` is no `IEnumerable<string>`: its `Contains(x, comparison)` is .NET's.)
                _ if csharp_keyword_alias(receiver).is_some() => continue,
                _ => 3,
            };
            // C# prefers an overload the arguments fill without defaults.
            let exact = args.as_ref().is_none_or(|args| rest.iter().filter(|p| !p.optional && !p.variadic).count() == args.len());
            tiers[tier].push((!exact, n.clone()));
        }
        let hit = |node: &Arc<KNode>, confidence| Ok(Some(KCand { node: node.clone(), confidence, resolved_by: "instance-method" }));
        let Some(tier) = tiers.iter_mut().position(|t| !t.is_empty()) else { return Ok(None) };
        let found = &mut tiers[tier];
        if tier == 3 {
            return if let [(_, only)] = found.as_slice() { hit(only, 0.7) } else { Ok(None) };
        }
        if found.iter().any(|(_, n)| n.qualified_name != found[0].1.qualified_name) {
            return Ok(None);
        }
        // Copies of one class in several projects share its qualified name: the caller's own project's.
        found.sort_by_key(|(inexact, n)| (n.file_path != r.file_path, std::cmp::Reverse(super::names::shared_dir_depth(&r.file_path, &n.file_path)), *inexact));
        hit(&found[0].1, 0.85)
    }

    /// The simple names of the types a C# type derives from, as the project declares them.
    fn csharp_ancestor_names(&mut self, type_name: &str) -> Res<HashSet<String>> {
        let mut names = HashSet::new();
        let mut queue = VecDeque::from([type_name.to_string()]);
        while let Some(name) = queue.pop_front().filter(|_| names.len() < 40) {
            for base in self.csharp_supertypes_of(&name)?.iter() {
                if names.insert(base.clone()) {
                    queue.push_back(base.clone());
                }
            }
        }
        Ok(names)
    }

    /// `csharp_extension_overload` on a name match.
    pub(super) fn fit_csharp_extension(&mut self, hit: Option<KCand>, r: &ResolveRefIn) -> Res<Option<KCand>> {
        let Some(mut hit) = hit else { return Ok(None) };
        let Some(node) = self.csharp_extension_overload(hit.node.clone(), r)? else { return Ok(None) };
        hit.node = node;
        Ok(Some(hit))
    }
}

/// A C# type's last name, without type arguments, nullability or namespace.
fn csharp_simple_type(written: &str) -> &str {
    let bare = written.split('<').next().unwrap_or(written).trim().trim_end_matches('?');
    bare.rsplit(['.', ':']).next().unwrap_or(bare)
}

/// The .NET type a C# keyword type names.
fn csharp_keyword_alias(name: &str) -> Option<&'static str> {
    Some(match name {
        "string" => "String", "object" => "Object", "bool" => "Boolean", "char" => "Char", "byte" => "Byte", "sbyte" => "SByte",
        "short" => "Int16", "ushort" => "UInt16", "int" => "Int32", "uint" => "UInt32", "long" => "Int64", "ulong" => "UInt64",
        "nint" => "IntPtr", "nuint" => "UIntPtr", "float" => "Single", "double" => "Double", "decimal" => "Decimal",
        _ => return None,
    })
}

/// A C# call on a literal, `"hi".Shout`, `21.Twice`, `2.5m.Round`: the literal's keyword type and the method.
pub(super) fn csharp_literal_call(name: &str) -> Option<(&'static str, &str)> {
    let m = re!(r#"^(@?"(?:[^"\\]|\\.|"")*"|'(?:[^'\\]|\\.)+'|\d[\w.]*?|true|false)\.([A-Za-z_]\w*)$"#).captures(name)?;
    let method = m.get(2)?.as_str();
    let literal = m[1].to_ascii_lowercase().replace('_', "");
    let ty = match literal.as_bytes()[0] {
        b'"' | b'@' => "string",
        b'\'' => "char",
        b't' | b'f' => "bool",
        _ if re!(r"^(?:0x[0-9a-f]+?|0b[01]+|[0-9]+)(?:ul|lu)$").is_match(&literal) => "ulong",
        _ if re!(r"^(?:0x[0-9a-f]+|0b[01]+|[0-9]+)l$").is_match(&literal) => "long",
        _ if re!(r"^(?:0x[0-9a-f]+|0b[01]+|[0-9]+)u$").is_match(&literal) => "uint",
        _ if re!(r"^(?:0x[0-9a-f]+|0b[01]+|[0-9]+)$").is_match(&literal) => "int",
        _ if literal.ends_with('f') => "float",
        _ if literal.ends_with('m') => "decimal",
        _ => "double",
    };
    Some((ty, method))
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
