//! What type a Pascal expression has, read from what it is written with: a
//! chain of members, a typecast, an element of an array.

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
pub(in crate::resolve) fn closing(text: &str, open: usize) -> Option<usize> {
    let code = text.as_bytes();
    let (mut depth, mut at) = (0usize, open);
    while at < code.len() {
        let past = past_text(code, at)?;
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
            let rest = text[end + 1..].trim_start_matches(|c: char| c == '^' || c.is_whitespace());
            if !rest.is_empty() {
                let Some(links) = rest.strip_prefix('.').and_then(links_of) else { return Ok(None) };
                members.push(links);
            }
            text = text[1..end].trim();
        };
        let mut ty = if let Some(cast) = cast {
            self.pascal_class_written(&cast, &r.file_path)?
        } else {
            let Some(links) = links_of(text) else { return Ok(None) };
            let outer = outer(self, &links[0].name.to_lowercase())?;
            self.pascal_type_of_links(&links, outer, cls, r)?
        };
        for links in members.iter().rev() {
            ty = self.pascal_type_of_members((ty, false), links)?;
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
            (cls.filter(|_| !head.indexed).map(|c| Arc::new(c.clone())), false)
        } else if lower == "result" || (!head.called && self.pascal_declared_in_routine(&lower, r)?) {
            return Ok(None);
        } else if let Some(outer) = outer {
            self.pascal_reached(&outer, head)?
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
            (self.pascal_class_named(&head.name, file)?.filter(|_| !head.indexed), !head.called)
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
        let is_class = CLASS_KINDS.contains(&decl.kind.as_str());
        // (`TList(X)[0]` is an element, not the list.)
        if link.indexed && (is_class || decl.kind == "type_alias") {
            return Ok((None, false));
        }
        if is_class {
            return Ok((Some(Arc::new(decl.clone())), !link.called));
        }
        if decl.kind == "type_alias" {
            return Ok((self.pascal_class_named(&decl.name, &decl.file_path)?, !link.called));
        }
        Ok((self.pascal_value_type(decl, link.indexed)?, false))
    }

    /// The class a member's value is of: its declared type; indexed, the
    /// element of an array, or what an array property gives.
    fn pascal_value_type(&mut self, member: &KNode, indexed: bool) -> Res<Option<Arc<KNode>>> {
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
        self.pascal_type_of_text(&text, &member.file_path, indexed && !array_property)
    }

    /// The class a written type names; for an indexed value, the element of an array.
    fn pascal_type_of_text(&mut self, text: &str, from_file: &str, indexed: bool) -> Res<Option<Arc<KNode>>> {
        let array = re!(r"(?i)^(?:packed\s+)?array\s*(?:\[[^\]]*\]\s*)?of\s+").find(text);
        if indexed != array.is_some() {
            return Ok(None);
        }
        // (A generic instance, `TList<TFoo>`, is no class the project declares by that name.)
        let name = re!(r"^&?([A-Za-z_][\w.]*)(\s*<)?").captures(&text[array.map_or(0, |m| m.end())..]).filter(|m| m.get(2).is_none());
        name.map_or(Ok(None), |name| self.pascal_class_written(&name[1], from_file))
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

}
