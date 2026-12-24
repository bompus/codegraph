//! Calls written in an expression macro's arguments (#3251).
//!
//! tree-sitter leaves a macro's arguments as a flat token tree, so a call in
//! `format!("{}", label())` has no `call_expression`. For the macros whose
//! arguments are plain Rust expressions, the tokens are read back into the
//! names `extract_call` gives the same calls, each placed where its expression
//! starts. Any other macro may have a syntax of its own and is left alone.

use super::*;

/// std's formatting, assertion and collection macros, and serde_json's `json!`.
const EXPRESSION_MACROS: &[&str] = &[
    "format", "format_args", "print", "println", "eprint", "eprintln", "write", "writeln", "panic",
    "assert", "assert_eq", "assert_ne", "debug_assert", "debug_assert_eq", "debug_assert_ne",
    "vec", "matches", "dbg", "todo", "unimplemented", "unreachable", "json",
];

/// Keywords a token tree writes as an `identifier`.
const KEYWORDS: &[&str] = &[
    "as", "async", "await", "box", "break", "const", "continue", "dyn", "else", "enum", "extern", "false", "fn",
    "for", "if", "impl", "in", "let", "loop", "match", "mod", "move", "mut", "pub", "ref", "return", "static",
    "struct", "trait", "true", "type", "unsafe", "use", "where", "while", "yield",
];

/// Names a token tree writes as tokens of their own.
const CONTEXTUAL: &[&str] = &["default", "union", "gen"];

/// A macro's tokens, read by position; past the end every question answers "".
struct Tokens<'t> {
    list: Vec<Node<'t>>,
    src: &'t str,
}

impl<'t> Tokens<'t> {
    /// A group's tokens, its delimiters left out.
    fn of(group: Node<'t>, src: &'t str) -> Self {
        let mut list: Vec<Node> = group.children(&mut group.walk()).collect();
        list.pop();
        if !list.is_empty() {
            list.remove(0);
        }
        Tokens { list, src }
    }

    fn kind(&self, i: usize) -> &'static str {
        self.list.get(i).map_or("", |t| t.kind())
    }

    fn text(&self, i: usize) -> &'t str {
        self.list.get(i).map_or("", |t| &self.src[t.byte_range()])
    }

    /// `(`, `[` or `{` when the token is a group.
    fn group(&self, i: usize) -> &'static str {
        match self.list.get(i) {
            Some(t) if t.kind() == "token_tree" => t.child(0).map_or("", |c| c.kind()),
            _ => "",
        }
    }

    fn is_name(&self, i: usize) -> bool {
        CONTEXTUAL.contains(&self.kind(i)) || (self.kind(i) == "identifier" && !KEYWORDS.contains(&self.text(i)))
    }

    fn is_segment(&self, i: usize) -> bool {
        self.is_name(i) || matches!(self.kind(i), "self" | "super" | "crate" | "primitive_type")
    }

    /// The token's keyword, whichever way the grammar writes it.
    fn word(&self, i: usize) -> &'t str {
        if self.kind(i) == "identifier" { self.text(i) } else { self.kind(i) }
    }

    /// Whether the token before `i` ends an operand, so that a `<` or `|` at `i` is an operator.
    fn after_operand(&self, i: usize) -> bool {
        i > 0 && (self.is_name(i - 1) || is_literal_receiver(self.kind(i - 1)) || matches!(self.kind(i - 1), "token_tree" | "self" | "?" | "await" | "primitive_type"))
    }

    /// Whether a match arm's body at `i` may end without a comma: a block, or
    /// what ends in one.
    fn is_block_like(&self, i: usize) -> bool {
        matches!(self.word(i), "unsafe" | "async" | "const" | "loop" | "if" | "match" | "while" | "for")
            || self.group(i) == "{"
            || (self.kind(i + 1) == "!" && self.group(i + 2) == "{")
    }

    /// A path's segments as `extract_call` spells them.
    fn joined(&self, segments: &[usize]) -> String {
        segments.iter().map(|&s| self.text(s)).collect::<Vec<_>>().join("::")
    }

    /// Past the turbofish `<…>` that starts at `i`.
    fn past_angles(&self, i: usize) -> Option<usize> {
        let mut depth = 0;
        for j in i..self.list.len() {
            depth += match self.kind(j) {
                "<" => 1,
                "<<" => 2,
                ">" => -1,
                ">>" => -2,
                ";" => return None,
                _ => 0,
            };
            if depth <= 0 {
                return (depth == 0).then_some(j + 1);
            }
        }
        None
    }

    /// The path the tokens hold and nothing else, after an optional `*`.
    fn only_path(&self) -> Option<String> {
        let first = (self.kind(0) == "*") as usize;
        let (segments, end) = self.is_segment(first).then(|| self.path(first))?;
        (end == self.list.len() && self.is_name(segments[segments.len() - 1])).then(|| self.joined(&segments))
    }

    /// The path that starts at `i`, turbofishes dropped: its segments, and the index past it.
    fn path(&self, mut i: usize) -> (Vec<usize>, usize) {
        let mut segments = Vec::new();
        loop {
            segments.push(i);
            i += 1;
            if self.kind(i) != "::" {
                break;
            }
            let mut next = i + 1;
            if self.kind(next) == "<" {
                let Some(past) = self.past_angles(next) else { break };
                i = past;
                next = past + 1;
                if self.kind(past) != "::" {
                    break;
                }
            }
            if !self.is_segment(next) {
                break;
            }
            i = next;
        }
        (segments, i)
    }
}

/// One name a macro's arguments use, its edge kind, and where its expression starts.
pub(super) type MacroRef<'t> = (String, u8, Node<'t>);

/// The calls in `mac`'s arguments; none unless it is an expression macro.
pub(super) fn arg_refs<'t>(mac: Node<'t>, src: &'t str) -> Vec<MacroRef<'t>> {
    let mut scan = Scan { src, out: Vec::new() };
    let tree = named_kids(mac).find(|c| c.kind() == "token_tree");
    if let (Some(name), Some(tree)) = (mac.named_child(0), tree) {
        let path = &src[name.byte_range()];
        scan.expression_macro(path.rsplit("::").next().unwrap_or(path).trim(), tree);
    }
    scan.out
}

struct Scan<'t> {
    src: &'t str,
    out: Vec<MacroRef<'t>>,
}

impl<'t> Scan<'t> {
    fn expression_macro(&mut self, name: &str, args: Node<'t>) {
        if EXPRESSION_MACROS.contains(&name) {
            self.group(args, name == "matches", false);
        }
    }

    /// `pattern`: the group is in a pattern, which calls nothing.
    /// `matches_args`: it is a `matches!`'s own arguments, whose pattern runs
    /// from the first comma to an `if` guard.
    fn group(&mut self, group: Node<'t>, mut matches_args: bool, mut pattern: bool) {
        stack_guard!();
        let tokens = Tokens::of(group, self.src);
        let arms = (0..tokens.list.len()).any(|i| tokens.kind(i) == "=>");
        pattern |= arms;
        // The token that ends the pattern a `let`, a `for` or a closure's `|` began.
        let mut until = "";
        let mut block_body = false;
        let mut i = 0;
        while i < tokens.list.len() {
            let word = tokens.word(i);
            if matches_args && word == "," {
                (matches_args, pattern) = (false, true);
            } else if !until.is_empty() && word == until {
                (until, pattern) = ("", false);
            } else if until.is_empty() && pattern && word == "if" {
                pattern = false;
            } else if arms && word == "=>" {
                (pattern, block_body) = (false, tokens.is_block_like(i + 1));
            } else if arms && word == "," {
                pattern = true;
            } else if !pattern && word == "let" {
                (until, pattern) = ("=", true);
            } else if !pattern && word == "for" && tokens.kind(i + 1) != "<" {
                (until, pattern) = ("in", true);
            } else if !pattern && word == "|" && !tokens.after_operand(i) {
                (until, pattern) = ("|", true);
            } else {
                i = self.expr(&tokens, i, pattern).max(i + 1);
                if block_body && !pattern && tokens.group(i - 1) == "{" && tokens.word(i) != "else" {
                    (block_body, pattern) = (false, true);
                }
                continue;
            }
            i += 1;
        }
    }

    /// The expression that starts at `i`, with what it is called on; returns the index past it.
    fn expr(&mut self, tokens: &Tokens<'t>, mut i: usize, pattern: bool) -> usize {
        let start = i;
        // What a `(` right after would call.
        let mut callee: Option<String> = None;
        let qualified = (tokens.kind(i) == "<" && !tokens.after_operand(i)).then(|| tokens.past_angles(i)).flatten();
        let wrapped = (tokens.group(i) == "(" && tokens.group(i + 1) == "(").then(|| Tokens::of(tokens.list[i], self.src).only_path()).flatten();
        if let Some(past) = qualified.filter(|&past| tokens.kind(past) == "::" && tokens.is_segment(past + 1)) {
            // `<Foo as Bar>::make()`
            let (segments, end) = tokens.path(past + 1);
            let owner = &self.src[tokens.list[i].start_byte()..tokens.list[past - 1].end_byte()];
            callee = Some(format!("{owner}::{}", tokens.joined(&segments)));
            i = end;
        } else if let Some(path) = wrapped {
            // `(helper)()`
            callee = Some(path);
            i += 1;
        } else if !is_literal_receiver(tokens.kind(i)) && tokens.kind(i) != "token_tree" {
            let leading = tokens.kind(i) == "::";
            i += leading as usize;
            if !tokens.is_segment(i) || (tokens.kind(start) == "primitive_type" && tokens.kind(i + 1) != "::") {
                return i;
            }
            let (segments, past) = tokens.path(i);
            i = past;
            let last = segments[segments.len() - 1];
            if tokens.kind(i) == "!" && tokens.kind(i + 1) == "token_tree" {
                self.expression_macro(tokens.text(last), tokens.list[i + 1]);
                i += 2;
            } else if leading || segments.len() > 1 {
                callee = Some(format!("{}{}", if leading { "::" } else { "" }, tokens.joined(&segments)));
            } else if tokens.is_name(last) {
                callee = Some(tokens.text(last).to_string());
            }
        } else if tokens.kind(i) != "token_tree" {
            i += 1;
        }
        loop {
            if tokens.kind(i) == "token_tree" {
                if let (Some(name), "(", false) = (&callee, tokens.group(i), pattern) {
                    self.out.push((name.clone(), crate::buffers::EDGE_CALLS, tokens.list[start]));
                }
                // An index into a pattern's path is an expression again.
                self.group(tokens.list[i], false, pattern && (i == start || tokens.group(i) != "["));
                i += 1;
            } else if tokens.kind(i) == "?" {
                i += 1;
            } else if tokens.kind(i) == "." && (tokens.is_name(i + 1) || matches!(tokens.kind(i + 1), "await" | "integer_literal")) {
                // A field or a method: its arguments are read, its own name is not yet.
                i += 2;
                if tokens.kind(i) == "::" && tokens.kind(i + 1) == "<" {
                    let Some(past) = tokens.past_angles(i + 1) else { break };
                    i = past;
                }
            } else {
                break;
            }
            callee = None;
        }
        i
    }
}
