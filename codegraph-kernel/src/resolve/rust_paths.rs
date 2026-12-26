//! Rust module and item lookup, including inline modules and re-exported uses.
use super::super::iteration::descendant_for_position;
use super::super::rust_modules::rust_self_module_dir;
use super::super::*;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(in super::super) struct RustModule {
    pub(in super::super) file: String,
    pub(in super::super) inline: Vec<String>,
    /// The module a `#[path = "…"]` declaration loads this one from — its
    /// `super`, and the crate its `crate::` starts from. None for a module
    /// found at its conventional place.
    pub(in super::super) parent: Option<Rc<RustModule>>,
    /// The files a `#[path]` module's `#[cfg]` alternatives name, when more
    /// than one does; `file` is the first. What one alternative holds is that
    /// one's; a name two hold is the build's choice and stays unread.
    pub(in super::super) choices: Vec<String>,
}

/// The named children, without the comments between them.
pub(in super::super) fn rust_children(n: tree_sitter::Node<'_>) -> Vec<tree_sitter::Node<'_>> {
    // A cursor steps between siblings; `named_child(i)` counts from the first each time.
    n.named_children(&mut n.walk()).filter(|c| !matches!(c.kind(), "line_comment" | "block_comment")).collect()
}
/// The children of `n` of one kind. Every path of a file asks its module for
/// these, so of a wide node they are found once.
fn rust_children_of_kind<'t>(source: &SourceFile, n: tree_sitter::Node<'t>, kind: &'static str) -> Vec<tree_sitter::Node<'t>> {
    if n.child_count() < 64 {
        return rust_children(n).into_iter().filter(|c| c.kind() == kind).collect();
    }
    let starts = source.rust_kinds.borrow_mut().entry((node_span(n), kind))
        .or_insert_with(|| rust_children(n).iter().filter(|c| c.kind() == kind).map(|c| c.start_byte()).collect())
        .clone();
    let mut cursor = n.walk();
    starts.iter().filter_map(|&start| {
        cursor.goto_first_child_for_byte(start)?;
        let child = cursor.node();
        cursor.goto_parent();
        Some(child)
    }).filter(|c| c.kind() == kind).collect()
}
pub(in super::super) fn rust_text<'a>(n: tree_sitter::Node<'_>, text: &'a str) -> &'a str {
    &text[n.byte_range()]
}
pub(in super::super) fn rust_ancestor<'a>(
    mut n: tree_sitter::Node<'a>,
    kinds: &[&str],
) -> Option<tree_sitter::Node<'a>> {
    loop {
        if kinds.contains(&n.kind()) {
            return Some(n);
        }
        n = n.parent()?;
    }
}
pub(in super::super) fn rust_at<'a>(
    tree: &'a tree_sitter::Tree,
    source: &SourceFile,
    line: i64,
    col: i64,
) -> tree_sitter::Node<'a> {
    // The extractor writes JS (UTF-16) columns; tree-sitter points count
    // bytes, so a line holding an emoji before the call would land past it.
    let line_text = source.get((line - 1).max(0) as usize).map_or("", String::as_str);
    let byte_col = super::super::names::js_unit_to_byte(line_text, col.max(0) as usize);
    descendant_for_position(
        tree.root_node(),
        source.text(),
        ((line - 1).max(0) as usize, byte_col),
    )
}
pub(in super::super) fn rust_inline_at(mut n: tree_sitter::Node<'_>, text: &str) -> Vec<String> {
    let mut names = Vec::new();
    loop {
        if n.kind() == "mod_item" && n.child_by_field_name("body").is_some() {
            if let Some(name) = n.child_by_field_name("name") {
                names.push(rust_text(name, text).to_string());
            }
        }
        let Some(p) = n.parent() else { break };
        n = p;
    }
    names.reverse();
    names
}

/// What the `use`s written straight inside a node name, in order, and the
/// inline modules around them.
pub(in super::super) struct NodeUses {
    leaves: Vec<(String, Vec<String>)>,
    inline: Vec<String>,
}

/// Read once: a function of thousands of calls is asked for each of them.
fn rust_node_uses(source: &SourceFile, n: tree_sitter::Node<'_>) -> Rc<NodeUses> {
    if let Some(known) = source.rust_node_uses.borrow().get(&node_span(n)) {
        return known.clone();
    }
    let text = source.text();
    let mut leaves = Vec::new();
    let mut inline = Vec::new();
    for child in rust_children(n).into_iter().filter(|c| c.kind() == "use_declaration") {
        if leaves.is_empty() {
            inline = rust_inline_at(child, text);
        }
        rust_use_leaves(child, text, &[], &mut leaves);
    }
    let read = Rc::new(NodeUses { leaves, inline });
    source.rust_node_uses.borrow_mut().insert(node_span(n), read.clone());
    read
}

/// The `let`s written straight inside a block, in order.
pub(in super::super) fn rust_node_lets<'t>(source: &SourceFile, block: tree_sitter::Node<'t>) -> Vec<tree_sitter::Node<'t>> {
    let known = source.rust_node_lets.borrow().get(&node_span(block)).cloned();
    let starts = known.unwrap_or_else(|| {
        let starts: Rc<[usize]> = rust_children(block).iter().filter(|c| c.kind() == "let_declaration").map(|c| c.start_byte()).collect();
        source.rust_node_lets.borrow_mut().insert(node_span(block), starts.clone());
        starts
    });
    let mut cursor = block.walk();
    starts.iter().filter_map(|&at| {
        cursor.reset(block);
        cursor.goto_first_child_for_byte(at)?;
        Some(cursor.node())
    }).collect()
}

/// Flatten one grammar use tree, preserving full paths and local aliases.
pub(in super::super) fn rust_use_leaves(
    n: tree_sitter::Node<'_>,
    text: &str,
    prefix: &[String],
    out: &mut Vec<(String, Vec<String>)>,
) {
    let join = |s: &str| {
        let mut p = prefix.to_vec();
        p.extend(s.split("::").filter(|s| !s.is_empty()).map(str::to_string));
        p
    };
    match n.kind() {
        "use_declaration" => {
            for c in rust_children(n) {
                if c.kind() != "visibility_modifier" {
                    rust_use_leaves(c, text, prefix, out);
                }
            }
        }
        "scoped_use_list" => {
            let p = n
                .child_by_field_name("path")
                .map(|p| join(rust_text(p, text)))
                .unwrap_or(prefix.to_vec());
            if let Some(list) = n.child_by_field_name("list") {
                rust_use_leaves(list, text, &p, out);
            }
        }
        "use_list" => {
            for c in rust_children(n) {
                rust_use_leaves(c, text, prefix, out);
            }
        }
        "use_as_clause" => {
            if let (Some(path), Some(alias)) = (
                n.child_by_field_name("path"),
                n.child_by_field_name("alias"),
            ) {
                out.push((
                    rust_text(alias, text).to_string(),
                    join(rust_text(path, text)),
                ));
            }
        }
        "use_wildcard" => {
            let p = rust_children(n)
                .first()
                .map(|p| join(rust_text(*p, text)))
                .unwrap_or(prefix.to_vec());
            out.push(("*".into(), p));
        }
        "identifier" | "scoped_identifier" | "self" | "super" | "crate" => {
            let mut p = join(rust_text(n, text));
            if p.last().is_some_and(|s| s == "self") {
                p.pop();
            }
            if let Some(last) = p.last() {
                out.push((last.clone(), p));
            }
        }
        _ => {}
    }
}

impl KernelResolver {
    pub(in super::super) fn rust_tree_for(
        &mut self,
        file: &str,
    ) -> Option<(Rc<SourceFile>, Rc<tree_sitter::Tree>)> {
        let source = self.read_file(file)?;
        let cache_key = format!("rust-written\0{file}");
        if let Some((cached, Some(tree))) = self.tree_cache.get(&cache_key) {
            if Rc::ptr_eq(cached, &source) {
                return Some((source, tree.clone()));
            }
        }
        let r = ResolveRefIn {
            file_path: file.into(),
            language: "rust".into(),
            row_id: None,
            from_node_id: String::new(),
            reference_name: String::new(),
            reference_kind: String::new(),
            line: 1,
            column: 0,
            candidates: None,
            failure_reason: None, generated: None,
        };
        let mut tree = self.parsed_tree(&source, &r)?;
        // pin-project exposes its struct declaration inside a macro token tree.
        // Blank only the macro wrapper, keeping every source byte offset.
        let mut stack = vec![tree.root_node()];
        let mut wrappers = Vec::new();
        while let Some(node) = stack.pop() {
            if node.kind() == "macro_invocation"
                && node
                    .child_by_field_name("macro")
                    .is_some_and(|m| rust_text(m, source.text()).ends_with("pin_project"))
            {
                if let Some(body) = rust_children(node)
                    .into_iter()
                    .find(|n| n.kind() == "token_tree")
                {
                    wrappers.push((
                        node.start_byte(),
                        body.start_byte() + 1,
                        body.end_byte() - 1,
                    ));
                }
            } else if !matches!(node.kind(), "function_item" | "function_signature_item") {
                stack.extend(rust_children(node));
            }
        }
        if !wrappers.is_empty() {
            let mut bytes = source.text().as_bytes().to_vec();
            for (start, end, close) in wrappers {
                for b in &mut bytes[start..end] {
                    if *b != b'\n' && *b != b'\r' {
                        *b = b' ';
                    }
                }
                bytes[close] = b' ';
            }
            if let Ok(parsed) =
                crate::tree::parse_with_cached_parser(std::str::from_utf8(&bytes).ok()?, "rust")
            {
                tree = Rc::new(parsed);
                self.tree_cache.put(
                    format!("rust\0{file}"),
                    (source.clone(), Some(tree.clone())),
                );
            }
        }
        self.tree_cache.put(cache_key, (source.clone(), Some(tree.clone())));
        Some((source, tree))
    }
    pub(in super::super) fn rust_module_at(
        &mut self,
        file: &str,
        line: i64,
        col: i64,
    ) -> RustModule {
        let inline = self
            .rust_tree_for(file)
            .map(|(s, t)| rust_inline_at(rust_at(&t, &s, line, col), s.text()))
            .unwrap_or_default();
        RustModule {
            file: file.into(),
            inline,
            parent: None,
            choices: Vec::new(),
        }
    }
    fn rust_module_body<'a>(
        tree: &'a tree_sitter::Tree,
        text: &str,
        inline: &[String],
    ) -> Option<tree_sitter::Node<'a>> {
        let mut body = tree.root_node();
        for seg in inline {
            body = rust_children(body)
                .into_iter()
                .find(|n| {
                    n.kind() == "mod_item"
                        && n.child_by_field_name("name")
                            .is_some_and(|x| rust_text(x, text) == seg)
                })?
                .child_by_field_name("body")?;
        }
        Some(body)
    }
    /// The `use`s in reach at a byte offset, innermost first. An inline module
    /// sees its parent's only through `use super::*`.
    pub(in super::super) fn rust_visible_uses(
        &mut self,
        file: &str,
        at: usize,
    ) -> Vec<(String, Vec<String>, RustModule)> {
        let Some((source, tree)) = self.rust_tree_for(file) else {
            return Vec::new();
        };
        let text = source.text();
        let mut n = tree
            .root_node()
            .named_descendant_for_byte_range(at.min(text.len()), at.min(text.len()))
            .unwrap_or(tree.root_node());
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        let mut sees_parent = false;
        loop {
            let uses = rust_node_uses(&source, n);
            for (name, path) in &uses.leaves {
                sees_parent |= name == "*" && path == &["super"];
                if name == "*" || seen.insert(name.clone()) {
                    out.push((
                        name.clone(),
                        path.clone(),
                        RustModule {
                            file: file.into(),
                            inline: uses.inline.clone(),
                            parent: None,
                            choices: Vec::new(),
                        },
                    ));
                }
            }
            if n.kind() == "mod_item" && !std::mem::replace(&mut sees_parent, false) {
                break;
            }
            let Some(parent) = n.parent() else { break };
            n = parent;
        }
        out
    }
    pub(in super::super) fn rust_root_module(&mut self, file: &str) -> Option<RustModule> {
        if let Some(root) = self.rust_root_module_at(file) {
            return Some(root);
        }
        // A file a `#[path]` declaration loads starts `crate::` from the
        // declaring file's crate.
        let parent = self.rust_path_declaring_module(file, 0)?;
        self.rust_root_module_at(&parent.file)
    }

    fn rust_root_module_at(&mut self, file: &str) -> Option<RustModule> {
        let dir = self.rust_crate_root_dir(file).ok()??;
        for name in ["lib.rs", "main.rs"] {
            let p = pos_join(&dir, name);
            if self.file_exists(&p) {
                return Some(RustModule {
                    file: p,
                    inline: Vec::new(),
                    parent: None,
                    choices: Vec::new(),
                });
            }
        }
        None
    }
    /// The directory a `#[path = "…"]` is read from: the declaring file's
    /// own directory for a module-level declaration (`mod.rs`/`lib.rs`/
    /// `main.rs` are their directory), and an inline `mod`'s own directory
    /// for one written inside it.
    fn rust_path_dir(m: &RustModule) -> String {
        if m.inline.is_empty() {
            pos_dirname(&m.file).to_string()
        } else {
            Self::rust_module_dir(m)
        }
    }

    /// The directory a module's own submodules live in: the declaring
    /// file's (`mod.rs`/`lib.rs`/`main.rs` are their directory; another file
    /// adds its stem), then each inline `mod` segment. This is the
    /// conventional place, not where a `#[path]` points.
    fn rust_module_dir(m: &RustModule) -> String {
        let mut dir = rust_self_module_dir(&m.file);
        for seg in &m.inline {
            dir = pos_join(&dir, seg);
        }
        dir
    }

    /// The attributes written directly above an item.
    fn rust_attributes(decl: tree_sitter::Node<'_>, text: &str) -> Vec<String> {
        let mut out = Vec::new();
        let mut prev = decl.prev_named_sibling();
        while let Some(p) = prev {
            if p.kind() != "attribute_item" {
                break;
            }
            out.push(rust_text(p, text).to_string());
            prev = p.prev_named_sibling();
        }
        out
    }

    /// The `#[path = "…"]` a module declaration loads, when the build does
    /// not decide it: a `cfg_attr` path depends on the configuration and is
    /// not read. A `#[cfg]` beside a plain path is fine (one file either way).
    fn rust_mod_path(decl: tree_sitter::Node<'_>, text: &str) -> Option<String> {
        let attrs = Self::rust_attributes(decl, text);
        if attrs.iter().any(|a| a.contains("cfg_attr")) {
            return None;
        }
        for a in attrs {
            if let Some(c) = re!(r#"#\s*\[\s*path\s*=\s*"([^"]+)"\s*\]"#).captures(&a) {
                return Some(c[1].to_string());
            }
        }
        None
    }

    fn rust_submodule(&mut self, m: &RustModule, name: &str) -> Option<RustModule> {
        // A `#[cfg]` alternative module: each file is walked the same way,
        // and a step further down the path that only one alternative holds
        // is that one's.
        if !m.choices.is_empty() {
            let mut found: Vec<RustModule> = Vec::new();
            for file in &m.choices {
                let choice = RustModule {
                    file: file.clone(),
                    inline: Vec::new(),
                    parent: None,
                    choices: Vec::new(),
                };
                if let Some(sub) = self.rust_submodule(&choice, name) {
                    let mut sub = sub;
                    sub.parent = Some(Rc::new(choice));
                    found.push(sub);
                }
            }
            found.dedup_by(|a, b| a.file == b.file);
            return match found.len() {
                0 => None,
                1 => found.pop(),
                _ => {
                    self.rust_ambiguous_module = true;
                    None
                }
            };
        }
        // A file module: its `#[path]`, if any; inline modules are handled
        // from the same body below.
        let mut file_mods: Vec<(Option<String>, bool)> = Vec::new();
        let mut inline = false;
        if let Some((source, tree)) = self.rust_tree_for(&m.file) {
            let text = source.text();
            let body = Self::rust_module_body(&tree, text, &m.inline)?;
            for n in rust_children_of_kind(&source, body, "mod_item") {
                if !n
                    .child_by_field_name("name")
                    .is_some_and(|x| rust_text(x, text) == name)
                {
                    continue;
                }
                if n.child_by_field_name("body").is_some() {
                    inline = true;
                } else {
                    let attrs = Self::rust_attributes(n, text);
                    let cfg_attr = attrs.iter().any(|a| a.contains("cfg_attr"));
                    file_mods.push((Self::rust_mod_path(n, text), cfg_attr));
                }
            }
        }
        if inline {
            let mut sub = m.clone();
            sub.inline.push(name.into());
            sub.parent = None;
            return Some(sub);
        }
        if !file_mods.is_empty() {
            // A `cfg_attr` path, or `#[cfg]` alternatives that name a file
            // each, depend on the build: the module has no one file to read.
            if file_mods.iter().any(|(_, cfg_attr)| *cfg_attr) {
                self.rust_ambiguous_module = true;
                return None;
            }
            let path_mods: Vec<&String> =
                file_mods.iter().filter_map(|(path, _)| path.as_ref()).collect();
            if path_mods.len() > 1 {
                // `#[cfg]` alternatives name a file each: keep every file.
                // What one holds is that one's; a name two hold is the
                // build's choice (rust_cfg_choice_items).
                let files: Vec<String> =
                    path_mods.iter().map(|p| pos_resolve(&Self::rust_path_dir(m), p)).collect();
                if files.iter().any(|f| !self.file_exists(f)) {
                    self.rust_ambiguous_module = true;
                    return None;
                }
                return Some(RustModule {
                    file: files[0].clone(),
                    inline: Vec::new(),
                    parent: Some(Rc::new(m.clone())),
                    choices: files,
                });
            }
            if let Some(path) = path_mods.first() {
                let file = pos_resolve(&Self::rust_path_dir(m), path);
                if !self.file_exists(&file) {
                    return None;
                }
                return Some(RustModule {
                    file,
                    inline: Vec::new(),
                    parent: Some(Rc::new(m.clone())),
                    choices: Vec::new(),
                });
            }
        }
        let dir = Self::rust_module_dir(m);
        for p in [
            pos_join(&dir, &format!("{name}.rs")),
            pos_join(&dir, &format!("{name}/mod.rs")),
        ] {
            if self.file_exists(&p) {
                return Some(RustModule {
                    file: p,
                    inline: Vec::new(),
                    parent: None,
                    choices: Vec::new(),
                });
            }
        }
        None
    }

    /// Every `#[path]` declaration in the project, by the file it loads.
    /// Built on first use: only a file whose `super`/`crate::` is not at its
    /// conventional place needs it.
    fn rust_path_declarations(&mut self) -> Rc<HashMap<String, Vec<RustModule>>> {
        if let Some(hit) = &self.rust_path_decls {
            return hit.clone();
        }
        let mut map: HashMap<String, Vec<RustModule>> = HashMap::new();
        let files = self.project_files().unwrap_or_default();
        let mut candidates: Vec<String> = Vec::new();
        for file in files.iter().filter(|f| f.ends_with(".rs")) {
            if self
                .read_file(file)
                .is_some_and(|s| re!(r"#\s*\[\s*(?:cfg_attr|path)").is_match(s.text()))
            {
                candidates.push(file.clone());
            }
        }
        for file in candidates {
            let Some((source, tree)) = self.rust_tree_for(&file) else { continue };
            let text = source.text().to_string();
            let mut stack = vec![tree.root_node()];
            while let Some(n) = stack.pop() {
                if n.kind() == "mod_item" && n.child_by_field_name("body").is_none() {
                    if let Some(path) = Self::rust_mod_path(n, &text) {
                        let declaring = RustModule {
                            file: file.clone(),
                            inline: rust_inline_at(n, &text),
                            parent: None,
                            choices: Vec::new(),
                        };
                        let target = pos_resolve(&Self::rust_path_dir(&declaring), &path);
                        map.entry(target).or_default().push(declaring);
                    }
                }
                stack.extend(rust_children(n));
            }
        }
        let map = Rc::new(map);
        self.rust_path_decls = Some(map.clone());
        map
    }

    /// The module that declares `file` with a `#[path]` attribute, when
    /// exactly one declaration in the project loads it.
    pub(in super::super) fn rust_path_declaring_module(&mut self, file: &str, depth: usize) -> Option<RustModule> {
        if depth > 8 {
            return None;
        }
        let decls = self.rust_path_declarations();
        let sites = decls.get(file)?;
        if sites.len() != 1 {
            return None;
        }
        let site = &sites[0];
        let parent = if site.inline.is_empty() {
            self.rust_path_declaring_module(&site.file, depth + 1).map(Rc::new)
        } else {
            None
        };
        Some(RustModule {
            file: site.file.clone(),
            inline: site.inline.clone(),
            parent,
            choices: Vec::new(),
        })
    }

    fn rust_super_module(&mut self, m: &RustModule) -> Option<RustModule> {
        let mut m = m.clone();
        if m.inline.pop().is_some() {
            return Some(m);
        }
        if let Some(parent) = &m.parent {
            return Some((**parent).clone());
        }
        let dir = pos_dirname(&rust_self_module_dir(&m.file)).to_string();
        for p in [
            pos_join(&dir, "mod.rs"),
            pos_join(&dir, "lib.rs"),
            pos_join(&dir, "main.rs"),
            format!("{dir}.rs"),
        ] {
            if self.file_exists(&p) {
                return Some(RustModule {
                    file: p,
                    inline: Vec::new(),
                    parent: None,
                    choices: Vec::new(),
                });
            }
        }
        // A file a `#[path]` declaration loads: its `super` is the module
        // that declares it, wherever the file sits.
        self.rust_path_declaring_module(&m.file, 0)
    }

    pub(in super::super) fn rust_walk_module(
        &mut self,
        path: &[String],
        from: &RustModule,
        depth: usize,
    ) -> Option<RustModule> {
        self.rust_walk_module_with(path, from, depth, true)
    }

    /// Whether `m` is `outer` or a module inside it.
    fn rust_module_within(&mut self, m: &RustModule, outer: &RustModule) -> bool {
        let mut at = m.clone();
        for _ in 0..16 {
            if at.file == outer.file && at.inline == outer.inline {
                return true;
            }
            match self.rust_super_module(&at) {
                Some(up) => at = up,
                None => return false,
            }
        }
        false
    }

    /// The module `name` as a glob of `m` sees one: every module `m` declares
    /// or names in a `use`, or with `public_only` the ones it makes public (of
    /// any reach).
    fn rust_glob_member(&mut self, m: &RustModule, name: &str, public_only: bool, depth: usize) -> Option<RustModule> {
        let (source, tree) = self.rust_tree_for(&m.file)?;
        let text = source.text();
        for n in rust_children(Self::rust_module_body(&tree, text, &m.inline)?) {
            if public_only && !Self::rust_is_public(n) {
                continue;
            }
            if n.kind() == "mod_item" && n.child_by_field_name("name").is_some_and(|x| rust_text(x, text) == name) {
                return self.rust_submodule(m, name);
            }
            if n.kind() == "use_declaration" {
                let mut leaves = Vec::new();
                rust_use_leaves(n, text, &[], &mut leaves);
                if let Some((_, path)) = leaves.into_iter().find(|(local, _)| local == name) {
                    return self.rust_walk_module(&path, m, depth + 1);
                }
            }
        }
        None
    }

    fn rust_is_public(item: tree_sitter::Node<'_>) -> bool {
        rust_children(item).iter().any(|c| c.kind() == "visibility_modifier")
    }

    /// The module `name` that a glob `m` writes at its own level brings in: a
    /// test's `use super::*` sees every module its parent declares, a glob of
    /// any other module only what that one makes public, its own `pub use …::*`
    /// included. A glob's path is walked without globs, `depth` counts on
    /// through the aliases a member leads to, and `seen` holds the modules
    /// under way, so modules that lead back to each other end the walk. Two
    /// globs that bring in different modules are the build's choice.
    fn rust_globbed_module(
        &mut self,
        m: &RustModule,
        name: &str,
        depth: usize,
        public_only: bool,
        seen: &mut HashSet<String>,
    ) -> Option<RustModule> {
        if depth > 8 || !seen.insert(format!("{}\0{}\0{public_only}", m.file, m.inline.join("::"))) {
            return None;
        }
        let (source, tree) = self.rust_tree_for(&m.file)?;
        let mut globs = Vec::new();
        for n in rust_children_of_kind(&source, Self::rust_module_body(&tree, source.text(), &m.inline)?, "use_declaration") {
            if rust_text(n, source.text()).contains('*')
                && (!public_only || Self::rust_is_public(n))
            {
                let mut leaves = Vec::new();
                rust_use_leaves(n, source.text(), &[], &mut leaves);
                globs.extend(leaves.into_iter().filter(|(local, _)| local == "*").map(|(_, path)| path));
            }
        }
        let mut found: Option<RustModule> = None;
        for path in globs {
            // A glob of a module the build chooses says nothing of `name`.
            let ambiguous = self.rust_ambiguous_module;
            let sub = self.rust_walk_module_with(&path, m, depth + 1, false);
            self.rust_ambiguous_module = ambiguous;
            let Some(sub) = sub.filter(|sub| sub.choices.is_empty()) else { continue };
            let outside = !self.rust_module_within(m, &sub);
            let member = self.rust_glob_member(&sub, name, outside, depth);
            self.rust_ambiguous_module = ambiguous;
            let Some(hit) = member.or_else(|| self.rust_globbed_module(&sub, name, depth + 1, outside, seen)) else {
                continue;
            };
            if found.as_ref().is_some_and(|f| f.file != hit.file || f.inline != hit.inline) {
                self.rust_ambiguous_module = true;
                return None;
            }
            found = Some(hit);
        }
        found
    }

    fn rust_walk_module_with(
        &mut self,
        path: &[String],
        from: &RustModule,
        depth: usize,
        globs: bool,
    ) -> Option<RustModule> {
        if depth > 24 {
            return None;
        }
        let mut m = from.clone();
        let mut i = 0;
        if let Some(first) = path.first() {
            match first.as_str() {
                "crate" => {
                    m = self.rust_root_module(&from.file)?;
                    i = 1;
                }
                "self" => i = 1,
                "super" => {
                    while path.get(i).is_some_and(|s| s == "super") {
                        m = self.rust_super_module(&m)?;
                        i += 1;
                    }
                }
                "std" | "core" | "alloc" => return None,
                _ => {
                    // Resolve a project crate through its manifest, never an unrelated namesake module.
                    let graph = self.rust_crate_graph().ok()?;
                    let own = graph
                        .crates
                        .iter()
                        .filter(|(dir, _)| {
                            from.file.starts_with(&format!("{dir}/")) || dir.is_empty()
                        })
                        .max_by_key(|(dir, _)| dir.len());
                    let target = own.and_then(|(_, c)| {
                        if c.name == *first {
                            own.map(|(d, _)| d.clone())
                        } else {
                            c.keys.get(first).cloned()
                        }
                    });
                    if let Some(dir) = target {
                        let p = pos_join(&dir, "src/lib.rs");
                        if self.file_exists(&p) {
                            m = RustModule {
                                file: p,
                                inline: Vec::new(),
                                parent: None,
                                choices: Vec::new(),
                            };
                            i = 1;
                        }
                    }
                }
            }
        }
        while let Some(seg) = path.get(i) {
            if let Some(sub) = self.rust_submodule(&m, seg) {
                m = sub;
                i += 1;
                continue;
            }
            let (source, tree) = self.rust_tree_for(&m.file)?;
            let body = Self::rust_module_body(&tree, source.text(), &m.inline)?;
            let mut alias = None;
            for child in rust_children_of_kind(&source, body, "use_declaration") {
                let mut leaves = Vec::new();
                rust_use_leaves(child, source.text(), &[], &mut leaves);
                if let Some((_, p)) = leaves.into_iter().find(|(n, _)| n == seg) {
                    alias = Some(p);
                    break;
                }
            }
            if let Some(mut p) = alias {
                p.extend_from_slice(&path[i + 1..]);
                return self.rust_walk_module_with(&p, &m, depth + 1, globs);
            }
            // (A capitalized head is a type, never a module a glob brings in.)
            if i == 0 && globs && !seg.starts_with(|c: char| c.is_ascii_uppercase()) {
                // Only what these globs say counts, not an earlier path's answer.
                let ambiguous = std::mem::replace(&mut self.rust_ambiguous_module, false);
                if let Some(sub) = self.rust_globbed_module(&m, seg, depth + 1, false, &mut HashSet::new()) {
                    self.rust_ambiguous_module = ambiguous;
                    m = sub;
                    i += 1;
                    continue;
                }
                if self.rust_ambiguous_module {
                    return None;
                }
                self.rust_ambiguous_module = ambiguous;
            }
            // Bare module names in Rust 2015 use paths may be crate-relative.
            if i == 0 {
                let root = self.rust_root_module(&from.file)?;
                if root != m {
                    return self.rust_walk_module_with(path, &root, depth + 1, globs);
                }
            }
            return None;
        }
        Some(m)
    }
    pub(in super::super) fn rust_items_in_module(
        &mut self,
        m: &RustModule,
        name: &str,
        public_only: bool,
        seen: &mut HashSet<String>,
    ) -> Res<Vec<Arc<KNode>>> {
        if !m.choices.is_empty() {
            return self.rust_cfg_choice_items(m, name, public_only, seen);
        }
        let key = format!("{}:{:?}:{name}:{public_only}", m.file, m.inline);
        if seen.len() > 64 || !seen.insert(key) {
            return Ok(Vec::new());
        }
        let mut own = Vec::new();
        let nodes = self.nodes_named_in_file(&m.file, name)?;
        for node in nodes.iter().filter(|n| {
            n.language == "rust"
                && n.name == name
                && matches!(
                    n.kind.as_str(),
                    "function"
                        | "struct"
                        | "enum"
                        | "union"
                        | "trait"
                        | "type_alias"
                        | "variable"
                        | "constant"
                )
        }) {
            if node.qualified_name.ends_with(&format!("::{}", node.name)) {
                continue;
            }
            if public_only && node.visibility.as_deref() == Some("private") {
                continue;
            }
            if self
                .rust_module_at(&node.file_path, node.start_line, node.start_column)
                .inline
                == m.inline
            {
                own.push(node.clone());
            }
        }
        if !own.is_empty() {
            return Ok(own);
        }
        let Some((source, tree)) = self.rust_tree_for(&m.file) else {
            return Ok(own);
        };
        let Some(body) = Self::rust_module_body(&tree, source.text(), &m.inline) else {
            return Ok(own);
        };
        // Macro token trees contain module declarations and re-exports too.
        let mut stack = rust_children(body);
        while let Some(n) = stack.pop() {
            if n.kind() == "use_declaration" {
                if public_only && !rust_text(n, source.text()).trim_start().starts_with("pub") {
                    continue;
                }
                let mut leaves = Vec::new();
                rust_use_leaves(n, source.text(), &[], &mut leaves);
                for (local, p) in leaves {
                    if local == name {
                        if let Some(items) = self.rust_path_items(&p, m, false, seen)? {
                            own.extend(items);
                        }
                    } else if local == "*" {
                        if let Some(sub) = self.rust_walk_module(&p, m, 0) {
                            own.extend(self.rust_items_in_module(&sub, name, true, seen)?);
                        }
                    }
                }
            } else if matches!(n.kind(), "macro_invocation" | "token_tree") {
                stack.extend(rust_children(n));
            }
        }
        // Tree-sitter leaves a macro's use statements inside a token_tree; parse
        // that token text separately while retaining the same module identity.
        // A leaf's local name is written in its `use`, so text without `name` has none.
        if own.is_empty() {
            for (public, uses) in self.rust_use_texts(m, &source, rust_text(body, source.text())).iter() {
                if public_only && !public || !uses.contains(name) {
                    continue;
                }
                let snippet = format!("use {uses};");
                if let Ok(t) = crate::tree::parse_with_cached_parser(&snippet, "rust") {
                    let mut leaves = Vec::new();
                    for n in rust_children(t.root_node()) {
                        rust_use_leaves(n, &snippet, &[], &mut leaves);
                    }
                    for (local, p) in leaves {
                        if local == name {
                            if let Some(items) = self.rust_path_items(&p, m, false, seen)? {
                                own.extend(items);
                            }
                        }
                    }
                }
            }
        }
        own.sort_by(|a, b| a.id.cmp(&b.id));
        own.dedup_by(|a, b| a.id == b.id);
        Ok(own)
    }
    /// What each `use …;` in a module body's text names, and whether it is `pub`.
    fn rust_use_texts(&mut self, m: &RustModule, source: &Rc<SourceFile>, body: &str) -> Rc<Vec<(bool, String)>> {
        let key = format!("{}\0{}", m.file, m.inline.join("::"));
        if let Some((cached, uses)) = self.rust_use_texts.get(&key) {
            if Rc::ptr_eq(cached, source) {
                return uses.clone();
            }
        }
        let uses = Rc::new(
            re!(r"(?m)\b(pub(?:\([^)]*\))?\s+)?use\s+([^;]+);")
                .captures_iter(body)
                .map(|c| (c.get(1).is_some(), c[2].to_string()))
                .collect::<Vec<_>>(),
        );
        self.rust_use_texts.put(key, (source.clone(), uses.clone()));
        uses
    }
    /// A name a `#[cfg]` alternative module holds: the one alternative that
    /// holds it answers; two that disagree are the build's choice, so the
    /// name stays unread.
    fn rust_cfg_choice_items(
        &mut self,
        m: &RustModule,
        name: &str,
        public_only: bool,
        seen: &mut HashSet<String>,
    ) -> Res<Vec<Arc<KNode>>> {
        let mut per_file: Vec<Vec<Arc<KNode>>> = Vec::new();
        for file in &m.choices {
            let choice = RustModule {
                file: file.clone(),
                inline: Vec::new(),
                parent: None,
                choices: Vec::new(),
            };
            let items = self.rust_items_in_module(&choice, name, public_only, seen)?;
            if !items.is_empty() {
                per_file.push(items);
            }
        }
        if per_file.len() == 1 {
            return Ok(per_file.pop().unwrap());
        }
        if per_file.len() > 1 {
            self.rust_ambiguous_module = true;
        }
        Ok(Vec::new())
    }

    pub(in super::super) fn rust_path_items(
        &mut self,
        path: &[String],
        from: &RustModule,
        public_only: bool,
        seen: &mut HashSet<String>,
    ) -> Res<Option<Vec<Arc<KNode>>>> {
        let Some((leaf, prefix)) = path.split_last() else {
            return Ok(None);
        };
        let Some(m) = self.rust_walk_module(prefix, from, 0) else {
            return Ok(None);
        };
        self.rust_items_in_module(&m, leaf, public_only, seen)
            .map(Some)
    }

    /// An authoritative scope answer for written paths, associated items and imports.
    pub(in super::super) fn rust_precise_name_scope(
        &mut self,
        n: &KNode,
        r: &ResolveRefIn,
    ) -> Option<bool> {
        if r.language != "rust" {
            return None;
        }
        let (source, tree) = self.rust_tree_for(&r.file_path)?;
        let text = source.text();
        let at = rust_at(&tree, &source, r.line, r.column);
        let offset = at.start_byte();
        let name = r
            .reference_name
            .rsplit("::")
            .next()
            .unwrap_or(&r.reference_name);
        let associated = matches!(n.kind.as_str(), "type_alias" | "variable" | "constant")
            && n.qualified_name.ends_with(&format!("::{}", n.name));
        let line = source.get((r.line - 1).max(0) as usize)?;
        let col =
            super::super::names::js_unit_to_byte(line, r.column.max(0) as usize).min(line.len());
        if r.reference_kind == "references"
            && line[col..].starts_with(name)
            && re!(r"^\s*(?:=|:[^:])").is_match(&line[col + name.len()..])
            && rust_ancestor(at, &["type_binding", "type_arguments"]).is_some()
        {
            return Some(false);
        }
        if r.reference_kind == "references" && matches!(n.kind.as_str(), "enum" | "struct" | "union" | "class")
            && line[col..].starts_with(&format!("{name}::")) {
            return None;
        }
        let mut path = None;
        // Extraction often emits only a type path's leaf. Read its actual grammar ancestor.
        let mut cursor = at;
        loop {
            if matches!(
                cursor.kind(),
                "scoped_type_identifier" | "scoped_identifier"
            ) {
                let raw = rust_text(cursor, text);
                if raw.ends_with(name) || r.reference_name.contains("::") {
                    path = Some(raw.to_string());
                }
            }
            let Some(p) = cursor.parent() else { break };
            if !matches!(
                p.kind(),
                "scoped_type_identifier"
                    | "scoped_identifier"
                    | "generic_type"
                    | "qualified_type"
                    | "bracketed_type"
            ) {
                break;
            }
            cursor = p;
        }
        if path.is_none() && !line[col..].starts_with(name) {
            let rest = &line[col..];
            // (The pattern is compiled for each name: only where a path leads up to it.)
            if occurrences(rest, name, 0).any(|at| rest[..at].trim_end().ends_with("::")) {
                let pat = Self::cached_regex(&format!(
                    r"((?:[A-Za-z_]\w*\s*::\s*)+){}\b",
                    regex::escape(name)
                ))
                .ok()?;
                if let Some(c) = pat.captures(rest) {
                    path = Some(format!("{}{}", &c[1], name));
                }
            }
        }
        if path.is_none() && r.reference_name.contains("::") {
            path = Some(r.reference_name.clone());
        }
        if let Some(path) = path {
            let path = re!(r"\s+").replace_all(&path, "").into_owned();
            if path.contains('<') && path.contains("as") {
                let cap = re!(r"<([A-Za-z_]\w*)as(?:(?:\w+)::)*([A-Za-z_]\w*)>::(\w+)$")
                    .captures(&path)?;
                let owner = &cap[1];
                let tr = &cap[2];
                if !associated {
                    return Some(false);
                }
                if owner == "Self" {
                    return Some(self.rust_same_impl(n, r));
                }
                let nr = r.clone().at(n);
                let cx = self.rust_self_context(&nr)?;
                return Some(
                    n.qualified_name == format!("{owner}::{}", n.name)
                        && cx.trait_name.as_deref() == Some(tr),
                );
            }
            let segs: Vec<String> = path
                .split("::")
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect();
            let root = segs.first()?.as_str();
            if root == "Self" && !associated {
                return None;
            }
            if root == "Self" && associated {
                return Some(self.rust_same_impl(n, r));
            }
            if associated {
                return Some(false);
            }
            let facts = self.rust_use_facts(&r.file_path)?;
            if matches!(root, "std" | "core" | "alloc")
                || (facts.external.contains(root) && !facts.bound.contains(root))
            {
                return Some(false);
            }
            if self
                .rust_generic_traits(root, &r.file_path, offset)
                .is_some()
            {
                return Some(false);
            }
            let from = self.rust_module_at(&r.file_path, r.line, r.column);
            let uses = self.rust_visible_uses(&r.file_path, offset);
            let mut expanded = segs.clone();
            let mut base = from;
            if let Some((_, p, m)) = uses.iter().find(|(local, _, _)| local == root) {
                expanded = p.clone();
                expanded.extend_from_slice(&segs[1..]);
                base = m.clone();
            }
            if expanded
                .first()
                .is_some_and(|s| matches!(s.as_str(), "std" | "core" | "alloc"))
            {
                return Some(false);
            }
            if let Some(items) = self
                .rust_path_items(&expanded, &base, false, &mut HashSet::new())
                .ok()?
            {
                if !items.is_empty() {
                    return Some(items.iter().any(|i| i.id == n.id));
                }
            }
            let parent = segs.get(segs.len().saturating_sub(2))?;
            if n.file_path == r.file_path {
                let module = self.rust_module_at(&n.file_path, n.start_line, n.start_column);
                return Some(
                    module.inline.last() == Some(parent)
                        || n.qualified_name.split("::").any(|s| s == parent)
                        || matches!(root, "crate" | "self" | "super"),
                );
            }
            return None;
        }
        if associated {
            return Some(false);
        }
        if matches!(
            n.kind.as_str(),
            "method" | "field" | "property" | "enum_member" | "file" | "module" | "namespace"
        ) {
            return None;
        }
        // A `use` path, a nested `fn`, or a local binding owns the name at
        // this call site; only what that binding names is in scope.
        if let Some(visible) = self.rust_binding_visible(n, r) {
            return Some(visible);
        }
        for (local, p, m) in self.rust_visible_uses(&r.file_path, offset) {
            if local == name {
                if let Some(items) = self
                    .rust_path_items(&p, &m, false, &mut HashSet::new())
                    .ok()?
                {
                    return Some(items.iter().any(|i| i.id == n.id));
                }
            }
        }
        if n.file_path != r.file_path {
            let uses = self.rust_visible_uses(&r.file_path, offset);
            let mut seen_glob = false;
            let mut ids = HashSet::new();
            for (local, p, m) in uses {
                if local != "*" {
                    continue;
                }
                if let Some(sub) = self.rust_walk_module(&p, &m, 0) {
                    seen_glob = true;
                    for item in self
                        .rust_items_in_module(&sub, name, false, &mut HashSet::new())
                        .ok()?
                    {
                        ids.insert(item.id.clone());
                    }
                }
            }
            if seen_glob {
                return Some(ids.contains(&n.id));
            }
        }
        None
    }
    fn rust_same_impl(&mut self, n: &KNode, r: &ResolveRefIn) -> bool {
        if n.file_path != r.file_path {
            return false;
        }
        let Some((s, t)) = self.rust_tree_for(&r.file_path) else {
            return false;
        };
        let enclosing = |line, col| {
            rust_ancestor(
                rust_at(&t, &s, line, col),
                &["impl_item", "trait_item"],
            )
            .map(|n| n.id())
        };
        enclosing(n.start_line, n.start_column)
            .is_some_and(|id| Some(id) == enclosing(r.line, r.column))
    }
}
