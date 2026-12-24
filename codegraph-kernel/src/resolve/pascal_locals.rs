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

/// Where the text stands in a routine: what a `name: Type` there declares.
#[derive(PartialEq)]
enum Section {
    Heading,
    Vars,
    Other,
}

/// The declarations in a routine's lines, or in those of a program's own code.
fn read_locals(code: &[String], from: i64, routine: bool) -> HashMap<String, Vec<Local>> {
    let indents: Vec<usize> = code.iter().map(|line| line.len() - line.trim_start().len()).collect();
    let word = |i: usize| code[i].trim_start().split(|c: char| !c.is_alphanumeric() && c != '_').next().unwrap_or("").to_lowercase();
    // A block ends at a line indented less than it; a loop or an anonymous
    // method (`inside`) also at one indented as much, but for its `begin`.
    let block_end = |i: usize, inside: bool| {
        let ends = |j: usize| !code[j].trim().is_empty() && (indents[j] < indents[i] || (inside && indents[j] == indents[i] && word(j) != "begin"));
        from + (i + 1..code.len()).find(|&j| ends(j)).unwrap_or(code.len()) as i64 - 1
    };
    let mut found: HashMap<String, Vec<Local>> = HashMap::new();
    let (mut section, mut body, mut method_vars, mut record) = (Section::Heading, (!routine).then_some(0), None, false);
    for (i, line) in code.iter().enumerate() {
        // (A section indented no more than the body ends it, whatever its `end` was indented like.)
        if body.is_some_and(|open| indents[i] <= open) && re!(r"(?i)^\s*(?:var|const|type)\s*$").is_match(line) {
            body = None;
        }
        match (word(i).as_str(), body) {
            ("var" | "threadvar" | "const", None) => section = Section::Vars,
            ("var", Some(_)) => method_vars = line.trim().eq_ignore_ascii_case("var").then_some(i),
            ("type" | "label", None) => section = Section::Other,
            ("procedure" | "function" | "constructor" | "destructor" | "operator", None) => section = Section::Heading,
            ("begin" | "asm", _) => {
                method_vars = None;
                if body.is_none() && !re!(r"(?i)\bend\s*;?\s*$").is_match(line) {
                    body = Some(indents[i]);
                }
            }
            ("end", Some(open)) if open == indents[i] => (section, body) = (Section::Other, None),
            ("end", None) => record = false,
            _ => {}
        }
        let mut declare = |name: &str, until: i64, ty: &str| {
            let local = Local { line: from + i as i64, until, ty: ty.trim().to_string() };
            found.entry(name.trim().trim_start_matches('&').to_lowercase()).or_default().push(local);
        };
        for m in re!(r"((?:&?[A-Za-z_]\w*\s*,\s*)*&?[A-Za-z_]\w*)\s*:\s*([^;=)]+)").captures_iter(line) {
            let before = &line[..m.get(0).map_or(0, |all| all.start())];
            let parameter = re!(r"(?i)\b(?:procedure|function)\s*\([^()]*$").is_match(before);
            let until = match body {
                _ if before.ends_with('.') => continue,
                None if section == Section::Heading && !re!(r"(?i)\bfunction\s+(?:\w+\.)*$").is_match(before) => i64::MAX,
                None if section == Section::Vars && !parameter && !record => i64::MAX,
                Some(_) if parameter || re!(r"(?i)\bfor\s+var\s+$").is_match(before) => block_end(i, true),
                Some(_) if re!(r"(?i)\bvar\s+$").is_match(before) => block_end(i, false),
                // (An anonymous method's `var` section, whose `begin` is indented like its `var`.)
                Some(_) if method_vars.is_some() => block_end(method_vars.unwrap_or(i), false),
                _ => continue,
            };
            m[1].split(',').for_each(|name| declare(name, until, &m[2]));
        }
        // `var X := TFoo.Create`, and one whose type isn't written, which hides the name all the same.
        if body.is_some() {
            for m in re!(r"(?i)\b(for\s+)?var\s+(&?[a-z_]\w*)\s*(?::=\s*(?:&?([a-z_][\w.]*?)\s*\.\s*create\b)?|in\b)").captures_iter(line) {
                declare(&m[2], block_end(i, m.get(1).is_some()), m.get(3).map_or("", |ty| ty.as_str()));
            }
        }
        record |= section == Section::Vars && re!(r"(?i)\brecord\b").is_match(line) && !re!(r"(?i)\bend\b").is_match(line);
    }
    found
}

impl KernelResolver {
    /// The type, as written, of the parameter or local around the call
    /// that a name means at a reference: the nearest one above whose scope
    /// holds it. Empty for one written without a type.
    pub(super) fn pascal_local_type_text(&mut self, lower: &str, r: &ResolveRefIn) -> Res<Option<String>> {
        let headers = self.pascal_header_classes(&r.file_path)?;
        let next = headers.partition_point(|h| h.line <= r.line);
        let Some(header) = next.checked_sub(1).map(|at| &headers[at]) else { return Ok(None) };
        // (After a routine's `end;`, the text from the next line on.)
        let (from, routine) = (header.line + i64::from(!header.routine), header.routine);
        // (Calls come routine by routine, so the last one read is kept.)
        let locals = match self.pascal.locals.clone().filter(|locals| locals.from == from && locals.file == r.file_path) {
            Some(locals) => locals,
            None => {
                let Some(source) = self.read_file(&r.file_path) else { return Ok(None) };
                let end = headers.get(next).map_or(source.len(), |h| h.line as usize - 1);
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
