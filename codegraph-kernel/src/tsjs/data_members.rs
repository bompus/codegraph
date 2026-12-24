//! The documented data members of a named object literal, as `field` nodes
//! found by name and by comment (upstream #3408). Only those: a node for every
//! member grew the index of a project of plain settings seventeen times.

use super::{Extra, Scope, Walker};
use crate::textutil as util;
use tree_sitter::Node;

/// A bound on the recursion; nothing a person writes nests deeper.
const MAX_DEPTH: usize = 32;
/// How much of a member's value its signature shows, in UTF-16 units.
const VALUE_CHARS: usize = 60;

/// A member that holds the literal being walked. It has a node, and stands on
/// the scope stack, once it or something under it is documented.
struct Holder<'t> {
    member: Node<'t>,
    name: String,
    made: bool,
}

/// The object literal `value` is, through `as const`, `satisfies T` and parentheses.
fn object_literal_of(value: Option<Node>) -> Option<Node> {
    let mut node = value?;
    while matches!(node.kind(), "as_expression" | "satisfies_expression" | "parenthesized_expression") {
        node = crate::walker::named_kids(node).into_iter().find(|child| child.kind() != "comment")?;
    }
    matches!(node.kind(), "object" | "object_expression").then_some(node)
}

/// A key that reads as a name: `timeoutMs`, `'timeout_ms'`; not `'en-US'` or `42`.
fn is_name(name: &str) -> bool {
    name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'$')
        && name.bytes().next().is_some_and(|b| !b.is_ascii_digit())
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

    /// The fields of the literal a module-scope owner is initialized with.
    /// Nodes only: calls in a member's value are extracted where they always were.
    pub(super) fn extract_object_data_members(&mut self, value: Option<Node<'t>>, row: u32, kind: &'static str, name: &str) {
        let Some(literal) = object_literal_of(value) else { return };
        if self.owns_objects && self.may_hold_comment(literal) {
            self.stack.push(Scope { row, kind, name: name.to_string() });
            self.walk_data_members(literal, &mut Vec::new());
            self.stack.pop();
        }
    }

    fn walk_data_members(&mut self, literal: Node<'t>, holders: &mut Vec<Holder<'t>>) {
        let mut under_comment = false;
        for member in crate::walker::named_kids(literal) {
            let commented = std::mem::replace(&mut under_comment, member.kind() == "comment");
            if member.kind() != "pair" || !(commented || self.may_hold_comment(member)) || self.owned_member_function(member).is_some() {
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
            holders.push(Holder { member, name, made: false });
            if docstring.as_deref().is_some_and(|d| !d.is_empty()) {
                let signature = value.filter(|_| nested.is_none()).map(|v| {
                    let text = self.text(v);
                    let shown = util::slice_utf16(text, VALUE_CHARS);
                    format!("= {shown}{}", if shown.len() < text.len() { "..." } else { "" })
                });
                self.make_fields(holders, docstring, signature);
            }
            if let Some(nested) = nested.filter(|n| self.may_hold_comment(*n)) {
                self.walk_data_members(nested, holders);
            }
            if holders.pop().is_some_and(|holder| holder.made) {
                self.stack.pop();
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
