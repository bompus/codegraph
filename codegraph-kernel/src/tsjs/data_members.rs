//! The data members of a named object literal (upstream #3408): a `field` node
//! for each documented one, found by name and by comment, and one list of names
//! for all of them. A node for every member grew the index of a project of
//! plain settings seventeen times.

use super::{Extra, Scope, Walker};
use crate::textutil as util;
use tree_sitter::Node;

/// A bound on the recursion; nothing a person writes nests deeper.
const MAX_DEPTH: usize = 32;
/// How much of a member's value its signature shows, in UTF-16 units.
const VALUE_CHARS: usize = 60;
/// How much of a literal a declaration's signature shows (init_signature).
pub(super) const SIGNATURE_CHARS: usize = 100;

/// A member that holds the literal being walked. It has a node, and stands on
/// the scope stack, once it or something under it is documented.
struct Holder<'t> {
    member: Node<'t>,
    name: String,
    made: bool,
}

/// What `value` is, through `as const`, `satisfies T` and parentheses.
fn unwrapped(value: Node) -> Option<Node> {
    let mut node = value;
    while matches!(node.kind(), "as_expression" | "satisfies_expression" | "parenthesized_expression") {
        node = crate::walker::named_kids(node).into_iter().find(|child| child.kind() != "comment")?;
    }
    Some(node)
}

/// The object literal `value` is, the same wrappers taken off.
fn object_literal_of(value: Option<Node>) -> Option<Node> {
    unwrapped(value?).filter(|node| matches!(node.kind(), "object" | "object_expression"))
}

/// A key that reads as a name: `timeoutMs`, `'timeout_ms'`; not `'en-US'` or `42`.
fn is_name(name: &str) -> bool {
    name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'$')
        && name.bytes().next().is_some_and(|b| !b.is_ascii_digit())
}

/// An owner's members by name, as src/search/object-member-names.ts describes.
#[derive(Default)]
pub(super) struct MemberList {
    names: String,
    lines: String,
    /// The line of the last member listed.
    line: usize,
}

impl MemberList {
    fn token(&mut self, token: &str) {
        if !self.names.is_empty() {
            self.names.push(' ');
        }
        self.names.push_str(token);
    }

    /// Adds `name` and where it is: how many lines after the member before it,
    /// and with `+` how many more it runs.
    fn add(&mut self, name: &str, member: Node) {
        self.token(name);
        let (start, end) = (member.start_position().row, member.end_position().row);
        let gap = if self.lines.is_empty() { "" } else { " " };
        let more = if end > start { format!("+{}", end - start) } else { String::new() };
        self.lines.push_str(&format!("{gap}{}{more}", (start + 1) as i64 - self.line as i64));
        self.line = start + 1;
    }
}

impl<'t> Walker<'t> {
    /// Whether a comment could begin in `node`, by the places of `//` and `/*`
    /// in the file: a literal nobody documented is left without visiting a
    /// member. The `//` of `https://` is none.
    fn may_hold_comment(&self, node: Node) -> bool {
        let marks = self.comment_marks.get_or_init(|| {
            let bytes = self.src.as_bytes();
            let begins = |at: usize| match bytes.get(at + 1) {
                Some(b'*') => true,
                Some(b'/') => at == 0 || bytes[at - 1] != b':',
                _ => false,
            };
            self.src.match_indices('/').map(|(at, _)| at).filter(|&at| begins(at)).collect()
        });
        marks.get(marks.partition_point(|&mark| mark < node.start_byte())).is_some_and(|&mark| mark < node.end_byte())
    }

    /// The members of the literal a module-scope owner is initialized with, or
    /// of those handed directly to the call it is (`defineStore('cart', {…})`):
    /// a field for each documented one, and a list of all when the value is
    /// longer than the `shown` characters of it the owner's signature shows.
    /// Nodes and names only: calls in a member's value are extracted where they
    /// always were. Row 0 is the file, which keeps one list for all its values.
    pub(super) fn extract_object_data_members(&mut self, value: Option<Node<'t>>, row: u32, kind: &'static str, name: &str, shown: usize) {
        let Some(value) = value.filter(|_| self.owns_objects) else { return };
        let literals: Vec<Node<'t>> = match unwrapped(value).and_then(|v| v.child_by_field_name("arguments")) {
            Some(arguments) => crate::walker::named_kids(arguments).filter_map(|a| object_literal_of(Some(a))).collect(),
            None => object_literal_of(Some(value)).into_iter().collect(),
        };
        let listed = !literals.is_empty() && util::utf16_len(self.text(value)) > shown;
        let mut list = listed.then(|| if row == 0 { std::mem::take(&mut self.file_members) } else { MemberList::default() });
        if row > 0 {
            self.stack.push(Scope { row, kind, name: name.to_string() });
        }
        for literal in literals {
            if listed || self.may_hold_comment(literal) {
                self.walk_data_members(literal, &mut Vec::new(), &mut list);
            }
        }
        if row > 0 {
            self.stack.pop();
            self.keep_member_list(row, list.unwrap_or_default());
        } else if let Some(list) = list {
            self.file_members = list;
        }
    }

    /// The members of a value no declaration holds (`export default {…}`,
    /// `module.exports = defineConfig({…})`), which the file lists. A single-file
    /// component's default export is the component.
    pub(super) fn extract_module_value_members(&mut self, value: Option<Node<'t>>) {
        if !self.is_component_file() {
            self.extract_object_data_members(value, 0, "file", "", 0);
        }
    }

    pub(super) fn keep_member_list(&mut self, row: u32, list: MemberList) {
        if !list.names.is_empty() {
            // Neither string holds anything JSON escapes.
            let extra = self.arena.put(&format!(r#"{{"objectMembers":{{"names":"{}","lines":"{}"}}}}"#, list.names, list.lines));
            self.tables.set_node_extra_json(row, extra);
        }
    }

    fn walk_data_members(&mut self, literal: Node<'t>, holders: &mut Vec<Holder<'t>>, list: &mut Option<MemberList>) {
        let mut under_comment = false;
        for member in crate::walker::named_kids(literal) {
            let commented = std::mem::replace(&mut under_comment, member.kind() == "comment");
            if member.kind() != "pair" || !(list.is_some() || commented || self.may_hold_comment(member)) || self.owned_member_function(member).is_some() {
                continue;
            }
            let Some(key) = member.child_by_field_name("key").filter(|k| matches!(k.kind(), "property_identifier" | "string")) else { continue };
            let name = util::object_key_name(self.text(key));
            if !is_name(&name) {
                continue;
            }
            let value = member.child_by_field_name("value");
            let nested = if holders.len() + 1 < MAX_DEPTH { object_literal_of(value) } else { None };
            // The comment above the member, never the one trailing the member before it.
            let docstring = if commented { crate::docstring::preceding_docstring_skipping_trailing(member, self.src) } else { None };
            // Listed before what it holds, with `#` before one that has a node.
            let before = list.as_ref().map_or(0, |l| l.names.len());
            if let Some(list) = list {
                list.add(&name, member);
            }
            holders.push(Holder { member, name, made: false });
            if docstring.as_deref().is_some_and(|d| !d.is_empty()) {
                let signature = value.filter(|_| nested.is_none()).map(|v| {
                    let text = self.text(v);
                    let shown = util::slice_utf16(text, VALUE_CHARS);
                    format!("= {shown}{}", if shown.len() < text.len() { "..." } else { "" })
                });
                self.make_fields(holders, docstring, signature);
            }
            if let Some(nested) = nested.filter(|n| list.is_some() || self.may_hold_comment(*n)) {
                let named = list.as_mut().map(|l| (l.names.len(), l.token("{"), l.names.len()));
                self.walk_data_members(nested, holders, list);
                if let (Some(list), Some((named, _, inner))) = (list.as_mut(), named) {
                    if list.names.len() == inner {
                        list.names.truncate(named);
                    } else {
                        list.token("}");
                    }
                }
            }
            if holders.pop().is_some_and(|holder| holder.made) {
                self.stack.pop();
                if let Some(list) = list {
                    list.names.insert(if before == 0 { 0 } else { before + 1 }, '#');
                }
            }
        }
    }

    /// Gives the last of `holders`, a documented member, its node, and first
    /// those above it that have none yet, each under the one before.
    fn make_fields(&mut self, holders: &mut [Holder<'t>], docstring: Option<String>, signature: Option<String>) {
        let last = holders.len() - 1;
        let mut own = Some(Extra { docstring, signature, ..Extra::default() });
        for (i, holder) in holders.iter_mut().enumerate().filter(|(_, holder)| !holder.made) {
            let extra = if i == last { own.take() } else { None }.unwrap_or_default();
            if let Some(row) = self.create_node("field", &holder.name, holder.member, Extra { not_value_target: true, ..extra }) {
                self.stack.push(Scope { row, kind: "field", name: holder.name.clone() });
                holder.made = true;
            }
        }
    }
}
