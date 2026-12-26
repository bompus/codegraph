//! The standard globals a JavaScript module calls without importing them
//! (name-matcher.ts, isJsBareGlobalName).
use super::*;

/// The packages that make a project's own exports callable by a bare name with
/// no import written: Nuxt's auto-imports of `composables/` and `utils/`, and
/// unplugin-auto-import's.
const AUTO_IMPORT_PACKAGES: [&str; 4] = ["nuxt", "nuxt3", "@nuxt/kit", "unplugin-auto-import"];

fn is_ts_js_file(path: &str) -> bool {
    re!(r"(?i)\.[cm]?[jt]sx?$").is_match(path)
}

fn is_component_file(path: &str) -> bool {
    re!(r"(?i)\.(?:vue|svelte|astro)$").is_match(path)
}

impl KernelResolver {
    /// Whether `r` calls or constructs a standard global that its ES module
    /// neither declares nor imports: `parseInt(s)`, `new Response(body)`. Not in
    /// a script, a file with no import or export, whose top level other scripts
    /// share; nor in a project whose build auto-imports its own exports.
    pub(super) fn is_js_bare_global(&mut self, r: &ResolveRefIn) -> Res<bool> {
        let name = r.reference_name.as_str();
        if !matches!(r.reference_kind.as_str(), "calls" | "instantiates") || !is_js_family(&r.language)
            || !JS_STANDARD_GLOBALS.contains(name) || !(is_ts_js_file(&r.file_path) || is_component_file(&r.file_path))
            || self.import_mappings(&r.file_path)?.named(&name).any(|m| m.local_name == name)
            || !self.is_js_module_code(r)
            || !self.is_js_written_bare(r)?
        {
            return Ok(false);
        }
        if AUTO_IMPORT_PACKAGES.iter().any(|p| matches!(self.repository_package(p, &r.file_path), RepositoryPackage::External)) {
            return Ok(false);
        }
        // A binding of the name that holds here, a dynamic import's destructured
        // export among them, is no global.
        Ok(!self.is_locally_bound_js_name(name, &r.file_path, Some(r.line))?
            && !self.js_parameter_binds(r, name) && !self.js_loop_binding(r, name))
    }

    /// Whether `r` is written in an ES module: a file with an import or export,
    /// or a component's script. A component's template is none: a bare name in
    /// it is the component's own member, which a mixin may have given it.
    fn is_js_module_code(&mut self, r: &ResolveRefIn) -> bool {
        if !is_component_file(&r.file_path) {
            return self.ts_scope_scan(&r.file_path).is_some_and(|scan| scan.module_file);
        }
        if !is_sfc_language(&r.language) { return true; }
        let Some(source) = self.read_file(&r.file_path) else { return false };
        let Some(tree) = self.js_binding_tree(&source, r) else { return false };
        let row = (r.line - 1).max(0) as usize;
        let Some(line) = source.get(row) else { return false };
        let at = tree_sitter::Point::new(row, names::js_unit_to_byte(line, r.column.max(0) as usize));
        let end = tree_sitter::Point::new(row, at.column + 1);
        tree.root_node().descendant_for_point_range(at, end).is_some_and(|n| n.kind() != "program")
    }

    /// Whether the name was written bare. A member recorded by its last name,
    /// `this.set(…)` or `new ctx.Request(…)`, is some object's.
    fn is_js_written_bare(&mut self, r: &ResolveRefIn) -> Res<bool> {
        if r.reference_kind == "calls" {
            return self.is_receiver_less_call(r);
        }
        let Some(lines) = self.read_file(&r.file_path) else { return Ok(false) };
        let Some(line) = lines.get((r.line - 1).max(0) as usize) else { return Ok(false) };
        let made = names::js_slice(line, r.column.max(0) as usize);
        Ok(re!(r"^new\s+([\w$.]+)").captures(made).is_some_and(|m| m[1] == *r.reference_name))
    }

    /// Whether a value a bare global name (is_js_bare_global) may be `n`: one of
    /// the file's own, or a global declaration, at a script's top level, directly
    /// inside `declare global`, or hung on the global object (`window.helper =
    /// …`). A test's globals are its tests' only.
    pub(super) fn js_value_in_scope(&mut self, n: &KNode, r: &ResolveRefIn) -> bool {
        let component = is_component_file(&n.file_path);
        if n.file_path == r.file_path || !(component || is_ts_js_file(&n.file_path)) {
            return true;
        }
        if is_test_path(&n.file_path) && !is_test_path(&r.file_path) {
            return false;
        }
        // (A component's script is a module: it declares no global by itself.)
        if !component && self.ts_scope_scan(&n.file_path).is_none_or(|scan| scan.declares_global(n)) {
            return true;
        }
        let Some(lines) = self.read_file(&n.file_path) else { return true };
        // On the declaration's line or a statement of its own: `window.btoa = btoa`.
        lines.js_global_assignments.get_or_init(|| {
            let code = awaited::blank_string_contents(&awaited::strip_ts_comments(lines.text()));
            re!(r"(?:^|[^\w$.])(?:window|globalThis|global|self)\s*\.\s*([\w$]+)\s*=(?:[^=]|$)")
                .captures_iter(&code).map(|m| m[1].to_string()).collect()
        }).contains(&n.name)
    }
}
