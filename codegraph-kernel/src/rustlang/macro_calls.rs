//! Calls and variant paths written in an expression macro's arguments (#3251).
//!
//! tree-sitter leaves a macro's arguments as a flat token tree, so a call in
//! `format!("{}", label())` has no `call_expression`. For the macros whose
//! arguments are plain Rust expressions, the file is parsed once more from a
//! copy in which each is spelled as a function call of the same length,
//! `format ("{}", label())`, and that tree's calls are read as any others. Any
//! other macro may have a syntax of its own and is left alone.

use super::*;
use tree_sitter::Tree;

/// std's formatting, assertion and collection macros, and serde_json's `json!`.
const EXPRESSION_MACROS: &[&str] = &[
    "format", "format_args", "print", "println", "eprint", "eprintln", "write", "writeln", "panic",
    "assert", "assert_eq", "assert_ne", "debug_assert", "debug_assert_eq", "debug_assert_ne",
    "vec", "matches", "dbg", "todo", "unimplemented", "unreachable", "json",
];

/// One name a macro's arguments use.
pub struct MacroRef {
    /// Where the macro starts, and where the expression that uses the name does.
    pub macro_start: usize,
    pub start: usize,
    pub name: String,
    pub kind: u8,
}

/// The copy of the file under way.
struct Rewrite<'t> {
    src: &'t str,
    copy: Vec<u8>,
    /// Where each rewritten macro's name ends.
    names: HashSet<usize>,
    /// The variant paths of `matches!` patterns, which are no expression: the owner's name and place.
    variants: Vec<(String, usize)>,
}

fn tokens(group: Node<'_>) -> Vec<Node<'_>> {
    group.children(&mut group.walk()).collect()
}

impl<'t> Rewrite<'t> {
    fn text(&self, node: Node<'t>) -> &'t str {
        &self.src[node.byte_range()]
    }

    /// Spells `name ! args` as a call; whether it is an expression macro.
    fn macro_call(&mut self, name: Node<'t>, bang: Node<'t>, args: Node<'t>) -> bool {
        let text = self.text(name).rsplit("::").next().unwrap_or("").trim();
        if !EXPRESSION_MACROS.contains(&text) {
            return false;
        }
        self.names.insert(name.end_byte());
        self.copy[bang.start_byte()] = b' ';
        self.brackets(args, b'(', b')');
        let list = tokens(args);
        match text {
            "matches" => return self.matches_args(&list),
            "vec" => list.iter().filter(|t| t.kind() == ";").for_each(|t| self.copy[t.start_byte()] = b','),
            _ => {}
        }
        self.group(&list, text == "json");
        true
    }

    /// The group's last byte is no bracket when the file breaks off inside it.
    fn brackets(&mut self, group: Node<'t>, open: u8, close: u8) {
        self.copy[group.start_byte()] = open;
        if let Some(last @ (b')' | b']' | b'}')) = self.copy.get_mut(group.end_byte() - 1) {
            *last = close;
        }
    }

    /// `json`: the tokens are JSON values, so an object is spelled as an array.
    fn group(&mut self, list: &[Node<'t>], json: bool) {
        stack_guard!();
        for (i, &token) in list.iter().enumerate().filter(|(_, t)| t.kind() == "token_tree") {
            let inner = tokens(token);
            if i >= 2 && list[i - 1].kind() == "!" {
                self.macro_call(list[i - 2], list[i - 1], token);
            } else if json && matches!(list[i - 1].kind(), "(" | "[" | "{" | "," | ":") && inner[0].kind() != "(" {
                if inner[0].kind() == "{" {
                    self.brackets(token, b'[', b']');
                    inner.iter().filter(|t| t.kind() == ":").for_each(|t| self.copy[t.start_byte()] = b',');
                }
                self.group(&inner, true);
            } else {
                self.group(&inner, false);
            }
        }
    }

    /// Blanks the pattern, which runs from the first comma outside a turbofish to an `if` guard.
    fn matches_args(&mut self, list: &[Node<'t>]) -> bool {
        let mut angles = 0;
        let comma = (1..list.len()).find(|&i| {
            angles += match list[i].kind() {
                // (`i == 1`: a subject that starts `<T as Trait>::`.)
                "<" if angles > 0 || i == 1 || list[i - 1].kind() == "::" => 1,
                ">" if angles > 0 => -1,
                ">>" if angles > 0 => -2,
                _ => 0,
            };
            angles <= 0 && list[i].kind() == ","
        });
        let comma = comma.unwrap_or(list.len() - 1);
        let guard = (comma..list.len()).find(|&i| self.text(list[i]) == "if").unwrap_or(list.len() - 1);
        self.variant_paths(&list[comma..guard]);
        let end = if self.text(list[guard]) == "if" { list[guard].end_byte() } else { list[guard].start_byte() };
        for byte in &mut self.copy[list[comma].end_byte().min(end)..end] {
            if *byte != b'\n' {
                *byte = b' ';
            }
        }
        self.group(&list[..comma], false);
        self.group(&list[guard..], false);
        true
    }

    fn variant_paths(&mut self, list: &[Node<'t>]) {
        stack_guard!();
        for (i, &token) in list.iter().enumerate() {
            if token.kind() == "token_tree" {
                self.variant_paths(&tokens(token));
            } else if let (true, [owner, _, member, rest @ ..]) = (i > 0 && token.kind() == "::", &list[i.max(1) - 1..]) {
                let name = self.text(*owner);
                if owner.kind() == "identifier" && util::capitalized_re().is_match(name)
                    && self.text(*member).starts_with(|c: char| c.is_ascii_uppercase())
                    && rest.first().is_none_or(|t| t.kind() != "::")
                {
                    self.variants.push((name.to_string(), owner.start_byte()));
                }
            }
        }
    }
}

/// The calls and variant paths in the arguments of the file's expression
/// macros; none when the copy can't be parsed in the time the file has left.
pub fn refs(w: &Walker, tree: &Tree) -> Vec<MacroRef> {
    let mut rewrite = Rewrite { src: w.src, copy: w.src.as_bytes().to_vec(), names: HashSet::new(), variants: Vec::new() };
    let mut macros = Vec::new();
    let mut cursor = tree.walk();
    'file: loop {
        let node = cursor.node();
        if node.kind() == "macro_invocation" {
            let list = tokens(node);
            if let [name, bang, .., args] = list[..] {
                if args.kind() == "token_tree" && rewrite.macro_call(name, bang, args) {
                    macros.push((node.start_byte(), args.byte_range()));
                }
            }
        } else if cursor.goto_first_child() {
            continue;
        }
        while !cursor.goto_next_sibling() {
            if !cursor.goto_parent() {
                break 'file;
            }
        }
    }
    let mut out = Vec::new();
    if macros.is_empty() {
        return out;
    }
    // Only ASCII bytes changed, or whole characters became spaces.
    let Some(calls) = String::from_utf8(rewrite.copy).ok().and_then(|copy| crate::langs::parse("rust", &copy).ok()) else {
        return out;
    };
    let within = |start: usize, end: usize| {
        let i = macros.partition_point(|(_, args)| args.end <= start);
        macros.get(i).filter(|(_, args)| args.start < end)
    };
    for (name, start) in rewrite.variants {
        let at = tree.root_node().descendant_for_byte_range(start, start);
        let name = if name == "Self" { at.and_then(|n| w.receiver_type_of(n)) } else { Some(name) };
        if let (Some(&(macro_start, _)), Some(name)) = (within(start, start + 1), name) {
            out.push(MacroRef { macro_start, start, name, kind: crate::buffers::EDGE_REFERENCES });
        }
    }
    // These names are held before the arena sees one, so they count against its budget here.
    let mut room = crate::stack::arena_limit();
    let mut pending = vec![(calls.root_node(), None)];
    while let Some((node, parent)) = pending.pop() {
        let Some((macro_start, args)) = within(node.start_byte(), node.end_byte()) else { continue };
        if args.start <= node.start_byte() && node.end_byte() <= args.end {
            let found = if node.kind() == "call_expression" {
                let named = node.child_by_field_name("function").is_some_and(|f| !rewrite.names.contains(&f.end_byte()));
                named.then(|| w.call_name(node)).flatten().map(|name| (name, crate::buffers::EDGE_CALLS, node))
            } else {
                // `Mode::D { v: 1 }`: outside a macro its `instantiates` names the variant.
                let built = node.kind() == "scoped_type_identifier" && parent.is_some_and(|p: Node| p.kind() == "struct_expression");
                if built { w.variant_owner(node) } else { w.static_member(node, parent) }.map(|(name, at)| (name, crate::buffers::EDGE_REFERENCES, at))
            };
            if let Some((name, kind, at)) = found {
                if name.len() > room {
                    crate::stack::pass_arena_budget();
                    return Vec::new();
                }
                room -= name.len();
                out.push(MacroRef { macro_start: *macro_start, start: at.start_byte(), name, kind });
            }
        }
        let children = pending.len();
        pending.extend(named_kids(node).map(|c| (c, Some(node))));
        pending[children..].reverse();
    }
    out
}
