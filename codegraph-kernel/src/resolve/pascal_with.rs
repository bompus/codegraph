//! What a bare name in a Pascal `with` body is a member of. Delphi looks a
//! name up in the subjects of the `with` statements around it first, the
//! innermost first: in `with TJsonWriter.CreateOwnedStream(tmp) do
//! SetText(result)`, `SetText` is the writer's.

use super::super::pascal_overloads::past_text;
use super::pascal_locals::code_lines;
use super::*;

/// A `with` statement, as offsets into its file's text.
struct WithStatement {
    /// As written: `with A, B do` has two.
    subjects: Vec<String>,
    /// Just after its `do`, and where its statement ends.
    start: usize,
    end: usize,
    /// The statement whose body holds this one.
    parent: Option<usize>,
}

/// A file's `with` statements in the order they start, and where its lines do.
pub(super) struct WithOutline {
    statements: Vec<WithStatement>,
    lines: Vec<usize>,
}

fn word_end(code: &[u8], at: usize) -> usize {
    at + code[at..].iter().take_while(|c| c.is_ascii_alphanumeric() || **c == b'_').count()
}

fn starts_word(c: u8) -> bool {
    c.is_ascii_alphabetic() || c == b'_'
}

/// A statement's subjects, from just after its `with`, and the offset after its `do`.
fn subjects_at(text: &str, from: usize) -> Option<(Vec<String>, usize)> {
    let code = text.as_bytes();
    let clean = |s: &str| {
        let bare = re!(r"(?s)\{[^}]*\}|\(\*.*?\*\)|//[^\n]*").replace_all(s, " ").into_owned();
        bare.split_whitespace().collect::<Vec<_>>().join(" ")
    };
    let (mut subjects, mut depth, mut part, mut at) = (Vec::new(), 0usize, from, from);
    while at < code.len().min(from + 2000) {
        let past = past_text(code, at);
        if past > at {
            at = past;
            continue;
        }
        match code[at] {
            c if starts_word(c) => {
                let end = word_end(code, at);
                if depth == 0 && text[at..end].eq_ignore_ascii_case("do") && code[at - 1] != b'&' {
                    subjects.push(clean(&text[part..at]));
                    return Some((subjects, end));
                }
                at = end;
                continue;
            }
            b'(' | b'[' => depth += 1,
            b')' | b']' => depth = depth.checked_sub(1)?,
            b',' if depth == 0 => {
                subjects.push(clean(&text[part..at]));
                part = at + 1;
            }
            b';' if depth == 0 => return None,
            _ => {}
        }
        at += 1;
    }
    None
}

/// A statement whose body is being read: the blocks, brackets and `if`s open around its start.
struct Open {
    index: usize,
    blocks: usize,
    brackets: usize,
    ifs: usize,
}

/// A text's `with` statements. A body runs to the `;` that ends the statement,
/// to the `end`, `until`, `except` or `finally` of the block it is in, or to an
/// `else` that is none of its own `if`s'. At each offset in `resets`, a routine
/// header at the start of a line, everything open ends.
fn scan(text: &str, resets: &[usize]) -> Vec<WithStatement> {
    let code = text.as_bytes();
    let mut statements: Vec<WithStatement> = Vec::new();
    let mut open: Vec<Open> = Vec::new();
    let mut blocks: Vec<&str> = Vec::new();
    let (mut brackets, mut at) = (0usize, 0usize);
    let mut resets = resets.iter().peekable();
    fn close(open: &mut Vec<Open>, statements: &mut [WithStatement], at: usize, ends: impl Fn(&Open) -> bool) {
        while let Some(o) = open.pop_if(|o| ends(o)) {
            statements[o.index].end = at;
        }
    }
    while at < code.len() {
        while let Some(reset) = resets.next_if(|reset| **reset <= at) {
            close(&mut open, &mut statements, *reset, |_| true);
            blocks.clear();
            brackets = 0;
        }
        let past = past_text(code, at);
        if past > at {
            at = past;
            continue;
        }
        if !starts_word(code[at]) {
            match code[at] {
                b'(' | b'[' => brackets += 1,
                b')' | b']' => {
                    brackets = brackets.saturating_sub(1);
                    close(&mut open, &mut statements, at, |o| o.brackets > brackets);
                }
                b';' => close(&mut open, &mut statements, at, |o| o.blocks >= blocks.len() && o.brackets >= brackets),
                _ => {}
            }
            at += 1;
            continue;
        }
        let mut end = word_end(code, at);
        // A keyword written as a name (`&begin`, `Foo.End`) is a name.
        let named = at > 0 && matches!(code[at - 1], b'&' | b'.');
        let word = if named { String::new() } else { text[at..end].to_ascii_lowercase() };
        let depth = blocks.len();
        // An assembler block is over only at its `end`.
        if blocks.last() != Some(&"asm") || word == "end" {
            match word.as_str() {
                "begin" | "try" | "case" | "repeat" => blocks.push(""),
                "asm" => blocks.push("asm"),
                "end" | "until" => {
                    close(&mut open, &mut statements, at, |o| o.blocks >= depth);
                    blocks.pop();
                }
                "except" | "finally" => close(&mut open, &mut statements, at, |o| o.blocks >= depth),
                "if" => {
                    if let Some(o) = open.last_mut().filter(|o| o.blocks == depth && o.brackets == brackets) {
                        o.ifs += 1;
                    }
                }
                "else" => {
                    while let Some(o) = open.last_mut().filter(|o| o.blocks >= depth && o.brackets == brackets) {
                        if o.ifs > 0 {
                            o.ifs -= 1;
                            break;
                        }
                        statements[o.index].end = at;
                        open.pop();
                    }
                }
                "with" => {
                    if let Some((subjects, start)) = subjects_at(text, end) {
                        let parent = open.last().map(|o| o.index);
                        open.push(Open { index: statements.len(), blocks: depth, brackets, ifs: 0 });
                        statements.push(WithStatement { subjects, start, end: code.len(), parent });
                        end = start;
                    }
                }
                _ => {}
            }
        }
        at = end;
    }
    statements
}

impl KernelResolver {
    /// The member a bare name in a `with` body is: the first subject's whose
    /// type declares it. None when no subject's does, or when one nearer the
    /// name has a type the project doesn't declare whole (`with
    /// TRegistry.Create do OpenKeyReadOnly(…)`), whose members aren't known.
    pub(super) fn pascal_with_member(&mut self, lower: &str, r: &ResolveRefIn) -> Res<Option<Arc<KNode>>> {
        let outline = self.pascal_with_outline(&r.file_path)?;
        let subjects = self.pascal_subjects_at(&outline, r);
        if subjects.is_empty() {
            return Ok(None);
        }
        let cls = self.pascal_class_of_call(r)?;
        for p in 0..subjects.len() {
            let Some(ty) = self.pascal_subject_type(&outline, &subjects, p, cls.as_deref(), r)? else { return Ok(None) };
            if let Some(member) = self.pascal_member_of_value(&ty, lower, &r.file_path)? {
                return Ok(Some(member));
            }
            if !self.pascal_hierarchy_in_project(&ty)? {
                return Ok(None);
            }
        }
        Ok(None)
    }

    fn pascal_with_outline(&mut self, file_path: &str) -> Res<Rc<WithOutline>> {
        if let Some(hit) = self.pascal.with_outlines.get(file_path) {
            return Ok(hit.clone());
        }
        let mut outline = WithOutline { statements: Vec::new(), lines: Vec::new() };
        if let Some(source) = self.read_file(file_path).filter(|s| re!(r"(?i)\bwith\b").is_match(s.text())) {
            let mut text = String::with_capacity(source.text().len());
            for line in source.iter() {
                outline.lines.push(text.len());
                text.push_str(line);
                text.push('\n');
            }
            let resets: Vec<usize> = self.pascal_header_classes(file_path)?.iter().filter_map(|h| outline.lines.get(h.line as usize - 1).copied()).collect();
            outline.statements = scan(&text, &resets);
        }
        let outline = Rc::new(outline);
        self.pascal.with_outlines.insert(file_path.to_string(), outline.clone());
        Ok(outline)
    }

    /// The subjects of the statements whose bodies hold a reference, in the
    /// order a name is looked up in them: `with A, B do` is `with A do with B do`.
    fn pascal_subjects_at(&mut self, outline: &WithOutline, r: &ResolveRefIn) -> Vec<(usize, usize)> {
        let row = (r.line - 1).max(0) as usize;
        let (Some(start), Some(source)) = (outline.lines.get(row), self.read_file(&r.file_path)) else { return Vec::new() };
        let at = start + super::super::names::js_unit_to_byte(&source[row], r.column.max(0) as usize);
        let mut subjects = Vec::new();
        let mut next = outline.statements.partition_point(|s| s.start <= at).checked_sub(1);
        while let Some(k) = next {
            let statement = &outline.statements[k];
            if statement.end > at {
                subjects.extend((0..statement.subjects.len()).rev().map(|subject| (k, subject)));
            }
            next = statement.parent;
        }
        subjects
    }

    /// The member of a subject around `r` that a name is, whatever the others are.
    pub(super) fn pascal_subjects_member(&mut self, lower: &str, r: &ResolveRefIn) -> Res<Option<Arc<KNode>>> {
        let outline = self.pascal_with_outline(&r.file_path)?;
        let subjects = self.pascal_subjects_at(&outline, r);
        let cls = if subjects.is_empty() { None } else { self.pascal_class_of_call(r)? };
        for p in 0..subjects.len() {
            if let Some(ty) = self.pascal_subject_type(&outline, &subjects, p, cls.as_deref(), r)? {
                if let Some(member) = self.pascal_member_of_value(&ty, lower, &r.file_path)? {
                    return Ok(Some(member));
                }
            }
        }
        Ok(None)
    }

    /// The class the project declares that the `p`th subject is a value of;
    /// the subjects after it are around it. None when the project doesn't
    /// declare its type, or the text doesn't say.
    fn pascal_subject_type(&mut self, outline: &WithOutline, subjects: &[(usize, usize)], p: usize, cls: Option<&KNode>, r: &ResolveRefIn) -> Res<Option<Arc<KNode>>> {
        let (statement, subject) = subjects[p];
        let key = (r.file_path.clone(), statement, subject);
        if let Some(hit) = self.pascal.subject_types.get(&key) {
            return Ok(hit.clone());
        }
        // (Ends a cycle while the subjects around it are typed.)
        self.pascal.subject_types.insert(key.clone(), None);
        let text = outline.statements[statement].subjects[subject].as_str();
        // The first name is first a member of a subject around this one, as any name in a `with` body.
        let ty = self.pascal_type_of_expression(text, cls, r, |this, head| {
            for q in p + 1..subjects.len() {
                if let Some(around) = this.pascal_subject_type(outline, subjects, q, cls, r)? {
                    if let Some(member) = this.pascal_member_of_value(&around, head, &r.file_path)? {
                        return Ok(Some(member));
                    }
                }
            }
            Ok(None)
        })?;
        self.pascal.subject_types.insert(key, ty.clone());
        Ok(ty)
    }

    /// Whether the project declares a class's whole hierarchy, so a name its
    /// classes don't declare is not its member. The ancestors of an old-style
    /// object or of an interface aren't all read.
    pub(super) fn pascal_hierarchy_in_project(&mut self, cls: &KNode) -> Res<bool> {
        const ROOTS: &[&str] = &["tobject", "tinterfacedobject", "iinterface", "iunknown", "idispatch"];
        let root = |name: &str| ROOTS.contains(&name.to_lowercase().as_str());
        for c in self.pascal_ancestors(cls)? {
            if super::pascal_helpers::is_helper(&c) {
                if !self.pascal_helper_whole(&c)? {
                    return Ok(false);
                }
                continue;
            }
            let head = self.read_file(&c.file_path).map_or(String::new(), |s| {
                let from = ((c.start_line - 1).max(0) as usize).min(s.len());
                code_lines(&s[from..(from + 2).min(s.len())]).join(" ") + " "
            });
            let parent = re!(r"(?i)=\s*(?:disp)?interface\s*\(\s*&?(?:\w+\.)*(\w+)").captures(&head).map(|m| m[1].to_string());
            if re!(r"(?i)=\s*(?:packed\s+)?object\s*\(").is_match(&head) || parent.is_some_and(|p| !root(&p)) {
                return Ok(false);
            }
            // A class's first supertype is its ancestor; the others are interfaces it implements.
            if let Some(base) = self.pascal_declared_supertypes(&c)?.first().filter(|base| !root(base) && !re!(r"^I[A-Z]").is_match(base)) {
                if self.pascal_class_named(base, &c.file_path)?.is_none() {
                    return Ok(false);
                }
            }
        }
        Ok(true)
    }
}
