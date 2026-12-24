//! Which overload of a Pascal routine a call's arguments fit (#3453).

use super::*;

/// The character past a string, a comment or a directive that starts at `at`,
/// or `at` itself where none does. None when it never ends.
fn past_text(code: &[u8], at: usize) -> Option<usize> {
    let find = |end: &[u8], from: usize| code.get(from..)?.windows(end.len()).position(|w| w == end).map(|k| from + k + end.len());
    match code[at] {
        // ('' is a quote inside the string, and reads here as two strings side by side.)
        b'\'' => find(b"'", at + 1),
        b'{' => find(b"}", at + 1),
        b'(' if code.get(at + 1) == Some(&b'*') => find(b"*)", at + 2),
        b'/' if code.get(at + 1) == Some(&b'/') => find(b"\n", at),
        _ => Some(at),
    }
}

/// The first character from `at` on that is neither blank nor in a comment.
fn past_blanks(code: &[u8], mut at: usize) -> Option<usize> {
    while at < code.len() && code[at] != b'\'' {
        let past = if code[at].is_ascii_whitespace() { at + 1 } else { past_text(code, at)? };
        if past == at {
            break;
        }
        at = past;
    }
    Some(at)
}

/// The parts of the bracketed list that opens at `open`, split at `separator`;
/// strings are kept, comments are left out. None when the list never closes.
fn list_parts(text: &str, open: usize, separator: u8) -> Option<Vec<String>> {
    let code = text.as_bytes();
    let mut parts = vec![String::new()];
    let (mut depth, mut at) = (0usize, open);
    while at < code.len() {
        let past = past_text(code, at)?;
        if past > at {
            if code[at] == b'\'' {
                parts.last_mut()?.push_str(&text[at..past]);
            }
            at = past;
            continue;
        }
        let c = text[at..].chars().next()?;
        match c {
            '(' | '[' => depth += 1,
            ')' | ']' => depth -= 1,
            _ => {}
        }
        if depth == 0 {
            return Some(if parts.len() == 1 && parts[0].trim().is_empty() { Vec::new() } else { parts });
        }
        if depth == 1 && c == separator as char {
            parts.push(String::new());
        } else if at > open {
            parts.last_mut()?.push(c);
        }
        at += c.len_utf8();
    }
    None
}

/// Whether the bracket that opens `text` closes at its end.
fn closes_at_end(text: &str) -> bool {
    let mut depth = 0usize;
    text.char_indices().find(|(_, c)| {
        match c {
            '[' | '(' => depth += 1,
            ']' | ')' => depth = depth.saturating_sub(1),
            _ => {}
        }
        depth == 0
    }).is_some_and(|(at, _)| at + 1 == text.trim_end().len())
}

/// The fewest and most arguments a routine takes, by its signature: a
/// parameter with a default may be left out.
fn parameter_range(signature: &str) -> Option<(usize, usize)> {
    let Some(open) = signature.find('(') else { return Some((0, 0)) };
    let (mut least, mut most) = (0, 0);
    for group in list_parts(signature, open, b';')? {
        let (names, ty) = group.split_once(':').unwrap_or((&group, ""));
        let count = names.split(',').filter(|n| !n.trim().is_empty()).count();
        most += count;
        least += if ty.contains('=') { 0 } else { count };
    }
    Some((least, most))
}

impl KernelResolver {
    /// Of the overloads of the routine a call reached, one its argument count
    /// fits when the reached one doesn't: the name strategies choose among
    /// overloads by where they are, and a routine is where its body is. Of
    /// several that fit, the one that takes exactly that many, else the first.
    pub(super) fn fit_pascal_overload(&mut self, mut out: ResolveOutcome, r: &ResolveRefIn) -> Res<ResolveOutcome> {
        let Some(id) = out.target_node_id.clone() else { return Ok(out) };
        let Some(target) = self.node_by_id(&id)?.filter(|t| t.language == "pascal" && matches!(t.kind.as_str(), "method" | "function")) else { return Ok(out) };
        let overloads: Vec<Arc<KNode>> = self
            .nodes_by_qualified_name(&target.qualified_name)?
            .iter()
            .filter(|n| n.id != target.id && n.kind == target.kind && n.language == "pascal" && n.file_path == target.file_path)
            .cloned()
            .collect();
        if overloads.is_empty() {
            return Ok(out);
        }
        let Some(count) = self.pascal_argument_count(r) else { return Ok(out) };
        let range = |n: &KNode| parameter_range(n.signature.as_deref().unwrap_or("")).filter(|(least, most)| (*least..=*most).contains(&count));
        if range(&target).is_some() {
            return Ok(out);
        }
        let fitting: Vec<_> = overloads.iter().filter(|n| range(n).is_some()).collect();
        let choice = fitting.iter().find(|n| range(n).is_some_and(|(_, most)| most == count)).or(fitting.first());
        if let Some(n) = choice {
            out.target_node_id = Some(n.id.clone());
        }
        Ok(out)
    }

    /// Of `candidates`, the routine a call on a member of the calling class
    /// reaches, `Child[0].Visit()`: the one the member's declared type has, or
    /// inherits first. None when the receiver is anything else, or its type or
    /// its elements' is not known.
    pub(super) fn pascal_member_receiver_routine(&mut self, candidates: &[Arc<KNode>], r: &ResolveRefIn) -> Res<Option<Arc<KNode>>> {
        let Some((_, head)) = self.bare_call_receiver(r)? else { return Ok(None) };
        let Some(m) = re!(r"(?is)^(?:self\s*\.\s*)?([a-z_]\w*)\s*(\[.*)?$").captures(&head) else { return Ok(None) };
        let indexed = m.get(2);
        // (`Rows[0].Cells[1]` is a member of an element.)
        if indexed.is_some_and(|index| !closes_at_end(index.as_str())) || self.pascal_declared_in_routine(&m[1].to_lowercase(), r)? {
            return Ok(None);
        }
        let Some(class) = self.pascal_class_of_call(r)? else { return Ok(None) };
        let owned = |n: &KNode, class: &KNode| n.qualified_name.rsplit_once("::").is_some_and(|(owner, _)| owner.eq_ignore_ascii_case(&class.qualified_name));
        let mut members = Vec::new();
        for class in self.pascal_ancestors(&class)? {
            let nodes = self.nodes_in_file(&class.file_path)?;
            members.extend(nodes.iter().filter(|n| matches!(n.kind.as_str(), "property" | "field") && n.name.eq_ignore_ascii_case(&m[1]) && owned(n, &class)).cloned());
            if !members.is_empty() {
                break;
            }
        }
        // Several are one property for indexes of several types: known when they agree.
        let mut ty: Option<Arc<KNode>> = None;
        for member in members {
            let Some(found) = self.pascal_member_type(&member, indexed.is_some())? else { return Ok(None) };
            if ty.as_ref().is_some_and(|ty| ty.id != found.id) {
                return Ok(None);
            }
            ty = Some(found);
        }
        let Some(ty) = ty else { return Ok(None) };
        for class in self.pascal_ancestors(&ty)? {
            let routines: Vec<_> = candidates.iter().filter(|c| owned(c, &class)).collect();
            // (Two units can each have a class of the name.)
            let own = routines.iter().find(|c| c.file_path == class.file_path);
            let routine = own.or(routines.first().filter(|first| routines.iter().all(|c| c.file_path == first.file_path)));
            if !routines.is_empty() {
                return Ok(routine.map(|c| (*c).clone()));
            }
        }
        Ok(None)
    }

    /// The class of a member's value, or of an element of it for an indexed one.
    fn pascal_member_type(&mut self, member: &KNode, indexed: bool) -> Res<Option<Arc<KNode>>> {
        let text = self.pascal_declared_type_text(member)?;
        let array = re!(r"(?i)^(?:packed\s+)?array\s*(?:\[[^\]]*\]\s*)?of\s+").find(&text);
        // An array property's declared type is its element's: `property Items[I: Integer]: TItem`.
        let head = Self::cached_regex(&format!(r"(?i)\bproperty\s+{}\s*\[", regex::escape(&member.name)))?;
        let array_property = head.is_match(&self.pascal_declaration_text(member));
        if indexed != (array.is_some() || array_property) {
            return Ok(None);
        }
        let element = &text[array.map_or(0, |m| m.end())..];
        // (A generic instance, `TList<TFoo>`, is no class the project declares by that name.)
        let name = re!(r"^&?([A-Za-z_][\w.]*)(\s*<)?").captures(element).filter(|m| m.get(2).is_none());
        let Some(name) = name else { return Ok(None) };
        let Some((unit, class)) = name[1].rsplit_once('.') else { return self.pascal_class_named(&name[1], &member.file_path) };
        // `AttrA.TAttr` is that unit's.
        let Some(unit) = self.pascal_unit_file_named(&unit.to_lowercase(), &member.file_path)? else { return Ok(None) };
        let files = self.pascal_own_unit_files(&unit)?;
        let there = self.pascal_named(&class.to_lowercase())?.into_iter();
        let there = there.filter(|n| files.contains(&n.file_path) && matches!(n.kind.as_str(), "class" | "struct" | "interface"));
        Ok(super::pascal_scope::pascal_declaration_of(there.collect()))
    }

    /// How many arguments a call passes, in the list after the called name;
    /// 0 with no list. None when the name is not there, or is indexed.
    fn pascal_argument_count(&mut self, r: &ResolveRefIn) -> Option<usize> {
        let source = self.read_file(&r.file_path)?;
        let name = r.reference_name.rsplit('.').next().filter(|n| re!(r"^[A-Za-z_]\w*$").is_match(n))?;
        let from = (r.line - 1).max(0) as usize;
        let start = super::names::js_unit_to_byte(source.get(from)?, r.column.max(0) as usize);
        let text = (from..(from + 40).min(source.len())).filter_map(|i| source.get(i).map(|l| l.as_str())).collect::<Vec<_>>().join("\n");
        // The name outside the receiver's own brackets and strings. In a chain
        // that repeats it, `A.Add('a').Add('b')`, the reference's own segments
        // say which one; the first word is the receiver's: `log.Log(…)`.
        let path = r.reference_name.rsplit('}').next()?.trim_start_matches('.');
        let member = path.contains('.');
        let mut nth = path.split('.').skip(member as usize).filter(|s| s.eq_ignore_ascii_case(name)).count();
        let code = text.as_bytes();
        let (mut at, mut depth) = (start, 0usize);
        let called = loop {
            code.get(at)?;
            let past = past_text(code, at)?;
            if past > at {
                at = past;
                continue;
            }
            match code[at] {
                b'(' | b'[' => depth += 1,
                b')' | b']' => depth = depth.checked_sub(1)?,
                b';' if depth == 0 => return None,
                c if c.is_ascii_alphabetic() || c == b'_' => {
                    let end = at + code[at..].iter().take_while(|c| c.is_ascii_alphanumeric() || **c == b'_').count();
                    if depth == 0 && !(member && at == start) && text[at..end].eq_ignore_ascii_case(name) {
                        nth = nth.saturating_sub(1);
                        if nth == 0 {
                            break end;
                        }
                    }
                    at = end;
                    continue;
                }
                _ => {}
            }
            at += text[at..].chars().next()?.len_utf8();
        };
        // (Explicit type arguments may stand between: `Make<TFoo>(…)`.)
        let typed = past_blanks(code, called)?;
        let list = past_blanks(code, typed + re!(r"^<[^<>]*(?:<[^<>]*>[^<>]*)*>").find(&text[typed..]).map_or(0, |m| m.end()))?;
        match text[list..].chars().next() {
            Some('[') => None,
            Some('(') => list_parts(&text, list, b',').map(|parts| parts.len()),
            _ => Some(0),
        }
    }
}
