//! Language, kind and framework tables — ports of the TS sets in upstream's src/resolution/{index,name-matcher,frameworks}.ts (name-matcher.ts no longer exists here; `git show upstream/main:<path>`) — plus the fixed regexes and small predicates the resolver shares.

use super::*;

// ---------------------------------------------------------------------------
// Tables — ports of the TS sets in upstream's src/resolution/{index,
// name-matcher,import-resolver}.ts.
// ---------------------------------------------------------------------------

/// Kernel pipeline eligibility: every language with a native walker. Only
/// the BINDINGS_LANGUAGES set (src/extraction/kernel/index.ts) emits binding
/// rows; every other language here emits none, so — exactly like rust before
/// its `use` rows landed — its import mappings are empty on both engines and
/// every arm it reaches is a bindings-free join or a ported source scan.
/// Their language-specific TS arms (receiver-type patterns, the lua `:` /
/// r `$` receiver shapes, lua `require`) are ported below.
pub(super) fn is_migrated_language(lang: &str) -> bool {
    matches!(
        lang,
        "svelte"
            | "vue"
            | "astro"
            | "typescript"
            | "tsx"
            | "javascript"
            | "jsx"
            | "arkts"
            | "python"
            | "go"
            | "java"
            | "kotlin"
            | "php"
            | "c"
            | "cpp"
            | "rust"
            | "csharp"
            | "ruby"
            | "swift"
            | "scala"
            | "dart"
            | "lua"
            | "luau"
            | "r"
            | "markdown"
            | "objc"
            | "solidity"
            | "liquid"
            | "twig"
            | "yaml"
            | "xml"
            | "properties"
            | "pascal"
            | "erlang"
            | "cobol"
            | "nix"
            | "terraform"
            | "razor"
            | "cfml"
            | "cfscript"
            | "cfquery"
            | "vbnet"
    )
}

// ---------------------------------------------------------------------------
// Framework `claimsReference` predicates (src/resolution/frameworks/*.ts).
// Each is a pure name-shape function — no context — so the kernel can
// evaluate the prefilter's last arm natively instead of deferring every
// prefilter miss to TypeScript whenever ANY framework is detected. JS `\w`
// is ASCII without /u, so the ports spell it `[A-Za-z0-9_]`. Registered
// resolvers without a claimsReference claim nothing; an unlisted name
// (a custom registerFrameworkResolver) claims everything — conservative: the
// framework merge then decides, never a wrong kernel verdict.
// ---------------------------------------------------------------------------

pub(super) fn drupal_claim_re() -> Rc<Regex> {
    re!(r"^[A-Za-z_][A-Za-z0-9_]*::?[A-Za-z0-9_]+$")
}
pub(super) fn expo_nav_re() -> Rc<Regex> {
    re!(r"(?:^|\.)(?:push|replace|navigate|dismissTo)$|^[a-z][A-Za-z]*(?:Push|Replace|Navigate)$")
}
pub(super) fn laravel_claim_re() -> Rc<Regex> {
    re!(r"^(?:\\?[A-Za-z_][A-Za-z0-9_\\]*@[A-Za-z0-9_]+|\\[A-Za-z_][A-Za-z0-9_]*(?:\\[A-Za-z0-9_]+)*|[A-Za-z_][A-Za-z0-9_]*(?:\\[A-Za-z0-9_]+)+)$")
}
/// swift-type-visibility.ts TYPE_KINDS.
pub(super) fn is_swift_type_kind(kind: &str) -> bool {
    matches!(kind, "class" | "struct" | "enum" | "interface" | "protocol" | "type_alias")
}
/// The first declaration keyword of a Swift class_declaration.
pub(super) fn swift_declaration_keyword_re() -> Rc<Regex> {
    re!(r"\b(extension|class|struct|enum|actor|protocol)\b")
}
/// `<Success>` / `<Key, [Value]>` — one level of nesting.
pub(super) fn swift_generic_args_re() -> Rc<Regex> {
    re!(r"<[^<>]*(?:<[^<>]*>[^<>]*)*>")
}
pub(super) fn swift_type_name_re() -> Rc<Regex> {
    re!(r"^[A-Za-z_][A-Za-z0-9_]*$")
}
/// A double-quoted string literal on one line.
pub(super) fn swift_string_literal_re() -> Rc<Regex> {
    re!(r#""(?:[^"\\\n]|\\.)*""#)
}
/// A Vapor route's handler ref (frameworks/swift.ts VAPOR_HANDLER):
/// `Type@method` (the type may be dotted) or `@method`.
pub(super) fn vapor_handler_re() -> Rc<Regex> {
    re!(r"^(?:(?:[A-Za-z_][A-Za-z0-9_]*\.)*[A-Za-z_][A-Za-z0-9_]*)?@[A-Za-z_][A-Za-z0-9_]*$")
}
pub(super) fn next_nav_re() -> Rc<Regex> {
    re!(r"(?:^|\.)(?:push|replace|prefetch)$|^(?:redirect|permanentRedirect)$|^(?:NextResponse|Response)\.redirect$")
}
pub(super) fn play_claim_re() -> Rc<Regex> {
    re!(r"^[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*$")
}
pub(super) fn rr_nav_re() -> Rc<Regex> {
    re!(r"^(?:history|navigate|router)\.(?:push|replace|navigate)$|^(?:navigate|redirect)$")
}
/// `import:./tabs#TestTab`: the export a React lazy route's loader picks (`PICKED_EXPORT` in `frameworks/react.ts`).
pub(super) fn react_picked_export_re() -> Rc<Regex> {
    re!(r"^import:.+#[A-Za-z_$][A-Za-z0-9_$]*$")
}
pub(super) fn rails_claim_re() -> Rc<Regex> {
    re!(r"^[A-Za-z0-9_/]+#[A-Za-z0-9_]+$")
}
pub(super) fn tanstack_nav_re() -> Rc<Regex> {
    re!(r"^(?:navigate|redirect)$|^(?:router|Route)\.navigate$")
}
pub(super) fn terra_claim_re() -> Rc<Regex> {
    re!(r"^module\.[^.:\s]+:(?:file$|var\.|output\.|remote-output\.)")
}
pub(super) fn angular_nav_re() -> Rc<Regex> {
    re!(r"^(?:this\.)?_?[rR]outer\.(?:navigate|navigateByUrl|createUrlTree|parseUrl)$")
}
pub(super) fn angular_lazy_re() -> Rc<Regex> {
    re!(r"^import:[^#]+#[A-Za-z0-9_$]+$")
}
pub(super) fn vue_nav_re() -> Rc<Regex> {
    re!(r"^(?:this\.)?\$?router\.(?:push|replace)$|^navigateTo$")
}
/// matchByFilePath's shape gate — `\.ext` (1–4 chars) or `.markdown` tail.
pub(super) fn file_path_ext_re() -> Rc<Regex> {
    re!(r"(?i)(?:\.[A-Za-z][A-Za-z0-9]{0,3}|\.markdown)$")
}
/// hasAnyPossibleMatch's bare-filename tail check (`\.[A-Za-z0-9]+$`).
pub(super) fn ext_tail_re() -> Rc<Regex> {
    re!(r"\.[A-Za-z0-9]+$")
}
/// isBindingReceiverCall's name shape — `^.+\.[\w$]+$` (JS `\w` is ASCII).
pub(super) fn bound_receiver_re() -> Rc<Regex> {
    re!(r"^.+\.[A-Za-z0-9_$]+$")
}
/// isBindingReceiverCall's excluded receiver roots — `^(this|self|super|cls)(\.|$)`.
pub(super) fn bound_root_re() -> Rc<Regex> {
    re!(r"^(?:this|self|super|cls)(?:\.|$)")
}
/// isUnresolvedJsMemberCall's retained chain — `^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*){2,}$`.
pub(super) fn js_member_re() -> Rc<Regex> {
    re!(r"^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*){2,}$")
}
/// isUnresolvedJsMemberCall's excluded roots — `^(?:this|window)\.`.
pub(super) fn js_member_root_re() -> Rc<Regex> {
    re!(r"^(?:this|window)\.")
}
/// CHAIN_SHAPE (index.ts) — `^(.+)\(\)\.(\w+)$`: a call-receiver chain.
/// PHP_PROP_SHAPE (index.ts) — `$this->prop->method()` encoded
/// `this->prop.method`.
pub(super) fn php_prop_shape_re() -> Rc<Regex> {
    re!(r"^this->[A-Za-z0-9_]+\.[A-Za-z0-9_]+$")
}
/// CHAIN_LANGUAGES (index.ts): languages whose unresolved chain calls wait
/// for the conformance pass.
pub(super) const CHAIN_LANGUAGES: [&str; 10] =
    ["java", "kotlin", "csharp", "swift", "rust", "go", "scala", "dart", "objc", "pascal"];
pub(super) fn chain_shape_re() -> Rc<Regex> {
    re!(r"^.+\(\)\.[A-Za-z0-9_]+$")
}
/// The chain arms' `<inner>().<method>` capture — `^(.+)\(\)\.(\w+)$`
/// with TS's ASCII `\w`.
pub(super) fn call_chain_re() -> Rc<Regex> {
    re!(r"^(.+)\(\)\.([A-Za-z0-9_]+)$")
}
/// CONSTRUCTS_VIA_BARE_CALL (name-matcher.ts) — languages where an
/// unprefixed capitalized `Foo(args)` constructs the class.
pub(super) static CONSTRUCTS_VIA_BARE_CALL: LazyLock<HashSet<&'static str>> =
    LazyLock::new(|| {
        ["kotlin", "swift", "scala", "dart", "pascal"].into_iter().collect()
    });
/// resolvePhpImportedStaticCall's receiver shape — `^(\w+)\.(\w+)$`.
pub(super) fn php_static_call_re() -> Rc<Regex> {
    re!(r"^([A-Za-z0-9_]+)\.([A-Za-z0-9_]+)$")
}
/// resolvePhpQualifiedClassRef's static-call shape — a namespaced class and a
/// member, `^(.*\\[^\\.:]+)(?:\.|::)(\w+)$`.
pub(super) fn php_qualified_static_call_re() -> Rc<Regex> {
    re!(r"^(.*\\[^\\.:]+)(?:\.|::)([A-Za-z0-9_]+)$")
}

/// RUST_NON_PROJECT_FIELD_TYPES (name-matcher.ts): primitives and prelude
/// types — a field of one never names a project type.
pub(super) static RUST_NON_PROJECT_FIELD_TYPES: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    [
        "bool", "char", "str", "String", "i8", "i16", "i32", "i64", "i128", "isize", "u8", "u16",
        "u32", "u64", "u128", "usize", "f32", "f64", "Self", "self",
    ]
    .into_iter()
    .collect()
});
/// RUST_STDLIB_ROOTS (import-resolver.ts): `use` roots that by definition
/// ship outside the repository.
pub(super) static RUST_STDLIB_ROOTS: LazyLock<HashSet<&'static str>> =
    LazyLock::new(|| ["std", "core", "alloc", "proc_macro"].into_iter().collect());
/// collectRustUseBindings' `use` statement matcher —
/// `(^|\n)\s*(?:pub(?:\([^)]*\))?\s+)?use\s+([^;]+);`.
pub(super) fn rust_use_re() -> Rc<Regex> {
    re!(r"(?:^|\n)\s*(?:pub(?:\([^)]*\))?\s+)?use\s+([^;]+);")
}
/// `use` alias tail — `^(.*?)\s+as\s+([A-Za-z_][0-9A-Za-z_]*)$`.
pub(super) fn rust_use_alias_re() -> Rc<Regex> {
    re!(r"^(.*?)\s+as\s+([A-Za-z_][0-9A-Za-z_]*)$")
}

/// rustFieldTypeName (name-matcher.ts): reduce a field's declared type text
/// to the simple name a method call auto-derefs to. Unwraps only the layers
/// Rust's method-call auto-deref looks through (`&`, `Box`, `Rc`, `Arc`);
/// `Option`/`Vec`/etc. keep their own name and resolve to nothing. Generic
/// params, primitives, tuples, raw pointers, fn types → None.
pub(super) fn rust_field_type_name(raw: &str) -> Option<String> {
    let mut t = raw.trim().to_string();
    loop {
        let before = t.clone();
        fn ref_re() -> Rc<Regex> {
            re!(r"^&\s*(?:'[0-9A-Za-z_]+\s+)?(?:mut\s+)?")
        }
        fn ptr_re() -> Rc<Regex> {
            re!(r"^(?:Box|Rc|Arc)\s*<\s*")
        }
        fn dyn_re() -> Rc<Regex> {
            re!(r"^(?:dyn|impl)\s+")
        }
        t = ref_re().replace(&t, "").into_owned();
        t = ptr_re().replace(&t, "").into_owned();
        t = dyn_re().replace(&t, "").into_owned();
        if t == before {
            break;
        }
    }
    // Drop generic args, closing `>`s of unwrapped pointers, and trait-object
    // bounds (`dyn Source + Send`); keep the last path segment.
    fn trim_re() -> Rc<Regex> {
        re!(r"[<>+].*$")
    }
    let t = trim_re().replace(&t, "").trim().to_string();
    let seg = t.split("::").filter(|s| !s.is_empty()).last()?;
    fn ident_re() -> Rc<Regex> {
        re!(r"^[A-Za-z_][0-9A-Za-z_]*$")
    }
    fn generic_re() -> Rc<Regex> {
        re!(r"^[A-Z]$")
    }
    if !ident_re().is_match(seg)
        || RUST_NON_PROJECT_FIELD_TYPES.contains(seg)
        || generic_re().is_match(seg)
    {
        return None;
    }
    Some(seg.to_string())
}

/// collectRustUseBindings (import-resolver.ts): `use` statements →
/// local-name → path map. `a::{b::{C, D}, E}` flattens one `{...}` level at
/// a time; `x as y` aliases; globs (`*`) are skipped.
pub(super) fn collect_rust_use_bindings(content: &str) -> std::collections::HashMap<String, String> {
    /// Depth-first, on an explicit stack: brace nesting is unbounded input,
    /// and a native stack overflow cannot be caught.
    pub(super) fn expand(spec: &str) -> Vec<String> {
        let mut out = Vec::new();
        let mut pending = vec![spec.to_string()];
        while let Some(spec) = pending.pop() {
            match expand_first_group(&spec) {
                Some(parts) => pending.extend(parts.into_iter().rev()),
                None => out.push(spec.trim().to_string()),
            }
        }
        out
    }

    /// Flattens the first `{...}` group into one spec per member, or `None`
    /// when there is no group. An unclosed group yields no specs.
    fn expand_first_group(spec: &str) -> Option<Vec<String>> {
        let open = spec.find('{')?;
        let prefix = &spec[..open];
        let mut depth = 0i32;
        let mut close = -1i64;
        for (i, ch) in spec.char_indices().skip_while(|(i, _)| *i < open) {
            if ch == '{' {
                depth += 1;
            } else if ch == '}' {
                depth -= 1;
                if depth == 0 {
                    close = i as i64;
                    break;
                }
            }
        }
        if close < 0 {
            return Some(vec![]);
        }
        let close = close as usize;
        let suffix = &spec[close + 1..];
        let inner = &spec[open + 1..close];
        let mut parts = Vec::new();
        let mut depth2 = 0i32;
        let mut start = 0usize;
        for (i, ch) in inner.char_indices().chain(std::iter::once((inner.len(), '\0'))) {
            if ch == '{' {
                depth2 += 1;
            } else if ch == '}' {
                depth2 -= 1;
            }
            if i == inner.len() || (ch == ',' && depth2 == 0) {
                let seg = inner[start..i].trim();
                if !seg.is_empty() {
                    parts.push(seg.to_string());
                }
                start = i + 1;
            }
        }
        Some(parts.into_iter().map(|p| format!("{}{}{}", prefix, p, suffix)).collect())
    }

    let mut out = std::collections::HashMap::new();
    fn ws_re() -> Rc<Regex> {
        re!(r"\s+")
    }
    for m in rust_use_re().captures_iter(content) {
        let spec = ws_re().replace_all(&m[1], " ");
        for flat in expand(&spec) {
            let alias = rust_use_alias_re().captures(&flat);
            let raw_path = alias
                .as_ref()
                .map(|a| a[1].trim())
                .unwrap_or_else(|| flat.trim());
            if raw_path.is_empty() || raw_path.ends_with('*') {
                continue;
            }
            let segments: Vec<&str> = raw_path
                .split("::")
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .collect();
            let Some(leaf) = segments.last() else {
                continue;
            };
            let local = alias.as_ref().map(|a| a[2].to_string()).unwrap_or_else(|| leaf.to_string());
            out.insert(local, segments.join("::"));
        }
    }
    out
}

/// `f.claimsReference(name)` for the resolver registered as `framework`
/// (`f.name`), or the conservative claim for names the kernel does not know.
pub(super) fn framework_claims_reference(framework: &str, name: &str) -> bool {
    match framework {
        "analog" => name.starts_with("analog-component:"),
        "angular-router" => {
            angular_nav_re().is_match(name)
                || (name.starts_with("layout:") && name.len() > "layout:".len())
                || angular_lazy_re().is_match(name)
        }
        "astro" => {
            name.starts_with("page-component:") || name.starts_with("astro-href:") || name == "Astro.redirect"
        }
        "cics" => name.starts_with("cics-transid:"),
        "django" => name == "_iterable_class" || name.ends_with(".urls"),
        "drupal" => {
            name.starts_with("hook_") || name.contains('\\') || drupal_claim_re().is_match(name)
        }
        "expo-router" => expo_nav_re().is_match(name),
        "laravel" => laravel_claim_re().is_match(name),
        "nextjs" => next_nav_re().is_match(name),
        "play" => play_claim_re().is_match(name),
        // react-native-bridge's claimsReference returns false — JS-visible
        // method names reach the resolver through the name-exists arm.
        "react-native-bridge" => false,
        "react" => {
            name.starts_with("lazy-import:") || name.starts_with("layout:") || react_picked_export_re().is_match(name)
        }
        "react-router" => rr_nav_re().is_match(name) || name.starts_with("react-router-module:"),
        "rails" => rails_claim_re().is_match(name),
        "solid-start" => name.starts_with("solid-start-target:"),
        "solid-router" => name.starts_with("solid-component:") || name.starts_with("solid-lazy:"),
        "spring" => name.ends_with(":prefix"),
        "sveltekit-router" => matches!(name, "goto" | "redirect"),
        "swift-objc-bridge" => name.contains(':'),
        "tanstack-router" => tanstack_nav_re().is_match(name),
        "terraform" => terra_claim_re().is_match(name),
        "vike" => name.starts_with("vike-page:"),
        "qwik-city" => name.starts_with("qwik-target:") || name.starts_with("qwik-default:"),
        "waku" => name.starts_with("waku-target:") || name.starts_with("waku-component:"),
        "vue-router" => {
            vue_nav_re().is_match(name) || name.starts_with("import:") || name.starts_with("layout:")
        }
        "vue" => name.starts_with("page-component:"),
        "aspnet" | "elysia" | "express" | "expo-modules" | "expo-modules-js" | "fabric-view" | "fastapi" | "flask"
        | "go" | "goframe" | "http-routing" | "nestjs" | "nuxt" | "react-router-files" | "redwood"
        | "rust" | "svelte"
        | "swiftui" | "uikit" => false,
        "vapor" => vapor_handler_re().is_match(name),
        // CodeIgniter 3: route ids and `$this->loader->model()`, which
        // extraction writes as `this->…` / `ci->…`.
        "codeigniter" => {
            name.starts_with("ci:")
                || re!(r"(?i)^(?:this->(?:_?ci->)?|_?ci->)[A-Za-z_]\w*\.[A-Za-z_]\w*$")
                    .is_match(name)
        }
        _ => true,
    }
}

/// Diagnostic/differential probe: `f.claimsReference(name)` for the resolver
/// registered as `framework` — the same table `framework_claims` iterates,
/// including the conservative claim for names the kernel does not know.
#[cfg_attr(feature = "addon", napi)]
pub fn framework_claims_name(framework: String, name: String) -> bool {
    framework_claims_reference(&framework, &name)
}

/// LANGUAGE_FAMILY (name-matcher.ts).
pub(super) fn language_family(lang: &str) -> Option<&'static str> {
    match lang {
        "java" | "kotlin" | "scala" => Some("jvm"),
        "swift" | "objc" => Some("apple"),
        "typescript" | "tsx" | "javascript" | "jsx" | "arkts" => Some("web"),
        "c" | "cpp" => Some("c"),
        "csharp" | "razor" => Some("dotnet"),
        _ => None,
    }
}

pub(super) fn same_language_family(a: &str, b: &str) -> bool {
    if a == b {
        return true;
    }
    matches!(language_family(a), Some(fa) if Some(fa) == language_family(b))
}

/// C_LINKED_LANGUAGES (name-matcher.ts, upstream 6d3804cf): C, C++ and
/// Objective-C files share one table of names — a C function is called by its
/// bare name from C++ and Objective-C alike, and a `.h` is C, C++ or
/// Objective-C only as far as sniffing its text can tell — so name matching
/// ranks them as one language.
fn is_c_linked_language(lang: &str) -> bool {
    matches!(lang, "c" | "cpp" | "objc")
}

/// sameLanguageFamily for a name match (name-matcher.ts, upstream 6d3804cf):
/// the kernel's `language_family` splits C/C++ from Objective-C, while a bare
/// name crosses freely between the three. Other families keep the kernel map.
pub(super) fn same_name_match_language(a: &str, b: &str) -> bool {
    same_language_family(a, b) || (is_c_linked_language(a) && is_c_linked_language(b))
}

/// Whether a member of `member` can be meant by a call in `caller` through a
/// receiver of its type: the same family, or C++ and Objective-C where the
/// Objective-C side is a `.mm` file, whose C++ is stored as C++ and the rest
/// as Objective-C (`poll(Counter *c) { return c->increment(); }`, #3505).
pub(super) fn member_reaches(member: &KNode, caller: &ResolveRefIn) -> bool {
    same_language_family(&member.language, &caller.language) || objcpp_reaches(member, caller)
}

/// The C++ and Objective-C half of `member_reaches`.
pub(super) fn objcpp_reaches(node: &KNode, caller: &ResolveRefIn) -> bool {
    let objcpp = |lang: &str, file: &str| lang == "objc" && file.to_ascii_lowercase().ends_with(".mm");
    (node.language == "cpp" && objcpp(&caller.language, &caller.file_path))
        || (caller.language == "cpp" && objcpp(&node.language, &node.file_path))
}

/// `site` as a C++ call, when it is Objective-C code of a `.mm` file and every
/// member it can mean is C++: its overload is picked as in C++ code.
pub(super) fn as_cpp_site(site: &ResolveRefIn, members: &[Arc<KNode>]) -> Option<ResolveRefIn> {
    (site.language == "objc" && !members.is_empty() && members.iter().all(|m| objcpp_reaches(m, site))).then(|| {
        let mut cpp = site.clone();
        cpp.language = "cpp".to_string();
        cpp
    })
}

/// sameRankingLanguage (name-matcher.ts, upstream 6d3804cf): the very language
/// first, C, C++ and Objective-C as one. Ranking other families by family
/// moved same-named declarations beside a caller in front of the one meant.
pub(super) fn same_ranking_language(a: &str, b: &str) -> bool {
    a == b || (is_c_linked_language(a) && is_c_linked_language(b))
}

pub(super) fn is_known_language_family(lang: &str) -> bool {
    language_family(lang).is_some()
}

pub(super) fn crosses_known_family(a: &str, b: &str) -> bool {
    is_known_language_family(a) && is_known_language_family(b) && !same_language_family(a, b)
}

/// CODE_INTEROP_GROUP (name-matcher.ts): languages whose code can name each
/// other's symbols directly. Wider than LANGUAGE_FAMILY: single-file
/// components join the web group, C/C++/ObjC/Swift share one native group
/// (ObjC is a C superset; Swift calls both through bridging headers), and
/// every other programming language is a group of its own. Markup, config
/// and template languages are absent: framework bridges start there.
pub(super) fn code_interop_group(lang: &str) -> Option<&'static str> {
    match lang {
        "typescript" | "tsx" | "javascript" | "jsx" | "arkts" | "svelte" | "vue" | "astro" => Some("web"),
        "java" | "kotlin" | "scala" => Some("jvm"),
        "c" | "cpp" | "objc" | "swift" => Some("native"),
        "csharp" | "razor" | "vbnet" => Some("dotnet"),
        "cfml" | "cfscript" | "cfquery" => Some("cfml"),
        "lua" | "luau" => Some("lua"),
        "python" => Some("python"),
        "go" => Some("go"),
        "rust" => Some("rust"),
        "php" => Some("php"),
        "ruby" => Some("ruby"),
        "dart" => Some("dart"),
        "pascal" => Some("pascal"),
        "r" => Some("r"),
        "solidity" => Some("solidity"),
        "erlang" => Some("erlang"),
        "cobol" => Some("cobol"),
        "terraform" => Some("terraform"),
        "nix" => Some("nix"),
        _ => None,
    }
}

/// True when `a` and `b` are programming languages that cannot name each
/// other's symbols: a same-named hit across them is a coincidence (a Rust
/// `Ok(..)` is not a Scala enum member, a Go `Context` is not a C struct).
pub(super) fn crosses_code_boundary(a: &str, b: &str) -> bool {
    matches!((code_interop_group(a), code_interop_group(b)), (Some(ga), Some(gb)) if ga != gb)
}

/// ESM_FAMILY (name-matcher.ts).
pub(super) fn is_esm_family(lang: &str) -> bool {
    matches!(lang, "typescript" | "tsx" | "javascript" | "jsx" | "arkts" | "vue" | "svelte" | "astro")
}

/// ESM_IMPORT_LANGUAGES (import-resolver.ts): imports are ES specifiers.
pub(super) fn is_esm_import_language(lang: &str) -> bool {
    matches!(
        lang,
        "typescript" | "tsx" | "javascript" | "jsx" | "arkts" | "svelte" | "vue" | "astro"
    )
}

/// isCobolCopybookRef (import-resolver.ts): a COBOL `imports` ref names a
/// copybook member, resolved to a file or not at all.
pub(super) fn is_cobol_copybook_ref(r: &ResolveRefIn) -> bool {
    r.language == "cobol" && r.reference_kind == "imports"
}

/// isNixPathImportRef (import-resolver.ts): a static project-path import
/// (`import ./x.nix`), never a channel, attribute or dynamic expression.
pub(super) fn is_nix_path_import_ref(r: &ResolveRefIn) -> bool {
    r.language == "nix"
        && r.reference_kind == "imports"
        && (r.reference_name.starts_with("./") || r.reference_name.starts_with("../"))
        && !r.reference_name.chars().any(|c| c.is_whitespace() || "{}()[];\"'<>$".contains(c))
}

/// A JS-family module path names a file, never an imported symbol. Bare
/// packages keep their existing import handling; slash paths and `#`
/// specifiers retain the external-package and configured-alias checks.
pub(super) fn is_js_path_import_ref(r: &ResolveRefIn) -> bool {
    let name = r.reference_name.as_str();
    r.reference_kind == "imports"
        && is_esm_import_language(&r.language)
        && (name.starts_with("./")
            || name.starts_with("../")
            || name == "."
            || name == ".."
            || name.starts_with('#')
            || name.contains('/'))
}

/// resolveOneInner's import-only refs: a PHP include path, a COBOL copybook,
/// a Nix or JS module path import, or any Terraform ref, resolves through the import arm
/// (and frameworks) only — a name match would bind an unrelated same-named
/// file or cross a module boundary Terraform forbids.
pub(super) fn is_import_only_ref(r: &ResolveRefIn) -> bool {
    is_php_include_path_ref(r) || is_cobol_copybook_ref(r) || is_nix_path_import_ref(r) || is_js_path_import_ref(r) || r.language == "terraform"
}

/// isPhpIncludePathRef (import-resolver.ts): a PHP `imports` ref shaped like
/// a path — PHP identifiers carry neither `/` nor `.`, a namespace `use` never
/// does.
pub(super) fn is_php_include_path_ref(r: &ResolveRefIn) -> bool {
    r.language == "php"
        && r.reference_kind == "imports"
        && (r.reference_name.contains('/') || r.reference_name.contains('.'))
}

/// isBindingReceiverCall (name-matcher.ts): a `calls` ref in a binding-
/// carrying language shaped `receiver.method`, excluding `()`-chains and
/// the self/this/super/cls receiver roots.
pub(super) fn is_binding_receiver_call(r: &ResolveRefIn) -> bool {
    r.reference_kind == "calls"
        && (is_esm_family(&r.language)
            || matches!(
                r.language.as_str(),
                "python" | "go" | "java" | "kotlin" | "php" | "c" | "cpp"
            ))
        && bound_receiver_re().is_match(&r.reference_name)
        && !r.reference_name.contains("()")
        && !bound_root_re().is_match(&r.reference_name)
}

/// isUnresolvedJsMemberCall (name-matcher.ts): an untyped 2+-level member
/// chain in a JS-family calls ref — terminal null, never name-matched.
pub(super) fn is_unresolved_js_member_call(r: &ResolveRefIn) -> bool {
    r.reference_kind == "calls"
        && matches!(
            r.language.as_str(),
            "typescript" | "tsx" | "javascript" | "jsx"
        )
        && !js_member_root_re().is_match(&r.reference_name)
        && js_member_re().is_match(&r.reference_name)
}

/// preferCallSiteFile (name-matcher.ts): same-file candidates first,
/// preserving order; a no-op under <2 candidates or no same-file member.
pub(super) fn prefer_call_site_file(nodes: Vec<Arc<KNode>>, call_site_file: &str) -> Vec<Arc<KNode>> {
    if nodes.len() < 2 || !nodes.iter().any(|n| n.file_path == call_site_file) {
        return nodes;
    }
    let (mut same, other): (Vec<Arc<KNode>>, Vec<Arc<KNode>>) = nodes
        .into_iter()
        .partition(|n| n.file_path == call_site_file);
    same.extend(other);
    same
}

/// STATIC_MEMBER_CONTAINERS (import-resolver.ts).
pub(super) fn is_static_member_container(kind: &str) -> bool {
    matches!(
        kind,
        "class" | "struct" | "union" | "interface" | "enum" | "trait" | "protocol"
    )
}

/// OBJECT_LITERAL_LANGUAGES (name-matcher.ts): object literals declare
/// callable members.
pub(super) fn is_object_literal_language(lang: &str) -> bool {
    matches!(lang, "typescript" | "tsx" | "javascript" | "jsx" | "arkts" | "vue" | "svelte" | "astro")
}

/// splitCamelCase — receiver/class word split for matchMethodCall's
/// name-similarity scoring. `permissionEngine` → ["permission","Engine"];
/// `HTTPServer` → ["HTTP","Server"]; words of length ≤ 1 are dropped.
/// Single pass: a break goes before a capital that follows a lowercase, or
/// that starts a Capital+lowercase word inside a capital run — the same
/// boundaries the two sequential JS replaces produce.
pub(super) fn split_camel_case(s: &str) -> Vec<String> {
    let chars: Vec<char> = s.chars().collect();
    let mut spaced = String::with_capacity(s.len() + 8);
    for (i, &c) in chars.iter().enumerate() {
        if i > 0 && c.is_ascii_uppercase() {
            let prev_lower = chars[i - 1].is_ascii_lowercase();
            let acronym_tail = chars[i - 1].is_ascii_uppercase()
                && i + 1 < chars.len()
                && chars[i + 1].is_ascii_lowercase();
            if prev_lower || acronym_tail {
                spaced.push(' ');
            }
        }
        spaced.push(c);
    }
    spaced
        .split(|c: char| c.is_whitespace() || matches!(c, '.' | '_' | ':' | '/' | '\\'))
        .filter(|w| w.encode_utf16().count() > 1)
        .map(str::to_string)
        .collect()
}

/// JS `line.replace(/\/\/.*$/, '').replace(/\/\*.*?\*\//g, '')` applied to a
/// single line: cut at the first `//`, then drop `/* … */` spans; an
/// unterminated `/*` survives verbatim (the replace simply has no match).
pub(super) fn strip_line_comments(line: &str) -> String {
    let cut = line.find("//").map(|i| &line[..i]).unwrap_or(line);
    let mut out = String::with_capacity(cut.len());
    let mut rest = cut;
    while let Some(start) = rest.find("/*") {
        out.push_str(&rest[..start]);
        match rest[start + 2..].find("*/") {
            Some(rel) => rest = &rest[start + 2 + rel + 2..],
            None => {
                out.push_str(rest);
                return out;
            }
        }
    }
    out.push_str(rest);
    out
}

/// SUPERTYPE_TARGET_KINDS (resolution/types.ts).
/// SUPERTYPE_BEARING_KINDS (index.ts): the kinds whose implements/extends
/// edges a supertype walk follows.
pub(super) fn is_supertype_bearing_kind(kind: &str) -> bool {
    matches!(kind, "class" | "struct" | "interface" | "trait" | "protocol" | "enum")
}

/// A type whose methods have bodies that subclasses inherit.
pub(super) fn is_class_like(kind: &str) -> bool {
    matches!(kind, "class" | "struct")
}

/// isSupertypeTarget (resolution/types.ts): Scala singleton objects are
/// values, unlike inheritable Ruby modules, so they are never parents.
pub(super) fn is_supertype_target(node: &KNode) -> bool {
    is_supertype_target_kind(&node.kind) && !(node.language == "scala" && node.kind == "module")
}

pub(super) fn is_supertype_target_kind(kind: &str) -> bool {
    matches!(
        kind,
        "class"
            | "struct"
            | "interface"
            | "trait"
            | "protocol"
            | "enum"
            | "union"
            | "type_alias"
            | "component"
            | "module"
            | "namespace"
    )
}

/// isInheritanceRef (resolution/types.ts).
pub(super) fn is_inheritance_ref(kind: &str) -> bool {
    kind == "extends" || kind == "implements"
}

/// isImportableKind (resolution/types.ts).
pub(super) fn is_importable_kind(kind: &str) -> bool {
    !matches!(kind, "property" | "field" | "method" | "enum_member" | "parameter")
}

/// PRIVATE_IS_FILE_LOCAL (name-matcher.ts). A Dart `_name` is its library's,
/// which can span several files: see is_visible_across_files (f7820b58).
pub(super) fn private_is_file_local(lang: &str) -> bool {
    matches!(lang, "kotlin" | "java" | "csharp" | "swift" | "scala" | "php")
}

/// NO_NESTED_FUNCTIONS (name-matcher.ts).
pub(super) fn no_nested_functions(lang: &str) -> bool {
    lang == "c" || lang == "cpp"
}

/// The same language, `.tsx` counted as TypeScript and `.jsx` as JavaScript.
pub(super) fn same_script_language(a: &str, b: &str) -> bool {
    let plain = |lang| match lang { "tsx" => "typescript", "jsx" => "javascript", other => other };
    plain(a) == plain(b)
}

/// JS_FAMILY (name-matcher.ts): the bare-call method guard applies to these.
/// Vue, Svelte and Astro components' scripts and template expressions
/// included: a bare `t('key')` in a `.vue` file resolves as in a `.ts` one.
/// CASE_INSENSITIVE_LANGUAGES (name-matcher.ts): languages whose
/// identifiers resolve regardless of case.
pub(super) fn is_case_insensitive_language(lang: &str) -> bool {
    matches!(lang, "php" | "pascal" | "cfml" | "cfscript" | "cfquery" | "cobol" | "vbnet")
}

pub(super) fn is_js_family(lang: &str) -> bool {
    matches!(lang, "typescript" | "tsx" | "javascript" | "jsx" | "vue" | "svelte" | "astro")
}

/// Single-file component languages whose scripts are JS/TS.
pub(super) fn is_sfc_language(lang: &str) -> bool {
    matches!(lang, "vue" | "svelte" | "astro")
}

/// BARE_CALL_TARGET_KINDS (name-matcher.ts).
pub(super) fn is_bare_call_target_kind(kind: &str) -> bool {
    matches!(kind, "function" | "class" | "component" | "constant" | "variable")
}

/// LOCAL_TYPE_KINDS (name-matcher.ts): types a function body can declare for itself.
pub(super) fn is_local_type_kind(kind: &str) -> bool {
    matches!(kind, "class" | "struct" | "enum" | "interface" | "trait" | "type_alias")
}

/// CPP_ADL_RANGE_NAMES (name-matcher.ts).
pub(super) fn is_cpp_adl_name(name: &str) -> bool {
    matches!(name, "begin" | "end" | "rbegin" | "rend" | "cbegin" | "cend")
}

/// DEFAULT_BINDING_KINDS (import-resolver.ts).
pub(super) fn is_default_binding_kind(kind: &str) -> bool {
    matches!(kind, "function" | "class" | "component" | "constant" | "variable")
}

/// ALIAS_BINDING_KINDS (alias-binding.ts).
pub(super) fn is_alias_binding_kind(kind: &str) -> bool {
    matches!(kind, "constant" | "variable" | "property")
}

/// CALLABLE_KINDS (alias-binding.ts).
pub(super) fn is_callable_kind(kind: &str) -> bool {
    matches!(kind, "function" | "method" | "class" | "component")
}

/// EXTENSION_RESOLUTION (import-resolver.ts).
pub(super) fn extension_resolution(language: &str) -> &'static [&'static str] {
    match language {
        "typescript" => &[
            ".ts", ".tsx", ".d.ts", ".js", ".jsx", "/index.ts", "/index.tsx", "/index.js", "/index.jsx",
        ],
        "arkts" => &[
            ".ets", ".ts", ".d.ts", ".js", "/Index.ets", "/index.ets", "/index.ts", "/index.js",
        ],
        "javascript" => &[
            // A JavaScript file imports TypeScript modules too, as the bundler
            // and tsc's `allowJs` read it; JavaScript comes first, and never
            // `.d.ts` (a declaration file is not the module it runs).
            ".js", ".jsx", ".mjs", ".cjs", ".xsjs", ".xsjslib", ".ts", ".tsx",
            "/index.js", "/index.jsx", "/index.ts", "/index.tsx",
        ],
        "tsx" => &[
            ".tsx", ".ts", ".d.ts", ".js", ".jsx", "/index.tsx", "/index.ts", "/index.js", "/index.jsx",
        ],
        "jsx" => &[".jsx", ".js", ".tsx", ".ts", "/index.jsx", "/index.js", "/index.tsx", "/index.ts"],
        "svelte" => &[
            ".ts", ".js", ".svelte", ".tsx", ".jsx", "/index.ts", "/index.js", "/index.svelte",
        ],
        "vue" => &[
            ".ts", ".js", ".vue", ".tsx", ".jsx", "/index.ts", "/index.js", "/index.vue",
        ],
        "astro" => &[
            ".ts", ".js", ".astro", ".tsx", ".jsx", "/index.ts", "/index.js", "/index.astro",
        ],
        "python" => &[".py", "/__init__.py"],
        "go" => &[".go"],
        "rust" => &[".rs", "/mod.rs"],
        "java" => &[".java"],
        "c" => &[".h", ".c"],
        "cpp" => &[".h", ".hpp", ".hxx", ".cpp", ".cc", ".cxx"],
        "csharp" => &[".cs"],
        "php" => &[".php"],
        "ruby" => &[".rb"],
        "objc" => &[".h", ".m", ".mm"],
        "nix" => &[".nix", "/default.nix"],
        _ => &[],
    }
}

/// EMITTED_TO_SOURCE_EXTENSIONS gated by EMITTED_SPECIFIER_LANGUAGES
/// (import-resolver.ts): `.js`→`.ts` remap for node16/nodenext/bundler
/// specifiers.
pub(super) fn emitted_to_source(rel: &str, language: &str) -> Option<&'static [&'static str]> {
    if !matches!(
        language,
        "typescript" | "tsx" | "javascript" | "jsx" | "vue" | "svelte" | "astro" | "arkts"
    ) {
        return None;
    }
    if rel.ends_with(".js") {
        Some(&[".ts", ".tsx", ".d.ts"])
    } else if rel.ends_with(".jsx") {
        Some(&[".tsx"])
    } else if rel.ends_with(".mjs") {
        Some(&[".mts", ".d.mts"])
    } else if rel.ends_with(".cjs") {
        Some(&[".cts", ".d.cts"])
    } else {
        None
    }
}

/// The 12 Node built-ins isExternalImport special-cases for ESM languages
/// (import-resolver.ts) — deliberately the SHORT list, not builtinModules.
pub(super) const ESM_BUILTIN_MODULES: &[&str] = &[
    "fs", "path", "os", "crypto", "http", "https", "url", "util", "events", "stream",
    "child_process", "buffer",
];

/// The stdlib head check isExternalImport applies to Python imports.
pub(super) const PYTHON_STDLIB_HEADS: &[&str] = &[
    "os", "sys", "json", "re", "math", "datetime", "collections", "typing", "pathlib", "logging",
];

/// The hardcoded alias fallback map (import-resolver.ts resolveAliasedImport
/// step 2): prefix → replacement, tried in declaration order.
pub(super) const FALLBACK_ALIASES: &[(&str, &str)] = &[
    ("@/", "src/"),
    ("~/", "src/"),
    ("@src/", "src/"),
    ("src/", "src/"),
    ("@app/", "app/"),
    ("app/", "app/"),
];

/// MARKDOWN_PATH_REF (resolution/index.ts isBuiltInOrExternal).
pub(super) fn markdown_path_re() -> Rc<Regex> {
    re!(r"\.(?i:md|markdown)(?:$|[#?]|::)")
}

/// C_SOURCE_EXT (name-matcher.ts).
pub(super) fn c_source_ext_re() -> Rc<Regex> {
    re!(r"\.(?i:c|cc|cpp|cxx|c\+\+|m|mm)$")
}

/// BARE_ALIAS_RE (alias-binding.ts): `= foo` / `= foo as T` / `= foo;`.
pub(super) fn bare_alias_re() -> Rc<Regex> {
    re!(r"^=\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:as\s+[A-Za-z0-9_.<>\[\]]+\s*)?;?$")
}

pub(super) fn js_call_prefix_re() -> Rc<Regex> {
    re!(r"[.A-Za-z0-9_$\]\)]\s*$")
}
pub(super) fn js_call_keyword_re() -> Rc<Regex> {
    re!(r"(?-u:\b)(?:return|await|yield|typeof|void|new|else|case|throw|in|of|instanceof|go|defer|if|for|switch|range|do)\s*$")
}
pub(super) fn cpp_this_dot_re() -> Rc<Regex> {
    re!(r"(?:^|[^A-Za-z0-9_])this\.$")
}
pub(super) fn cpp_this_arrow_re() -> Rc<Regex> {
    re!(r"(?:^|[^A-Za-z0-9_])this->$")
}
pub(super) fn after_name_paren_re() -> Rc<Regex> {
    re!(r"^\s*\)")
}

/// NON_TYPE_RECEIVER_TOKENS (name-matcher.ts) — loose captures that are never
/// a user-defined type.
pub(super) static NON_TYPE_RECEIVER_TOKENS: LazyLock<HashSet<&'static str>> =
    LazyLock::new(|| {
        [
            "this", "self", "super", "new", "return", "await", "yield", "typeof",
            "null", "nil", "None", "true", "false", "True", "False", "undefined",
        ]
        .into_iter()
        .collect()
    });

/// GO_BUILTIN_FIELD_TYPES (name-matcher.ts) — Go field types that never name
/// a project type in the 2-hop field-chain matcher.
pub(super) static GO_BUILTIN_FIELD_TYPES: LazyLock<HashSet<&'static str>> =
    LazyLock::new(|| {
        [
            "string", "bool", "byte", "rune", "error", "any", "int", "int8",
            "int16", "int32", "int64", "uint", "uint8", "uint16", "uint32",
            "uint64", "uintptr", "float32", "float64", "complex64",
            "complex128", "chan", "map", "func", "struct", "interface",
        ]
        .into_iter()
        .collect()
    });

/// CPP_NON_TYPE_TOKENS (name-matcher.ts) — C++ keywords/control-flow tokens
/// that can appear right before a receiver and must never type it.
pub(super) static CPP_NON_TYPE_TOKENS: LazyLock<HashSet<&'static str>> =
    LazyLock::new(|| {
        [
            "return", "if", "else", "for", "while", "do", "switch", "case",
            "default", "break", "continue", "goto", "throw", "new", "delete",
            "co_await", "co_yield", "co_return", "static_cast", "const_cast",
            "dynamic_cast", "reinterpret_cast", "sizeof", "alignof", "typeid",
            "and", "or", "not", "xor",
        ]
        .into_iter()
        .collect()
    });

// ---------------------------------------------------------------------------
// Built-in tables (index.ts isBuiltInOrExternal) — verbatim ports.
// ---------------------------------------------------------------------------

/// JS_ARRAY_METHODS (js-builtins.ts): the methods an array has, `Array.prototype`'s
/// and those every object inherits. On a local annotated as an array
/// (`items: Item[]`) a call of one is the array's, never a method of the element's class.
pub(super) static JS_ARRAY_METHODS: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    [
        "at", "concat", "copyWithin", "entries", "every", "fill", "filter", "find", "findIndex", "findLast",
        "findLastIndex", "flat", "flatMap", "forEach", "includes", "indexOf", "join", "keys", "lastIndexOf", "map",
        "pop", "push", "reduce", "reduceRight", "reverse", "shift", "slice", "some", "sort", "splice", "toReversed",
        "toSorted", "toSpliced", "unshift", "values", "with", "toString", "toLocaleString", "valueOf",
        "hasOwnProperty", "isPrototypeOf", "propertyIsEnumerable",
    ]
    .into_iter()
    .collect()
});

/// JS_STANDARD_GLOBALS (js-builtins.ts): the globals a script reaches by name
/// in the runtimes it commonly runs on. A call or `new` of one in an ES module
/// that neither declares nor imports the name is the global.
pub(super) static JS_STANDARD_GLOBALS: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    [
        // ECMAScript.
        "AggregateError", "Array", "ArrayBuffer", "Atomics", "BigInt", "BigInt64Array", "BigUint64Array",
        "Boolean", "DataView", "Date", "decodeURI", "decodeURIComponent", "encodeURI", "encodeURIComponent",
        "Error", "escape", "eval", "EvalError", "FinalizationRegistry", "Float32Array", "Float64Array",
        "Function", "Int8Array", "Int16Array", "Int32Array", "Intl", "isFinite", "isNaN", "Iterator", "JSON",
        "Map", "Math", "Number", "Object", "parseFloat", "parseInt", "Promise", "Proxy", "RangeError",
        "ReferenceError", "Reflect", "RegExp", "Set", "SharedArrayBuffer", "String", "Symbol", "SyntaxError",
        "TypeError", "Uint8Array", "Uint8ClampedArray", "Uint16Array", "Uint32Array", "unescape", "URIError",
        "WeakMap", "WeakRef", "WeakSet",
        // The web platform, as browsers, Node, Deno and workers all have it.
        "AbortController", "AbortSignal", "atob", "Blob", "BroadcastChannel", "btoa",
        "ByteLengthQueuingStrategy", "clearInterval", "clearTimeout", "CompressionStream",
        "CountQueuingStrategy", "CustomEvent", "DecompressionStream", "DOMException", "Event", "EventTarget",
        "fetch", "File", "FormData", "Headers", "MessageChannel", "MessageEvent", "MessagePort",
        "queueMicrotask", "ReadableStream", "Request", "Response", "setInterval", "setTimeout",
        "structuredClone", "TextDecoder", "TextDecoderStream", "TextEncoder", "TextEncoderStream",
        "TransformStream", "URL", "URLSearchParams", "WebAssembly", "WebSocket", "WritableStream",
        // The browser's.
        "alert", "cancelAnimationFrame", "ClipboardItem", "confirm", "DOMParser", "FileReader", "getComputedStyle",
        "Image", "IntersectionObserver", "matchMedia", "MutationObserver", "prompt", "requestAnimationFrame",
        "requestIdleCallback", "ResizeObserver", "Worker", "XMLHttpRequest", "XMLSerializer",
    ]
    .into_iter()
    .collect()
});

pub(super) static JS_BUILT_INS: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    [
        "console", "window", "document", "global", "process", "Promise", "Array", "Object",
        "String", "Number", "Boolean", "Date", "Math", "JSON", "RegExp", "Error", "Map", "Set",
        "WeakMap", "WeakSet", "setTimeout", "setInterval", "clearTimeout", "clearInterval",
        "fetch", "require", "module", "exports", "__dirname", "__filename",
    ]
    .into_iter()
    .collect()
});

/// TypeScript primitive type names — js-builtins.ts's TS_PRIMITIVE_TYPES.
/// Distinct from JS_BUILT_INS on purpose: a primitive receiver joins the
/// builtins at the same bail points (an inferred `string` must not fall
/// through to a project method named `split`).
pub(super) static TS_PRIMITIVE_TYPES: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    [
        "string", "number", "boolean", "bigint", "symbol", "void", "undefined", "null",
        "never", "unknown", "any", "object",
    ]
    .into_iter()
    .collect()
});

pub(super) static REACT_HOOKS: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    [
        "useState", "useEffect", "useContext", "useReducer", "useCallback", "useMemo", "useRef",
        "useLayoutEffect", "useImperativeHandle", "useDebugValue",
    ]
    .into_iter()
    .collect()
});

pub(super) static PYTHON_BUILT_INS: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    [
        "print", "len", "range", "str", "int", "float", "list", "dict", "set", "tuple", "open",
        "input", "type", "isinstance", "hasattr", "getattr", "setattr", "super", "self", "cls",
        "None", "True", "False",
    ]
    .into_iter()
    .collect()
});

/// The rest of Python's builtins: functions, types, constants, exceptions and
/// warnings. Unlike PYTHON_BUILT_INS, a name here is the builtin only where the
/// file can't mean anything else by it (python_unbound_builtin): projects define
/// their own `TimeoutError`, `format` or `filter` all the time.
pub(super) static PYTHON_BUILTIN_NAMES: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    [
        "abs", "aiter", "all", "anext", "any", "ascii", "bin", "bool", "breakpoint", "bytearray", "bytes",
        "callable", "chr", "classmethod", "compile", "complex", "delattr", "dict", "dir", "divmod",
        "enumerate", "eval", "exec", "filter", "float", "format", "frozenset", "getattr", "globals",
        "hasattr", "hash", "help", "hex", "id", "input", "int", "isinstance", "issubclass", "iter", "len",
        "list", "locals", "map", "max", "memoryview", "min", "next", "object", "oct", "open", "ord", "pow",
        "print", "property", "range", "repr", "reversed", "round", "set", "setattr", "slice", "sorted",
        "staticmethod", "str", "sum", "super", "tuple", "type", "vars", "zip", "__import__", "Ellipsis",
        "NotImplemented", "exit", "quit", "copyright", "credits", "license", "BaseException",
        "BaseExceptionGroup", "Exception", "ExceptionGroup", "GeneratorExit", "KeyboardInterrupt",
        "SystemExit", "ArithmeticError", "FloatingPointError", "OverflowError", "ZeroDivisionError",
        "AssertionError", "AttributeError", "BufferError", "EOFError", "ImportError", "ModuleNotFoundError",
        "LookupError", "IndexError", "KeyError", "MemoryError", "NameError", "UnboundLocalError", "OSError",
        "EnvironmentError", "IOError", "WindowsError", "BlockingIOError", "ChildProcessError",
        "ConnectionError", "BrokenPipeError", "ConnectionAbortedError", "ConnectionRefusedError",
        "ConnectionResetError", "FileExistsError", "FileNotFoundError", "InterruptedError",
        "IsADirectoryError", "NotADirectoryError", "PermissionError", "ProcessLookupError", "TimeoutError",
        "ReferenceError", "RuntimeError", "NotImplementedError", "PythonFinalizationError", "RecursionError",
        "StopAsyncIteration", "StopIteration", "SyntaxError", "IndentationError", "TabError", "SystemError",
        "TypeError", "ValueError", "UnicodeError", "UnicodeDecodeError", "UnicodeEncodeError",
        "UnicodeTranslateError", "Warning", "BytesWarning", "DeprecationWarning", "EncodingWarning",
        "FutureWarning", "ImportWarning", "PendingDeprecationWarning", "ResourceWarning", "RuntimeWarning",
        "SyntaxWarning", "UnicodeWarning", "UserWarning",
    ]
    .into_iter()
    .collect()
});

/// JS_BUILT_IN_METHODS (import-resolver.ts): methods of the JavaScript
/// built-ins, almost always the built-in when called on an unknown receiver.
pub(super) static JS_BUILT_IN_METHODS: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    [
        "push", "pop", "shift", "unshift", "slice", "splice", "concat", "join", "reverse", "sort", "indexOf",
        "lastIndexOf", "includes", "find", "findIndex", "findLast", "findLastIndex", "filter", "map", "forEach",
        "reduce", "reduceRight", "some", "every", "flat", "flatMap", "fill", "at", "keys", "values", "entries",
        "get", "set", "has", "delete", "clear", "add",
        "then", "catch", "finally", "text", "json", "arrayBuffer", "blob", "formData",
        "split", "trim", "trimStart", "trimEnd", "startsWith", "endsWith", "replace", "replaceAll", "match",
        "matchAll", "toLowerCase", "toUpperCase", "padStart", "padEnd", "charAt", "charCodeAt", "codePointAt",
        "substring", "substr", "repeat", "localeCompare", "normalize",
        "toString", "valueOf", "hasOwnProperty", "toJSON", "call", "apply", "bind",
        "on", "off", "once", "addEventListener", "removeEventListener", "dispatchEvent", "next", "abort",
    ]
    .into_iter()
    .collect()
});

/// JS_BUILTIN_METHODS (js-builtins.ts): method names that require receiver
/// evidence before a call of one may link to project code (#1987). Distinct
/// from JS_BUILT_IN_METHODS, the prefilter's skip list: this one is the
/// resolver's gate, and widening that list changes which same-named member
/// calls the name matchers can still keep.
pub(super) static JS_BUILTIN_METHODS: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    [
        "at", "concat", "copyWithin", "entries", "every", "fill", "filter", "find",
        "findIndex", "findLast", "findLastIndex", "flat", "flatMap", "forEach",
        "includes", "indexOf", "join", "keys", "lastIndexOf", "map", "pop", "push",
        "reduce", "reduceRight", "reverse", "shift", "slice", "some", "sort", "splice",
        "toReversed", "toSorted", "toSpliced", "unshift", "values", "with", "subarray",
        "get", "set", "has", "add", "delete", "clear",
        "charAt", "charCodeAt", "codePointAt", "endsWith", "localeCompare", "match",
        "matchAll", "normalize", "padEnd", "padStart", "repeat", "replace", "replaceAll",
        "search", "split", "startsWith", "substring", "substr", "toLowerCase",
        "toUpperCase", "toLocaleLowerCase", "toLocaleUpperCase", "trim", "trimStart",
        "trimEnd", "trimLeft", "trimRight", "toString", "toLocaleString", "valueOf",
        "then", "catch", "finally", "call", "apply", "bind",
        "addEventListener", "removeEventListener", "dispatchEvent", "on", "once",
        "off", "emit", "addListener", "removeListener", "removeAllListeners",
        "prependListener", "prependOnceListener", "listeners", "rawListeners",
        "listenerCount", "eventNames", "setMaxListeners", "getMaxListeners",
        "next", "return", "throw", "drop", "take", "toArray",
        "text", "json", "arrayBuffer", "blob", "formData",
    ]
    .into_iter()
    .collect()
});

/// The browser's host objects a script reaches by name (JS_BROWSER_HOST_GLOBALS,
/// js-builtins.ts): the global object under its names and its members that
/// code calls straight on. A call on one is the browser's, not a project
/// method, unless the file binds or imports the name (#2907).
pub(super) static JS_BROWSER_HOST_GLOBALS: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    [
        "window", "self", "globalThis", "document", "localStorage", "sessionStorage",
        "location", "history", "navigator", "screen", "performance",
    ]
    .into_iter()
    .collect()
});

pub(super) static PYTHON_BUILT_IN_METHODS: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    [
        "append", "extend", "insert", "remove", "pop", "clear", "sort", "reverse", "copy", "update",
        "keys", "values", "items", "get", "add", "discard", "union", "intersection", "difference",
        "split", "join", "strip", "lstrip", "rstrip", "replace", "lower", "upper", "startswith",
        "endswith", "find", "index", "count", "encode", "decode", "format", "isdigit", "isalpha",
        "isalnum", "read", "write", "readline", "readlines", "close", "flush", "seek",
    ]
    .into_iter()
    .collect()
});

/// PYTHON_BUILT_IN_TYPES (index.ts isPythonBuiltinNamedMethodCall): receiver
/// spellings that ARE the builtin type — `dict.get` is the dict's own method,
/// never a project class's.
pub(super) static PYTHON_BUILT_IN_TYPES: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    [
        "list", "dict", "set", "tuple", "str", "int", "float", "bool",
        "bytes", "bytearray", "frozenset", "object", "super",
    ]
    .into_iter()
    .collect()
});

/// PYTHON_RUNTIME_TYPES (name-matcher.ts pythonAnnotationEvidence /
/// pythonValueEvidence): annotation or `Ctor()` names that produce a runtime
/// container, not a project class.
pub(super) static PYTHON_RUNTIME_TYPES: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    [
        "list", "dict", "set", "frozenset", "tuple", "str", "bytes", "bytearray",
        "int", "float", "complex", "bool", "object", "type", "range", "slice",
        "List", "Dict", "Set", "FrozenSet", "Tuple", "Sequence", "Mapping",
        "MutableMapping", "MutableSequence", "Iterable", "Iterator", "Callable",
        "deque", "defaultdict", "OrderedDict", "Counter",
        "collections.deque", "collections.defaultdict", "collections.OrderedDict", "collections.Counter",
    ]
    .into_iter()
    .collect()
});

// GO_STDLIB_PACKAGES (index.ts isBuiltInOrExternal `pkg.member` arm) — live
// for non-bare names (`pkg.Member` where pkg is a stdlib import).
pub(super) static GO_STDLIB_PACKAGES: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    [
        "fmt", "os", "io", "net", "http", "log", "math", "sort", "sync", "time", "path",
        "bytes", "strings", "strconv", "errors", "context", "json", "xml", "csv", "html",
        "template", "regexp", "reflect", "runtime", "testing", "flag", "bufio", "crypto",
        "encoding", "filepath", "hash", "mime", "rand", "signal", "sql", "syscall",
        "unicode", "unsafe", "atomic", "binary", "debug", "exec", "heap", "ring",
        "scanner", "tar", "zip", "gzip", "zlib", "tls", "url", "user", "pprof", "trace",
        "ast", "build", "parser", "printer", "token", "types", "cgo", "plugin", "race",
        "ioutil", "utilruntime", "utilwait", "utilnet",
    ]
    .into_iter()
    .collect()
});

/// PASCAL_UNIT_PREFIXES (index.ts): Delphi RTL/VCL/FMX unit namespaces.
pub(super) const PASCAL_UNIT_PREFIXES: [&str; 15] = [
    "System.", "Winapi.", "Vcl.", "Fmx.", "Data.", "Datasnap.",
    "Soap.", "Xml.", "Web.", "REST.", "FireDAC.", "IBX.",
    "IdHTTP", "IdTCP", "IdSSL",
];

/// PASCAL_SYSTEM_NAMES (extraction/languages/pascal-system.ts): the names
/// Delphi's compiler and System unit give meaning to — intrinsics, the
/// System/SysUtils routines everyone calls, and the built-in types a
/// typecast names. All lowercase; Pascal names ignore case.
pub(super) static PASCAL_SYSTEM_NAMES: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    [
        // Intrinsics and System routines
        "abs", "addr", "arctan", "assert", "assigned", "assignfile", "atomiccmpexchange",
        "atomicdecrement", "atomicexchange", "atomicincrement", "blockread", "blockwrite",
        "break", "chdir", "chr", "closefile", "concat", "continue", "copy", "cos", "dec",
        "default", "delete", "dispose", "eof", "eoln", "exclude", "exit", "exp", "fail",
        "filepos", "filesize", "fillchar", "finalize", "frac", "freemem", "getdir",
        "getmem", "gettypekind", "halt", "hasweakref", "hi", "high", "inc", "include",
        "initialize", "insert", "int", "ioresult", "isconstvalue", "ismanagedtype",
        "length", "ln", "lo", "low", "mkdir", "move", "new", "odd", "ord", "paramcount",
        "paramstr", "pi", "pred", "ptr", "random", "randomize", "read", "readln",
        "reallocmem", "returnaddress", "rmdir", "round", "runerror", "setlength",
        "setstring", "sin", "sizeof", "slice", "sqr", "sqrt", "str", "succ", "swap",
        "trunc", "typehandle", "typeinfo", "typeof", "uniquestring", "upcase", "val",
        "vararrayredim", "write", "writeln",
        // SysUtils routines the resolver has always taken for the RTL's
        "abort", "date", "datetostr", "floattostr", "format", "freeandnil", "inttostr",
        "lowercase", "now", "pos", "strtodate", "strtofloat", "strtoint", "time",
        "trim", "uppercase",
        // Built-in types, called as typecasts
        "ansichar", "ansistring", "boolean", "byte", "bytebool", "cardinal", "char",
        "comp", "currency", "double", "extended", "int16", "int32", "int64", "int8",
        "integer", "longbool", "longint", "longword", "nativeint", "nativeuint",
        "olevariant", "pansichar", "pchar", "pointer", "pwidechar", "rawbytestring",
        "real", "shortint", "shortstring", "single", "smallint", "string", "uint16",
        "uint32", "uint64", "uint8", "unicodestring", "utf8string", "variant",
        "widechar", "widestring", "word", "wordbool",
    ]
    .into_iter()
    .collect()
});

/// RTL routine-type names (`TProc`, `TFunc<T>`) and the names Delphi gives
/// them — used by pascal_scope's procedural-data check.
pub(super) static RTL_PROCEDURAL_TYPES: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    [
        "tproc", "tfunc", "tpredicate", "tcomparison", "tthreadprocedure",
        "tlistsortcompare", "tstringlistsortcompare",
    ]
    .into_iter()
    .collect()
});

/// PASCAL_BUILT_INS (index.ts): standard units, intrinsics and RTL classes.
pub(super) static PASCAL_BUILT_INS: LazyLock<HashSet<String>> = LazyLock::new(|| {
    let names: HashSet<String> = [
        "System", "SysUtils", "Classes", "Types", "Variants", "StrUtils",
        "Math", "DateUtils", "IOUtils", "Generics.Collections", "Generics.Defaults",
        "Rtti", "TypInfo", "SyncObjs", "RegularExpressions",
        "SysInit", "Windows", "Messages", "Graphics", "Controls", "Forms",
        "Dialogs", "StdCtrls", "ExtCtrls", "ComCtrls", "Menus", "ActnList",
        "WriteLn", "Write", "ReadLn", "Read", "Inc", "Dec", "Ord", "Chr",
        "Length", "SetLength", "High", "Low", "Assigned", "FreeAndNil",
        "Format", "IntToStr", "StrToInt", "FloatToStr", "StrToFloat",
        "Trim", "UpperCase", "LowerCase", "Pos", "Copy", "Delete", "Insert",
        "Now", "Date", "Time", "DateToStr", "StrToDate",
        "Raise", "Exit", "Break", "Continue", "Abort",
        "True", "False", "nil", "Self", "Result",
        "Create", "Destroy", "Free",
        "TObject", "TComponent", "TPersistent", "TInterfacedObject",
        "TList", "TStringList", "TStrings", "TStream", "TMemoryStream", "TFileStream",
        "Exception", "EAbort", "EConvertError", "EAccessViolation",
        "IInterface", "IUnknown",
    ]
    .into_iter()
    .map(|s: &str| s.to_lowercase())
    .collect();
    names
});

pub(super) static GO_BUILT_INS: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    [
        "make", "new", "len", "cap", "append", "copy", "delete", "close", "panic", "recover",
        "print", "println", "complex", "real", "imag", "error", "nil", "true", "false", "iota",
        "int", "int8", "int16", "int32", "int64", "uint", "uint8", "uint16", "uint32", "uint64",
        "uintptr", "float32", "float64", "complex64", "complex128", "string", "bool", "byte",
        "rune", "any",
    ]
    .into_iter()
    .collect()
});

pub(super) static C_BUILT_INS: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    [
        "printf", "fprintf", "sprintf", "snprintf", "scanf", "fscanf", "sscanf", "malloc", "calloc",
        "realloc", "free", "memcpy", "memmove", "memset", "memcmp", "memchr", "strlen", "strcpy",
        "strncpy", "strcat", "strncat", "strcmp", "strncmp", "strstr", "strchr", "strrchr",
        "strtok", "strdup", "fopen", "fclose", "fread", "fwrite", "fgets", "fputs", "fputc",
        "fgetc", "feof", "ferror", "fflush", "fseek", "ftell", "rewind", "exit", "abort", "atexit",
        "atoi", "atol", "atof", "strtol", "strtoul", "strtod", "qsort", "bsearch", "abs", "labs",
        "rand", "srand", "sin", "cos", "tan", "sqrt", "pow", "log", "log10", "exp", "ceil",
        "floor", "fabs", "time", "clock", "difftime", "mktime", "localtime", "gmtime", "strftime",
        "asctime", "assert", "errno", "perror", "remove", "rename", "tmpfile", "tmpnam", "getenv",
        "system", "signal", "raise", "setjmp", "longjmp", "va_start", "va_end", "va_arg",
        "va_copy", "NULL", "EOF", "BUFSIZ", "FILENAME_MAX", "RAND_MAX", "EXIT_SUCCESS",
        "EXIT_FAILURE", "size_t", "ptrdiff_t", "wchar_t", "intptr_t", "uintptr_t", "int8_t",
        "int16_t", "int32_t", "int64_t", "uint8_t", "uint16_t", "uint32_t", "uint64_t", "FILE",
        "stat", "lstat", "fstat", "open", "close", "read", "write", "pipe", "fork", "exec",
        "waitpid", "getpid", "getppid", "kill", "sleep", "usleep", "pthread_create",
        "pthread_join", "pthread_mutex_lock", "pthread_mutex_unlock", "dlopen", "dlsym", "dlclose",
    ]
    .into_iter()
    .collect()
});

pub(super) static CPP_BUILT_INS: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    [
        "cout", "cin", "cerr", "clog", "endl", "flush", "ws", "std", "nullptr", "true", "false",
        "this", "sizeof", "alignof", "typeid", "static_cast", "dynamic_cast", "reinterpret_cast",
        "const_cast", "make_unique", "make_shared", "make_pair", "move", "forward", "swap",
    ]
    .into_iter()
    .collect()
});

/// C_CPP_STDLIB_HEADERS (import-resolver.ts isExternalImport).
pub(super) static C_CPP_STDLIB_HEADERS: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    [
        "assert.h", "complex.h", "ctype.h", "errno.h", "fenv.h", "float.h", "inttypes.h",
        "iso646.h", "limits.h", "locale.h", "math.h", "setjmp.h", "signal.h", "stdalign.h",
        "stdarg.h", "stdatomic.h", "stdbool.h", "stddef.h", "stdint.h", "stdio.h", "stdlib.h",
        "stdnoreturn.h", "string.h", "tgmath.h", "threads.h", "time.h", "uchar.h", "wchar.h",
        "wctype.h", "cassert", "ccomplex", "cctype", "cerrno", "cfenv", "cfloat", "cinttypes",
        "ciso646", "climits", "clocale", "cmath", "csetjmp", "csignal", "cstdalign", "cstdarg",
        "cstdbool", "cstddef", "cstdint", "cstdio", "cstdlib", "cstring", "ctgmath", "ctime",
        "cuchar", "cwchar", "cwctype", "algorithm", "any", "array", "atomic", "barrier", "bit",
        "bitset", "charconv", "chrono", "codecvt", "compare", "complex", "concepts",
        "condition_variable", "coroutine", "deque", "exception", "execution", "expected",
        "filesystem", "format", "forward_list", "fstream", "functional", "future", "generator",
        "initializer_list", "iomanip", "ios", "iosfwd", "iostream", "istream", "iterator", "latch",
        "limits", "list", "locale", "map", "mdspan", "memory", "memory_resource", "mutex", "new",
        "numbers", "numeric", "optional", "ostream", "print", "queue", "random", "ranges",
        "ratio", "regex", "scoped_allocator", "semaphore", "set", "shared_mutex",
        "source_location", "span", "spanstream", "sstream", "stack", "stacktrace", "stdexcept",
        "stdfloat", "stop_token", "streambuf", "string", "string_view", "strstream", "syncstream",
        "system_error", "thread", "tuple", "type_traits", "typeindex", "typeinfo",
        "unordered_map", "unordered_set", "utility", "valarray", "variant", "vector", "version",
    ]
    .into_iter()
    .collect()
});

/// The `want` of findExportedSymbol.
pub(super) struct ExportWant {
    pub(super) is_default: bool,
    pub(super) is_namespace: bool,
    pub(super) exported_name: String,
    pub(super) member_name: Option<String>,
}

/// Test filenames and source sets, matching the shared query surface's test-path contract.
pub(super) fn is_test_path(path: &str) -> bool {
    let filename = path.rsplit('/').next().unwrap_or(path);
    let lower = path.to_ascii_lowercase();
    let name = filename.to_ascii_lowercase();
    name.starts_with("test_") || name.starts_with("test.")
        || re!(r"[._-](?:test|tests|spec|specs|unittest|unittests)\.[a-z0-9]+$").is_match(&name)
        || re!(r"(?:Test|Tests|TestCase|Tester|Spec|Specs)\.[A-Za-z0-9]+$").is_match(filename)
        || re!(r"(?:^|/)(?:tests?|__tests__|specs?|testlib|testing|e2e)/").is_match(&lower)
        || re!(r"(?:^|/)[A-Za-z0-9]*(?:Test|Tests|Spec)/").is_match(path)
        || re!(r"(?:^|/)(?:[\w.]+[-_]test(?:s|ing)?|testdata|testutils?|test[-_]utils?|fakes?|mocks?|__mocks__|stubs)/").is_match(&lower)
        // Unit-test trees: LLVM's and Breakpad's `unittests/`, glog's `dcheck_unittest/`. Not a
        // bare `unittest/`: CPython's `Lib/unittest/` is the framework itself.
        || re!(r"(?:^|/)(?:unittests|[\w.]+[-_]unittests?)/").is_match(&lower)
}

/// isManualMockPath (query-utils.ts #2455): a Jest or Vitest manual mock —
/// a file under a `__mocks__/` directory.
pub(super) fn is_manual_mock_path(path: &str) -> bool {
    re!(r"(?:^|/)__mocks__/").is_match(&path.replace('\\', "/").to_lowercase())
}

#[cfg(test)]
mod tests {
    use super::{collect_rust_use_bindings, is_test_path};

    #[test]
    fn singular_and_plural_unittest_filenames_are_test_paths() {
        for path in ["tools/run_all_unittest.cc", "tools/run_all_unittests.cc", "src/widget-unittests.cpp", "src/widget.UNITTESTS.CC"] {
            assert!(is_test_path(path), "{path}");
        }
        for path in ["tools/run_all_unitests.cc", "src/unittests_helper.cc", "src/widget.cc"] {
            assert!(!is_test_path(path), "{path}");
        }
    }

    #[test]
    fn unittest_directories_are_test_paths() {
        for path in ["llvm/unittests/ADT/Foo.cpp", "src/dcheck_unittest/main.cc", "src/foo-unittests/main.cc"] {
            assert!(is_test_path(path), "{path}");
            assert!(super::super::resolver_upstream::test_suite_path(path), "{path}");
        }
        for path in ["Lib/unittest/case.py", "src/unittesting/a.cc"] {
            assert!(!is_test_path(path), "{path}");
        }
    }

    #[test]
    fn rust_use_groups_flatten_in_order() {
        let uses = collect_rust_use_bindings("use a::{b::{C, D as Dee}, E};\n");
        assert_eq!(uses.get("C").map(String::as_str), Some("a::b::C"));
        assert_eq!(uses.get("Dee").map(String::as_str), Some("a::b::D"));
        assert_eq!(uses.get("E").map(String::as_str), Some("a::E"));
    }

    #[test]
    fn deeply_nested_rust_use_does_not_overflow_the_stack() {
        // Compile the shared regexes on the test thread. The small stack
        // checks nesting safety, independent of regex compiler stack usage.
        assert_eq!(
            collect_rust_use_bindings("use warmup::Leaf;\n").get("Leaf").map(String::as_str),
            Some("warmup::Leaf"),
        );
        let depth = 3000;
        let src = format!("use {}leaf{};\n", "m::{".repeat(depth), "}".repeat(depth));
        let path = std::thread::Builder::new()
            .stack_size(64 * 1024)
            .spawn(move || collect_rust_use_bindings(&src).remove("leaf"))
            .unwrap()
            .join()
            .unwrap();
        assert_eq!(path, Some(format!("{}leaf", "m::".repeat(depth))));
    }
}
