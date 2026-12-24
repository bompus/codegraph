//! Calls, variant paths and function values written in an expression macro's
//! arguments (#3251, #3484).
//!
//! tree-sitter leaves a macro's arguments as a flat token tree, so a call in
//! `format!("{}", label())` has no `call_expression`. For the macros whose
//! arguments are plain Rust expressions, listed or declared in the file, the file is parsed once more from a
//! copy in which each is spelled as a function call of the same length,
//! `format ("{}", label())`, and that tree is read as any other. Any
//! other macro may have a syntax of its own and is left alone.

use super::*;
use tree_sitter::Tree;

/// std's formatting, assertion and collection macros, and serde_json's `json!`.
pub(super) const EXPRESSION_MACROS: &[&str] = &[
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
    /// An edge kind, or FUNCTION_REF_CODE for a function passed as a value.
    pub kind: u8,
}

/// The copy of the file under way.
struct Rewrite<'t> {
    src: &'t str,
    copy: Vec<u8>,
    /// The macros the file declares to take Rust code.
    declared: HashSet<&'t str>,
    /// Where each rewritten macro's name ends.
    names: HashSet<usize>,
    /// Where the length of a `vec![value; length]` starts, by its arguments' start.
    lengths: HashMap<usize, usize>,
    /// The guards of `matches!`, whose names its blanked pattern may bind.
    guards: Vec<std::ops::Range<usize>>,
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

    /// Spells `path ! args` as a call; whether it is an expression macro.
    fn macro_call(&mut self, path: &str, name: Node<'t>, bang: Node<'t>, args: Node<'t>) -> bool {
        let (scope, text) = path.rsplit_once("::").unwrap_or(("", path));
        let text = text.trim();
        let own = matches!(scope.trim(), "" | "crate" | "self") && self.declared.contains(text);
        let listed = EXPRESSION_MACROS.contains(&text);
        // (`rt_test! { fn a() { … } }` is given whole functions, whose code is their own.)
        if !(listed || own) || (self.text(args).contains("fn ") && self.declares_function(args)) {
            return false;
        }
        self.names.insert(name.end_byte());
        self.copy[bang.start_byte()] = b' ';
        self.brackets(args, b'(', b')');
        let list = tokens(args);
        match text {
            "matches" => return self.matches_args(&list),
            "vec" => list.iter().filter(|t| t.kind() == ";").for_each(|t| {
                self.copy[t.start_byte()] = b',';
                self.lengths.insert(args.start_byte(), t.start_byte());
            }),
            _ => {}
        }
        self.group(&list, text == "json");
        true
    }

    /// Whether an `fn` with a name is anywhere in the group; the type `fn()` has none.
    fn declares_function(&self, group: Node<'t>) -> bool {
        stack_guard!();
        let list = tokens(group);
        list.windows(2).any(|pair| self.text(pair[0]) == "fn" && pair[1].kind() == "identifier")
            || list.iter().any(|t| t.kind() == "token_tree" && self.declares_function(*t))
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
                let path = (0..i - 1).rev().take_while(|&k| k == i - 2 || list[k].kind() == "::" || list[k + 1].kind() == "::").last();
                let path = &self.src[list[path.unwrap_or(i - 2)].start_byte()..list[i - 2].end_byte()];
                self.macro_call(path, list[i - 2], list[i - 1], token);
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
        self.guards.push(list[guard].start_byte()..list[list.len() - 1].end_byte());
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

    /// Whether what `node` of the copy holds is written as values: not what a
    /// macro formats or tests (`format!("{}", name)`), but for the elements of
    /// `vec!`, nor a JSON object's, nor in the guard of a `matches!`.
    fn passes_values(&self, node: Node, parent: Option<Node>) -> bool {
        if self.guards.iter().any(|guard| guard.contains(&node.start_byte())) {
            return false;
        }
        match node.kind() {
            "array_expression" => self.src.as_bytes()[node.start_byte()] == b'[',
            "arguments" => {
                let called = parent.and_then(|call| call.child_by_field_name("function"));
                called.is_none_or(|f| !self.names.contains(&f.end_byte()) || self.src[f.byte_range()].ends_with("vec"))
            }
            _ => true,
        }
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

/// The file with each expression macro spelled as a call, parsed.
struct Copy<'t> {
    rewrite: Rewrite<'t>,
    /// Where each outermost rewritten macro starts, and its arguments.
    macros: Vec<(usize, std::ops::Range<usize>)>,
    tree: Tree,
}

/// The tree of `src` with each expression macro spelled as a call of the same
/// length; none without such a macro.
pub fn expression_tree(src: &str, tree: &Tree) -> Option<Tree> {
    copy_of(src, tree).map(|copy| copy.tree)
}

/// None when no macro is rewritten, or the copy can't be parsed in the time the file has left.
fn copy_of<'t>(src: &'t str, tree: &'t Tree) -> Option<Copy<'t>> {
    let mut rewrite = Rewrite {
        src, copy: src.as_bytes().to_vec(), declared: declared_macros::names(src, tree),
        names: HashSet::new(), lengths: HashMap::new(), guards: Vec::new(), variants: Vec::new(),
    };
    let mut macros = Vec::new();
    let mut cursor = tree.walk();
    'file: loop {
        let node = cursor.node();
        if node.kind() == "macro_invocation" {
            let list = tokens(node);
            if let [name, bang, .., args] = list[..] {
                if args.kind() == "token_tree" && rewrite.macro_call(rewrite.text(name), name, bang, args) {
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
    if macros.is_empty() {
        return None;
    }
    // Only ASCII bytes changed, or whole characters became spaces.
    let copy = String::from_utf8(std::mem::take(&mut rewrite.copy)).ok()?;
    let tree = crate::langs::parse("rust", &copy).ok()?;
    Some(Copy { rewrite, macros, tree })
}

/// The calls, variant paths and function values in the arguments of the file's
/// expression macros.
pub fn refs(w: &Walker, tree: &Tree) -> Vec<MacroRef> {
    let mut out = Vec::new();
    let Some(Copy { mut rewrite, macros, tree: calls }) = copy_of(w.src, tree) else { return out };
    let within = |start: usize, end: usize| {
        let i = macros.partition_point(|(_, args)| args.end <= start);
        macros.get(i).filter(|(_, args)| args.start < end)
    };
    for (name, start) in std::mem::take(&mut rewrite.variants) {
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
            let values = if rewrite.passes_values(node, parent) { w.fn_ref_values(node) } else { Vec::new() };
            let end = rewrite.lengths.get(&node.start_byte()).filter(|_| node.kind() == "arguments").copied().unwrap_or(usize::MAX);
            let values = values.into_iter().filter(|(_, at)| at.start_byte() < end).map(|(name, at)| (name, crate::buffers::FUNCTION_REF_CODE, at));
            for (name, kind, at) in found.into_iter().chain(values) {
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
