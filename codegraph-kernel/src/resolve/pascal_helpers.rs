//! Class and record helpers (`TFooHelper = class helper for TFoo`, #3475): the
//! members they add to the type they help, where they are in scope.

use super::*;

/// What a helper's head says, kept as its signature: the helper it descends
/// from, and the type it helps. None for any other class.
fn helper_head(cls: &KNode) -> Option<(Option<String>, String)> {
    let m = re!(r"(?i)^(?:class|record)\s+helper\s*(?:\(\s*&?([A-Za-z_][\w.]*)\s*\))?\s*for\s+&?([A-Za-z_][\w.]*)").captures(cls.signature.as_deref()?)?;
    Some((m.get(1).map(|p| p.as_str().to_string()), m[2].to_string()))
}

pub(super) fn is_helper(cls: &KNode) -> bool {
    helper_head(cls).is_some()
}

/// A project's helpers.
#[derive(Default)]
pub(super) struct PascalHelpers {
    /// By the id of the class each helps, one its unit declares or uses: a
    /// helper for an outside type helps no project class of its name.
    by_type: HashMap<String, Vec<Arc<KNode>>>,
    /// The names of the routines they declare, lowercased, whatever each helps.
    names: HashSet<String>,
}

impl KernelResolver {
    fn pascal_helpers(&mut self) -> Res<Rc<PascalHelpers>> {
        if let Some(hit) = &self.pascal.helpers {
            return Ok(hit.clone());
        }
        let mut found = PascalHelpers::default();
        for helper in self.nodes_by_kind("class")?.iter().filter(|n| n.language == "pascal") {
            let Some((_, helped)) = helper_head(helper) else { continue };
            let owner = helper.qualified_name.to_lowercase();
            let nodes = self.nodes_in_file(&helper.file_path)?;
            found.names.extend(nodes.iter().filter(|n| pascal_is_routine(n) && pascal_owner_of(n) == owner).map(|n| n.name.to_lowercase()));
            if let Some(helped) = self.pascal_visible_class_named(&helped, &helper.file_path)? {
                found.by_type.entry(helped.id.clone()).or_default().push(helper.clone());
            }
        }
        let found = Rc::new(found);
        self.pascal.helpers = Some(found.clone());
        Ok(found)
    }

    /// The types a class's members come from after its own: a helper's are the
    /// helper it descends from, then the type it helps.
    pub(super) fn pascal_supertypes_of(&mut self, cls: &KNode) -> Res<Vec<Arc<KNode>>> {
        let mut supers = Vec::new();
        if let Some((parent, helped)) = helper_head(cls) {
            for name in parent.into_iter().chain([helped]) {
                supers.extend(self.pascal_visible_class_named(&name, &cls.file_path)?);
            }
            return Ok(supers);
        }
        for name in self.pascal_declared_supertypes(cls)? {
            supers.extend(self.pascal_class_named(&name, &cls.file_path)?);
        }
        Ok(supers)
    }

    /// The type a helper helps, one its unit sees. None for any other class.
    pub(super) fn pascal_helped_type(&mut self, cls: &KNode) -> Res<Option<Arc<KNode>>> {
        helper_head(cls).map_or(Ok(None), |(_, helped)| self.pascal_visible_class_named(&helped, &cls.file_path))
    }

    /// Whether a helper's unit sees all of the types its head names.
    pub(super) fn pascal_helper_whole(&mut self, helper: &KNode) -> Res<bool> {
        let named = helper_head(helper).map_or(0, |(parent, _)| 1 + usize::from(parent.is_some()));
        Ok(self.pascal_supertypes_of(helper)?.len() == named)
    }

    /// The class a name means in a file: one the file's unit declares or a unit it
    /// uses, itself or through aliases, each seen from the unit that writes it.
    /// Not a project namesake of an outside type.
    pub(super) fn pascal_visible_class_named(&mut self, name: &str, from_file: &str) -> Res<Option<Arc<KNode>>> {
        self.pascal_visible_class(name, from_file, &mut HashSet::new())
    }

    fn pascal_visible_class(&mut self, name: &str, from_file: &str, seen: &mut HashSet<String>) -> Res<Option<Arc<KNode>>> {
        if seen.len() >= MAX_ALIAS_WALK || !seen.insert(format!("{from_file}|{}", name.to_lowercase())) {
            return Ok(None);
        }
        // (`System.JSON.TJSONObject` is no other unit's.)
        let (class, aliases) = if name.contains('.') {
            let types = self.pascal_types_written(name, &["class", "struct", "interface", "type_alias"], from_file)?;
            let (aliases, classes): (Vec<_>, Vec<_>) = types.into_iter().partition(|ty| ty.kind == "type_alias");
            (pascal_declaration_of(classes), aliases)
        } else {
            let named = self.pascal_named(&name.to_lowercase())?;
            let class = pascal_declaration_of(self.pascal_visible_named(&named, CLASS_KINDS, from_file)?);
            let class = match class {
                Some(class) if self.pascal_unit_rank(&class.file_path, from_file)?.is_some() => Some(class),
                _ => None,
            };
            let mut aliases = Vec::new();
            for alias in self.pascal_visible_named(&named, &["type_alias"], from_file)? {
                if self.pascal_unit_rank(&alias.file_path, from_file)?.is_some() {
                    aliases.push(alias);
                }
            }
            (class, aliases)
        };
        if class.is_some() {
            return Ok(class);
        }
        for alias in aliases {
            let Some(target) = self.pascal_alias_written(&alias) else { continue };
            if let Some(class) = self.pascal_visible_class(&target, &alias.file_path, seen)? {
                return Ok(Some(class));
            }
        }
        Ok(None)
    }

    /// The file of the unit a file belongs to.
    pub(super) fn pascal_unit_root(&mut self, file_path: &str) -> Res<String> {
        if let Some(root) = self.pascal.unit_file_sets.get(file_path).and_then(|files| files.first()) {
            return Ok(root.clone());
        }
        Ok(self.pascal_unit_files_of(file_path)?.swap_remove(0))
    }

    /// How near a file's unit is to code in `from_file`: greatest for its own,
    /// then by the order of its `uses`. None when it doesn't see the unit.
    pub(super) fn pascal_unit_rank(&mut self, file: &str, from_file: &str) -> Res<Option<usize>> {
        if self.pascal_own_unit_files(from_file)?.iter().any(|own| own == file) {
            return Ok(Some(usize::MAX));
        }
        let unit = self.pascal_unit_root(file)?;
        Ok(self.pascal_used_unit_files(from_file)?.iter().position(|used| *used == unit))
    }

    /// The helper for a class that applies in a file: its own unit's, else the
    /// one of the unit it uses last, the one declared last of them.
    fn pascal_nearest_helper(&mut self, class_id: &str, from_file: &str) -> Res<Option<Arc<KNode>>> {
        let mut nearest: Option<(usize, i64, Arc<KNode>)> = None;
        for helper in self.pascal_helpers()?.by_type.get(class_id).into_iter().flatten() {
            let Some(rank) = self.pascal_unit_rank(&helper.file_path, from_file)? else { continue };
            if nearest.as_ref().is_none_or(|(r, line, _)| (rank, helper.start_line) > (*r, *line)) {
                nearest = Some((rank, helper.start_line, helper.clone()));
            }
        }
        Ok(nearest.map(|(_, _, helper)| helper))
    }

    /// The helpers `helper` descends from, itself first.
    pub(super) fn pascal_helper_chain(&mut self, helper: Option<Arc<KNode>>) -> Res<Vec<Arc<KNode>>> {
        let mut chain = Vec::new();
        let mut next = helper;
        while let Some(helper) = next.filter(|h| chain.len() < MAX_HIERARCHY_DEPTH && !chain.iter().any(|c: &Arc<KNode>| c.id == h.id)) {
            next = match helper_head(&helper).and_then(|(parent, _)| parent) {
                Some(parent) => self.pascal_visible_class_named(&parent, &helper.file_path)?,
                None => None,
            };
            chain.push(helper);
        }
        Ok(chain)
    }

    /// The member a name reaches on a value of a type: one the helper in scope
    /// for the type adds, which hides the type's own of that name, else the
    /// type's own; then the same for each ancestor.
    pub(super) fn pascal_member_of_value(&mut self, ty: &KNode, lower: &str, from_file: &str) -> Res<Option<Arc<KNode>>> {
        if is_helper(ty) || !self.pascal_helpers()?.names.contains(lower) {
            return self.pascal_member_in_hierarchy(ty, lower);
        }
        for class in self.pascal_ancestors(ty)? {
            let helper = self.pascal_nearest_helper(&class.id, from_file)?;
            for owner in self.pascal_helper_chain(helper)?.into_iter().chain([class]) {
                if let Some(member) = self.pascal_own_member(&owner, lower)? {
                    return Ok(Some(member));
                }
            }
        }
        Ok(None)
    }

    /// The member a bare name reaches in a method of `cls`: one the class or
    /// its ancestors declare, else one the helper in scope adds.
    pub(super) fn pascal_member_of_self(&mut self, cls: &KNode, lower: &str, from_file: &str) -> Res<Option<Arc<KNode>>> {
        if let Some(own) = self.pascal_member_in_hierarchy(cls, lower)? {
            return Ok(Some(own));
        }
        if is_helper(cls) { Ok(None) } else { self.pascal_member_of_value(cls, lower, from_file) }
    }

    /// Whether a routine is a helper's.
    pub(super) fn pascal_helper_owned(&mut self, routine: &KNode) -> Res<Option<Arc<KNode>>> {
        if !self.pascal_helpers()?.names.contains(&routine.name.to_lowercase()) {
            return Ok(None);
        }
        Ok(self.pascal_class_of_routine(routine)?.filter(|owner| is_helper(owner)))
    }

    /// Whether a helper is in scope in a file: it is the nearest there for the
    /// type it helps, or that one descends from it. Of helpers for a type the
    /// project doesn't have, any the file sees may be.
    pub(super) fn pascal_helper_visible(&mut self, helper: &KNode, from_file: &str) -> Res<bool> {
        let key = (helper.id.clone(), from_file.to_string());
        if let Some(hit) = self.pascal.helper_visible.get(&key) {
            return Ok(*hit);
        }
        let helpers = self.pascal_helpers()?;
        let mut visible = false;
        for class_id in helpers.by_type.keys() {
            let nearest = self.pascal_nearest_helper(class_id, from_file)?;
            visible |= self.pascal_helper_chain(nearest)?.iter().any(|h| h.id == helper.id);
        }
        if !visible && !helpers.by_type.values().flatten().any(|h| h.id == helper.id) {
            visible = self.pascal_unit_rank(&helper.file_path, from_file)?.is_some();
        }
        self.pascal.helper_visible.insert(key, visible);
        Ok(visible)
    }

    /// Whether a call guessed by name can't be to a method of this helper: it
    /// is not in scope, or it helps a type the project doesn't have and the
    /// receiver is of a class with nothing outside the project above it (every
    /// class is a `TObject`).
    pub(super) fn pascal_helper_hidden(&mut self, helper: &KNode, r: &ResolveRefIn) -> Res<bool> {
        if !self.pascal_helper_visible(helper, &r.file_path)? {
            return Ok(true);
        }
        let (Some((_, helped)), Some((receiver, _))) = (helper_head(helper), r.reference_name.rsplit_once('.')) else { return Ok(false) };
        if helped.rsplit('.').next().is_some_and(|name| name.eq_ignore_ascii_case("tobject")) || self.pascal_visible_class_named(&helped, &helper.file_path)?.is_some() {
            return Ok(false);
        }
        match self.pascal_receiver_type(receiver, r)? {
            Some(ty) => self.pascal_hierarchy_in_project(&ty),
            None => Ok(false),
        }
    }

    /// The type of a call's receiver; none for a lone name that gives a type
    /// the file doesn't see, a project namesake of an outside one.
    fn pascal_receiver_type(&mut self, receiver: &str, r: &ResolveRefIn) -> Res<Option<Arc<KNode>>> {
        let cls = self.pascal_class_of_call(r)?;
        let ty = self.pascal_type_of_expression(receiver, cls.as_deref(), r, |this, head| this.pascal_subjects_member(head, r))?;
        let Some(ty) = ty else { return Ok(None) };
        Ok((receiver.contains('.') || self.pascal_unit_rank(&ty.file_path, &r.file_path)?.is_some()).then_some(ty))
    }

    /// A call through a receiver (`R.Total(3)`) to a method of a name some
    /// helper declares: a guess by name can't tell the helper's from its
    /// namesakes, so the receiver's type decides. None for any other name, a
    /// receiver whose type isn't read, or a method its type doesn't reach.
    pub(in crate::resolve) fn match_pascal_helper_call(&mut self, r: &ResolveRefIn) -> Res<Option<ResolveOutcome>> {
        if r.language != "pascal" || r.reference_kind != "calls" {
            return Ok(None);
        }
        let Some((receiver, method)) = r.reference_name.rsplit_once('.') else { return Ok(None) };
        let method = method.to_lowercase();
        if !self.pascal_helpers()?.names.contains(&method) {
            return Ok(None);
        }
        let Some(ty) = self.pascal_receiver_type(receiver, r)? else { return Ok(None) };
        let Some(reached) = self.pascal_member_of_value(&ty, &method, &r.file_path)?.filter(|m| pascal_is_routine(m)) else { return Ok(None) };
        let member = self.pascal_overload_by_arity(reached, r)?;
        let out = ResolveOutcome::resolved(&member, 0.9, "instance-method", false, None);
        self.fit_pascal_overload(out, r).map(Some)
    }
}
