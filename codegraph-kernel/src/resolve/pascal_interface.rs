//! What a bare Pascal call means when its scope declares the name (#3476):
//! which routines of a unit other units see, and which declaration comes first.

use super::super::pascal_overloads::{parameter_range, past_text};
use super::*;

/// An open `{$if…}` of a unit's text.
struct Branch {
    /// Whether it opened in an interface section.
    from: bool,
    /// Whether a branch of it so far ended in one.
    any: bool,
    has_else: bool,
}

/// What reading a file's sections finds.
struct Sections<'a> {
    names: &'a mut HashSet<String>,
    in_interface: bool,
    implementation: bool,
}

impl KernelResolver {
    /// The routine or data a bare call reaches, given what its scope declares
    /// first and the routine the name strategies chose: that choice when it is
    /// the declared routine or an overload of it. None when the name is no
    /// call: a type (`TFoo(X)` is a typecast), data that holds no routine, or a
    /// parameter or local of the caller.
    pub(super) fn pascal_called_in_scope(&mut self, decl: &PasFound, target: &Arc<KNode>, r: &ResolveRefIn) -> Res<Option<Arc<KNode>>> {
        let lower = r.reference_name.to_lowercase();
        let declared = match pascal_is_routine(&decl.node) {
            true => decl.node.clone(),
            false => self.pascal_routine_alternative(&decl.node)?.unwrap_or_else(|| decl.node.clone()),
        };
        if !self.pascal_is_nested_routine(&declared)? && self.pascal_local_type_text(&lower, r)?.is_some() {
            return Ok(None);
        }
        if !pascal_is_routine(&declared) {
            let runs = DATA_KINDS.contains(&declared.kind.as_str()) && self.pascal_is_procedural_data(&declared)?;
            return Ok(runs.then_some(declared));
        }
        if declared.qualified_name.contains("::") {
            return Ok(Some(if self.pascal_same_routine(&declared, target)? { target.clone() } else { declared }));
        }
        // Routines of one name in several units the code sees are one set of
        // overloads (mORMot's `ConsoleWrite` in mormot.core.os and in
        // mormot.core.text): the choice among them stands while the arguments
        // fit it, else the one that takes exactly them, else one they fit, of
        // the nearest unit each time.
        let mut overloads = Vec::new();
        for n in self.pascal_named(&lower)? {
            if n.kind == "function" && !n.qualified_name.contains("::") && self.pascal_unit_routine_in_scope(&n, &r.file_path)? {
                overloads.push((self.pascal_unit_rank(&n.file_path, &r.file_path)?, n));
            }
        }
        overloads.sort_by_key(|(rank, _)| std::cmp::Reverse(*rank));
        let mut overloads: Vec<_> = overloads.into_iter().map(|(_, n)| n).collect();
        let count = self.pascal_argument_count(r);
        let range = |n: &KNode| parameter_range(n.signature.as_deref().unwrap_or(""));
        let fits = |n: &KNode| count.is_none_or(|count| range(n).is_none_or(|(least, most)| (least..=most).contains(&count)));
        if overloads.iter().any(|n| n.id == target.id) && fits(target) {
            // Of routines that take the same types, the nearest unit's hides the others.
            let types = |n: &KNode| super::pascal_inherited::parameter_types(n.signature.as_deref().unwrap_or(""));
            let nearest = types(target).and_then(|own| overloads.iter().find(|n| types(n).as_ref() == Some(&own)).cloned());
            return Ok(Some(match nearest {
                Some(nearest) if !self.pascal_same_routine(&nearest, target)? => nearest,
                _ => target.clone(),
            }));
        }
        overloads.retain(|n| fits(n));
        let exact = overloads.iter().find(|n| count.is_some_and(|count| range(n) == Some((count, count))));
        let chosen = exact.or_else(|| overloads.iter().find(|n| n.id == declared.id)).or(overloads.first()).unwrap_or(&declared).clone();
        let keep = (overloads.is_empty() || fits(target)) && self.pascal_same_routine(&chosen, target)?;
        Ok(Some(if keep { target.clone() } else { chosen }))
    }

    /// Whether a file sees a unit's routine: its own unit's, or one that a unit
    /// it uses declares in its interface.
    fn pascal_unit_routine_in_scope(&mut self, routine: &KNode, from_file: &str) -> Res<bool> {
        let unit = self.pascal_unit_root(&routine.file_path)?;
        let own = self.pascal_own_unit_files(from_file)?;
        if own.contains(&unit) || own.contains(&routine.file_path) {
            return Ok(true);
        }
        Ok(self.pascal_used_unit_files(from_file)?.contains(&unit) && self.pascal_exported_routine(routine)?)
    }

    /// Whether two nodes are one routine or overloads of it: of one name in one
    /// unit. A routine declared in a unit's file and implemented in a file it
    /// includes is two nodes.
    fn pascal_same_routine(&mut self, a: &KNode, b: &KNode) -> Res<bool> {
        if a.id == b.id {
            return Ok(true);
        }
        if !pascal_is_routine(a) || !pascal_is_routine(b) || !a.qualified_name.eq_ignore_ascii_case(&b.qualified_name) {
            return Ok(false);
        }
        Ok(a.file_path == b.file_path || self.pascal_unit_root(&a.file_path)? == self.pascal_unit_root(&b.file_path)?)
    }

    /// The routine a unit declares by the name of its type or variable: two
    /// declarations of a name in one unit are `{$ifdef}` alternatives (mORMot's
    /// `MoveFast`, a variable or an asm routine), and the routine has a body.
    fn pascal_routine_alternative(&mut self, decl: &KNode) -> Res<Option<Arc<KNode>>> {
        if decl.qualified_name.contains("::") {
            return Ok(None);
        }
        let unit = self.pascal_unit_root(&decl.file_path)?;
        for n in self.pascal_named(&decl.name.to_lowercase())? {
            if n.kind == "function" && n.qualified_name.eq_ignore_ascii_case(&decl.qualified_name) && self.pascal_unit_root(&n.file_path)? == unit {
                return Ok(Some(n));
            }
        }
        Ok(None)
    }

    /// Whether other units see a unit's routine: its interface section declares
    /// it, whatever file implements it. A file without sections (a program)
    /// hides nothing.
    pub(super) fn pascal_exported_routine(&mut self, routine: &KNode) -> Res<bool> {
        let unit = self.pascal_unit_root(&routine.file_path)?;
        if !self.pascal.interface_names.contains_key(&unit) {
            let mut names = HashSet::new();
            let mut sections = Sections { names: &mut names, in_interface: true, implementation: false };
            self.pascal_read_sections(&unit, &mut sections, 0)?;
            let found = sections.implementation.then_some(names);
            self.pascal.interface_names.insert(unit.clone(), found);
        }
        Ok(self.pascal.interface_names[&unit].as_ref().is_none_or(|names| names.contains(&routine.name.to_lowercase())))
    }

    /// Adds the routines a file declares in an interface section, the files it
    /// includes there too. Only code counts, and a `{$ifdef}` branch that starts
    /// the implementation starts it for that branch alone: mORMot's
    /// `mormot.lib.sspi.pas` is `{$ifdef OSPOSIX} implementation {$else} … {$endif}`.
    fn pascal_read_sections(&mut self, file_path: &str, sections: &mut Sections, depth: usize) -> Res<()> {
        let Some(source) = self.read_file(file_path) else { return Ok(()) };
        let text = source.text();
        let code = text.as_bytes();
        let mut open: Vec<Branch> = Vec::new();
        // The lines of its types: a method declared there is no routine of the unit's.
        let types: Vec<_> = self.nodes_in_file(file_path)?.iter().filter(|n| CLASS_KINDS.contains(&n.kind.as_str())).map(|n| (n.start_line, n.end_line)).collect();
        let (mut line, mut counted) = (1i64, 0);
        // The next word is a routine's name, whatever comments and directives
        // stand between: `{$ifdef OSLINUXANDROID} function {$endif} CpuThreads`.
        let mut name_due = false;
        let mut at = 0;
        while at < code.len() {
            let end = past_text(code, at);
            if end > at {
                if code[at..].starts_with(b"{$") {
                    self.pascal_read_directive(file_path, &text[at..end], &mut open, sections, depth)?;
                }
                at = end;
                continue;
            }
            if !(code[at].is_ascii_alphabetic() || code[at] == b'_') {
                name_due &= code[at].is_ascii_whitespace() || code[at] == b'&';
                at += 1;
                continue;
            }
            let end = at + code[at..].iter().take_while(|c| c.is_ascii_alphanumeric() || **c == b'_').count();
            let word = &text[at..end];
            if name_due {
                sections.names.insert(word.to_lowercase());
                name_due = false;
            } else if word.eq_ignore_ascii_case("implementation") {
                sections.in_interface = false;
                sections.implementation = true;
                if open.is_empty() {
                    break;
                }
            } else {
                name_due = sections.in_interface && (word.eq_ignore_ascii_case("procedure") || word.eq_ignore_ascii_case("function"));
                if name_due {
                    line += code[counted..at].iter().filter(|c| **c == b'\n').count() as i64;
                    counted = at;
                    name_due = !types.iter().any(|(start, end)| (*start..=*end).contains(&line));
                }
            }
            at = end;
        }
        Ok(())
    }

    fn pascal_read_directive(&mut self, file_path: &str, directive: &str, open: &mut Vec<Branch>, sections: &mut Sections, depth: usize) -> Res<()> {
        let word = re!(r"^\{\$(\w+)").captures(directive).map(|m| m[1].to_lowercase()).unwrap_or_default();
        match (word.as_str(), open.last_mut()) {
            ("if" | "ifdef" | "ifndef" | "ifopt", _) => open.push(Branch { from: sections.in_interface, any: false, has_else: false }),
            ("else" | "elseif", Some(top)) => {
                top.any |= sections.in_interface;
                top.has_else |= word == "else";
                sections.in_interface = top.from;
            }
            ("endif" | "ifend", Some(top)) => {
                sections.in_interface |= top.any || (!top.has_else && top.from);
                open.pop();
            }
            ("i" | "include", _) if sections.in_interface && depth < 3 => {
                let Some(name) = pascal_included_names(directive).into_iter().next() else { return Ok(()) };
                let files = self.pascal_project_files()?.by_name.get(&name).cloned().unwrap_or_default();
                if let Some(file) = pascal_nearest(files, file_path).filter(|file| file != file_path) {
                    self.pascal_read_sections(&file, sections, depth + 1)?;
                }
            }
            _ => {}
        }
        Ok(())
    }
}
