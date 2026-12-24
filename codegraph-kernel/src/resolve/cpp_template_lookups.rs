//! C++ name lookups for the template-instantiation synthesizer
//! (src/resolution/cpp-template-instantiations.ts), which reads where templates
//! are written and asks here what the names there mean.
use super::cpp_aliases::type_segments;
use super::cpp_construction::Lookup;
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
        let scopes = (!place.scope.is_empty()).then(|| place.scope.clone());
        let global = written.trim_start().starts_with("::");
        Ok(match self.cpp_lookup_from(written, &parts, global, scopes, declared, &r, &visible)? {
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
