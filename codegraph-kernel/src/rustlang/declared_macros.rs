//! The macros a file declares whose arguments are Rust code (#3484).

use super::*;
use tree_sitter::Tree;

/// The names every `macro_rules!` of the file under that name declares to take
/// Rust code: each rule binds its arguments as fragments rustc parses as code
/// where the macro is called, or as `tt` fragments it writes back as code. One
/// that drops its tokens, hands them to a macro of another syntax or matches an
/// `ident`, a `ty` or a `pat` has a syntax of its own.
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
    let mut tokens = HashSet::new();
    let binds = binds_code(rule.child_by_field_name("left")?, src, &mut tokens);
    let mut written = HashSet::new();
    let right = rule.child_by_field_name("right")?;
    Some(binds && writes_code(right, &tokens, src, &mut written) && written.len() == tokens.len())
}

/// Whether a matcher binds only code; its `tt` bindings go into `tokens`.
fn binds_code<'t>(pattern: Node, src: &'t str, tokens: &mut HashSet<&'t str>) -> bool {
    stack_guard!();
    crate::walker::named_kids(pattern).all(|t| match t.kind() {
        "token_binding_pattern" => {
            let (Some(name), Some(fragment)) = (t.child_by_field_name("name"), t.child_by_field_name("type")) else { return false };
            match &src[fragment.byte_range()] {
                "tt" => {
                    tokens.insert(&src[name.byte_range()]);
                    true
                }
                fragment => matches!(fragment, "expr" | "expr_2021" | "literal" | "block" | "stmt"),
            }
        }
        "token_tree_pattern" | "token_repetition_pattern" => binds_code(t, src, tokens),
        kind => kind != "metavariable",
    })
}

/// Whether an expansion writes none of `tokens` in the arguments of a macro
/// other than an expression macro; those it writes as code go into `written`.
fn writes_code<'t>(group: Node, tokens: &HashSet<&'t str>, src: &'t str, written: &mut HashSet<&'t str>) -> bool {
    stack_guard!();
    let list: Vec<Node> = group.children(&mut group.walk()).collect();
    list.iter().enumerate().all(|(i, &t)| match t.kind() {
        "metavariable" => {
            written.extend(tokens.get(&src[t.byte_range()]));
            true
        }
        "token_tree" if i >= 2 && list[i - 1].kind() == "!" && !macro_calls::EXPRESSION_MACROS.contains(&&src[list[i - 2].byte_range()]) => {
            let mut inside = HashSet::new();
            writes_code(t, tokens, src, &mut inside) && inside.is_empty()
        }
        "token_tree" | "token_repetition" => writes_code(t, tokens, src, written),
        _ => true,
    })
}
