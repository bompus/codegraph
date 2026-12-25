//! C++ name lookups for the template-instantiation synthesizer
//! (src/resolution/cpp-template-instantiations.ts), which reads where templates
//! are written and asks here what the names there mean.
use super::cpp_aliases::type_segments;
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
}

#[cfg_attr(feature = "addon", napi)]
impl KernelResolver {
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
