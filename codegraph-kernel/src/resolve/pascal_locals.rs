//! What a Pascal routine declares for itself, by the lines each declaration
//! holds for. It is read from the text, since a tree with errors loses routines.

use super::super::pascal_overloads::past_text;
use super::*;

/// The declarations of the routine, or of the program's code, that starts at
/// line `from`, in the order they are written.
pub(super) struct PascalLocals {
    file: String,
    from: i64,
    by_name: HashMap<String, Vec<Local>>,
}

struct Local {
    line: i64,
    until: i64,
    /// As written; empty where the declaration gives none.
    ty: String,
}

/// Lines with their comments and strings blank, those over several lines too.
pub(super) fn code_lines(lines: &[String]) -> Vec<String> {
    let mut text = lines.join("\n").into_bytes();
    let mut at = 0;
    while at < text.len() {
        let past = past_text(&text, at);
        text[at..past].iter_mut().filter(|c| **c != b'\n').for_each(|c| *c = b' ');
        at = past.max(at + 1);
    }
    String::from_utf8_lossy(&text).split('\n').map(str::to_string).collect()
}

/// Where a line stands in a routine: what a `name: Type` there declares.
#[derive(Clone, Copy, PartialEq)]
enum Section {
    Heading,
    Vars,
    /// In the body; in an anonymous method's `var` section there, with its first line.
    Body(Option<usize>),
    /// A type the routine declares, or anything else that declares no local.
    Other,
}

/// The section each line of a routine, or of a program's own code, is in.
fn sections_of(code: &[String], indents: &[usize], routine: bool) -> Vec<Section> {
    let (mut section, mut body, mut types) = (if routine { Section::Heading } else { Section::Body(None) }, (!routine).then_some(0), 0usize);
    code.iter().enumerate().map(|(i, line)| {
        let word = first_word(line);
        let ends = re!(r"(?i)\bend\b").is_match(line);
        // (A section indented no more than the body ends it, whatever its `end` was indented like.)
        if body.is_some_and(|open| indents[i] <= open) && matches!(word.as_str(), "var" | "const" | "type") && line.trim().len() == word.len() {
            body = None;
        }
        if types > 0 && word == "end" {
            types -= 1;
            return Section::Other;
        }
        // A record or class written out, whose fields and methods are its own.
        let opens = body.is_none() && !ends && re!(r"(?i)[=:]\s*(?:packed\s+)?(?:record\b|(?:class|object|interface)\b(?:\s*\([^)]*\))?\s*$)").is_match(line);
        if types > 0 {
            types += usize::from(opens);
            return Section::Other;
        }
        match (word.as_str(), body) {
            ("var" | "threadvar" | "const", None) => section = Section::Vars,
            ("var", Some(_)) if line.trim().len() == 3 => section = Section::Body(Some(i)),
            ("type" | "label", None) => section = Section::Other,
            ("procedure" | "function" | "constructor" | "destructor" | "operator", None) => section = Section::Heading,
            ("begin" | "asm", None) if !re!(r"(?i)\bend\s*;?\s*$").is_match(line) => (section, body) = (Section::Body(None), Some(indents[i])),
            ("begin", Some(_)) => section = Section::Body(None),
            ("end", Some(open)) if open == indents[i] => (section, body) = (Section::Other, None),
            _ => {}
        }
        types += usize::from(opens);
        section
    }).collect()
}

fn first_word(line: &str) -> String {
    line.trim_start().split(|c: char| !c.is_alphanumeric() && c != '_').next().unwrap_or("").to_lowercase()
}

/// The declarations in a routine's lines, or in those of a program's own code.
fn read_locals(code: &[String], from: i64, routine: bool) -> HashMap<String, Vec<Local>> {
    let indents: Vec<usize> = code.iter().map(|line| line.len() - line.trim_start().len()).collect();
    let sections = sections_of(code, &indents, routine);
    // A block ends at a line indented less than it; a loop or an anonymous
    // method (`inside`) also at one indented as much, but for its `begin`.
    let block_end = |i: usize, inside: bool| {
        let ends = |j: usize| !code[j].trim().is_empty() && (indents[j] < indents[i] || (inside && indents[j] == indents[i] && first_word(&code[j]) != "begin"));
        from + (i + 1..code.len()).find(|&j| ends(j)).unwrap_or(code.len()) as i64 - 1
    };
    let mut starts = vec![0];
    starts.extend(code.iter().scan(0, |at, line| { *at += line.len() + 1; Some(*at) }));
    let text = code.join("\n");
    let line_at = |offset: usize| starts.partition_point(|&start| start <= offset) - 1;
    let mut found: HashMap<String, Vec<Local>> = HashMap::new();
    let mut declare = |name: &str, at: usize, until: i64, ty: &str| {
        let local = Local { line: from + line_at(at) as i64, until, ty: ty.trim().to_string() };
        found.entry(name.trim().trim_start_matches('&').to_lowercase()).or_default().push(local);
    };
    // The brackets open at a declaration: where each is, and whether it opens the parameters of a
    // `procedure(…)` with no name. A new heading or section starts over, should one never close.
    let mut open: Vec<(usize, bool)> = Vec::new();
    let mut read = 0;
    for m in re!(r"((?:&?[A-Za-z_]\w*\s*,\s*)*&?[A-Za-z_]\w*)\s*:\s*([^;=)]+)").captures_iter(&text) {
        let at = m.get(0).map_or(0, |all| all.start());
        for (k, c) in text.as_bytes()[read..at].iter().enumerate().map(|(k, c)| (read + k, *c)) {
            match c {
                b'(' => open.push((k, re!(r"(?i)\b(?:procedure|function)\s*$").is_match(&text[k.saturating_sub(40).max(starts[line_at(k).saturating_sub(1)])..k]))),
                b')' => { open.pop(); }
                b'\n' if matches!(sections[line_at(k + 1).min(sections.len() - 1)], Section::Heading | Section::Vars) && re!(r"(?i)^\s*(?:var|const|procedure|function|constructor|destructor|operator)\b").is_match(&code[line_at(k + 1).min(code.len() - 1)]) => open.clear(),
                _ => {}
            }
        }
        read = at;
        let line = line_at(at);
        let before = &text[starts[line]..at];
        let until = match sections[line] {
            _ if before.ends_with('.') => continue,
            Section::Heading if open.len() == 1 => i64::MAX,
            Section::Vars if open.is_empty() => i64::MAX,
            Section::Body(vars) => match open.last() {
                Some(&(bracket, true)) => block_end(line_at(bracket), true),
                _ if re!(r"(?i)\bfor\s+var\s+$").is_match(before) => block_end(line, true),
                _ if re!(r"(?i)\bvar\s+$").is_match(before) => block_end(line, false),
                // (An anonymous method's `var` section, whose `begin` is indented like its `var`.)
                _ => match vars { Some(vars) => block_end(vars, false), None => continue },
            },
            _ => continue,
        };
        let names = m.get(1).map_or(0..0, |names| names.range());
        let mut name_at = names.start;
        for name in text[names].split(',') {
            declare(name, name_at + name.len() - name.trim_start().len(), until, &m[2]);
            name_at += name.len() + 1;
        }
    }
    // `var X := TFoo.Create`, and one whose type isn't written, which hides the name all the same.
    for m in re!(r"(?i)\b(for\s+)?var\s+(&?[a-z_]\w*)\s*(?::=\s*(?:&?([a-z_][\w.]*?)\s*\.\s*create\b)?|in\b)").captures_iter(&text) {
        let (at, line) = (m.get(2).map_or(0, |name| name.start()), line_at(m.get(0).map_or(0, |all| all.start())));
        if matches!(sections[line], Section::Body(_)) {
            declare(&m[2], at, block_end(line, m.get(1).is_some()), m.get(3).map_or("", |ty| ty.as_str()));
        }
    }
    found.values_mut().for_each(|named| named.sort_by_key(|local| local.line));
    found
}

impl KernelResolver {
    /// The lines where a file's routines start and end, and whether each starts
    /// one: not a nested routine's, which can stand at the margin like the
    /// routine around it.
    fn pascal_outer_headers(&mut self, file_path: &str) -> Res<Rc<Vec<(i64, bool)>>> {
        if let Some(hit) = self.pascal.outer_headers.get(file_path) {
            return Ok(hit.clone());
        }
        let mut nested = Vec::new();
        for n in self.nodes_in_file(file_path)?.iter().filter(|n| pascal_is_routine(n)) {
            if self.pascal_is_nested_routine(n)? {
                nested.push((n.start_line, n.end_line));
            }
        }
        nested.sort_unstable();
        // (Nested ones may hold others: by start, the furthest end so far decides.)
        let (mut next, mut until) = (0, 0);
        let mut outer = Vec::new();
        for h in self.pascal_header_classes(file_path)?.iter() {
            while nested.get(next).is_some_and(|(start, _)| *start <= h.line) {
                until = until.max(nested[next].1);
                next += 1;
            }
            if h.line > until {
                outer.push((h.line, h.routine));
            }
        }
        let outer = Rc::new(outer);
        self.pascal.outer_headers.insert(file_path.to_string(), outer.clone());
        Ok(outer)
    }

    /// The type, as written, of the parameter or local around the call
    /// that a name means at a reference: the nearest one above whose scope
    /// holds it. Empty for one written without a type.
    pub(super) fn pascal_local_type_text(&mut self, lower: &str, r: &ResolveRefIn) -> Res<Option<String>> {
        let headers = self.pascal_outer_headers(&r.file_path)?;
        let next = headers.partition_point(|(line, _)| *line <= r.line);
        let Some((line, routine)) = next.checked_sub(1).map(|at| headers[at]) else { return Ok(None) };
        // (After a routine's `end;`, the text from the next line on.)
        let from = line + i64::from(!routine);
        // (Calls come routine by routine, so the last one read is kept.)
        let locals = match self.pascal.locals.clone().filter(|locals| locals.from == from && locals.file == r.file_path) {
            Some(locals) => locals,
            None => {
                let Some(source) = self.read_file(&r.file_path) else { return Ok(None) };
                let end = headers.get(next).map_or(source.len(), |(line, _)| *line as usize - 1);
                let mut by_name = read_locals(&code_lines(source.get(from as usize - 1..end).unwrap_or_default()), from, routine);
                // What a nested routine declares ends with it.
                for n in self.nodes_in_file(&r.file_path)?.iter().filter(|n| pascal_is_routine(n) && n.start_line > from && n.start_line <= end as i64) {
                    if self.pascal_is_nested_routine(n)? {
                        by_name.values_mut().flatten().filter(|l| (n.start_line..=n.end_line).contains(&l.line)).for_each(|l| l.until = l.until.min(n.end_line));
                    }
                }
                let locals = Rc::new(PascalLocals { file: r.file_path.clone(), from, by_name });
                self.pascal.locals = Some(locals.clone());
                locals
            }
        };
        let found = locals.by_name.get(lower).and_then(|named| named.iter().rev().find(|l| (l.line..=l.until).contains(&r.line)));
        Ok(found.map(|l| l.ty.clone()))
    }
}

/// The result type a function's node declares, as written: what follows its parameters.
pub(super) fn pascal_result_text(routine: &KNode) -> Option<String> {
    let signature = routine.signature.as_deref().unwrap_or("");
    let after = match signature.find('(') {
        Some(open) if !signature[..open].contains(':') => pascal_types::closing(signature, open).map_or("", |end| &signature[end + 1..]),
        _ => signature,
    };
    let written = after.trim_start().strip_prefix(':').map(|ty| ty.trim().trim_end_matches(';').to_string());
    written.or_else(|| routine.return_type.clone())
}
