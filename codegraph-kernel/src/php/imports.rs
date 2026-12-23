//! PHP `use` and `include`/`require`: import refs and the names they bind.

use crate::walker::named_kids;
use super::*;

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
    /// literals appended to the including file's own directory (#3298). None
    /// for `$var`, interpolation, `$_SERVER['DOCUMENT_ROOT'] . '/x'`. Mirrored
    /// by phpStaticIncludePath in languages/php.ts.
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

    /// `__DIR__ . '/inc/' . 'a.php'`, with `DIRECTORY_SEPARATOR` read as `/`,
    /// written relative to the including file: `./inc/a.php`. The appended text
    /// must start with `/`, or the two run together, and name a file.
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
        let up = own_directory(self.text(head))?;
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
        Some(if up == 0 { format!("./{path}") } else { format!("{}{path}", "../".repeat(up)) })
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

/// How many directories above the including file's own `head` names.
fn own_directory(head: &str) -> Option<usize> {
    head.eq_ignore_ascii_case("__DIR__").then_some(0)
}
