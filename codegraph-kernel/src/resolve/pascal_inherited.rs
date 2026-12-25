//! A Pascal `inherited` call (#3477), which runs a method of an ancestor of
//! the calling method's class: `{inherited@TChild}.Run` for `inherited
//! Run(N)`, and `{inherited/1@TChild}.Run` for a bare `inherited;` in a method
//! of one parameter, which passes its own.

use super::super::pascal_overloads::{parameter_groups, parameter_range};
use super::*;

const INHERITED: &str = r"^\{inherited(?:/(\d+))?@([^}]+)\}\.([A-Za-z_]\w*)$";

/// The type of each of a routine's parameters, with how it is passed (`const
/// integer`, `var tstrings`), however it is spaced or qualified. None when the
/// signature can't be read.
pub(super) fn parameter_types(signature: &str) -> Option<Vec<String>> {
    let Some(open) = signature.find('(') else { return Some(Vec::new()) };
    let mut types = Vec::new();
    for (names, ty) in parameter_groups(signature, open)? {
        let passed = re!(r"(?i)^\s*(const|constref|var|out)\b").captures(&names).map_or(String::new(), |m| m[1].to_lowercase());
        let ty = ty.split('=').next().unwrap_or("").split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase();
        let ty = re!(r"\s*([<>,.;\[\]])\s*").replace_all(&ty, "$1");
        let ty = re!(r"\b(?:[a-z_]\w*\.)+([a-z_])").replace_all(&ty, "$1");
        types.extend(names.split(',').filter(|n| !n.trim().is_empty()).map(|_| format!("{passed} {ty}")));
    }
    Some(types)
}

impl KernelResolver {
    pub(super) fn is_pascal_inherited_call(&self, r: &ResolveRefIn) -> bool {
        r.language == "pascal" && r.reference_kind == "calls" && r.reference_name.starts_with("{inherited")
    }

    /// The method an `inherited` call runs: of the name it is written with, or
    /// a bare one's own routine's, the one the nearest ancestor of the calling
    /// class declares. Of that ancestor's overloads, one the arguments fit; when
    /// none does, one further up. A bare call goes to the nearest of the
    /// routine's own parameter types, else to the nearest its arguments fit.
    /// Unresolved when the nearest declaration of the
    /// name is data, or no ancestor in the project declares it. None for any
    /// other reference.
    pub(in crate::resolve) fn match_pascal_inherited_call(&mut self, r: &ResolveRefIn) -> Res<Option<ResolveOutcome>> {
        if !self.is_pascal_inherited_call(r) {
            return Ok(None);
        }
        let nothing = Ok(Some(ResolveOutcome::unresolved()));
        let Some(m) = re!(INHERITED).captures(&r.reference_name) else { return nothing };
        let Some(cls) = self.pascal_class_by_qn(&m[2], &r.file_path)? else { return nothing };
        let name = m[3].to_lowercase();
        let own_count = m.get(1).and_then(|n| n.as_str().parse::<usize>().ok());
        let count = if own_count.is_some() { own_count } else { self.pascal_argument_count(r) };
        let caller = self.pascal_routine_node(&r.from_node_id)?;
        if let Some(caller) = &caller {
            if self.pascal_class_initializer(caller)? {
                return nothing;
            }
        }
        let signature = |n: &KNode| n.signature.clone().unwrap_or_default();
        let own = caller.filter(|c| own_count.is_some() && c.name.eq_ignore_ascii_case(&name)).and_then(|c| parameter_types(&signature(&c)));
        let named = self.pascal_named(&name)?;
        let mut fallback = None;
        for ancestor in self.pascal_inherited_ancestry(&cls)?.iter() {
            let owner = ancestor.qualified_name.to_lowercase();
            let members: Vec<_> = named.iter().filter(|n| MEMBER_KINDS.contains(&n.kind.as_str()) && n.file_path == ancestor.file_path && pascal_owner_of(n) == owner).collect();
            if members.is_empty() {
                continue;
            }
            if !members.iter().any(|n| pascal_is_routine(n)) {
                break;
            }
            let mut fitting = Vec::new();
            for n in members.into_iter().filter(|n| pascal_is_routine(n)) {
                let fits = count.is_none_or(|count| parameter_range(&signature(n)).is_none_or(|(least, most)| (least..=most).contains(&count)));
                if fits && !self.pascal_class_initializer(n)? {
                    fitting.push(n);
                }
            }
            let same_types = || fitting.iter().find(|n| own.is_some() && parameter_types(&signature(n)) == own);
            let same_count = || fitting.iter().find(|n| match count {
                Some(count) => parameter_range(&signature(n)).is_some_and(|(_, most)| most == count),
                None => !pascal_needs_arguments(n),
            });
            let same = same_types();
            if let Some(chosen) = same.or_else(same_count).or(fitting.first()) {
                let chosen = ResolveOutcome::resolved(chosen, 0.9, "instance-method", false, None);
                if own.is_none() || same.is_some() {
                    return Ok(Some(chosen));
                }
                fallback.get_or_insert(chosen);
            }
        }
        if fallback.is_some() { Ok(fallback) } else { nothing }
    }

    /// Whether a routine is a class constructor or destructor, which only the
    /// runtime runs: no `inherited Create` reaches one.
    fn pascal_class_initializer(&mut self, routine: &KNode) -> Res<bool> {
        Ok(routine.is_static && matches!(self.pascal_routine_keyword(routine)?.as_deref(), Some("constructor" | "destructor")))
    }

    /// The classes an `inherited` call in a method of `cls` looks in, nearest
    /// first: the one it descends from, then that one's, where each class sees
    /// it; never an interface it implements. A helper's are the helpers it
    /// descends from, then the type it helps and that type's own.
    fn pascal_inherited_ancestry(&mut self, cls: &Arc<KNode>) -> Res<Rc<Vec<Arc<KNode>>>> {
        if let Some(hit) = self.pascal.inherited_chains.get(&cls.id) {
            return Ok(hit.clone());
        }
        let mut order: Vec<Arc<KNode>> = Vec::new();
        let mut at = Some(cls.clone());
        if super::pascal_helpers::is_helper(cls) {
            order.extend(self.pascal_helper_chain(Some(cls.clone()))?.into_iter().skip(1));
            at = self.pascal_helped_type(cls)?;
            order.extend(at.clone());
        }
        while let Some(class) = at {
            // (The first supertype is the class it descends from, the others are interfaces.)
            let base = self.pascal_declared_supertypes(&class)?.into_iter().next();
            at = match base {
                Some(base) => self.pascal_visible_class_named(&base, &class.file_path)?,
                None => None,
            };
            at = at.filter(|next| next.kind == "class" && next.id != cls.id && order.len() < MAX_HIERARCHY_DEPTH && !order.iter().any(|c| c.id == next.id));
            order.extend(at.clone());
        }
        let order = Rc::new(order);
        self.pascal.inherited_chains.insert(cls.id.clone(), order.clone());
        Ok(order)
    }
}
