//! PHP `use` and `include`/`require`: import refs and the names they bind.

use crate::walker::named_kids;
use crate::textutil::strip_js_ws;
use super::*;

/// PHP_DOCUMENT_ROOT (languages/php.ts): how an include built from the web
/// server's root is written, followed by the path appended to it. The resolver
/// places it under the project's web root.
pub(crate) const DOCUMENT_ROOT: &str = "$_SERVER['DOCUMENT_ROOT']";

impl<'t> Walker<'t> {
    /// pushPhpUseRef (3563): `Foo\Bar\Baz` → an `imports` ref named
    /// `Foo\Bar::Baz`; a global-namespace name (no `\` after stripping one
    /// leading `\`) emits nothing here.
    pub(super) fn push_php_use_ref(&mut self, fqn: &str, from_row: u32, node: Node) {
        let clean = fqn.strip_prefix('\\').unwrap_or(fqn);
        let Some(last_sep) = clean.rfind('\\') else { return };
        let name = format!("{}::{}", &clean[..last_sep], &clean[last_sep + 1..]);
        self.push_ref_at(from_row, &name, crate::buffers::EDGE_IMPORTS, node);
    }

    /// The path an include names without running code: a string literal, or
    /// literals appended to the including file's own directory or to the web
    /// server's root (#3298). None for `$var`, interpolation, `$base . '/x'`.
    /// Mirrored by phpStaticIncludePath in languages/php.ts.
    fn static_include_path(&self, node: Node<'t>) -> Option<String> {
        let mut arg = node.named_child(0)?;
        if arg.kind() == "parenthesized_expression" {
            arg = arg.named_child(0)?;
        }
        if arg.kind() == "binary_expression" {
            return self.directory_include_path(arg);
        }
        self.literal_text(arg).map(str::to_string)
    }

    /// A string's text, when it holds no interpolation or escape.
    fn literal_text(&self, arg: Node<'t>) -> Option<&'t str> {
        if !matches!(arg.kind(), "string" | "encapsed_string") || named_kids(arg).any(|c| c.kind() != "string_content") {
            return None;
        }
        Some(arg.named_child(0).map_or("", |c| self.text(c)))
    }

    /// `__DIR__ . '/inc/' . 'a.php'` or `dirname(__FILE__, 2) . '/a.php'`, with
    /// `DIRECTORY_SEPARATOR` read as `/`, written relative to the including file: `./inc/a.php`. The appended text
    /// must start with `/`, or the two run together, and name a file.
    /// `$_SERVER['DOCUMENT_ROOT'] . '/inc/c.php'` is written behind DOCUMENT_ROOT.
    fn directory_include_path(&self, expr: Node<'t>) -> Option<String> {
        // `a . b . c` nests to the left.
        let mut parts = Vec::new();
        let mut head = expr;
        while head.kind() == "binary_expression" {
            if self.text(head.child_by_field_name("operator")?) != "." {
                return None;
            }
            parts.push(head.child_by_field_name("right")?);
            head = head.child_by_field_name("left")?;
        }
        let served = self.is_document_root(head);
        let up = if served { 0 } else { self.own_directory(head)? };
        let mut path = String::new();
        for part in parts.into_iter().rev() {
            match self.literal_text(part) {
                Some(literal) => path.push_str(literal),
                None if self.text(part).trim_start_matches('\\') == "DIRECTORY_SEPARATOR" => path.push('/'),
                None => return None,
            }
        }
        if !path.starts_with('/') || path.ends_with('/') {
            return None;
        }
        // PHP reads `//` as `/`.
        let path = path.split('/').filter(|s| !s.is_empty()).collect::<Vec<_>>().join("/");
        Some(if served { format!("{DOCUMENT_ROOT}/{path}") } else if up == 0 { format!("./{path}") } else { format!("{}{path}", "../".repeat(up)) })
    }

    /// `$_SERVER['DOCUMENT_ROOT']`, in either quote and with any spacing inside
    /// the brackets: the folder the web server serves.
    fn is_document_root(&self, head: Node<'t>) -> bool {
        head.kind() == "subscript_expression"
            && head.named_child_count() == 2
            && head.named_child(0).is_some_and(|v| v.kind() == "variable_name" && self.text(v) == "$_SERVER")
            && head.named_child(1).and_then(|key| self.literal_text(key)) == Some("DOCUMENT_ROOT")
    }

    /// How many directories above the including file's own `head` names.
    fn own_directory(&self, head: Node<'t>) -> Option<usize> {
        let text = strip_js_ws(self.text(head));
        let dir = own_directory_re().captures(&text)?;
        let Some(from) = dir.get(2) else { return Some(0) };
        if dir[1].is_empty() && *self.dirname_shadowed.get_or_init(|| self.shadows_dirname(head)) {
            return None;
        }
        let levels = dir.get(3).map_or(Some(1), |n| n.as_str().parse::<usize>().ok())?;
        let up = levels - 1 + from.as_str().eq_ignore_ascii_case("__DIR__") as usize;
        (up < 16).then_some(up)
    }

    /// Whether an unqualified `dirname(…)` in the file reaches a function other
    /// than PHP's: one a `use function` imports, or one declared in a namespace
    /// (in none, that would redeclare the built-in, which PHP refuses).
    fn shadows_dirname(&self, node: Node<'t>) -> bool {
        let mut root = node;
        while let Some(parent) = root.parent() {
            root = parent;
        }
        let (mut namespaced, mut declared) = (false, false);
        let mut pending = vec![root];
        while let Some(node) = pending.pop() {
            match node.kind() {
                "namespace_use_declaration" if use_shadows_dirname(self.text(node)) => return true,
                "namespace_definition" => namespaced = true,
                "function_definition" => {
                    declared |= node.child_by_field_name("name").is_some_and(|n| self.text(n).eq_ignore_ascii_case("dirname"));
                }
                _ => {}
            }
            pending.extend(named_kids(node));
        }
        namespaced && declared
    }

    pub(super) fn extract_import(&mut self, node: Node<'t>) {
        let kind = node.kind();
        let import_text = self.text(node).trim().to_string();
        let imports_kind = crate::buffers::EDGE_IMPORTS;

        if matches!(
            kind,
            "include_expression" | "include_once_expression" | "require_expression"
                | "require_once_expression"
        ) {
            let Some(module_name) = self.static_include_path(node) else { return };
            if module_name.is_empty() {
                return;
            }
            self.create_node(
                "import",
                &module_name,
                node,
                Extra { signature: Some(import_text), ..Extra::default() },
            );
            let parent = self.top_row();
            self.push_ref_at(parent, &module_name, imports_kind, node);
            return;
        }

        // namespace_use_declaration.
        let ns_prefix = named_kids(node)
            .find(|c| c.kind() == "namespace_name");
        let use_group = named_kids(node)
            .find(|c| c.kind() == "namespace_use_group");
        if let (Some(ns_prefix), Some(use_group)) = (ns_prefix, use_group) {
            // Grouped `use A\{B, C as D, Sub\E}` — hook declines, the inline
            // branch emits per-member nodes named `A\B` (first `name` child =
            // the SOURCE name; a nested `Sub\E` clause has a qualified_name,
            // no direct `name` → SKIPPED, grammar-bump delta #2). All nodes
            // and refs sit at the whole declaration's position.
            let prefix = self.text(ns_prefix).to_string();
            let clauses: Vec<Node> = named_kids(use_group)
                .filter(|c| {
                    matches!(c.kind(), "namespace_use_group_clause" | "namespace_use_clause")
                })
                .collect();
            for clause in clauses {
                let ns_name = named_kids(clause)
                    .find(|c| c.kind() == "namespace_name");
                let name = match ns_name {
                    Some(nn) => named_kids(nn)
                        .find(|c| c.kind() == "name"),
                    None => named_kids(clause)
                        .find(|c| c.kind() == "name"),
                };
                if let Some(name) = name {
                    let full = format!("{prefix}\\{}", self.text(name));
                    self.create_node(
                        "import",
                        &full,
                        node,
                        Extra { signature: Some(import_text.clone()), ..Extra::default() },
                    );
                    let parent = self.top_row();
                    self.push_php_use_ref(&full, parent, node);
                    let local = self.use_local_name(clause, &full);
                    self.emit_import_binding(&local, &full, node);
                }
            }
            return;
        }

        // Single use (incl. `use function`/`use const`/aliased): the hook's
        // qualified_name-else-name read; alias never included.
        let use_clause = named_kids(node)
            .find(|c| c.kind() == "namespace_use_clause");
        let Some(use_clause) = use_clause else { return };
        let target = named_kids(use_clause)
            .find(|c| c.kind() == "qualified_name")
            .or_else(|| {
                named_kids(use_clause)
                    .find(|c| c.kind() == "name")
            });
        let Some(target) = target else { return }; // hook null → nothing
        let module_name = self.text(target).to_string();
        if module_name.is_empty() {
            return;
        }
        self.create_node(
            "import",
            &module_name,
            node,
            Extra { signature: Some(import_text), ..Extra::default() },
        );
        let parent = self.top_row();
        self.push_ref_at(parent, &module_name, imports_kind, node);
        // emitPhpUseRefs → the `Foo\Bar::Baz` ref (bare single-segment `use
        // Countable;` has no `\` → no `::` ref).
        self.push_php_use_ref(&module_name, parent, node);
        let local = self.use_local_name(use_clause, &module_name);
        self.emit_import_binding(&local, &module_name, node);
    }

    /// The local name a `use` clause binds: its `as` alias, else the last
    /// segment of the imported name. The grammar puts the alias as a bare
    /// `name` child after the target (`qualified_name` or, in a group, the
    /// first `name`).
    pub(super) fn use_local_name(&self, clause: Node<'t>, full: &str) -> String {
        let names: Vec<Node<'t>> = named_kids(clause).filter(|c| c.kind() == "name").collect();
        let has_qualified = named_kids(clause).any(|c| c.kind() == "qualified_name");
        let alias = if has_qualified { names.first() } else { names.get(1) };
        match alias {
            Some(a) => self.text(*a).to_string(),
            None => full.rsplit('\\').next().unwrap_or(full).to_string(),
        }
    }
}

/// The including file's directory, or one above it: `__DIR__`, `dirname(__FILE__)`,
/// `\dirname(__DIR__)`, `dirname(__FILE__, 2)`. The levels are a plain decimal of
/// at least 1 (`010` is octal in PHP), and a trailing comma is allowed.
fn own_directory_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)^(?:__DIR__|(\\?)dirname\((__FILE__|__DIR__)(?:,([1-9][0-9]*))?,?\))$").unwrap())
}

/// Whether the `use` declaration `text` binds the name `dirname` to a function
/// other than the global one: `use function A\b, Foo\dirname;`, `use Foo\{B,
/// function dirname};`, `use function Foo\x as dirname;`.
fn use_shadows_dirname(text: &str) -> bool {
    static RES: OnceLock<[Regex; 3]> = OnceLock::new();
    let [declaration, group, alias] = RES.get_or_init(|| {
        [r"(?is)^use\s+(function\s)?(.*?);?$", r"(?s)^([\w\\\s]*)\{(.*)\}$", r"(?i)\s+as\s+"].map(|re| Regex::new(re).unwrap())
    });
    let Some(parts) = declaration.captures(text.trim()) else { return false };
    let names = parts[2].trim();
    let (prefix, list) = match group.captures(names) {
        Some(g) => (g.get(1).unwrap().as_str(), g.get(2).unwrap().as_str()),
        None => ("", names),
    };
    list.split(',').any(|clause| {
        let clause = clause.trim();
        // In a mixed group, `function` marks each function on its own.
        let marked = clause.get(..8).is_some_and(|w| w.eq_ignore_ascii_case("function")) && clause[8..].starts_with(char::is_whitespace);
        if parts.get(1).is_none() && !marked {
            return false;
        }
        let mut sides = alias.splitn(if marked { clause[8..].trim() } else { clause }, 2);
        let path = strip_js_ws(&format!("{prefix}{}", sides.next().unwrap_or("")));
        let path = path.trim_start_matches('\\');
        let local = sides.next().unwrap_or_else(|| path.rsplit('\\').next().unwrap_or(path));
        local.trim().eq_ignore_ascii_case("dirname") && !path.eq_ignore_ascii_case("dirname")
    })
}
