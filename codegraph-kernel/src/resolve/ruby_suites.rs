//! Which of several Ruby declarations of one name a file runs with, and which
//! class a bare constant names there. What a test suite declares exists only
//! in that suite's runs: rails' activemodel tests load their own `Topic`,
//! never activerecord's `Topic < ActiveRecord::Base`, and production code
//! loads neither.

use super::*;

/// The class or module a bare Ruby constant names, by Ruby's lookup.
struct RubyConstant {
    /// Its declarations the file runs with; empty when the project declares
    /// the constant only where that run never looks.
    decls: Vec<Arc<KNode>>,
    /// The place they were found at also holds ones another run declares.
    others_hidden: bool,
}

pub(super) fn is_ruby_namespace(n: &KNode) -> bool {
    n.language == "ruby" && matches!(n.kind.as_str(), "class" | "module")
}

/// The test suite a Ruby file runs in: its path up to the first `test`,
/// `tests`, `spec` or `specs` folder, or empty for a file in none (production
/// code, and the test helpers a library ships, like `lib/…/testing/`). A
/// folder of that name inside `lib/` or `app/` is code: railties'
/// `lib/rails/commands/test/` is the `rails test` command.
pub(super) fn ruby_run_of(path: &str) -> &str {
    let mut at = 0;
    for folder in path.split_inclusive('/') {
        match folder {
            "lib/" | "app/" => return "",
            "test/" | "tests/" | "spec/" | "specs/" => return &path[..at + folder.len() - 1],
            _ => at += folder.len(),
        }
    }
    ""
}

/// Whether code of the run `run` (ruby_run_of) sees what `decl` declares.
pub(super) fn ruby_declared_in(decl: &KNode, run: &str) -> bool {
    let suite = ruby_run_of(&decl.file_path);
    suite.is_empty() || suite == run
}

/// Whether a Ruby reference's run never loads what `n` declares.
pub(super) fn ruby_hidden(n: &KNode, r: &ResolveRefIn) -> bool {
    r.language == "ruby" && n.language == "ruby" && !ruby_declared_in(n, ruby_run_of(&r.file_path))
}

/// A script outside `lib/` and `app/` that no test suite holds: no folder says
/// which program it is part of (a guide's, an example's).
pub(super) fn ruby_loose_script(n: &KNode) -> bool {
    ruby_run_of(&n.file_path).is_empty() && !n.file_path.split('/').any(|folder| matches!(folder, "lib" | "app"))
}

impl KernelResolver {
    /// The Ruby classes and modules of the qualified name `qn` that the run
    /// sees. One written from the top level, `class ::Foo`, is indexed with
    /// its `::`, and is the top-level constant all the same.
    pub(super) fn ruby_namespaces_named(&mut self, qn: &str, run: &str) -> Res<Vec<Arc<KNode>>> {
        let mut found = self.nodes_by_qualified_name(qn)?.to_vec();
        if !qn.contains("::") {
            found.extend(self.nodes_by_name(&format!("::{qn}"))?.iter().cloned());
        }
        found.retain(|n| is_ruby_namespace(n) && ruby_declared_in(n, run));
        Ok(found)
    }

    /// The classes and modules written around `r`, innermost first: Ruby's
    /// `Module.nesting` there.
    fn ruby_nesting_at(&mut self, r: &ResolveRefIn) -> Res<Vec<Arc<KNode>>> {
        let mut nesting: Vec<Arc<KNode>> = self
            .nodes_around(&r.file_path, r.line)?
            .iter()
            .filter(|n| is_ruby_namespace(n) && n.start_line <= r.line && n.end_line >= r.line)
            .cloned()
            .collect();
        nesting.sort_by_key(|n| n.end_line - n.start_line);
        Ok(nesting)
    }

    /// The class or module a bare constant names where `r` is written: in the
    /// namespaces around it, innermost first, then in the ancestors of the
    /// innermost one, then at the top level, of what the file runs with. None
    /// when the lookup finds a value first (`Key = ActiveRecord::Key`), or
    /// nothing the project declares.
    fn ruby_bare_constant(&mut self, name: &str, r: &ResolveRefIn) -> Res<Option<RubyConstant>> {
        let run = ruby_run_of(&r.file_path);
        let nesting = self.ruby_nesting_at(r)?;
        let mut places: Vec<String> = nesting.iter().map(|n| n.qualified_name.clone()).collect();
        if let Some(scope) = nesting.first() {
            places.extend(self.ruby_ancestry_ordered(&scope.qualified_name, true, run)?.iter().filter(|a| **a != scope.qualified_name).cloned());
        }
        let names = places.into_iter().map(|place| format!("{place}::{name}")).chain([name.to_string()]);
        let mut hidden = false;
        for qn in names {
            let mut found = self.nodes_by_qualified_name(&qn)?.to_vec();
            if qn == name {
                found.extend(self.nodes_by_name(&format!("::{name}"))?.iter().filter(|n| is_ruby_namespace(n)).cloned());
            }
            found.retain(|n| n.language == "ruby" && matches!(n.kind.as_str(), "class" | "module" | "variable" | "constant"));
            let all = found.len();
            found.retain(|n| ruby_declared_in(n, run));
            let others_hidden = found.len() != all;
            let mut decls = Vec::with_capacity(found.len());
            for n in found {
                if self.is_lexically_reachable(&n, r)? {
                    decls.push(n);
                }
            }
            if decls.is_empty() {
                hidden |= all > 0;
                continue;
            }
            decls.retain(|n| is_ruby_namespace(n));
            return Ok((!decls.is_empty()).then_some(RubyConstant { decls, others_hidden }));
        }
        Ok(hidden.then(|| RubyConstant { decls: Vec::new(), others_hidden: false }))
    }

    /// What a reference to a bare constant can name, of its candidates: the
    /// declarations of the class Ruby's lookup finds, the ones a call on it
    /// reaches. The candidates as they are for any other reference, when the
    /// lookup finds nothing, and when the nearest candidate is one of those
    /// declarations. Nor when the nearest is another run's, beside this run's
    /// at the place the lookup finds, and this run's are only scripts outside
    /// `lib/` and `app/`: no folder says which program the reference is part
    /// of (actionmailbox's `ApplicationMailbox` is its test app's, or a
    /// guide's script's).
    pub(super) fn ruby_constant_pool(&mut self, candidates: Vec<Arc<KNode>>, r: &ResolveRefIn) -> Res<Vec<Arc<KNode>>> {
        if r.language != "ruby"
            || r.reference_kind != "references"
            || !re!(r"^[A-Z]\w*$").is_match(&r.reference_name)
            || !candidates.iter().any(|n| is_ruby_namespace(n))
        {
            return Ok(candidates);
        }
        let Some(RubyConstant { decls, others_hidden }) = self.ruby_bare_constant(&r.reference_name, r)? else {
            return Ok(candidates);
        };
        let declares = |n: &KNode| decls.iter().any(|d| d.id == n.id);
        if candidates.iter().all(|n| declares(n)) {
            return Ok(candidates);
        }
        if candidates.len() > 1 && candidates.len() as i64 <= self.ambiguous_ceiling {
            if let Some(nearest) = self.find_best_match(r, &candidates) {
                if declares(&nearest) || (others_hidden && ruby_hidden(&nearest, r) && decls.iter().all(|d| ruby_loose_script(d))) {
                    return Ok(candidates);
                }
            }
        }
        // One the name doesn't find (`class ::Foo`, indexed as `::Foo`) is no less the class.
        let named: Vec<Arc<KNode>> = candidates.into_iter().filter(|n| declares(n)).collect();
        Ok(if named.is_empty() { decls } else { named })
    }

    /// The method a call on a bare Ruby constant reaches, None when the lookup
    /// finds no class or module: a class method of its own, from the calling
    /// file's declaration first, then the nearest, else one its ancestry gives
    /// it, before an instance method of its own (rails' `Relation.create(…)`
    /// is the `create` its `Delegation` concern's `ClassMethods` declares). An
    /// instance method answers only when nothing else does, for a class that
    /// hands calls to an instance (`delegate :collect?, to: :instance`).
    pub(super) fn ruby_constant_call(&mut self, constant: &str, method: &str, r: &ResolveRefIn) -> Res<Option<Option<Arc<KNode>>>> {
        let Some(RubyConstant { decls: mut classes, .. }) = self.ruby_bare_constant(constant, r)? else { return Ok(None) };
        classes.retain(|d| d.kind == "class");
        classes.sort_by_key(|d| (d.file_path != r.file_path, std::cmp::Reverse(super::names::shared_dir_depth(&r.file_path, &d.file_path))));
        let Some(first) = classes.first().cloned() else { return Ok(Some(None)) };
        let mut instance = None;
        for class in &classes {
            let own: Vec<Arc<KNode>> = self
                .nodes_by_qualified_name(&format!("{}::{method}", class.qualified_name))?
                .iter()
                .filter(|n| n.language == "ruby" && n.kind == "method" && n.file_path == class.file_path)
                .cloned()
                .collect();
            if let Some(own) = own.iter().find(|n| n.is_static) {
                return Ok(Some(Some(own.clone())));
            }
            instance = instance.or_else(|| own.first().cloned());
        }
        let inherited = self.ruby_class_method_of(&first.qualified_name, method, ruby_run_of(&r.file_path))?;
        Ok(Some(inherited.or(instance)))
    }

    /// Of the methods a bare call in an instance method can mean, the one Ruby
    /// runs: the first of the class's ancestors that declares it. rails'
    /// `render` in an `ActionView::TestCase` is `TestCase::Behavior`'s, which
    /// comes before the `RenderingHelper` that `Behavior` includes. Only when
    /// that order holds whatever order the files load in: the first owner has
    /// every other one among its own ancestors. None leaves the choice to the
    /// other rules.
    pub(super) fn ruby_first_in_ancestry(&mut self, candidates: &[Arc<KNode>], r: &ResolveRefIn) -> Res<Option<Arc<KNode>>> {
        if candidates.len() < 2 || !super::lang_scope::is_bare_ruby_call(r) {
            return Ok(None);
        }
        if !self.node_by_id(&r.from_node_id)?.is_some_and(|c| c.kind == "method" && c.language == "ruby" && !c.is_static) {
            return Ok(None);
        }
        let Some(here) = self.ruby_nesting_at(r)?.into_iter().next().filter(|n| n.kind == "class") else { return Ok(None) };
        let run = ruby_run_of(&r.file_path);
        let mut by_owner: Vec<(&str, &Arc<KNode>)> = Vec::new();
        for c in candidates {
            let Some((owner, _)) = c.qualified_name.rsplit_once("::") else { return Ok(None) };
            if c.kind != "method" || c.is_static {
                return Ok(None);
            }
            if ruby_declared_in(c, run) && self.is_visible_across_files(c, r)? {
                by_owner.push((owner, c));
            }
        }
        for owner in self.ruby_ancestry_ordered(&here.qualified_name, true, run)?.iter() {
            let methods: Vec<_> = by_owner.iter().filter(|(o, _)| o == owner).map(|(_, m)| *m).collect();
            let Some(first) = methods.first() else { continue };
            let below = self.ruby_ancestry_ordered(owner, true, run)?;
            let holds = by_owner.iter().all(|(other, _)| below.iter().any(|b| b == other));
            return Ok(holds.then(|| Arc::clone(methods.iter().find(|m| m.file_path == r.file_path).unwrap_or(first))));
        }
        Ok(None)
    }
}
