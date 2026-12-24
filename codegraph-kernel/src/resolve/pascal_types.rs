//! What type a Pascal expression has, read from what it is written with: a
//! chain of members, a typecast, a local, a function's result, an element.

use super::super::pascal_overloads::past_text;
use super::*;

/// One link of an expression: `Items[I]` is `Items`, indexed; `TFoo.Create(Self)` two, the second called.
struct Link {
    name: String,
    called: bool,
    indexed: bool,
}

/// What a link reaches: a value of a class, or the class itself (`TFoo` in `TFoo.Create`).
type Reached = (Option<Arc<KNode>>, bool);

/// The offset of the bracket that closes the one at `open`.
pub(super) fn closing(text: &str, open: usize) -> Option<usize> {
    let code = text.as_bytes();
    let (mut depth, mut at) = (0usize, open);
    while at < code.len() {
        let past = past_text(code, at);
        if past > at {
            at = past;
            continue;
        }
        match code[at] {
            b'(' | b'[' => depth += 1,
            b')' | b']' => {
                depth = depth.checked_sub(1)?;
                if depth == 0 {
                    return Some(at);
                }
            }
            _ => {}
        }
        at += 1;
    }
    None
}

/// The links of a subject, or None for any other expression.
fn links_of(text: &str) -> Option<Vec<Link>> {
    let mut links = Vec::new();
    let mut rest = text.trim();
    loop {
        let m = re!(r"^&?([A-Za-z_]\w*)\s*(?:<[^>]*>\s*)?").captures(rest)?;
        let mut link = Link { name: m[1].to_string(), called: false, indexed: false };
        rest = &rest[m[0].len()..];
        loop {
            match rest.as_bytes().first() {
                Some(b'(' | b'[') => {
                    let end = closing(rest, 0)?;
                    link.called |= rest.starts_with('(');
                    link.indexed |= rest.starts_with('[');
                    rest = rest[end + 1..].trim_start();
                }
                // Delphi reaches a pointer's members through it: `P^.Name` is `P.Name`.
                Some(b'^') => rest = rest[1..].trim_start(),
                _ => break,
            }
        }
        links.push(link);
        if rest.is_empty() {
            return Some(links);
        }
        rest = rest.strip_prefix('.')?.trim_start();
    }
}

/// A line without its comments and strings.
pub(super) fn code_only(line: &str) -> String {
    re!(r"//.*$|\{[^}]*\}|\(\*.*?\*\)|'(?:[^']|'')*'").replace_all(line, " ").into_owned()
}

impl KernelResolver {
    /// The class an expression at `r` is a value of, or None when the project
    /// doesn't declare it or the text doesn't say. `outer` finds a name among
    /// the members of the `with` subjects around it.
    pub(in crate::resolve) fn pascal_type_of_expression(
        &mut self,
        text: &str,
        cls: Option<&KNode>,
        r: &ResolveRefIn,
        outer: impl FnOnce(&mut Self, &str) -> Res<Option<Arc<KNode>>>,
    ) -> Res<Option<Arc<KNode>>> {
        // `((X as TFoo).Bar).Baz` is `X as TFoo`, then members of it, innermost first.
        let (mut text, mut members) = (text.trim(), Vec::new());
        let cast = loop {
            if let Some(cast) = re!(r"(?i)^.*\S\s+as\s+&?([A-Za-z_][\w.]*)$").captures(text) {
                break Some(cast[1].to_string());
            }
            if !text.starts_with('(') {
                break None;
            }
            let Some(end) = closing(text, 0) else { return Ok(None) };
            let past = |rest: &str, at: usize| at + rest[at..].len() - rest[at..].trim_start_matches(|c: char| c == '^' || c.is_whitespace()).len();
            let mut at = past(text, end + 1);
            let indexed = text[at..].starts_with('[');
            if indexed {
                let Some(end) = closing(text, at) else { return Ok(None) };
                at = past(text, end + 1);
            }
            let links = match &text[at..] {
                "" => Vec::new(),
                rest => match rest.strip_prefix('.').and_then(links_of) {
                    Some(links) => links,
                    None => return Ok(None),
                },
            };
            members.push((indexed, links));
            text = text[1..end].trim();
        };
        let mut ty = if let Some(cast) = cast {
            self.pascal_class_written(&cast, &r.file_path)?
        } else {
            let Some(links) = links_of(text) else { return Ok(None) };
            let outer = outer(self, &links[0].name.to_lowercase())?;
            self.pascal_type_of_links(&links, outer, cls, r)?
        };
        for (indexed, links) in members.iter().rev() {
            let value = self.pascal_element_or(ty, *indexed)?;
            ty = self.pascal_type_of_members((value, false), links)?;
        }
        Ok(ty)
    }

    /// What an expression's links reach, member by member. `outer` is the member
    /// of a `with` subject that the first link names.
    fn pascal_type_of_links(&mut self, links: &[Link], outer: Option<Arc<KNode>>, cls: Option<&KNode>, r: &ResolveRefIn) -> Res<Option<Arc<KNode>>> {
        let (head, mut rest) = (&links[0], &links[1..]);
        let lower = head.name.to_lowercase();
        let file = r.file_path.as_str();
        let reached = if lower == "self" {
            (self.pascal_element_or(cls.map(|c| Arc::new(c.clone())), head.indexed)?, false)
        } else if lower == "result" {
            let result = self.pascal_routine_node(&r.from_node_id)?.and_then(|f| pascal_result_text(&f));
            (self.pascal_type_of_text(&result.unwrap_or_default(), file, head.indexed, 0)?, false)
        } else if let Some(outer) = outer {
            self.pascal_reached(&outer, head)?
        } else if let Some(local) = if head.called { None } else { self.pascal_local_type_text(&lower, r)? } {
            (self.pascal_type_of_text(&local, file, head.indexed, 0)?, false)
        } else if let Some(decl) = self.pascal_declaration_in_scope(&lower, cls, r)? {
            self.pascal_reached(&decl.node, head)?
        } else if let (Some(unit), Some(first)) = (self.pascal_unit_file_named(&lower, file)?, rest.first()) {
            // `UnitName.Name`: what the unit declares.
            rest = &rest[1..];
            match self.pascal_unit_declaration(&unit, &first.name.to_lowercase(), file)? {
                Some(decl) => self.pascal_reached(&decl, first)?,
                None => (None, false),
            }
        } else if re!(r"^T[A-Z]").is_match(&head.name) {
            // A class the unit's `uses` don't show, by its name alone.
            let class = self.pascal_class_named(&head.name, file)?;
            (self.pascal_element_or(class, head.indexed)?, !head.called && !head.indexed)
        } else {
            (None, false)
        };
        self.pascal_type_of_members(reached, rest)
    }

    /// The class of what links name, each a member of the one before.
    fn pascal_type_of_members(&mut self, (mut ty, mut class_ref): Reached, links: &[Link]) -> Res<Option<Arc<KNode>>> {
        for link in links {
            let Some(holder) = ty else { return Ok(None) };
            let name = link.name.to_lowercase();
            let member = self.pascal_member_in_hierarchy(&holder, &name)?;
            // A constructor called on a class makes an instance of it: one the
            // class declares, or `Create`, which every class inherits.
            let constructs = match &member {
                Some(member) => self.pascal_routine_keyword(member)?.as_deref() == Some("constructor"),
                None => name == "create",
            };
            (ty, class_ref) = match member {
                _ if class_ref && constructs => (Some(holder), false),
                Some(member) => (self.pascal_value_type(&member, link.indexed)?, false),
                // `TOuter.TInner`: a class nested in it.
                None if class_ref => {
                    let nested = format!("{}::{name}", holder.qualified_name);
                    let named = self.pascal_named(&name)?.into_iter();
                    let class = pascal_declaration_of(named.filter(|n| n.file_path == holder.file_path && CLASS_KINDS.contains(&n.kind.as_str()) && n.qualified_name.eq_ignore_ascii_case(&nested)).collect());
                    class.map_or(Ok((None, false)), |class| self.pascal_reached(&class, link))?
                }
                None => return Ok(None),
            };
        }
        Ok(ty)
    }

    /// What a link that names a declaration reaches: the class (a value of it when called, a typecast), or a value of a type.
    fn pascal_reached(&mut self, decl: &KNode, link: &Link) -> Res<Reached> {
        let named = !link.called && !link.indexed;
        if CLASS_KINDS.contains(&decl.kind.as_str()) {
            return Ok((self.pascal_element_or(Some(Arc::new(decl.clone())), link.indexed)?, named));
        }
        if decl.kind == "type_alias" {
            return Ok((self.pascal_type_of_text(&decl.name, &decl.file_path, link.indexed, 0)?, named));
        }
        Ok((self.pascal_value_type(decl, link.indexed)?, false))
    }

    /// A value's class, or indexed, what the class's default property gives.
    fn pascal_element_or(&mut self, class: Option<Arc<KNode>>, indexed: bool) -> Res<Option<Arc<KNode>>> {
        match class {
            Some(class) if indexed => self.pascal_default_property_type(&class),
            class => Ok(class),
        }
    }

    /// The class a member's value is of: a declared type, a function's result;
    /// indexed, the element of an array or a generic list, or what an array
    /// property gives.
    fn pascal_value_type(&mut self, member: &KNode, indexed: bool) -> Res<Option<Arc<KNode>>> {
        if pascal_is_routine(member) {
            let Some(result) = pascal_result_text(member) else { return Ok(None) };
            return self.pascal_type_of_text(&result, &member.file_path, indexed, 0);
        }
        // An array property's declared type is its element's: `property Items[I: Integer]: TItem`.
        let array_property = indexed && member.kind == "property" && {
            let head = Self::cached_regex(&format!(r"(?i)\bproperty\s+{}\s*\[", regex::escape(&member.name)))?;
            head.is_match(&self.pascal_declaration_text(member))
        };
        // Several properties of one name take indexes of several types: known when they give one.
        if member.kind == "property" {
            let nodes = self.nodes_in_file(&member.file_path)?;
            for other in nodes.iter().filter(|n| n.kind == "property" && n.id != member.id && n.qualified_name.eq_ignore_ascii_case(&member.qualified_name)) {
                if self.pascal_declared_type_text(other)? != self.pascal_declared_type_text(member)? {
                    return Ok(None);
                }
            }
        }
        let text = self.pascal_declared_type_text(member)?;
        self.pascal_type_of_text(&text, &member.file_path, indexed && !array_property, 0)
    }

    /// The class a written type names; for an indexed value, the element of an
    /// array (an alias of one too), of a generic collection (a dictionary's
    /// value), or what a class's default array property gives.
    fn pascal_type_of_text(&mut self, text: &str, from_file: &str, indexed: bool, depth: usize) -> Res<Option<Arc<KNode>>> {
        let text = text.trim().trim_start_matches('^').trim_start();
        // (A generic instance, `TList<TFoo>`, is no class the project declares by that name.)
        let name = re!(r"^&?([A-Za-z_][\w.]*)(\s*<)?").captures(text).filter(|m| m.get(2).is_none()).map(|m| m[1].to_string());
        if !indexed {
            return name.map_or(Ok(None), |name| self.pascal_class_written(&name, from_file));
        }
        let element = re!(r"(?i)^(?:packed\s+)?array\s*(?:\[[^\]]*\]\s*)?of\s+&?([A-Za-z_][\w.]*)")
            .captures(text)
            .or_else(|| re!(r"^[A-Za-z_][\w.]*\s*<\s*(?:[^<>]*,\s*)?&?([A-Za-z_][\w.]*)\s*>").captures(text));
        if let Some(element) = element {
            return self.pascal_class_written(&element[1], from_file);
        }
        let Some(name) = name.filter(|_| depth <= 3) else { return Ok(None) };
        for alias in self.pascal_types_named(&name.rsplit('.').next().unwrap_or(&name).to_lowercase())? {
            if alias.kind == "type_alias" {
                let aliased = self.pascal_aliased_type_text(&alias)?;
                if let Some(ty) = self.pascal_type_of_text(&aliased, &alias.file_path, true, depth + 1)? {
                    return Ok(Some(ty));
                }
            }
        }
        let class = self.pascal_class_written(&name, from_file)?;
        self.pascal_element_or(class, true)
    }

    /// The class a written name means in `from_file`: `Unit.TFoo` is that
    /// unit's, whose name may leave out a namespace (`Vcl.Forms`), and
    /// `TOuter.TInner` the class nested in that one. None for another unit's.
    fn pascal_class_written(&mut self, name: &str, from_file: &str) -> Res<Option<Arc<KNode>>> {
        let parts: Vec<&str> = name.split('.').collect();
        if parts.len() == 1 {
            return self.pascal_class_named(name, from_file);
        }
        let named = self.pascal_named(&parts[parts.len() - 1].to_lowercase())?;
        let called = |qn: String| named.iter().filter(move |n| n.qualified_name.eq_ignore_ascii_case(&qn)).cloned().collect::<Vec<_>>();
        for i in (1..parts.len()).rev() {
            let mut unit = self.pascal_unit_file_named(&parts[..i].join(".").to_lowercase(), from_file)?;
            if unit.is_none() && i > 1 {
                unit = self.pascal_unit_file_named(&parts[i - 1].to_lowercase(), from_file)?;
            }
            let Some(unit) = unit else { continue };
            let files = self.pascal_own_unit_files(&unit)?;
            let there = called(parts[i..].join("::")).into_iter().filter(|n| files.contains(&n.file_path) && CLASS_KINDS.contains(&n.kind.as_str()));
            if let Some(class) = pascal_declaration_of(there.collect()) {
                return Ok(Some(class));
            }
        }
        Ok(pascal_declaration_of(self.pascal_visible_named(&called(parts.join("::")), CLASS_KINDS, from_file)?))
    }

    /// What a class's default array property gives: `property Items[I: Integer]: TFoo …; default;`.
    fn pascal_default_property_type(&mut self, cls: &KNode) -> Res<Option<Arc<KNode>>> {
        for c in self.pascal_ancestors(cls)? {
            let owner = c.qualified_name.to_lowercase();
            let Some(source) = self.read_file(&c.file_path) else { continue };
            let nodes = self.nodes_in_file(&c.file_path)?;
            let default = nodes.iter().find(|n| {
                let row = (n.start_line - 1).max(0) as usize;
                n.kind == "property" && pascal_owner_of(n) == owner && {
                    let head: String = source.iter().skip(row).take(2).map(|l| code_only(l) + " ").collect();
                    re!(r"(?i)\bproperty\s+\w+\s*\[[^\]]*\][^;]*;\s*default\s*;").is_match(&head)
                }
            });
            if let Some(property) = default {
                return self.pascal_value_type(property, false);
            }
        }
        Ok(None)
    }

    /// The declared type, as written, of a parameter or local the calling
    /// routine declares above a reference, the nearest one; not one a routine
    /// nested in it declares for itself.
    fn pascal_local_type_text(&mut self, lower: &str, r: &ResolveRefIn) -> Res<Option<String>> {
        let Some(source) = self.read_file(&r.file_path) else { return Ok(None) };
        let from = self.pascal_routine_header_at(&r.file_path, r.line)?.max(1);
        let name = regex::escape(lower);
        let mentions = Self::cached_regex(&format!(r"(?i)\b{name}\b"))?;
        let declares = Self::cached_regex(&format!(r"(?i)(?:^|[^.\w]){name}(?:\s*,\s*&?[A-Za-z_]\w*)*\s*:\s*([^;=)]+)"))?;
        let created = Self::cached_regex(&format!(r"(?i)\bvar\s+{name}\s*:=\s*&?([A-Za-z_][\w.]*)\s*\.\s*create\b"))?;
        let nodes = self.nodes_in_file(&r.file_path)?;
        let mut found = None;
        for line in (from..=r.line).rev() {
            let Some(text) = source.get(line as usize - 1).filter(|l| mentions.is_match(l)) else { continue };
            let text = code_only(text);
            let Some(m) = declares.captures(&text).or_else(|| created.captures(&text)) else { continue };
            // In a routine nested in this one, and not around the reference?
            let elsewhere = nodes.iter().filter(|n| pascal_is_routine(n) && n.start_line > from && n.start_line <= line && n.end_line >= line && n.end_line < r.line);
            let mut nested = false;
            for n in elsewhere.cloned().collect::<Vec<_>>() {
                nested |= self.pascal_is_nested_routine(&n)?;
            }
            if !nested {
                found = Some(m[1].trim().to_string());
                break;
            }
        }
        Ok(found)
    }
}

/// The result type a function's node declares, as written.
fn pascal_result_text(routine: &KNode) -> Option<String> {
    routine.return_type.clone().or_else(|| re!(r"(?:^|\))\s*:\s*([^;]+?)\s*;?\s*$").captures(routine.signature.as_deref()?).map(|m| m[1].to_string()))
}
