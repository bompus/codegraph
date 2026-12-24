//! The macros a file declares whose arguments are Rust code (#3484).

use super::*;
use tree_sitter::Tree;

/// The names every `macro_rules!` of the file under that name declares to take
/// Rust code: each rule binds its arguments as fragments rustc parses as code
/// where the macro is called, or as `tt` fragments, and writes them back. One
/// that drops an argument or makes text of it, hands its tokens to a macro of
/// another syntax or matches an `ident`, a `ty` or a `pat` has a syntax of its own.
pub(super) fn names<'t>(src: &'t str, tree: &Tree) -> HashSet<&'t str> {
    let mut verdict: HashMap<&str, bool> = HashMap::new();
    for (at, _) in src.match_indices("macro_rules!") {
        let keyword = tree.root_node().descendant_for_byte_range(at, at + 1).filter(|k| k.kind() == "macro_rules!");
        let Some(def) = keyword.and_then(|k| k.parent()).filter(|d| d.kind() == "macro_definition") else { continue };
        let Some(name) = def.child_by_field_name("name") else { continue };
        let rules: Vec<Node> = crate::walker::named_kids(def).filter(|r| r.kind() == "macro_rule").collect();
        let code = !rules.is_empty() && rules.iter().all(|rule| takes_code(*rule, src).unwrap_or(false));
        *verdict.entry(&src[name.byte_range()]).or_insert(true) &= code;
    }
    verdict.into_iter().filter(|(_, code)| *code).map(|(name, _)| name).collect()
}

fn takes_code(rule: Node, src: &str) -> Option<bool> {
    let mut bound = HashMap::new();
    let binds = binds_code(rule.child_by_field_name("left")?, src, &mut bound);
    let mut written = HashSet::new();
    let right = rule.child_by_field_name("right")?;
    Some(binds && writes_code(right, &bound, src, &mut written) && written.len() == bound.len())
}

/// Whether a matcher binds only code. What it binds goes into `bound`, with
/// whether that is unparsed tokens.
fn binds_code<'t>(pattern: Node, src: &'t str, bound: &mut HashMap<&'t str, bool>) -> bool {
    stack_guard!();
    crate::walker::named_kids(pattern).all(|t| match t.kind() {
        "token_binding_pattern" => {
            let (Some(name), Some(fragment)) = (t.child_by_field_name("name"), t.child_by_field_name("type")) else { return false };
            let fragment = &src[fragment.byte_range()];
            bound.insert(&src[name.byte_range()], fragment == "tt");
            matches!(fragment, "tt" | "expr" | "expr_2021" | "literal" | "block" | "stmt")
        }
        "token_tree_pattern" | "token_repetition_pattern" => binds_code(t, src, bound),
        kind => kind != "metavariable",
    })
}

/// Whether an expansion writes no unparsed tokens in the arguments of a macro
/// other than an expression macro. What it writes goes into `written`, but for
/// what it only makes text of.
fn writes_code<'t>(group: Node, bound: &HashMap<&'t str, bool>, src: &'t str, written: &mut HashSet<&'t str>) -> bool {
    stack_guard!();
    let list: Vec<Node> = group.children(&mut group.walk()).collect();
    list.iter().enumerate().all(|(i, &t)| match t.kind() {
        "metavariable" => {
            written.extend(bound.get_key_value(&src[t.byte_range()]).map(|(name, _)| *name));
            true
        }
        "token_tree" if i >= 2 && list[i - 1].kind() == "!" && !macro_calls::EXPRESSION_MACROS.contains(&&src[list[i - 2].byte_range()]) => {
            let mut inside = HashSet::new();
            let code = writes_code(t, bound, src, &mut inside) && !inside.iter().any(|name| bound[name]);
            if &src[list[i - 2].byte_range()] != "stringify" {
                written.extend(inside);
            }
            code
        }
        "token_tree" | "token_repetition" => writes_code(t, bound, src, written),
        _ => true,
    })
}
