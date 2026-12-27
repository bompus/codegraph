//! Java receiver types read from their declarations: a written package or
//! outer class, a chain of fields, and a library type, which gets no guess.
use super::*;

/// A Java receiver type the project declares.
#[derive(Clone)]
pub(super) struct JavaTypeRef {
    /// The class chain `resolve_method_on_type` matches (`Http::Cookie`).
    pub name: String,
    /// The declaration an import or a written package pins, when one does.
    pub decl: Option<Arc<KNode>>,
}

/// What a Java receiver's declaration says: a project type, or a type the
/// project does not declare (a library class, or a field reached through
/// one), which the caller refuses to answer by name alone.
pub(super) enum JavaDeclared {
    Type(JavaTypeRef),
    External,
}

/// Kinds a Java type declaration can have.
fn java_type_kind(kind: &str) -> bool {
    matches!(
        kind,
        "class" | "interface" | "enum" | "struct" | "trait" | "record"
    )
}

/// javac's last step in looking a simple type name up: the on-demand imports.
const ON_DEMAND: u8 = 3;

/// A Java type's fully qualified name, `com.x.b.Util` for `com.x.b::Util`.
pub(super) fn java_type_fqn(n: &KNode) -> String {
    n.qualified_name.replace("::", ".")
}

impl KernelResolver {
    /// `javaTypeName`: a Java type as written (`Foo`, `java.util.List<Foo>`,
    /// `Map.Entry<K, V>`, `play.api.mvc.BodyParser<B>`, `Foo[]`), type
    /// arguments and array markers dropped. The class chain is joined with
    /// `::` (`Map::Entry`), so a nested type is never taken for a same-named
    /// type nested elsewhere, and a package written in source stays in front
    /// of it, dotted (`play.api.mvc.BodyParser`), for `java_type_ref` to pin
    /// the declaration with. `None` for a primitive.
    pub(super) fn java_type_name(raw: &str) -> Option<String> {
        let mut ty = raw.to_string();
        loop {
            let next = re!(r"<[^<>]*>").replace_all(&ty, "").to_string();
            if next == ty {
                break;
            }
            ty = next;
        }
        let ty = re!(r"\[\s*\]").replace_all(&ty, "").to_string();
        let ty = re!(r"\.\.\.$").replace(&ty, "").to_string();
        let ty: String = ty.chars().filter(|c| !c.is_whitespace()).collect();
        let segments: Vec<&str> = ty.split('.').filter(|s| !s.is_empty()).collect();
        let class_segment = re!(r"^[A-Z][A-Za-z0-9_$]*$");
        let mut first = segments.len();
        while first > 0 && class_segment.is_match(segments[first - 1]) {
            first -= 1;
        }
        let chain = segments[first..].join("::");
        if chain.is_empty() || NON_TYPE_RECEIVER_TOKENS.contains(chain.as_str()) {
            return None;
        }
        let pkg = segments[..first].join(".");
        Some(if pkg.is_empty() {
            chain
        } else {
            format!("{pkg}.{chain}")
        })
    }

    /// The declared type of a Java/Kotlin field node, read from its signature
    /// ("<TypeName> <fieldName>", set by the extractor): generics, a dotted
    /// package and array/varargs markers stripped — for Java, in
    /// `java_type_name`'s form, which keeps a written package and outer
    /// class. `None` for a primitive or a field without a signature.
    pub(super) fn field_signature_type(field: &KNode) -> Option<String> {
        let sig = field.signature.as_deref()?;
        // slice(0, lastIndexOf(name)) — a -1 index drops the last UTF-16 unit.
        let before = match sig.rfind(field.name.as_str()) {
            Some(i) => &sig[..i],
            None => super::names::js_prefix(sig, super::names::utf16_len(sig).saturating_sub(1)),
        };
        let type_raw = before.trim();
        if type_raw.is_empty() {
            return None;
        }
        if field.language == "java" {
            return Self::java_type_name(type_raw);
        }
        let no_generics = re!(r"<[^>]*>").replace_all(type_raw, "");
        let no_array = re!(r"\[\s*\]").replace_all(&no_generics, "").to_string();
        let no_varargs = re!(r"\.\.\.$").replace(&no_array, "");
        let last = no_varargs
            .split(|c: char| c == '.' || c.is_whitespace())
            .rfind(|s| !s.is_empty())?
            .to_string();
        if !last.chars().next().is_some_and(|c| c.is_ascii_uppercase()) {
            return None;
        }
        Some(last)
    }

    /// Java: the declared type of the field a receiver names — `mHandler`,
    /// `this.mHandler`, or `Outer.this.mHandler`. The field is looked up in
    /// the class enclosing the call and then in each class around it,
    /// tightest first, because an inner or anonymous class reads its outer
    /// classes' fields (`mHandler.post(...)` inside a `new Runnable() {…}`);
    /// `Outer.this.f` names the class to read. A `static final` field is
    /// indexed as a `constant`.
    pub(super) fn java_enclosing_field_type(
        &mut self,
        receiver: &str,
        r: &ResolveRefIn,
    ) -> Res<Option<String>> {
        let Some(m) = re!(r"^(?:(?:([A-Za-z0-9_$]+)\.)?this\.)?([A-Za-z0-9_$]+)$")
            .captures(receiver)
        else {
            return Ok(None);
        };
        let outer = m.get(1).map(|g| g.as_str().to_string());
        let field_name = m[2].to_string();
        let mut enclosing: Vec<Arc<KNode>> = self
            .nodes_around(&r.file_path, r.line)?
            .iter()
            .filter(|n| {
                matches!(n.kind.as_str(), "class" | "interface" | "enum")
                    && n.language == "java"
                    && n.start_line <= r.line
                    && n.end_line >= r.line
            })
            .cloned()
            .collect();
        enclosing.sort_by_key(|n| std::cmp::Reverse(n.start_line));
        let named = self.nodes_named_in_file(&r.file_path, &field_name)?;
        for cls in &enclosing {
            if outer.as_ref().is_some_and(|outer| &cls.name != outer) {
                continue;
            }
            let want = format!("{}::{}", cls.qualified_name, field_name);
            if let Some(field) = named.iter().find(|n| {
                matches!(n.kind.as_str(), "field" | "constant")
                    && n.name == field_name
                    && n.qualified_name == want
            }) {
                return Ok(Self::field_signature_type(field));
            }
            if outer.is_some() {
                return Ok(None);
            }
        }
        Ok(None)
    }

    /// JVM type declarations named `name` (Java, Kotlin or Scala).
    pub(super) fn jvm_type_decls(&mut self, name: &str) -> Res<Vec<Arc<KNode>>> {
        Ok(self
            .nodes_by_name(name)?
            .iter()
            .filter(|n| java_type_kind(&n.kind) && same_language_family(&n.language, "java"))
            .cloned()
            .collect())
    }

    /// Whether `decl` is the type one of `fqns` (an import, or a package
    /// written in source) names: the Java declaration of that qualified name
    /// or file, or a Scala / Kotlin one in that package's directory (their
    /// qualified names carry no package, and their files need not be named
    /// after the type).
    fn declares_jvm_fqn(decl: &KNode, fqns: &[String]) -> bool {
        let dotted = decl.qualified_name.replace("::", ".");
        let decl_path = decl.file_path.replace('\\', "/");
        let decl_file = re!(r"\.\w+$").replace(&decl_path, "").to_string();
        let decl_dir = decl_path
            .rfind('/')
            .map(|i| decl_path[..=i].to_string())
            .unwrap_or_default();
        fqns.iter().any(|fqn| {
            let fqn_path = fqn.replace('.', "/");
            if dotted == *fqn
                || decl_file == fqn_path
                || decl_file.ends_with(&format!("/{fqn_path}"))
            {
                return true;
            }
            let pkg_path = fqn_path
                .rfind('/')
                .map(|i| fqn_path[..=i].to_string())
                .unwrap_or_default();
            decl.language != "java"
                && !pkg_path.is_empty()
                && (decl_dir == pkg_path || decl_dir.ends_with(&format!("/{pkg_path}")))
        })
    }

    /// Whether Java file `file_path` can name `decl` by its simple name
    /// without importing it — for a type read from a declaration (a field's,
    /// a local's), where `language_type_visible` judges a name written at a
    /// reference. A Java qualified name reads `package::Outer::Inner`; a
    /// nested type is named that way only in its own file, in its own
    /// package (as `Outer.Inner`), or where its top-level class is imported.
    /// A top-level type of another package is also reachable through a
    /// wildcard import, which the import mappings do not list, so it counts
    /// as visible, and so does a Scala or Kotlin declaration, whose qualified
    /// name carries no package to check. A class also names the nested types
    /// of the classes it extends or implements.
    pub(super) fn is_java_type_nameable(
        &mut self,
        decl: &KNode,
        file_path: &str,
        r: &ResolveRefIn,
    ) -> Res<bool> {
        if decl.language != "java" || decl.file_path == file_path {
            return Ok(true);
        }
        let segments: Vec<&str> = decl.qualified_name.split("::").collect();
        let has_package = segments.len() > 1
            && segments[0]
                .chars()
                .next()
                .is_some_and(|c| c.is_ascii_lowercase());
        let class_chain = if has_package {
            &segments[1..]
        } else {
            &segments[..]
        };
        if class_chain.len() <= 1 {
            return Ok(true);
        }
        let pkg = if has_package { segments[0] } else { "" };
        let here = self.language_file_scope(file_path, "java")?;
        if pkg == here.package {
            return Ok(true);
        }
        let outer = if pkg.is_empty() {
            class_chain[0].to_string()
        } else {
            format!("{pkg}.{}", class_chain[0])
        };
        if self
            .import_mappings(file_path)?
            .iter()
            .any(|i| i.source == outer || i.source.starts_with(&format!("{outer}.")))
        {
            return Ok(true);
        }
        // `import play.mvc.Http.*;` names Http's nested types.
        let owner_dotted = segments[..segments.len() - 1].join(".");
        if here.demand.contains(&owner_dotted) {
            return Ok(true);
        }
        let ancestors = self.java_file_ancestors(file_path, r)?;
        let owner_qn = segments[..segments.len() - 1].join("::");
        Ok(self
            .nodes_by_qualified_name(&owner_qn)?
            .iter()
            .any(|o| ancestors.contains(&o.id)))
    }

    /// The Java classes and interfaces the classes of `file_path` extend or
    /// implement, up to five levels up.
    fn java_file_ancestors(
        &mut self,
        file_path: &str,
        r: &ResolveRefIn,
    ) -> Res<Rc<HashSet<String>>> {
        if let Some(hit) = self.java_file_ancestors_memo.get(file_path) {
            return Ok(hit.clone());
        }
        let classes: Vec<Arc<KNode>> = self
            .nodes_in_file(file_path)?
            .iter()
            .filter(|n| n.language == "java" && java_type_kind(&n.kind))
            .cloned()
            .collect();
        let mut seen: HashSet<String> = classes.iter().map(|c| c.id.clone()).collect();
        let mut ancestors: HashSet<String> = HashSet::new();
        let mut frontier = classes;
        for _depth in 0..5 {
            if frontier.is_empty() {
                break;
            }
            let mut next = Vec::new();
            for cls in &frontier {
                for sup in self.supertype_nodes(&cls.id)? {
                    if sup.language != "java"
                        || !java_type_kind(&sup.kind)
                        || !seen.insert(sup.id.clone())
                    {
                        continue;
                    }
                    ancestors.insert(sup.id.clone());
                    next.push(sup);
                }
            }
            frontier = next;
        }
        let _ = r;
        let ancestors = Rc::new(ancestors);
        self.java_file_ancestors_memo
            .insert(file_path.to_string(), ancestors.clone());
        Ok(ancestors)
    }

    /// What a Java type written in `file_path` (`java_type_name`'s form) is:
    /// a project type, or `None` for a library one (`Parcel`, `Context`,
    /// `List`), which none of the project's methods belongs to. It is a
    /// library type when the project declares no JVM type of its outer name;
    /// when an import, or a package written in source, names a type the
    /// project does not declare (`import java.util.Iterator` beside a project
    /// `UByteArray.Iterator`); when every project type of that name is one
    /// the file cannot name that way (a nested type of another package); or
    /// when a project class declares no nested type of the written name
    /// (`MyLayout.LayoutParams`, inherited from a library class). A short
    /// all-caps name (`T`, `VH`) is taken for a type parameter, whose bound
    /// may be a project type, and left alone.
    pub(super) fn java_type_ref(
        &mut self,
        written: &str,
        file_path: &str,
        r: &ResolveRefIn,
    ) -> Res<Option<JavaTypeRef>> {
        let chain_start = written.find("::");
        let head = chain_start.map(|i| &written[..i]).unwrap_or(written);
        let last_dot = head.rfind('.');
        let pkg = last_dot.map(|i| &head[..i]).unwrap_or("");
        let chain: Vec<&str> = written[last_dot.map(|i| i + 1).unwrap_or(0)..]
            .split("::")
            .filter(|s| !s.is_empty())
            .collect();
        let Some(outer) = chain.first().copied() else {
            return Ok(None);
        };
        if pkg.is_empty() && chain.len() == 1 && re!(r"^[A-Z][A-Z0-9]{0,2}$").is_match(outer) {
            return Ok(Some(JavaTypeRef {
                name: outer.to_string(),
                decl: None,
            }));
        }
        let decls = self.jvm_type_decls(outer)?;
        if decls.is_empty() {
            return Ok(None);
        }
        let pins: Vec<String> = if !pkg.is_empty() {
            vec![format!("{pkg}.{outer}")]
        } else {
            let mut pins: Vec<String> = self
                .import_mappings(file_path)?
                .named(&outer)
                .filter(|i| i.local_name == outer)
                .map(|i| i.source.clone())
                .collect();
            // A class the file's own package or an on-demand import supplies,
            // which the import mappings don't list (#3291).
            if pins.is_empty() {
                pins.extend(self.java_class_in_scope(outer, file_path)?.flatten().map(|n| java_type_fqn(&n)));
            }
            pins
        };
        if pins.is_empty() {
            let mut nameable = false;
            for d in &decls {
                if self.is_java_type_nameable(d, file_path, r)? {
                    nameable = true;
                    break;
                }
            }
            if !nameable {
                return Ok(None);
            }
            if chain.len() == 1 {
                return Ok(Some(JavaTypeRef {
                    name: outer.to_string(),
                    decl: None,
                }));
            }
            let name = chain.join("::");
            let last = chain[chain.len() - 1];
            let nested = self.jvm_type_decls(last)?.iter().any(|n| {
                n.qualified_name == name || n.qualified_name.ends_with(&format!("::{name}"))
            });
            return Ok(nested.then_some(JavaTypeRef { name, decl: None }));
        }
        let mut decl = decls.iter().find(|d| Self::declares_jvm_fqn(d, &pins)).cloned();
        for segment in &chain[1..] {
            let Some(owner) = decl.clone() else { break };
            decl = self
                .jvm_type_decls(segment)?
                .iter()
                .find(|n| n.qualified_name == format!("{}::{}", owner.qualified_name, segment))
                .cloned();
        }
        let Some(decl) = decl else { return Ok(None) };
        let segments: Vec<&str> = decl.qualified_name.split("::").collect();
        let has_package = decl.language == "java"
            && segments.len() > 1
            && segments[0]
                .chars()
                .next()
                .is_some_and(|c| c.is_ascii_lowercase());
        let name = if has_package {
            segments[1..].join("::")
        } else {
            segments.join("::")
        };
        Ok(Some(JavaTypeRef {
            name,
            decl: Some(decl),
        }))
    }

    /// The project's Java class a simple type name means in `file_path`, the way
    /// javac looks it up: a top-level type the file declares, a single-type
    /// import, the file's own package, then the packages its on-demand (`.*`)
    /// imports name (#2976, #3291). `Some(None)` when two on-demand packages
    /// each supply one, which javac rejects as ambiguous, or when the import
    /// names a class outside the project. None when this
    /// decides nothing: no project class of the name is in reach that way, a
    /// nested type has the name (`language_type_visible` judges those), or one
    /// step holds two classes of one fully qualified name (copies in two
    /// modules).
    pub(super) fn java_class_in_scope(&mut self, name: &str, file_path: &str) -> Res<Option<Option<Arc<KNode>>>> {
        let here = self.language_file_scope(file_path, "java")?;
        // The candidates of the first step that has any, with their packages.
        let mut best = ON_DEMAND + 1;
        let mut found: Vec<(String, Arc<KNode>)> = Vec::new();
        for n in self.nodes_by_name(name)?.iter() {
            if n.language != "java" || !super::language_type_scope::visible_type(&n.kind) {
                continue;
            }
            let package = self.language_file_scope(&n.file_path, "java")?.package.clone();
            let top_level = if package.is_empty() { name.to_string() } else { format!("{package}::{name}") };
            if n.qualified_name != top_level {
                return Ok(None);
            }
            let step = match () {
                _ if n.file_path == file_path => 0,
                _ if here.imports.contains(&java_type_fqn(n)) => 1,
                _ if package == here.package => 2,
                _ if here.demand.contains(&package) => ON_DEMAND,
                _ => continue,
            };
            if step < best {
                best = step;
                found.clear();
            }
            if step == best {
                found.push((package, n.clone()));
            }
        }
        // A single-type import of a class the project does not hold hides the
        // package's and the on-demand imports' classes of its name.
        if best > 1 && !found.is_empty() && here.imports.iter().any(|i| i.rsplit('.').next() == Some(name)) {
            return Ok(Some(None));
        }
        Ok(match found.as_slice() {
            [(_, only)] => Some(Some(only.clone())),
            [(first, _), rest @ ..] if best == ON_DEMAND && rest.iter().any(|(package, _)| package != first) => Some(None),
            _ => None,
        })
    }

    /// The Java class a call's receiver names: a simple name as
    /// `java_class_in_scope` finds it, or one written with its package,
    /// `com.x.b.Util` or `com.x.c.Outer.Inner` (#3290), whose package is the
    /// lowercase segments before the first capitalized one. In `Outer.Inner`
    /// the outer class is looked up as a simple name, and the rest is nested in it.
    pub(super) fn java_receiver_class(&mut self, written: &str, r: &ResolveRefIn) -> Res<Option<Option<Arc<KNode>>>> {
        if re!(r"^[A-Z][\w$]*$").is_match(written) {
            return self.java_class_in_scope(written, &r.file_path);
        }
        let Some(m) = re!(r"^(?:([a-z_]\w*(?:\.[a-z_]\w*)*)\.)?([A-Z][\w$]*(?:\.[A-Z][\w$]*)*)$").captures(written) else {
            return Ok(None);
        };
        let nested = m[2].replace('.', "::");
        let qualified = match (m.get(1), nested.split_once("::")) {
            (Some(package), _) => format!("{}::{nested}", package.as_str()),
            (None, Some((outer, inner))) => match self.java_class_in_scope(outer, &r.file_path)? {
                Some(Some(outer)) => format!("{}::{inner}", outer.qualified_name),
                undecided => return Ok(undecided),
            },
            (None, None) => return Ok(None),
        };
        let types = self.nodes_by_qualified_name(&qualified)?;
        let mut types = types.iter().filter(|n| n.language == "java" && super::language_type_scope::visible_type(&n.kind));
        let first = types.next().cloned();
        Ok(first.filter(|_| types.next().is_none()).map(Some))
    }

    /// A call on a Java class named at the call: the method it declares or inherits.
    pub(super) fn java_class_member_call(&mut self, class: Arc<KNode>, method: &str, r: &ResolveRefIn) -> Res<Option<KCand>> {
        let package = self.language_file_scope(&class.file_path, "java")?.package.clone();
        let name = class.qualified_name.strip_prefix(&format!("{package}::")).unwrap_or(&class.qualified_name).to_string();
        self.resolve_on_java_type(&JavaTypeRef { name, decl: Some(class) }, method, r)
    }

    /// isUndeclaredTypeName (name-matcher.ts): a capitalized name no project
    /// class or interface of the call's language family is named.
    pub(super) fn is_undeclared_type_name(&mut self, name: &str, r: &ResolveRefIn) -> Res<bool> {
        Ok(name.chars().next().is_some_and(|c| c.is_ascii_uppercase())
            && !self
                .nodes_by_name(name)?
                .iter()
                .any(|n| java_type_kind(&n.kind) && same_language_family(&n.language, &r.language)))
    }

    /// The java arm of matchMethodCall's typed-receiver block: a project
    /// type's method, no method at all for a library type or a name no
    /// project class is named, or `None` to let the name strategies answer.
    pub(super) fn java_typed_receiver(
        &mut self,
        written: &str,
        method: &str,
        r: &ResolveRefIn,
    ) -> Res<Option<Option<KCand>>> {
        // A type parameter is no class of that name, even one the project
        // declares: `<T> void unknown(T value)` says nothing of `value`, and
        // `T extends Item` goes to Item. `resolveBoundType`'s rule, so no name
        // strategy guesses a same-named method either.
        if let Some((declaration, _)) = self.java_type_parameter(written, r)? {
            let bound_re = re!(r"^[A-Za-z0-9_]+\s+extends\s+([A-Za-z0-9_.]+)$");
            let bound = bound_re
                .captures(&declaration)
                .map(|m| m[1].to_string())
                .filter(|bound| bound != written);
            return match bound {
                Some(bound) => self.java_typed_receiver(&bound, method, r).map(|r| r.or(Some(None))),
                None => Ok(Some(None)),
            };
        }
        let Some(ty) = self.java_type_ref(written, &r.file_path, r)? else {
            return Ok(Some(None));
        };
        if let Some(hit) = self.resolve_on_java_type(&ty, method, r)? {
            return Ok(Some(Some(hit)));
        }
        let last = written.rsplit(['.', ':']).next().unwrap_or(written).to_string();
        if self.is_undeclared_type_name(&last, r)? {
            return Ok(Some(None));
        }
        Ok(None)
    }

    /// Resolve a method on a Java receiver type: the pinned declaration's own
    /// method, then what its supertypes declare. With no declaration pinned,
    /// `resolve_method_on_type` on the class chain, then — for a nested chain,
    /// which the supertype walk there cannot look up — the supertypes of its
    /// simple name. A Scala or Kotlin declaration pinned by an import is not followed further than its own methods: the class
    /// chain alone matches a same-named Java type as well.
    pub(super) fn resolve_on_java_type(
        &mut self,
        ty: &JavaTypeRef,
        method: &str,
        r: &ResolveRefIn,
    ) -> Res<Option<KCand>> {
        if let Some(decl) = &ty.decl {
            let own = self
                .nodes_by_name(method)?
                .iter()
                .find(|n| {
                    n.kind == "method"
                        && n.qualified_name == format!("{}::{}", decl.qualified_name, method)
                })
                .cloned();
            if let Some(own) = own {
                return Ok(Some(KCand {
                    node: own,
                    confidence: 0.9,
                    resolved_by: "instance-method",
                }));
            }
            if decl.language != "java" {
                return Ok(None);
            }
            // The class is known, so what it inherits comes from its own
            // supertypes, never from another class of its simple name.
            if self.supertypes_complete {
                return self.inherited_method(decl, method, r);
            }
        }
        let fqn = ty.decl.as_ref().map(|d| d.qualified_name.replace("::", "."));
        let direct = self.resolve_method_on_type(
            &ty.name,
            method,
            r,
            0.9,
            "instance-method",
            fqn.as_deref(),
        )?;
        if direct.is_some() || !ty.name.contains("::") {
            return Ok(direct);
        }
        let last = ty.name.rsplit("::").next().unwrap_or(&ty.name).to_string();
        for sup in self.supertype_type_nodes(&last, r, false, false)? {
            if let Some(via) = self.resolve_method_on_type(
                &sup.qualified_name,
                method,
                r,
                0.9,
                "instance-method",
                None,
            )? {
                return Ok(Some(via));
            }
        }
        Ok(None)
    }

    /// Java: the declared type of a receiver the field lookup reaches — a
    /// field (`mRepo`, `this.mRepo`, `Outer.this.mRepo`) or a chain of up to
    /// three fields after it (`mState.menu`, `this.mOwner.mRepo`), whose head
    /// may also be a local. Each hop reads the field declared on the previous
    /// hop's type, and reads that field's type with its own file's imports.
    /// `External` as soon as a hop's type is a library one; `None` when a hop
    /// cannot be typed (an inherited field, an untyped local).
    pub(super) fn java_receiver_declared_type(
        &mut self,
        receiver: &str,
        r: &ResolveRefIn,
    ) -> Res<Option<JavaDeclared>> {
        let Some(m) =
            re!(r"^((?:[A-Za-z0-9_$]+\.)?this\.[A-Za-z0-9_$]+|[A-Za-z_$][A-Za-z0-9_$]*)((?:\.[A-Za-z_$][A-Za-z0-9_$]*){0,3})$")
                .captures(receiver)
        else {
            return Ok(None);
        };
        let head = m[1].to_string();
        let segments: Vec<String> = m
            .get(2)
            .map(|g| {
                g.as_str()
                    .trim_start_matches('.')
                    .split('.')
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        // A plain receiver's local declaration was already read by the caller.
        let local = if !segments.is_empty() && !head.contains('.') {
            self.infer_local_receiver_type(&head, r, true)?
        } else {
            None
        };
        let head_type = match local {
            Some(t) => Some(t),
            None => self.java_enclosing_field_type(&head, r)?,
        };
        let Some(head_type) = head_type else {
            return Ok(None);
        };
        // A type parameter of the class or method around the call (`TState
        // mTmpState` in `QSTileImpl<TState extends State>`) is no library
        // type: its bound decides, which the caller reads when this answers
        // `None`. As there, only a name no project class has: the bound
        // reader also reads a type argument (`Comparable<ApplicationModule>`)
        // as a parameter.
        if re!(r"^[A-Z][A-Za-z0-9_$]*$").is_match(&head_type)
            && !self
                .nodes_by_name(&head_type)?
                .iter()
                .any(|n| java_type_kind(&n.kind))
            && self.java_type_parameter(&head_type, r)?.is_some()
        {
            return Ok(None);
        }
        let mut written = head_type;
        let mut file_path = r.file_path.clone();
        for segment in &segments {
            let Some(ty) = self.java_type_ref(&written, &file_path, r)? else {
                return Ok(Some(JavaDeclared::External));
            };
            let owner = ty.decl.as_ref().map(|d| d.qualified_name.clone());
            let field = self
                .nodes_by_name(segment)?
                .iter()
                .find(|n| {
                    matches!(n.kind.as_str(), "field" | "constant")
                        && n.language == "java"
                        && match &owner {
                            Some(owner) => {
                                n.qualified_name == format!("{owner}::{segment}")
                            }
                            None => {
                                n.qualified_name.ends_with(&format!("::{}::{segment}", ty.name))
                                    || n.qualified_name == format!("{}::{segment}", ty.name)
                            }
                        }
                })
                .cloned();
            let Some(field) = field else { return Ok(None) };
            let Some(field_type) = Self::field_signature_type(&field) else {
                return Ok(None);
            };
            written = field_type;
            file_path = field.file_path.clone();
        }
        Ok(Some(match self.java_type_ref(&written, &file_path, r)? {
            Some(ty) => JavaDeclared::Type(ty),
            None => JavaDeclared::External,
        }))
    }
}

impl KernelResolver {
    /// The method `method` of the type `type_qn` declared in `file`.
    pub(super) fn java_method_of(
        &mut self,
        type_qn: &str,
        method: &str,
        file: &str,
    ) -> Res<Option<Arc<KNode>>> {
        Ok(self
            .nodes_by_qualified_name(&format!("{type_qn}::{method}"))?
            .iter()
            .find(|n| n.kind == "method" && n.file_path == file)
            .cloned())
    }

    /// The static field `name` of Java type `owner`, its own or one it
    /// inherits from the types it extends or implements (an interface's
    /// constant), a few levels up. An enum's constant counts.
    pub(super) fn java_static_field(
        &mut self,
        owner: &KNode,
        name: &str,
    ) -> Res<Option<Arc<KNode>>> {
        let mut seen: HashSet<String> = HashSet::from([owner.id.clone()]);
        let mut frontier: Vec<Arc<KNode>> = vec![Arc::new(owner.clone())];
        for _depth in 0..5 {
            if frontier.is_empty() {
                break;
            }
            let mut next: Vec<Arc<KNode>> = Vec::new();
            for ty in &frontier {
                let qn = format!("{}::{name}", ty.qualified_name);
                if let Some(own) = self
                    .nodes_by_qualified_name(&qn)?
                    .iter()
                    .find(|n| {
                        n.file_path == ty.file_path
                            && matches!(n.kind.as_str(), "field" | "constant" | "enum_member")
                    })
                    .cloned()
                {
                    return Ok(Some(own));
                }
                for sup in self.supertype_nodes(&ty.id)? {
                    if seen.insert(sup.id.clone()) {
                        next.push(sup);
                    }
                }
            }
            frontier = next;
        }
        Ok(None)
    }

    /// Java's `Type.FIELD.m()` — `Consts.HELPER.go()`,
    /// `Outer.Inner.SHARED.run()`, `Color.RED.hex()`: a call on a value a type
    /// holds in a static field, an interface's constant or an enum's constant.
    /// The field is the type's own or one it inherits, and its value is typed
    /// by its own declaration, read with its own file's imports: the method an
    /// anonymous class it is initialized with declares (a `CREATOR`'s
    /// `createFromParcel`), else the class a `new X(…)` initializer builds,
    /// else the declared type's. A Kotlin object's `INSTANCE` and a class's
    /// `Companion`, as Java writes them, are the type itself. `Some(None)` — no
    /// edge — for a field of a type from outside the project or a value of
    /// one; `None` when the receiver is no type's field (a local, a nested
    /// type), for the strategies below.
    pub(super) fn match_java_static_field_call(
        &mut self,
        receiver: &str,
        method: &str,
        r: &ResolveRefIn,
    ) -> Res<Option<Option<KCand>>> {
        let Some(m) = re!(r"^((?:[a-z_$][A-Za-z0-9_$]*\.)*(?:[A-Z][A-Za-z0-9_$]*\.)*[A-Z][A-Za-z0-9_$]*)\.([A-Za-z_$][A-Za-z0-9_$]*)$")
            .captures(receiver)
        else {
            return Ok(None);
        };
        let owner_written = m[1].to_string();
        let field_name = m[2].to_string();
        let head = owner_written.split('.').next().unwrap_or("").to_string();
        // A local or a field of that name holds a value, not a type.
        if head.chars().next().is_some_and(|c| c.is_ascii_uppercase())
            && (self.infer_local_receiver_type(&head, r, false)?.is_some()
                || self.java_enclosing_field_type(&head, r)?.is_some())
        {
            return Ok(None);
        }
        let Some(written) = Self::java_type_name(&owner_written) else {
            return Ok(None);
        };
        let Some(owner_type) = self.java_type_ref(&written, &r.file_path, r)? else {
            return Ok(Some(None));
        };
        let owners: Vec<Arc<KNode>> = match &owner_type.decl {
            Some(decl) => vec![decl.clone()],
            None => {
                let last = owner_type.name.rsplit("::").next().unwrap_or(&owner_type.name).to_string();
                let mut found = Vec::new();
                for decl in self.jvm_type_decls(&last)? {
                    if (decl.qualified_name == owner_type.name
                        || decl.qualified_name.ends_with(&format!("::{}", owner_type.name)))
                        && self.is_java_type_nameable(&decl, &r.file_path, r)?
                    {
                        found.push(decl);
                    }
                }
                found
            }
        };
        let owner = if owners.len() == 1 {
            owners.first().cloned()
        } else {
            owners.iter().find(|d| d.file_path == r.file_path).cloned()
        };
        let Some(owner) = owner else { return Ok(None) };
        let found = |node: Option<Arc<KNode>>| -> Option<Option<KCand>> {
            node.map(|node| Some(KCand { node, confidence: 0.9, resolved_by: "instance-method" }))
        };
        if owner.language == "kotlin" && (field_name == "INSTANCE" || field_name == "Companion") {
            let hit = self.java_method_of(&owner.qualified_name, method, &owner.file_path)?;
            return Ok(found(hit).or(Some(None)));
        }
        // `Outer.Inner.m()` is a static call on a nested type, not on a field.
        if self
            .nodes_by_qualified_name(&format!("{}::{field_name}", owner.qualified_name))?
            .iter()
            .any(|n| java_type_kind(&n.kind))
        {
            return Ok(None);
        }
        let Some(field) = self.java_static_field(&owner, &field_name)? else {
            return Ok(None);
        };
        if field.language != "java" {
            return Ok(None);
        }
        if field.kind == "enum_member" {
            // A constant's own body overrides first (`GREEN { String hex() }`),
            // then the enum's method.
            let enum_qn = field
                .qualified_name
                .rsplit_once("::")
                .map(|(o, _)| o.to_string())
                .unwrap_or_default();
            let enum_decl = self
                .nodes_by_qualified_name(&enum_qn)?
                .iter()
                .find(|n| n.file_path == field.file_path && java_type_kind(&n.kind))
                .cloned();
            let segments: Vec<&str> = enum_qn.split("::").collect();
            let chain = if segments.len() > 1
                && segments[0].chars().next().is_some_and(|c| c.is_ascii_lowercase())
            {
                segments[1..].join("::")
            } else {
                enum_qn.clone()
            };
            if let Some(hit) = self
                .java_method_of(&field.qualified_name, method, &field.file_path)?
                .or(self.java_method_of(&enum_qn, method, &field.file_path)?)
            {
                return Ok(Some(Some(KCand { node: hit, confidence: 0.9, resolved_by: "instance-method" })));
            }
            return Ok(match enum_decl {
                Some(decl) => Ok::<_, Error>(
                    self.resolve_on_java_type(
                        &JavaTypeRef { name: chain, decl: Some(decl) },
                        method,
                        r,
                    )?
                    .map(Some),
                )?,
                None => Some(None),
            });
        }
        // An anonymous class the field is initialized with: its own method.
        let anon_prefix = format!("{}::<", field.qualified_name);
        let anons: Vec<Arc<KNode>> = self
            .nodes_in_file(&field.file_path)?
            .iter()
            .filter(|n| {
                n.kind == "class"
                    && n.qualified_name.starts_with(&anon_prefix)
                    && n.name.contains("$anon@")
            })
            .cloned()
            .collect();
        for anon in anons {
            if let Some(hit) = self.java_method_of(&anon.qualified_name, method, &field.file_path)? {
                return Ok(Some(Some(KCand { node: hit, confidence: 0.9, resolved_by: "instance-method" })));
            }
        }
        // A `new X(…)` initializer builds X, the declared type's subtype at
        // most.
        if let Some(lines) = self.read_file(&field.file_path) {
            let from = ((field.start_line - 1).max(0) as usize).min(lines.len());
            let to = (field.end_line.max(0) as usize).clamp(from, lines.len());
            let decl_text = lines[from..to].join("\n");
            if let Ok(built) = Self::cached_regex(&format!(
                r"\b{}\s*=\s*new\s+((?:[\w$]+\s*\.\s*)*[\w$]+)\s*(?:<[^()]*>)?\s*\(",
                regex::escape(&field.name)
            )) {
                if let Some(m) = built.captures(&decl_text) {
                    let built_name = m[1].chars().filter(|c| !c.is_whitespace()).collect::<String>();
                    if let Some(name) = Self::java_type_name(&built_name) {
                        if let Some(built_type) = self.java_type_ref(&name, &field.file_path, r)? {
                            if let Some(hit) = self.resolve_on_java_type(&built_type, method, r)? {
                                return Ok(Some(Some(hit)));
                            }
                        }
                    }
                }
            }
        }
        let Some(declared) = Self::field_signature_type(&field) else {
            return Ok(Some(None));
        };
        Ok(match self.java_type_ref(&declared, &field.file_path, r)? {
            Some(declared_type) => Ok::<_, Error>(
                self.resolve_on_java_type(&declared_type, method, r)?.map(Some),
            )?,
            None => Some(None),
        })
    }
}
