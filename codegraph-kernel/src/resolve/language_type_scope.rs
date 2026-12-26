//! Visibility of types and library-owned declarations reached by bare names.
use super::*;

#[derive(Default)]
pub(crate) struct LanguageTypeScope {
    pub(super) package: String,
    namespaces: Vec<String>,
    pub(super) imports: HashSet<String>,
    pub(super) demand: HashSet<String>,
    package_object: Option<String>,
    has_package_object: bool,
}
pub(super) fn visible_type(kind: &str) -> bool {
    matches!(
        kind,
        "class"
            | "struct"
            | "interface"
            | "trait"
            | "enum"
            | "record"
            | "annotation"
            | "type_alias"
            | "protocol"
            | "union"
    )
}
pub(super) type ScalaBlockScope = (Rc<SourceFile>, Option<(i64, i64)>);

impl KernelResolver {
    pub(super) fn language_file_scope(&mut self, file: &str, language: &str) -> Res<Rc<LanguageTypeScope>> {
        if let Some(hit) = self.language_type_scope_memo.get(file) {
            return Ok(hit.clone());
        }
        let source = self
            .read_file(file)
            .map(|f| super::awaited::strip_ts_comments(f.text()))
            .unwrap_or_default();
        let mut scope = LanguageTypeScope::default();
        let packages: Vec<_> = re!(r"(?m)^\s*package\s+([\w.]+)\s*;?\s*$")
            .captures_iter(&source)
            .map(|m| m[1].to_string())
            .collect();
        scope.package = packages.join(".");
        if language == "scala" {
            scope.has_package_object = re!(r"\bpackage\s+object\b").is_match(&source);
            scope.package_object = re!(r"(?m)^\s*package\s+object\s+([\w$]+)")
                .captures(&source)
                .map(|m| {
                    if scope.package.is_empty() {
                        m[1].to_string()
                    } else {
                        format!("{}.{}", scope.package, &m[1])
                    }
                });
        }
        for m in re!(r"(?m)^\s*import\s+(?:static\s+)?([\w.$]+?)(\.\*)?\s*;").captures_iter(&source)
        {
            if m.get(2).is_some() {
                scope.demand.insert(m[1].to_string());
            } else {
                scope.imports.insert(m[1].to_string());
            }
        }
        if language == "csharp" {
            scope.namespaces = re!(r"(?m)^\s*namespace\s+([\w.]+)")
                .captures_iter(&source)
                .map(|m| m[1].to_string())
                .collect();
            scope.demand.extend(self.csharp_namespace_imports(file)?);
        }
        let scope = Rc::new(scope);
        self.language_type_scope_memo
            .insert(file.to_string(), scope.clone());
        Ok(scope)
    }

    fn csharp_namespace_imports(&mut self, file: &str) -> Res<HashSet<String>> {
        let mut imports = HashSet::new();
        let mut dir = pos_dirname(file).to_string();
        let project = self.csharp_project_of(&dir);
        loop {
            for entry in self.csharp_dir_entries(&dir) {
                if !entry.ends_with(".csproj") && !entry.ends_with(".props") {
                    continue;
                }
                let path = if dir.is_empty() {
                    entry
                } else {
                    format!("{dir}/{entry}")
                };
                let Some(source) = self.read_file(&path) else {
                    continue;
                };
                for m in re!(r#"(?i)<Using\s+Include\s*=\s*"([\w.]+)"([^>]*)>"#)
                    .captures_iter(source.text())
                {
                    if !re!(r#"(?i)\bStatic\s*=\s*"true""#).is_match(&m[2]) {
                        imports.insert(m[1].to_string());
                    }
                }
                if re!(r"(?i)<ImplicitUsings>\s*(?:enable|true)\s*</ImplicitUsings>")
                    .is_match(source.text())
                {
                    imports.extend(
                        [
                            "System",
                            "System.Collections.Generic",
                            "System.IO",
                            "System.Linq",
                            "System.Net.Http",
                            "System.Threading",
                            "System.Threading.Tasks",
                        ]
                        .into_iter()
                        .map(str::to_string),
                    );
                }
            }
            if dir.is_empty() {
                break;
            }
            dir = pos_dirname(&dir).to_string();
        }
        if let Some(globals) = self.csharp_namespace_globals_memo.get(&project) {
            imports.extend(globals.iter().cloned());
            return Ok(imports);
        }
        let files: Vec<_> = self
            .table()?
            .files
            .iter()
            .filter(|f| f.ends_with(".cs"))
            .cloned()
            .collect();
        let mut globals = HashSet::new();
        for candidate in files {
            if self.csharp_project_of(pos_dirname(&candidate)) != project {
                continue;
            }
            let Some(source) = self.read_file(&candidate) else {
                continue;
            };
            for m in re!(r"(?m)^\s*global\s+using\s+([\w.]+)\s*;")
                .captures_iter(&super::awaited::strip_ts_comments(source.text()))
            {
                globals.insert(m[1].to_string());
            }
        }
        imports.extend(globals.iter().cloned());
        self.csharp_namespace_globals_memo
            .insert(project, Rc::new(globals));
        Ok(imports)
    }

    /// Native type visibility guard shared by exact, fuzzy and final-hit paths.
    pub(super) fn language_type_visible(&mut self, n: &KNode, r: &ResolveRefIn) -> Res<bool> {
        if n.language != r.language {
            return Ok(true);
        }
        // (An object expression's `instantiates` names its supertype too.)
        if r.language == "kotlin" && (is_inheritance_ref(&r.reference_kind) || r.reference_kind == "instantiates") {
            return self.kotlin_supertype_visible(n, r);
        }
        if r.language == "scala" {
            if r.reference_kind == "references"
                && !r
                    .reference_name
                    .chars()
                    .any(|c| c.is_alphanumeric() || c == '_')
            {
                return Ok(
                    visible_type(&n.kind) || matches!(n.kind.as_str(), "module" | "namespace")
                );
            }
            if let Some((package, start, end)) = self.scala_package_object_of(n, r) {
                if n.file_path == r.file_path && start <= r.line && r.line <= end {
                    return Ok(true);
                }
                let here = self.language_file_scope(&r.file_path, "scala")?;
                if here.package == package || here.package.starts_with(&format!("{package}.")) {
                    return Ok(true);
                }
                let source = self
                    .read_file(&r.file_path)
                    .map(|f| super::awaited::strip_ts_comments(f.text()))
                    .unwrap_or_default();
                return Ok(re!(r"(?m)^\s*import\s+([\w.$]+)")
                    .captures_iter(&source)
                    .any(|m| m[1].starts_with(&format!("{package}."))));
            }
        }
        if r.language == "dart" && self.dart_unnamed_extension(n) {
            return Ok(false);
        }
        if r.language == "dart" && n.kind == "method" && !self.dart_same_library(&r.file_path, &n.file_path) {
            if let Some((owner, _)) = n.qualified_name.rsplit_once("::") {
                let decl = self.nodes_qualified_in_file(&n.file_path, owner)?.iter()
                    .find(|p| p.kind == "class" && p.qualified_name == owner).cloned();
                if decl.is_some_and(|decl| self.dart_unnamed_extension(&decl)) {
                    return Ok(false);
                }
            }
        }
        if !matches!(r.language.as_str(), "java" | "csharp")
            || !re!(r"^[A-Za-z_$][\w$]*$").is_match(&r.reference_name)
        {
            return Ok(true);
        }
        if r.language == "java" {
            return self.upstream_java_type_visible(n, r);
        }
        if !visible_type(&n.kind) {
            return Ok(true);
        }
        let scope = self.language_file_scope(&r.file_path, "csharp")?;
        let candidate_scope = self.language_file_scope(&n.file_path, "csharp")?;
        let fqn = n.qualified_name.replace("::", ".");
        if let Some(alias) = self.csharp_alias_at(&r.reference_name, r) {
            return Ok(alias == fqn);
        }
        let mut declaration_site = r.clone().at(n);
        declaration_site.column = n.start_column;
        let namespace = self
            .csharp_namespaces_at(&declaration_site)
            .unwrap_or_else(|| candidate_scope.namespaces.clone())
            .join(".");
        let own_namespaces = self
            .csharp_namespaces_at(r)
            .unwrap_or_else(|| scope.namespaces.clone())
            .join(".");
        let namespace_usings = self.csharp_namespace_usings_at(r);
        if !namespace.is_empty()
            && !scope.demand.contains(&namespace)
            && !namespace_usings.contains(&namespace)
            && own_namespaces != namespace
            && !own_namespaces.starts_with(&format!("{namespace}."))
        {
            return Ok(false);
        }
        self.nested_type_visible(n, r)
    }

    fn scala_package_object_of(
        &mut self,
        n: &KNode,
        r: &ResolveRefIn,
    ) -> Option<(String, i64, i64)> {
        if let Some(hit) = self.scala_package_object_membership_memo.get(&n.id) {
            return hit.clone();
        }
        let membership = self.scala_package_object_membership(n, r);
        self.scala_package_object_membership_memo
            .insert(n.id.clone(), membership.clone());
        membership
    }

    fn scala_package_object_membership(
        &mut self,
        n: &KNode,
        r: &ResolveRefIn,
    ) -> Option<(String, i64, i64)> {
        if !self
            .language_file_scope(&n.file_path, "scala")
            .ok()?
            .has_package_object
        {
            return None;
        }
        let source = self.read_file(&n.file_path)?;
        let mut site = r.clone().at(n);
        site.column = n.start_column;
        let tree = self.parsed_tree(&source, &site)?;
        let mut node = super::iteration::descendant_for_position(
            tree.root_node(),
            source.text(),
            (
                (n.start_line - 1).max(0) as usize,
                n.start_column.max(0) as usize,
            ),
        );
        loop {
            if node.kind() == "package_object" {
                let body = node.child_by_field_name("body")?;
                if (body.start_position().row as i64) < n.start_line
                    && n.end_line <= body.end_position().row as i64 + 1
                {
                    let package = self
                        .language_file_scope(&n.file_path, "scala")
                        .ok()?
                        .package_object
                        .clone()?;
                    return Some((
                        package,
                        body.start_position().row as i64 + 1,
                        body.end_position().row as i64 + 1,
                    ));
                }
                return None;
            }
            let parent = node.parent()?;
            node = parent;
        }
    }

    /// Directives at each enclosing namespace body, innermost first, then the file scope.
    /// The `using`s in force at a reference, innermost scope first. A scope's are
    /// read once: a file has as many references as it has lines to read them from.
    fn csharp_directive_scopes(&mut self, r: &ResolveRefIn) -> Option<CsharpUsings> {
        let source = self.read_file(&r.file_path)?;
        let tree = self.parsed_tree(&source, r)?;
        let mut node = super::iteration::descendant_for_position(
            tree.root_node(),
            source.text(),
            ((r.line - 1).max(0) as usize, r.column.max(0) as usize),
        );
        let mut scopes = Vec::new();
        loop {
            if matches!(
                node.kind(),
                "declaration_list" | "compilation_unit" | "file_scoped_namespace_declaration"
            ) {
                let known = source.csharp_directives.borrow().get(&node_span(node)).cloned();
                scopes.push(known.unwrap_or_else(|| {
                    let read = Rc::new(CsharpDirectives::of(node, source.text()));
                    source.csharp_directives.borrow_mut().insert(node_span(node), read.clone());
                    read
                }));
            }
            let Some(parent) = node.parent() else { break };
            node = parent;
        }
        Some(CsharpUsings(scopes))
    }

    pub(super) fn csharp_namespace_usings_at(&mut self, r: &ResolveRefIn) -> CsharpUsings {
        self.csharp_directive_scopes(r).unwrap_or_default()
    }

    /// Using aliases belong to their enclosing namespace body, then the file scope.
    pub(super) fn csharp_alias_at(&mut self, name: &str, r: &ResolveRefIn) -> Option<String> {
        let scopes = self.csharp_directive_scopes(r)?;
        let targets = scopes.0.iter().find_map(|scope| scope.aliases.get(name))?;
        if targets.len() == 1 { targets.iter().next().cloned() } else { None }
    }

    pub(super) fn csharp_alias_type_target(&mut self, r: &ResolveRefIn) -> Res<Option<KCand>> {
        if r.language != "csharp"
            || !(self.is_dotnet_type_ref(r)
                || matches!(
                    r.reference_kind.as_str(),
                    "extends" | "implements" | "type_of" | "returns"
                ))
        {
            return Ok(None);
        }
        let Some(target) = self.csharp_alias_at(&r.reference_name, r) else {
            return Ok(None);
        };
        let leaf = target.rsplit('.').next().unwrap_or(&target);
        let candidates = self.nodes_by_name(leaf)?;
        let node = candidates
            .iter()
            .find(|n| {
                n.language == "csharp"
                    && visible_type(&n.kind)
                    && n.qualified_name.replace("::", ".") == target
            })
            .cloned();
        Ok(node.map(|node| KCand {
            node,
            confidence: 0.9,
            resolved_by: "import",
        }))
    }

    pub(super) fn csharp_namespaces_at(&mut self, r: &ResolveRefIn) -> Option<Vec<String>> {
        let source = self.read_file(&r.file_path)?;
        let tree = self.parsed_tree(&source, r)?;
        let mut node = super::iteration::descendant_for_position(
            tree.root_node(),
            source.text(),
            ((r.line - 1).max(0) as usize, r.column.max(0) as usize),
        );
        let mut names = Vec::new();
        loop {
            if matches!(
                node.kind(),
                "namespace_declaration" | "file_scoped_namespace_declaration"
            ) {
                if let Some(name) = node.child_by_field_name("name") {
                    names.push(source.text()[name.start_byte()..name.end_byte()].to_string());
                }
            }
            let Some(parent) = node.parent() else { break };
            node = parent;
        }
        names.reverse();
        if names.is_empty() {
            for declaration in super::iteration::named_children(tree.root_node()) {
                if declaration.kind() == "file_scoped_namespace_declaration" {
                    if let Some(name) = declaration.child_by_field_name("name") {
                        names.push(source.text()[name.start_byte()..name.end_byte()].to_string());
                    }
                }
            }
        }
        Some(names)
    }

    /// The Java types a supertype `name` in `from`'s header can mean: those its
    /// file has in reach (its own, its package's, imported) when it has any,
    /// else every type of the name. elasticsearch's `InternalGeoGrid
    /// implements GeoGrid` is its own package's interface, and so inherits
    /// nothing from a record `GeoGrid` nested in another package.
    fn java_supertype_decls(&mut self, name: &str, from: &KNode) -> Res<Vec<Arc<KNode>>> {
        let all: Vec<Arc<KNode>> = self
            .nodes_by_name(name)?
            .iter()
            .filter(|t| t.language == "java" && visible_type(&t.kind))
            .cloned()
            .collect();
        if all.len() < 2 {
            return Ok(all);
        }
        let here = self.language_file_scope(&from.file_path, "java")?;
        let mut in_reach: Vec<Arc<KNode>> = Vec::new();
        for t in &all {
            if t.file_path == from.file_path {
                in_reach.push(t.clone());
                continue;
            }
            let scope = self.language_file_scope(&t.file_path, "java")?;
            let pkg = scope.package.clone();
            if pkg == here.package {
                in_reach.push(t.clone());
                continue;
            }
            let segs: Vec<&str> = t.qualified_name.split("::").collect();
            let path: Vec<&str> = if !pkg.is_empty() && segs.first() == Some(&pkg.as_str()) {
                segs[1..].to_vec()
            } else {
                segs.clone()
            };
            let fqn = std::iter::once(pkg.as_str())
                .chain(path.iter().copied())
                .filter(|p| !p.is_empty())
                .collect::<Vec<_>>()
                .join(".");
            let owner_fqn = fqn.rsplit_once('.').map(|(o, _)| o.to_string()).unwrap_or_default();
            let outer_import = if path.len() > 1 {
                std::iter::once(pkg.as_str())
                    .chain(std::iter::once(path[0]))
                    .filter(|p| !p.is_empty())
                    .collect::<Vec<_>>()
                    .join(".")
            } else {
                String::new()
            };
            if here.imports.contains(&fqn)
                || here.demand.contains(&owner_fqn)
                || (!outer_import.is_empty() && here.imports.contains(&outer_import))
            {
                in_reach.push(t.clone());
            }
        }
        Ok(if in_reach.is_empty() { all } else { in_reach })
    }

    fn type_ancestor_names(&mut self, n: &KNode) -> Res<Rc<HashSet<String>>> {
        if let Some(hit) = self.language_type_ancestors_memo.get(&n.qualified_name) {
            return Ok(hit.clone());
        }
        let mut seen = HashSet::new();
        let mut queue = VecDeque::from([n.qualified_name.clone()]);
        while seen.len() < 60 {
            let Some(qn) = queue.pop_front() else { break };
            let decls: Vec<_> = self
                .nodes_by_qualified_name(&qn)?
                .iter()
                .filter(|d| d.language == n.language && visible_type(&d.kind))
                .cloned()
                .collect();
            for decl in decls {
                let Some(source) = self.read_file(&decl.file_path) else {
                    continue;
                };
                let from = (decl.start_line - 1).max(0) as usize;
                let to = ((decl.start_line + 6).max(0) as usize).min(source.len());
                let header =
                    super::call_shape::flat_head(&source[from.min(to)..to].join(" "), false);
                let clause = if n.language == "java" {
                    re!(r"\b(?:extends|implements)\b(.*)")
                        .captures(&header)
                        .map(|m| m[1].to_string())
                } else {
                    header
                        .split_once(':')
                        .map(|(_, tail)| tail.split("where").next().unwrap_or("").to_string())
                };
                for base in clause.unwrap_or_default().split(',') {
                    for name in re!(r"[A-Za-z_$][\w$]*")
                        .find_iter(base)
                        .map(|m| m.as_str())
                        .filter(|name| !matches!(*name, "extends" | "implements"))
                    {
                        if !seen.insert(name.to_string()) {
                            continue;
                        }
                        let bases: Vec<Arc<KNode>> = if n.language == "java" {
                            self.java_supertype_decls(name, &decl)?
                        } else {
                            self.nodes_by_name(name)?
                                .iter()
                                .filter(|d| d.language == n.language && visible_type(&d.kind))
                                .cloned()
                                .collect()
                        };
                        queue.extend(bases.iter().map(|d| d.qualified_name.clone()));
                    }
                }
            }
        }
        let seen = Rc::new(seen);
        self.language_type_ancestors_memo
            .insert(n.qualified_name.clone(), seen.clone());
        Ok(seen)
    }

    fn nested_type_visible(&mut self, n: &KNode, r: &ResolveRefIn) -> Res<bool> {
        let Some((owner, _)) = n.qualified_name.rsplit_once("::") else {
            return Ok(true);
        };
        let owner_node = self
            .nodes_qualified_in_file(&n.file_path, owner)?
            .iter()
            .find(|p| p.qualified_name == owner && visible_type(&p.kind))
            .cloned();
        let Some(owner_node) = owner_node else {
            return Ok(true);
        };
        let enclosing: Vec<_> = self
            .nodes_around(&r.file_path, r.line)?
            .iter()
            .filter(|p| visible_type(&p.kind) && p.start_line <= r.line && p.end_line >= r.line)
            .cloned()
            .collect();
        for parent in enclosing {
            if parent.qualified_name == owner
                || parent.qualified_name.starts_with(&format!("{owner}::"))
                || self
                    .type_ancestor_names(&parent)?
                    .contains(&owner_node.name)
            {
                return Ok(true);
            }
            if let Some(anonymous) = re!(r"<([A-Za-z_$][\w$]*)\$anon@\d+>").captures(&parent.name) {
                if anonymous[1] == owner_node.name {
                    return Ok(true);
                }
                for base in self
                    .nodes_by_name(&anonymous[1])?
                    .iter()
                    .filter(|n| n.language == "java" && visible_type(&n.kind))
                {
                    if self.type_ancestor_names(base)?.contains(&owner_node.name) {
                        return Ok(true);
                    }
                }
            }
        }
        Ok(false)
    }

    fn upstream_java_type_visible(&mut self, n: &KNode, r: &ResolveRefIn) -> Res<bool> {
        if n.kind == "method" && r.reference_kind != "calls" {
            if let Some((owner, _)) = n.qualified_name.rsplit_once("::") {
                if super::call_shape::owner(n) == Some(n.name.as_str()) {
                    let ty = self
                        .nodes_qualified_in_file(&n.file_path, owner)?
                        .iter()
                        .find(|p| p.qualified_name == owner && visible_type(&p.kind))
                        .cloned();
                    if let Some(ty) = ty {
                        return self.upstream_java_type_visible(&ty, r);
                    }
                }
            }
        }
        if !visible_type(&n.kind) && n.kind != "enum_member" {
            return Ok(true);
        }
        let here = self.language_file_scope(&r.file_path, "java")?;
        let candidate = self.language_file_scope(&n.file_path, "java")?;
        let mut fqn = n.qualified_name.replace("::", ".");
        if !candidate.package.is_empty() && !fqn.starts_with(&format!("{}.", candidate.package)) {
            fqn = format!("{}.{}", candidate.package, fqn);
        }
        let owner_fqn = fqn.rsplit_once('.').map(|(owner, _)| owner).unwrap_or("");
        // One reference is asked about every candidate of its name: read and
        // split its line once (javaNameRead).
        let line = self.ref_line(r).line.clone();
        let qualifier = Self::cached_regex(&format!(
            r"([A-Za-z_$][\w$.]*)\s*\.\s*(?:@[\w.]+(?:\([^)]*\))?\s+)*{}\b",
            regex::escape(&r.reference_name)
        ))?;
        if qualifier
            .captures_iter(&line)
            .any(|m| &m[1] == owner_fqn || owner_fqn.ends_with(&format!(".{}", &m[1])))
        {
            return Ok(true);
        }
        // Through a package it is that package's: `java.io.Reader` is no
        // `Writeable.Reader` the class inherits.
        if self
            .java_qualifier_before(r)
            .is_some_and(|w| w.chars().next().is_some_and(|c| c.is_ascii_lowercase()))
        {
            return Ok(false);
        }
        if n.kind == "enum_member" {
            return Ok(n.file_path == r.file_path
                || Self::cached_regex(&format!(
                    r"\bcase\b[^:;]*\b{}\b",
                    regex::escape(&r.reference_name)
                ))?
                .is_match(&line)
                || here.imports.contains(&fqn)
                || here.demand.contains(owner_fqn));
        }
        if here.imports.contains(&fqn) || here.demand.contains(owner_fqn) {
            return Ok(true);
        }
        let owner = n.qualified_name.rsplit_once("::").map(|(owner, _)| owner);
        let nested = owner.is_some_and(|owner| {
            self.nodes_qualified_in_file(&n.file_path, owner).is_ok_and(|nodes| {
                nodes
                    .iter()
                    .any(|p| p.qualified_name == owner && visible_type(&p.kind))
            })
        });
        if !nested {
            return Ok(n.file_path == r.file_path
                || candidate.package == here.package
                || here.demand.contains(&candidate.package));
        }
        if re!(r"\.\s*new\s+").is_match(&line) {
            return Ok(true);
        }
        // What is written right before this very reference decides, not what
        // the line holds elsewhere: `java.io.Reader` is no `Writeable.Reader`
        // the class inherits, and `Bucket.Reader` is the one nested in Bucket.
        if let Some(written) = self.java_qualifier_before(r) {
            if self.java_nested_in_qualifier(&r.reference_name, &written)? {
                return Ok(false);
            }
        }
        self.nested_type_visible(n, r)
    }

    /// What's written right before this very reference, when its column is on
    /// the name: `java.util`, `Bucket`.
    fn java_qualifier_before(&mut self, r: &ResolveRefIn) -> Option<String> {
        let read = self.ref_line(r);
        if !read.at.starts_with(&r.reference_name) {
            return None;
        }
        // A type annotation may sit between (jsoup's `Range.@Nullable Spans`).
        let flat = re!(r"([A-Za-z_$][\w$.]*)\s*\.\s*(?:@[\w.]+(?:\([^)]*\))?\s*)*$");
        // Walk back over as much of the line as the pattern can need.
        let before = &read.before;
        let start = super::names::js_unit_to_byte(before, (r.column.max(0) as usize).saturating_sub(240));
        flat.captures(&before[start..]).map(|m| m[1].to_string())
    }

    /// Whether a type of `name` is nested in the type `qualifier` ends in.
    fn java_nested_in_qualifier(&mut self, name: &str, qualifier: &str) -> Res<bool> {
        let owner = qualifier.rsplit('.').next().unwrap_or(qualifier).to_string();
        Ok(self.nodes_by_name(name)?.iter().any(|n| {
            if n.language != "java" || !visible_type(&n.kind) {
                return false;
            }
            let segs: Vec<&str> = n.qualified_name.split("::").collect();
            segs.len() > 1 && segs[segs.len() - 2] == owner
        }))
    }

    /// matchDottedSupertype (name-matcher.ts): a supertype written through its
    /// enclosing type — Java's `class Named extends Outer.Inner`, `implements
    /// Api.Listener` or `new Api.Listener() {…}`, Kotlin's `class K :
    /// Outer.Inner()` or `object : Api.Listener`, C#'s `class N :
    /// Outer.IListener` — or in full (`com.x.Outer.Inner`). The index names a
    /// nested type `p::Outer::Inner`, so the written path is the tail of its
    /// qualified name. A path not written in full must start at a type the
    /// file can name: in its own file, package or namespace, or one it imports
    /// (C#: one its usings reach). Of several, the one closest to the file in
    /// the tree, or none when two are as close. `None` when no project type
    /// has the path (a library supertype), for the other strategies to look at;
    /// `Some(None)` is a verdict of no answer.
    pub(super) fn match_dotted_supertype(&mut self, r: &ResolveRefIn) -> Res<Option<Option<KCand>>> {
        // A Kotlin object expression's `instantiates` names its supertype as written too.
        if !matches!(r.language.as_str(), "java" | "kotlin" | "csharp")
            || !(is_inheritance_ref(&r.reference_kind) || (r.language == "kotlin" && r.reference_kind == "instantiates"))
        {
            return Ok(None);
        }
        let written: String = re!(r"<[^<>]*(?:<[^<>]*>[^<>]*)*>")
            .replace_all(&r.reference_name, "")
            .chars()
            .filter(|c| !c.is_whitespace())
            .collect();
        if !re!(r"^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$").is_match(&written) {
            return Ok(None);
        }
        let parts: Vec<&str> = written.split('.').collect();
        let tail = format!(".{written}");
        let candidates: Vec<Arc<KNode>> = self
            .nodes_by_name(parts[parts.len() - 1])?
            .iter()
            .filter(|n| {
                if !matches!(n.kind.as_str(), "class" | "interface" | "struct" | "trait" | "enum")
                    || !same_language_family(&n.language, &r.language)
                    || n.id == r.from_node_id
                {
                    return false;
                }
                let dotted = n.qualified_name.replace("::", ".");
                dotted == written || dotted.ends_with(&tail)
            })
            .cloned()
            .collect();
        if candidates.is_empty() {
            return Ok(None);
        }
        let mut visible: Vec<Arc<KNode>> = Vec::new();
        for n in candidates {
            let ok = if n.qualified_name.replace("::", ".") == written || n.file_path == r.file_path {
                true
            } else {
                // The type the written path starts at: `p::Outer` for `p::Outer::Inner`.
                let segments: Vec<&str> = n.qualified_name.split("::").collect();
                let root_qn = segments[..segments.len().saturating_sub(parts.len() - 1)].join("::");
                let pkg = root_qn.split_once("::").map_or("", |(pkg, _)| pkg).to_string();
                let root_fqn = root_qn.replace("::", ".");
                match r.language.as_str() {
                    "java" => {
                        let scope = self.language_file_scope(&r.file_path, "java")?;
                        scope.package == pkg || scope.imports.contains(&root_fqn) || scope.demand.contains(&pkg)
                    }
                    "kotlin" => {
                        let scope = self.kotlin_file_scope(&r.file_path);
                        scope.pkg == pkg || scope.imports.contains(&root_fqn) || scope.stars.contains(&pkg)
                    }
                    _ => {
                        let root = self
                            .nodes_by_qualified_name(&root_qn)?
                            .iter()
                            .find(|p| matches!(p.kind.as_str(), "class" | "interface" | "struct" | "trait" | "enum"))
                            .cloned();
                        match root {
                            Some(root) => self.csharp_type_visible_from(&root, parts[0], r),
                            None => false,
                        }
                    }
                }
            };
            if ok {
                visible.push(n);
            }
        }
        if visible.is_empty() {
            return Ok(Some(None));
        }
        let mut chosen = visible[0].clone();
        if visible.len() > 1 {
            let from_dirs: Vec<&str> = {
                let mut d: Vec<&str> = r.file_path.split('/').collect();
                d.pop();
                d
            };
            let closeness = |n: &KNode| -> usize {
                let mut dirs: Vec<&str> = n.file_path.split('/').collect();
                dirs.pop();
                dirs.iter().zip(from_dirs.iter()).take_while(|(a, b)| a == b).count()
            };
            let mut ranked: Vec<(usize, Arc<KNode>)> = visible.iter().map(|n| (closeness(n), n.clone())).collect();
            ranked.sort_by_key(|c| std::cmp::Reverse(c.0));
            if ranked[0].0 == ranked[1].0 {
                return Ok(Some(None));
            }
            chosen = ranked[0].1.clone();
        }
        Ok(Some(Some(KCand { node: chosen, confidence: 0.9, resolved_by: "qualified-name" })))
    }

    /// isCsharpTypeVisible (name-matcher.ts) for a type named `name` at `r`: a
    /// using alias names exactly its target; else `ns::Type` is visible from a
    /// file whose own namespaces cover `ns` or whose usings name it.
    fn csharp_type_visible_from(&mut self, n: &KNode, name: &str, r: &ResolveRefIn) -> bool {
        let Some((ns, rest)) = n.qualified_name.split_once("::") else { return true };
        if let Some(aliased) = self.csharp_alias_at(name, r) {
            return aliased == format!("{ns}.{}", rest.replace("::", "."));
        }
        let own = self.csharp_namespaces_at(r).unwrap_or_default();
        if own.iter().any(|o| o == ns || o.starts_with(&format!("{ns}."))) {
            return true;
        }
        self.csharp_namespace_usings_at(r).contains(ns)
    }

    pub(super) fn java_outside_import(&mut self, r: &ResolveRefIn) -> Res<bool> {
        if !matches!(r.language.as_str(), "java" | "kotlin") || r.reference_kind == "imports" {
            return Ok(false);
        }
        let name = r.reference_name.split('.').next().unwrap_or("");
        let mapping = self
            .import_mappings(&r.file_path)?
            .named(&name)
            .find(|m| m.local_name == name)
            .cloned();
        let Some(mapping) = mapping else {
            return Ok(false);
        };
        let call = r.reference_kind == "calls" && name == r.reference_name;
        if self.nodes_named_in_file(&r.file_path, name)?.iter().any(|n| {
            n.name == name
                && if call {
                    matches!(n.kind.as_str(), "method" | "function")
                } else {
                    visible_type(&n.kind)
                }
        }) {
            return Ok(false);
        }
        // A static import from a default-package project type has no namespace row.
        let root = mapping.source.split('.').next().unwrap_or("");
        if self.nodes_by_name(root)?.iter().any(|n| {
            matches!(n.language.as_str(), "java" | "kotlin" | "scala") && visible_type(&n.kind) && {
                let qn = n.qualified_name.replace("::", ".");
                mapping.source == qn || mapping.source.starts_with(&format!("{qn}."))
            }
        }) {
            return Ok(false);
        }
        if self.language_jvm_packages.is_none() {
            let packages = {
                let mut stmt = self.conn()?.prepare("SELECT DISTINCT qualified_name FROM nodes WHERE kind = 'namespace' AND language IN ('java', 'kotlin', 'scala')").map_err(|e| Error::from_reason(e.to_string()))?;
                let rows = stmt
                    .query_map([], |row| row.get::<_, String>(0))
                    .map_err(|e| Error::from_reason(e.to_string()))?;
                rows.collect::<rusqlite::Result<HashSet<_>>>()
                    .map_err(|e| Error::from_reason(e.to_string()))?
            };
            self.language_jvm_packages = Some(packages);
        }
        Ok(!self
            .language_jvm_packages
            .as_ref()
            .unwrap()
            .iter()
            .any(|package| mapping.source.starts_with(&format!("{package}."))))
    }

    pub(super) fn dart_receiver_names_owner(
        &mut self,
        receiver: &str,
        method: &KNode,
    ) -> Res<bool> {
        if method.language == "dart" {
            if let Some((owner, _)) = method.qualified_name.rsplit_once("::") {
                let declaration = self
                    .nodes_qualified_in_file(&method.file_path, owner)?
                    .iter()
                    .find(|n| n.qualified_name == owner && n.kind == "class")
                    .cloned();
                if let Some(declaration) = declaration {
                    if let Some(source) = self.read_file(&declaration.file_path) {
                        let from = (declaration.start_line - 1).max(0) as usize;
                        let to = ((declaration.start_line + 12).max(0) as usize).min(source.len());
                        let text = source[from.min(to)..to].join(" ");
                        if let Some(on) =
                            re!(r"\bextension\s+\w*\s*(?:<[^>]*>)?\s*on\s+([\w<>, ?]+?)\s*\{")
                                .captures(&text)
                        {
                            let ty: String =
                                on[1].chars().filter(|c| !"<>, ?".contains(*c)).collect();
                            let mut synthetic = method.clone();
                            synthetic.qualified_name = format!("{ty}::{}", method.name);
                            return Ok(super::method_call::shares_receiver_word(
                                receiver, &synthetic,
                            ));
                        }
                    }
                }
            }
        }
        Ok(super::method_call::shares_receiver_word(receiver, method))
    }

    /// Scala block declarations are visible only while their owning AST block is live.
    pub(super) fn scala_block_reachable(&mut self, n: &KNode, r: &ResolveRefIn) -> bool {
        if n.language != "scala" || !matches!(n.kind.as_str(), "field" | "variable" | "constant") {
            return true;
        }
        let Some(source) = self.read_file(&n.file_path) else {
            return true;
        };
        if let Some((cached_source, scope)) = self.scala_block_scope_memo.get(&n.id) {
            if Rc::ptr_eq(cached_source, &source) {
                return scope.is_none_or(|(start, end)| {
                    n.file_path == r.file_path && start <= r.line && r.line <= end
                });
            }
        }
        let scope = self.scala_block_scope(n, r, &source);
        self.scala_block_scope_memo
            .insert(n.id.clone(), (source, scope));
        scope.is_none_or(|(start, end)| {
            n.file_path == r.file_path && start <= r.line && r.line <= end
        })
    }

    fn scala_block_scope(
        &mut self,
        n: &KNode,
        r: &ResolveRefIn,
        source: &Rc<SourceFile>,
    ) -> Option<(i64, i64)> {
        let mut site = r.clone().at(n);
        site.column = n.start_column;
        site.language = n.language.clone();
        let tree = self.parsed_tree(source, &site)?;
        let mut node = super::iteration::descendant_for_position(
            tree.root_node(),
            source.text(),
            (
                (n.start_line - 1).max(0) as usize,
                n.start_column.max(0) as usize,
            ),
        );
        while let Some(parent) = node.parent() {
            if parent.kind() == "block"
                || matches!(parent.kind(), "function_definition" | "lambda_expression")
            {
                let start = parent.start_position().row as i64 + 1;
                let end = parent.end_position().row as i64 + 1;
                return Some((start, end));
            }
            if matches!(
                parent.kind(),
                "class_definition" | "object_definition" | "trait_definition"
            ) {
                return None;
            }
            node = parent;
        }
        None
    }
}

/// The `using`s one C# scope is headed by: the namespaces it opens, and each
/// alias with what it is declared as.
#[derive(Default)]
pub(super) struct CsharpDirectives {
    namespaces: HashSet<String>,
    aliases: HashMap<String, HashSet<String>>,
}

impl CsharpDirectives {
    fn of(scope: tree_sitter::Node<'_>, text: &str) -> Self {
        let mut read = Self::default();
        for directive in super::iteration::named_children(scope) {
            if directive.kind() != "using_directive" {
                continue;
            }
            let text = &text[directive.byte_range()];
            if let Some(imported) = re!(r"^\s*(?:global\s+)?using\s+(?:global::)?([\w.]+)\s*;").captures(text) {
                read.namespaces.insert(imported[1].to_string());
            }
            if let Some(alias) = re!(r"^\s*(?:global\s+)?using\s+([A-Za-z_]\w*)\s*=\s*(?:global::)?([\w.]+)\s*(?:<[^;>]*>)?\s*;").captures(text) {
                read.aliases.entry(alias[1].to_string()).or_default().insert(alias[2].to_string());
            }
        }
        read
    }
}

/// The `using`s of the scopes around a place, innermost first.
#[derive(Default)]
pub(super) struct CsharpUsings(Vec<Rc<CsharpDirectives>>);

impl CsharpUsings {
    pub(super) fn contains(&self, namespace: &str) -> bool {
        self.0.iter().any(|scope| scope.namespaces.contains(namespace))
    }
}
