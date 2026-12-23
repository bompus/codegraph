//! Calls and variant paths written in an expression macro's arguments (#3251).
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

/// What a `(` or a `.method(` after an expression names, as `extract_call` has it.
enum Expr {
    /// A method call on it names nothing.
    Literal,
    /// `Foo::new`, called by its path.
    Path(String),
    /// `Foo::new()`, which keeps its path under one more method.
    PathCall(String),
    /// Fields and method calls on `self` or a name, and how many.
    Chain(String, usize),
    /// Anything else: a method call on it keeps the bare method name.
    Other,
}

impl Expr {
    fn method_call(&self, method: &str) -> Option<String> {
        match self {
            Expr::Literal => None,
            Expr::PathCall(path) => Some(format!("{path}().{method}")),
            Expr::Chain(chain, links) if *links > 0 || !matches!(chain.as_str(), "this" | "cls" | "super") => {
                Some(format!("{chain}.{method}"))
            }
            _ => Some(method.to_string()),
        }
    }

    /// The expression one field (`name`) or method call (`name()`) further on.
    fn link(self, name: &str, call: bool) -> Expr {
        let nameable = is_rust_ident(name) || (!call && !name.is_empty() && name.bytes().all(|b| b.is_ascii_digit()));
        match self {
            Expr::Chain(chain, links) if nameable && links < RECEIVER_CHAIN_MAX_LINKS && (links > 0 || is_rust_ident(&chain)) => {
                Expr::Chain(format!("{chain}.{name}{}", if call { "()" } else { "" }), links + 1)
            }
            _ => Expr::Other,
        }
    }
}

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
pub type MacroRef<'t> = (String, u8, Node<'t>);

/// The calls and variant paths in `mac`'s arguments; none unless it is an expression macro.
pub(super) fn arg_refs<'t>(mac: Node<'t>, src: &'t str) -> Vec<MacroRef<'t>> {
    let mut scan = Scan { src, out: Vec::new() };
    let tree = named_kids(mac).find(|c| c.kind() == "token_tree");
    if let (Some(name), Some(tree)) = (mac.named_child(0), tree) {
        let path = &src[name.byte_range()];
        scan.expression_macro(path.rsplit("::").next().unwrap_or(path).trim(), tree);
    }
    scan.out
}

/// Every macro invocation in `source` with its `arg_refs`, for the generic
/// extractor, which reads a file this walker's stack guard hands over.
pub fn file_arg_refs<'t>(tree: &'t tree_sitter::Tree, source: &'t str) -> Vec<(Node<'t>, MacroRef<'t>)> {
    let mut out = Vec::new();
    let mut cursor = tree.walk();
    loop {
        let node = cursor.node();
        if node.kind() == "macro_invocation" {
            out.extend(arg_refs(node, source).into_iter().map(|r| (node, r)));
        }
        if cursor.goto_first_child() {
            continue;
        }
        while !cursor.goto_next_sibling() {
            if !cursor.goto_parent() {
                return out;
            }
        }
    }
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
        let mut expr = Expr::Other;
        let qualified = (tokens.kind(i) == "<" && !tokens.after_operand(i)).then(|| tokens.past_angles(i)).flatten();
        let wrapped = (tokens.group(i) == "(" && tokens.group(i + 1) == "(").then(|| Tokens::of(tokens.list[i], self.src).only_path()).flatten();
        if let Some(past) = qualified.filter(|&past| tokens.kind(past) == "::" && tokens.is_segment(past + 1)) {
            // `<Foo as Bar>::make()`
            let (segments, end) = tokens.path(past + 1);
            let owner = &self.src[tokens.list[i].start_byte()..tokens.list[past - 1].end_byte()];
            expr = Expr::Path(format!("{owner}::{}", tokens.joined(&segments)));
            i = end;
        } else if let Some(path) = wrapped {
            // `(helper)()`
            expr = Expr::Path(path);
            i += 1;
        } else if is_literal_receiver(tokens.kind(i)) {
            expr = Expr::Literal;
            i += 1;
        } else if tokens.kind(i) != "token_tree" {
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
                expr = Expr::Path(format!("{}{}", if leading { "::" } else { "" }, tokens.joined(&segments)));
                if pattern || !matches!(tokens.group(i), "(" | "{") {
                    self.push_variant_owner(tokens, &segments);
                }
            } else if tokens.is_name(last) || tokens.kind(last) == "self" {
                expr = Expr::Chain(tokens.text(last).to_string(), 0);
            }
        }
        loop {
            if tokens.kind(i) == "token_tree" {
                let called = tokens.group(i) == "(";
                let callee = match &expr {
                    Expr::Path(path) => Some(path),
                    Expr::Chain(name, 0) if name != "self" => Some(name),
                    _ => None,
                };
                if let (Some(name), true, false) = (callee, called, pattern) {
                    self.out.push((name.clone(), crate::buffers::EDGE_CALLS, tokens.list[start]));
                }
                // An index into a pattern's path is an expression again.
                self.group(tokens.list[i], false, pattern && (i == start || tokens.group(i) != "["));
                expr = match expr {
                    Expr::Path(path) if called => Expr::PathCall(path),
                    _ => Expr::Other,
                };
                i += 1;
            } else if tokens.kind(i) == "?" {
                expr = Expr::Other;
                i += 1;
            } else if tokens.kind(i) == "." && tokens.kind(i + 1) == "await" {
                expr = Expr::Other;
                i += 2;
            } else if tokens.kind(i) == "." && (tokens.is_name(i + 1) || tokens.kind(i + 1) == "integer_literal") {
                let member = tokens.text(i + 1);
                i += 2;
                if tokens.kind(i) == "::" && tokens.kind(i + 1) == "<" {
                    let Some(past) = tokens.past_angles(i + 1) else { break };
                    i = past;
                }
                let called = tokens.group(i) == "(";
                if called {
                    if let (Some(name), false) = (expr.method_call(member), pattern) {
                        self.out.push((name, crate::buffers::EDGE_CALLS, tokens.list[start]));
                    }
                    self.group(tokens.list[i], false, false);
                    i += 1;
                }
                expr = expr.link(member, called);
            } else {
                break;
            }
        }
        i
    }

    /// `Code::Bad` that no call follows, or in a pattern, references `Code`.
    fn push_variant_owner(&mut self, tokens: &Tokens<'t>, segments: &[usize]) {
        let [.., owner, member] = segments else { return };
        let name = tokens.text(*owner);
        let capitalized = |s: &str| s.starts_with(|c: char| c.is_ascii_uppercase());
        if capitalized(tokens.text(*member)) && capitalized(name) && is_rust_ident(name) && name != "Self"
            && tokens.kind(*owner) == "identifier"
        {
            self.out.push((name.to_string(), crate::buffers::EDGE_REFERENCES, tokens.list[*owner]));
        }
    }
}
