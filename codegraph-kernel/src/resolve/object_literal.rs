//! Object-literal members (#1932): which top-level property of
//! `const api = { … }` a member name selects, and the binding a shorthand
//! (`{ getUser }`) or identifier-valued (`{ run: fetchUser }`) property
//! names. A nested object, a member body, a comment or a string never
//! donates a member; the last own property wins, and a spread or computed
//! key after it hides it. Offsets are UTF-16 units, the unit node columns
//! use; comment and string blanking preserves them.

use super::awaited::{blank_string_contents, has_parameter_binding, strip_ts_comments};
use super::*;

/// What an object literal says about one member name.
pub(super) enum LiteralProperty {
    /// The literal's source couldn't be read or its `{` found.
    Unreadable,
    /// No own property with that name survives.
    Absent,
    /// The winning property: its span within the literal's extent and the
    /// binding it names, if its value is a bare identifier.
    Found { start: usize, end: usize, binding: Option<String> },
}

/// One own property of a literal: its span within the literal's extent, its key
/// (None for a spread or a computed key, which can be any), and the binding its
/// value names.
struct LiteralMember {
    start: usize,
    end: usize,
    key: Option<String>,
    binding: Option<String>,
}

/// The literals read from one text, by start line, start column, end line and
/// end column; None for a holder that isn't written as one.
pub(super) type LiteralReads = HashMap<(i64, i64, i64, i64), Option<Rc<LiteralRead>>>;

/// An object literal's own properties, and the one each key selects.
pub(super) struct LiteralRead {
    members: Vec<LiteralMember>,
    selected: HashMap<String, usize>,
}

/// The braces of a JS file's code, comments and string contents left out: each
/// one's offset, and the innermost still open after it.
pub(super) struct BraceScopes {
    line_starts: Vec<usize>,
    length: usize,
    at: Vec<usize>,
    innermost: Vec<Option<usize>>,
    /// The brace around the one opened by event `i`.
    outer: Vec<Option<usize>>,
}

impl BraceScopes {
    fn new(file: &SourceFile) -> Self {
        let code = blank_string_contents(&strip_ts_comments(file.text()));
        let (mut line_starts, mut at, mut innermost, mut outer) = (vec![0], Vec::new(), Vec::new(), Vec::new());
        let (mut open, mut unit) = (None, 0);
        for c in code.chars() {
            match c {
                '\n' => line_starts.push(unit + 1),
                '{' => {
                    outer.push(open);
                    open = Some(at.len());
                    at.push(unit);
                    innermost.push(open);
                }
                '}' => {
                    open = open.and_then(|i: usize| outer[i]);
                    outer.push(None);
                    at.push(unit);
                    innermost.push(open);
                }
                _ => {}
            }
            unit += c.len_utf16();
        }
        Self { line_starts, length: unit, at, innermost, outer }
    }

    /// The offsets of the open braces around `node`'s start, outermost first.
    fn around(&self, node: &KNode) -> Vec<usize> {
        let line = self.line_starts.get((node.start_line - 1).max(0) as usize).copied().unwrap_or(self.length);
        let end = (line + node.start_column.max(0) as usize).min(self.length);
        let mut open = self.at.partition_point(|&at| at < end).checked_sub(1).and_then(|i| self.innermost[i]);
        let mut scope = Vec::new();
        while let Some(i) = open {
            scope.push(self.at[i]);
            open = self.outer[i];
        }
        scope.reverse();
        scope
    }
}

/// A file's nodes by name, and the function each is written in.
pub(super) struct FileNodes {
    list: NodeList,
    by_name: HashMap<String, Vec<u32>>,
    /// The innermost function or method strictly around each node; None for a
    /// file whose functions overlap without one holding the other.
    callable_around: Option<Vec<Option<u32>>>,
}

fn is_callable(n: &KNode) -> bool {
    n.kind == "function" || n.kind == "method"
}

/// rangeWithin / sameRange (name-matcher.ts).
pub(super) fn range_within(inner: &KNode, outer: &KNode) -> bool {
    (inner.start_line, inner.start_column) >= (outer.start_line, outer.start_column)
        && (inner.end_line, inner.end_column) <= (outer.end_line, outer.end_column)
}

pub(super) fn same_range(a: &KNode, b: &KNode) -> bool {
    (a.start_line, a.start_column, a.end_line, a.end_column) == (b.start_line, b.start_column, b.end_line, b.end_column)
}

impl FileNodes {
    fn new(list: NodeList) -> Self {
        let mut by_name: HashMap<String, Vec<u32>> = HashMap::new();
        for (i, n) in list.iter().enumerate() {
            by_name.entry(n.name.clone()).or_default().push(i as u32);
        }
        let callable_around = Self::callables_around(&list);
        Self { list, by_name, callable_around }
    }

    fn callables_around(list: &NodeList) -> Option<Vec<Option<u32>>> {
        let start = |i: u32| (list[i as usize].start_line, list[i as usize].start_column);
        let end = |i: u32| (list[i as usize].end_line, list[i as usize].end_column);
        let mut order: Vec<u32> = (0..list.len() as u32).collect();
        // The wider of two that start together comes first, and holds the other.
        order.sort_by_key(|&i| (start(i), std::cmp::Reverse(end(i))));
        let mut around = vec![None; list.len()];
        let mut open: Vec<u32> = Vec::new();
        for i in order {
            while open.last().is_some_and(|&o| end(o) <= start(i) && !range_within(&list[i as usize], &list[o as usize])) {
                open.pop();
            }
            let holds = |o: u32| range_within(&list[i as usize], &list[o as usize]);
            if is_callable(&list[i as usize]) && open.last().is_some_and(|&o| !holds(o)) {
                return None;
            }
            around[i as usize] = open.iter().rev().copied().find(|&o| holds(o) && !same_range(&list[i as usize], &list[o as usize]));
            if is_callable(&list[i as usize]) {
                open.push(i);
            }
        }
        Some(around)
    }
}

impl KernelResolver {
    /// The nodes of `container`'s file named `member`, those inside the
    /// container, each with whether a function written inside it holds it.
    pub(super) fn nodes_inside_named(&mut self, container: &KNode, member: &str) -> Res<Vec<(Arc<KNode>, bool)>> {
        let list = self.nodes_in_file(&container.file_path)?;
        let inside = |n: &KNode| n.id != container.id && range_within(n, container);
        let nested = |c: &KNode| list.iter().any(|b| {
            is_callable(b) && range_within(c, b) && b.id != c.id && !same_range(b, c) && inside(b)
        });
        // A list filtered for this one answer would be indexed again each time.
        if list.len() < 64 || !Arc::ptr_eq(&list, &self.nodes_in_file_unfiltered(&container.file_path)?) {
            return Ok(list.iter().filter(|n| n.name == member && inside(n)).map(|n| (n.clone(), nested(n))).collect());
        }
        let kept = self.js_objects.nodes.get(&container.file_path).filter(|f| Arc::ptr_eq(&f.list, &list)).cloned();
        let file = kept.unwrap_or_else(|| {
            let file = Rc::new(FileNodes::new(list.clone()));
            self.js_objects.nodes.put(container.file_path.clone(), file.clone());
            file
        });
        let named = file.by_name.get(member).map_or(&[][..], Vec::as_slice);
        Ok(named.iter().filter(|&&i| inside(&list[i as usize])).map(|&i| {
            let node = &list[i as usize];
            let in_function = match &file.callable_around {
                Some(around) => around[i as usize].is_some_and(|b| inside(&list[b as usize])),
                None => nested(node),
            };
            (node.clone(), in_function)
        }).collect())
    }

    /// objectLiteralProperty (name-matcher.ts).
    pub(super) fn object_literal_property(&mut self, container: &KNode, member: &str) -> LiteralProperty {
        let Some(read) = self.literal_read(container) else { return LiteralProperty::Unreadable };
        read.selected.get(member).map_or(LiteralProperty::Absent, |&i| {
            let LiteralMember { start, end, binding, .. } = &read.members[i];
            LiteralProperty::Found { start: *start, end: *end, binding: binding.clone() }
        })
    }

    /// The literal `container` is initialized with, read once and kept with the
    /// text it was read from: a bundle calls through one holder of a megabyte
    /// tens of thousands of times.
    fn literal_read(&mut self, container: &KNode) -> Option<Rc<LiteralRead>> {
        let lines = self.read_file(&container.file_path)?;
        let extent = (container.start_line, container.start_column, container.end_line, container.end_column);
        if let Some(hit) = lines.literals.borrow().get(&extent) {
            return hit.clone();
        }
        let read = Self::literal_members(&lines, container).map(|members| {
            // The last own property of a key wins, and a spread or a computed
            // key hides every one before it.
            let mut selected = HashMap::new();
            for (i, member) in members.iter().enumerate() {
                match &member.key {
                    None => selected.clear(),
                    Some(key) => { selected.insert(key.clone(), i); }
                }
            }
            Rc::new(LiteralRead { members, selected })
        });
        lines.literals.borrow_mut().insert(extent, read.clone());
        read
    }

    /// Every own property of the literal `container` is initialized with, in
    /// order; None when it isn't written `name = { … }`.
    fn literal_members(lines: &SourceFile, container: &KNode) -> Option<Vec<LiteralMember>> {
        let from = ((container.start_line - 1).max(0) as usize).min(lines.len());
        let to = (container.end_line.max(0) as usize).clamp(from, lines.len());
        if from == to {
            return None;
        }
        let mut extent_lines: Vec<&str> = lines[from..to].iter().map(String::as_str).collect();
        let last = extent_lines.len() - 1;
        extent_lines[last] = js_prefix(extent_lines[last], container.end_column.max(0) as usize);
        extent_lines[0] = js_slice(extent_lines[0], container.start_column.max(0) as usize);
        let extent = strip_ts_comments(&extent_lines.join("\n"));
        let code = blank_string_contents(&extent);
        // Start at this declarator, never a sibling on the same line. A `=>`
        // in its type annotation (`api: Record<string, () => unknown> = {`)
        // is not the initializer's `=`.
        let open = re!(r"^(?:export\s+default\s*|(?:[^=]|=>)*=\s*)(?:(?:Object\.(?:freeze|seal)\s*)?\(\s*)*\{").find(&code)?;
        let code16: Vec<u16> = code.encode_utf16().collect();
        let extent16: Vec<u16> = extent.encode_utf16().collect();

        let mut parts: Vec<(usize, usize)> = Vec::new();
        let mut depth = 0i32;
        let mut start = utf16_len(open.as_str());
        for (i, &unit) in code16.iter().enumerate().skip(start) {
            match unit {
                0x7B | 0x28 | 0x5B => depth += 1, // { ( [
                0x29 | 0x5D => depth -= 1,        // ) ]
                0x7D if depth == 0 => {
                    parts.push((start, i));
                    break;
                }
                0x7D => depth -= 1,
                0x2C if depth == 0 => {
                    parts.push((start, i));
                    start = i + 1;
                }
                _ => {}
            }
        }

        let key_re = re!(r#"^(?:(?:async|get|set)\s+)?\*?\s*(?:([A-Za-z_$][A-Za-z0-9_$]*)|['"]([^'"\\]*)['"])"#);
        let mut members = Vec::new();
        for (start, end) in parts {
            let raw = String::from_utf16_lossy(&extent16[start..end.min(extent16.len())]);
            let text = raw.trim();
            if text.starts_with("...") || text.starts_with('[') {
                members.push(LiteralMember { start, end, key: None, binding: None });
                continue;
            }
            let Some(key) = key_re.captures(text) else { continue };
            let rest = &text[key.get(0).unwrap().end()..];
            // The key ends at `:`, `(`, `<`, `,`, `=` or the property's end.
            let after = rest.trim_start();
            if !(after.is_empty() || after.starts_with([':', '(', '<', ',', '='])) {
                continue;
            }
            let name = key.get(1).or_else(|| key.get(2)).map_or("", |m| m.as_str()).to_string();
            let value = rest.trim();
            let binding = if value.is_empty() {
                Some(name.clone())
            } else {
                re!(r"^:\s*([A-Za-z_$][A-Za-z0-9_$]*)$").captures(value).map(|c| c[1].to_string())
            };
            members.push(LiteralMember { start, end, key: Some(name), binding });
        }
        Some(members)
    }

    /// Whether `node` starts inside the property span `[start, end)` of
    /// `container`'s extent.
    pub(super) fn literal_property_contains(&mut self, container: &KNode, node: &KNode, start: usize, end: usize) -> bool {
        let Some(lines) = self.read_file(&container.file_path) else {
            return false;
        };
        let line = |n: &KNode| (n.start_line - 1).max(0) as usize;
        let offset = node.start_column - container.start_column
            + lines.units_before_line(line(node)) - lines.units_before_line(line(container));
        offset >= start as i64 && offset < end as i64
    }

    /// resolveObjectLiteralBinding (name-matcher.ts): `api.getUser()` where
    /// `api` is `{ getUser }` or `{ getUser: fetchUser }` and the function is
    /// declared outside the literal. Follows the named binding — the nearest
    /// declaration in scope where the literal is written, else the literal
    /// file's import — unless a parameter of an enclosing function shadows it.
    pub(super) fn resolve_object_literal_binding(
        &mut self,
        container: &KNode,
        member: &str,
        r: &ResolveRefIn,
    ) -> Res<Option<KCand>> {
        let LiteralProperty::Found { binding: Some(binding), .. } = self.object_literal_property(container, member) else {
            return Ok(None);
        };
        let around = self.nodes_around(&container.file_path, container.start_line)?;
        let encloses = |outer: &KNode| {
            (outer.start_line, outer.start_column) <= (container.start_line, container.start_column)
                && (outer.end_line, outer.end_column) >= (container.end_line, container.end_column)
        };
        let param_shadowed = around.iter().any(|n| {
            (n.kind == "function" || n.kind == "method")
                && encloses(n)
                && n.signature.as_deref().is_some_and(|s| has_parameter_binding(&format!("{s} {{"), &binding))
        });
        if param_shadowed {
            return Ok(None);
        }

        let Some(lines) = self.read_file(&container.file_path) else {
            return Ok(None);
        };
        let braces = lines.js_braces.get_or_init(|| BraceScopes::new(&lines));
        let scope = braces.around(container);

        let calls = r.reference_kind == "calls";
        let accepts = |n: &KNode| {
            let callable = matches!(n.kind.as_str(), "function" | "method" | "class");
            callable || (!calls && matches!(n.kind.as_str(), "constant" | "variable" | "component"))
        };
        let cand = |node| KCand { node, confidence: 0.85, resolved_by: "instance-method" };

        // The nearest visible declaration wins before callability is checked:
        // a nearer value shadows an outer function even if it can't be called.
        let mut locals: Vec<(Arc<KNode>, usize)> = self
            .nodes_named_in_file(&container.file_path, &binding)?
            .iter()
            .filter(|n| {
                n.name == binding
                    && n.id != container.id
                    && matches!(n.kind.as_str(), "function" | "class" | "constant" | "variable" | "component")
            })
            .filter_map(|n| {
                let s = braces.around(n);
                s.iter().enumerate().all(|(i, p)| scope.get(i) == Some(p)).then(|| (n.clone(), s.len()))
            })
            .collect();
        locals.sort_by_key(|l| std::cmp::Reverse(l.1));
        if let Some((local, _)) = locals.into_iter().next() {
            return Ok(accepts(&local).then(|| cand(local)));
        }

        let mut at = r.clone().at(container).naming(&binding, &r.reference_kind);
        at.language = container.language.clone();
        at.from_node_id = container.id.clone();
        at.column = container.start_column;
        Ok(self.resolve_via_import(&at)?.filter(|hit| accepts(&hit.node)).map(|hit| cand(hit.node)))
    }
}
