//! C++ name lookups for the template-instantiation synthesizer
//! (src/resolution/cpp-template-instantiations.ts), which reads where templates
//! are written and asks here what the names there mean.
use super::cpp_aliases::{type_segments, CppReceiverDeclared};
use super::cpp_construction::{scopes_outwards, Lookup};
use super::cpp_overloads::CppArgument;
use super::*;

/// Where a type name is written.
#[cfg_attr(feature = "addon", napi(object))]
pub struct CppPlace {
    pub file_path: String,
    pub line: i64,
    pub column: i64,
    /// The class or namespace it is looked up from outwards; "" for the global one.
    pub scope: String,
    /// The declaration around it, or "".
    pub from_node_id: String,
}

/// The type a written name names.
#[cfg_attr(feature = "addon", napi(object))]
pub struct CppWrittenClass {
    pub node_id: String,
    /// Whether C++ lookup placed it, rather than its being the only one of that name the file sees.
    pub exact: bool,
}

/// What an alias in scope is declared as.
#[cfg_attr(feature = "addon", napi(object))]
pub struct CppWrittenAlias {
    pub text: String,
    /// The alias, or the function that declares it for itself.
    pub node_id: String,
}

/// A namespace a macro opens and another closes, by line.
#[cfg_attr(feature = "addon", napi(object))]
pub struct CppNamespaceFrame {
    pub start: i64,
    pub end: i64,
    pub path: Vec<String>,
}

impl KernelResolver {
    /// The class, or with `declared` the alias itself, `written` names at a place.
    fn cpp_class_written_at(&mut self, written: &str, place: &CppPlace, declared: bool) -> Res<Option<CppWrittenClass>> {
        let Some(parts) = type_segments(written) else { return Ok(None) };
        // `const ::ns::Foo<T>&`: the name alone, a leading `::` and its arguments kept.
        let written = re!(r"^(?:\s*(?:const|volatile|mutable|typename|class|struct|union|enum)\b)*\s*").replace(written, "");
        let written = re!(r"(?:\s*(?:[*&]|\bconst\b|\bvolatile\b))*\s*$").replace(&written, "").into_owned();
        let written = written.as_str();
        let mut scopes = Vec::new();
        let r = ResolveRefIn {
            from_node_id: place.from_node_id.clone(),
            reference_name: written.to_string(),
            reference_kind: "references".to_string(),
            line: place.line,
            column: place.column,
            file_path: place.file_path.clone(),
            language: "cpp".to_string(),
            ..Default::default()
        };
        let visible = self.cpp_construction_visible_files(&place.file_path)?;
        // An alias the function around it declares: `using Local = Txn;`.
        let own = if written.starts_with("::") || place.from_node_id.is_empty() { None } else { self.cpp_alias_declaration(written, &parts, &r, 0, &visible)? };
        if own.is_some_and(|(_, declared_in, _)| declared_in.id == place.from_node_id && declared_in.kind != "type_alias") {
            let class = match self.cpp_alias_expansion(written, &r, 0, &visible)? {
                Some(super::cpp_aliases::CppAlias { raw: Some(raw), site, pointer: false, reference: false }) => self.cpp_type_owner_visible(&raw, &site, 0, true, &visible)?,
                _ => None,
            };
            return Ok(class.map(|n| CppWrittenClass { node_id: n.id.clone(), exact: true }));
        }
        if !written.starts_with("::") {
            scopes = scopes_outwards(&place.scope);
            if let Some(around) = self.node_by_id(&place.from_node_id)? {
                // (The names count values too; the tree sees heads far above, and those of the function around.)
                if self.cpp_template_parameter_names(&around)?.contains(&parts[0]) || self.cpp_template_parameter(&around, &parts[0], &r)? { return Ok(None); }
                // What the declaration itself declares comes first, then what a gtest test's fixture does.
                let mut own = if around.kind == "file" { Vec::new() } else { scopes_outwards(&around.qualified_name) };
                if let Some(fixture) = self.cpp_gtest_fixture(&around, &r)? { own.insert(1.min(own.len()), fixture); }
                own.retain(|scope| !scopes.contains(scope));
                scopes.splice(0..0, own);
            }
        }
        let mut found = self.cpp_lookup_from(written, &parts, scopes, declared, &r, &visible)?;
        // Through a namespace alias a file it includes declares: `namespace al = one;`, `al::Item`.
        if parts.len() > 1 && !written.starts_with("::") && matches!(found, Lookup::Unknown) {
            if let Some(target) = self.cpp_namespace_alias(&place.file_path, &parts[0], place.line)? {
                let mut spelled: Vec<String> = target.split("::").filter(|part| !part.is_empty()).map(str::to_string).collect();
                spelled.extend_from_slice(&parts[1..]);
                found = self.cpp_lookup_from(&format!("::{}", spelled.join("::")), &spelled, Vec::new(), declared, &r, &visible)?;
            }
        }
        Ok(match found {
            Lookup::Found(node, exact) => Some(CppWrittenClass { node_id: node.id.clone(), exact }),
            Lookup::NoClass | Lookup::Unknown => None,
        })
    }

    /// The type `path` names in a class, its own or a base's, a segment at a time; the class an
    /// alias names, but for the last segment itself.
    fn cpp_member_type_of(&mut self, class_id: &str, path: &[String], r: &ResolveRefIn) -> Res<Option<Arc<KNode>>> {
        let Some(mut current) = self.node_by_id(class_id)? else { return Ok(None) };
        let mut site = r.clone().at(&current);
        site.from_node_id = current.id.clone();
        let included = self.namespace_visible_files(&site.file_path, "cpp")?;
        for (i, segment) in path.iter().enumerate() {
            if i > 0 {
                let Some(class) = self.cpp_expand_owner(&current, &site, 0, false, &included)? else { return Ok(None) };
                current = class;
            }
            let types = self.cpp_scope_types(&current.qualified_name, segment, &site, 0)?;
            let Some(found) = super::cpp_construction::pick(types.into_iter().filter(|n| included.contains(&n.file_path)).collect(), &current.file_path) else { return Ok(None) };
            current = found;
        }
        Ok(Some(current))
    }
}

#[cfg_attr(feature = "addon", napi)]
impl KernelResolver {
    /// The type the variable or member `name` is declared with where `r` reads it, as written, and
    /// the function or class that declares it.
    #[cfg_attr(feature = "addon", napi)]
    pub fn cpp_value_type(&mut self, name: String, r: ResolveRefIn) -> Result<Option<CppWrittenAlias>> {
        per_ref(&r, None, || match self.cpp_owned_receiver_declared(&name, &r)? {
            CppReceiverDeclared::As(text, node_id) => Ok(Some(CppWrittenAlias { text, node_id })),
            // (It hides a member of its name.)
            CppReceiverDeclared::Untyped => Ok(None),
            CppReceiverDeclared::Elsewhere => Ok(self.cpp_caller_member(&name, &r)?.map(|written| CppWrittenAlias { text: written.text, node_id: written.site.from_node_id })),
        }).or_else(settle)
    }

    /// What the alias `name` in scope at `r` is declared as.
    #[cfg_attr(feature = "addon", napi)]
    pub fn cpp_alias_written(&mut self, name: String, r: ResolveRefIn) -> Result<Option<CppWrittenAlias>> {
        per_ref(&r, None, || {
            let included = self.namespace_visible_files(&r.file_path, "cpp")?;
            let found = self.cpp_alias_declaration(&name, std::slice::from_ref(&name), &r, 0, &included)?;
            Ok(found.map(|(text, node, _)| CppWrittenAlias { text, node_id: node.id.clone() }))
        }).or_else(settle)
    }

    /// The type a class's member type `path` is: with `class`, the class it names.
    #[cfg_attr(feature = "addon", napi)]
    pub fn cpp_member_type(&mut self, class_id: String, path: Vec<String>, class: bool, r: ResolveRefIn) -> Result<Option<String>> {
        let found = per_ref(&r, None, || {
            let Some(found) = self.cpp_member_type_of(&class_id, &path, &r)? else { return Ok(None) };
            if !class { return Ok(Some(found)); }
            let mut site = r.clone().at(&found);
            site.from_node_id = found.id.clone();
            let included = self.namespace_visible_files(&site.file_path, "cpp")?;
            self.cpp_expand_owner(&found, &site, 0, false, &included)
        });
        found.map(|n| n.map(|n| n.id.clone())).or_else(settle)
    }

    /// The constructor of a class that takes `arity` arguments.
    #[cfg_attr(feature = "addon", napi)]
    pub fn cpp_constructor(&mut self, class_id: String, arity: i64, r: ResolveRefIn) -> Result<Option<String>> {
        let found = per_ref(&r, None, || {
            let Some(class) = self.node_by_id(&class_id)? else { return Ok(None) };
            self.match_cpp_constructor(&r.clone().naming(&format!("::{}::{}/{arity}", class.qualified_name, class.name), "calls"))
        });
        found.map(|c| c.map(|c| c.node.id.clone())).or_else(settle)
    }

    #[cfg_attr(feature = "addon", napi)]
    pub fn cpp_class_written(&mut self, written: String, place: CppPlace, declared: bool) -> Result<Option<CppWrittenClass>> {
        self.cpp_class_written_at(&written, &place, declared).or_else(settle)
    }

    /// The method `name` of the class, its own or inherited, that the call at `r` reaches.
    #[cfg_attr(feature = "addon", napi)]
    pub fn cpp_class_method(&mut self, class_id: String, name: String, r: ResolveRefIn) -> Result<Option<String>> {
        let found = per_ref(&r, None, || {
            let Some(class) = self.node_by_id(&class_id)? else { return Ok(None) };
            self.cpp_method_of(&class, &name, &r, 0, &mut HashSet::new())
        });
        found.map(|n| n.map(|n| n.id.clone())).or_else(settle)
    }

    /// The template arguments the call at `r` writes, `Foo` of `f<Foo>(x)`; empty when it leaves them to be deduced.
    #[cfg_attr(feature = "addon", napi)]
    pub fn cpp_written_arguments(&mut self, r: ResolveRefIn) -> Vec<String> {
        self.cpp_call_template_arguments(&r).unwrap_or_default()
    }

    /// The type each argument of the call of `name` at `r` is written with where it is declared; ""
    /// for a literal or one not known.
    #[cfg_attr(feature = "addon", napi)]
    pub fn cpp_argument_types(&mut self, name: String, r: ResolveRefIn) -> Result<Vec<String>> {
        let types = per_ref(&r, None, || self.cpp_call_argument_types(&name, &r)).or_else(settle)?;
        Ok(types.unwrap_or_default().into_iter().map(|ty| match ty { Some(CppArgument::Type { text, .. }) => text, _ => String::new() }).collect())
    }

    #[cfg_attr(feature = "addon", napi)]
    pub fn cpp_namespace_frames(&mut self, file_path: String) -> Result<Vec<CppNamespaceFrame>> {
        let frames = self.namespace_frames(&file_path).map(|frames| frames.into_iter().map(|(start, end, path)| CppNamespaceFrame { start, end, path }).collect());
        frames.or_else(settle)
    }
}

fn settle<T>(halt: Halt) -> Result<T> {
    let Halt::Napi(error) = halt;
    Err(error)
}
