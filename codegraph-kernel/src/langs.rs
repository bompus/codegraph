//! Grammar registry: codegraph `Language` string → native tree-sitter grammar.
//!
//! Grammars come from pinned crates or vendored C sources. `jsx` uses the
//! JavaScript grammar; `tsx` uses the TypeScript package's TSX grammar.
//! Languages with bespoke extraction also register a walker module.

use std::cell::Cell;
use std::time::{Duration, Instant};
use tree_sitter::{Language, ParseOptions, ParseState, Parser, Tree};

// Vendored kotlin grammar (build.rs-compiled C — no usable crate exists;
// see grammars/kotlin and the kotlin checklist §Grammar prep).
extern "C" {
    fn tree_sitter_kotlin() -> *const ();
}
// Vendored lua grammar (build.rs-compiled C — the wasm's v0.4.1 revision is
// not on crates.io; see grammars/lua and the lua-luau checklist).
extern "C" {
    fn tree_sitter_lua() -> *const ();
}
// Vendored scala grammar (build.rs-compiled C — the wasm and these sources are
// the v0.26.2 release; see grammars/scala and the scala checklist).
extern "C" {
    fn tree_sitter_scala() -> *const ();
}
// Vendored dart grammar (build.rs-compiled C — UserNobody14 0038280; the
// crates.io crate is a different-lineage fork; see grammars/dart).
extern "C" {
    fn tree_sitter_dart() -> *const ();
}
// Vendored swift grammar (build.rs-compiled C — crate 0.7.4's src/ with a
// scanner patch; see grammars/swift and docs/grammars/tree-sitter-swift.md).
extern "C" {
    fn tree_sitter_swift() -> *const ();
}
// Vendored ruby grammar: 0.23.1 with a scanner fix (docs/grammars/tree-sitter-ruby.patch).
extern "C" {
    fn tree_sitter_ruby() -> *const ();
}

// Phase 4b: parse-only vendored grammars (build.rs-compiled C, no walker).
extern "C" {
    fn tree_sitter_arkts() -> *const ();
    fn tree_sitter_hcl() -> *const (); // the HCL grammar; `terraform` is codegraph's language name
    fn tree_sitter_vbnet() -> *const ();
    fn tree_sitter_COBOL() -> *const (); // the grammar exports an upper-case symbol
    fn tree_sitter_cfml() -> *const ();
    fn tree_sitter_cfscript() -> *const ();
    fn tree_sitter_cfquery() -> *const ();
    fn tree_sitter_objc() -> *const ();
    fn tree_sitter_solidity() -> *const ();
}

/// Languages this kernel binary can extract (reported by contractInfo;
/// TS-side routing policy decides what actually routes).
pub const LANGUAGES: [&str; 20] = [
    "typescript", "tsx", "javascript", "jsx", "java", "python", "go", "c", "cpp", "rust",
    "csharp", "ruby", "php", "swift", "kotlin", "r", "lua", "luau", "scala", "dart",
];

pub fn grammar_for(language: &str) -> Option<Language> {
    match language {
        "typescript" => Some(tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into()),
        "tsx" => Some(tree_sitter_typescript::LANGUAGE_TSX.into()),
        "javascript" | "jsx" => Some(tree_sitter_javascript::LANGUAGE.into()),
        "java" => Some(tree_sitter_java::LANGUAGE.into()),
        "python" => Some(tree_sitter_python::LANGUAGE.into()),
        "go" => Some(tree_sitter_go::LANGUAGE.into()),
        // `.metal`/`.cu`/`.cuh` map to language 'cpp' at detectLanguage, so the
        // dialects ride this grammar too (their blanking pre-passes stay
        // TS-side — the route point applies preParse before the kernel call).
        "c" => Some(tree_sitter_c::LANGUAGE.into()),
        "cpp" => Some(tree_sitter_cpp::LANGUAGE.into()),
        // R7b: v0.24.2, sha-matched with the vendored wasm (grammars.ts).
        "rust" => Some(tree_sitter_rust::LANGUAGE.into()),
        // R7b: 0.23.5, table-identical to the vendored ABI-15 wasm (#717;
        // verified against the crates.io tarball — csharp checklist header).
        "csharp" => Some(tree_sitter_c_sharp::LANGUAGE.into()),
        // R7b: v0.23.1, sha-matched with the vendored wasm (grammars.ts).
        // Content bump only — the tag's parser.c is still ABI 14.
        "ruby" => Some(unsafe { tree_sitter_language::LanguageFn::from_raw(tree_sitter_ruby) }.into()),
        // R7b: v0.24.2, the full HTML-interleaving variant — LANGUAGE_PHP,
        // NEVER LANGUAGE_PHP_ONLY (which errors on leading HTML).
        "php" => Some(tree_sitter_php::LANGUAGE_PHP.into()),
        // R7b: crate 0.7.4's src/ (#3212), compiled in build.rs with a scanner patch.
        "swift" => {
            Some(unsafe { tree_sitter_language::LanguageFn::from_raw(tree_sitter_swift) }.into())
        }
        // fwcd main@d6af96d (#3410), vendored C compiled in build.rs (no crate carries it).
        "kotlin" => {
            Some(unsafe { tree_sitter_language::LanguageFn::from_raw(tree_sitter_kotlin) }.into())
        }
        // R7b batch 4: crate =1.2.0, sha-identical to the r-lib v1.2.0 tag
        // the vendored wasm was built from (r checklist §Grammar prep).
        "r" => Some(tree_sitter_r::LANGUAGE.into()),
        // R7b batch 4: v0.4.1 vendored C compiled in build.rs (revision not
        // on crates.io — the wasm is the v0.4.1 tag, table-identical).
        "lua" => {
            Some(unsafe { tree_sitter_language::LanguageFn::from_raw(tree_sitter_lua) }.into())
        }
        // R7b batch 4: crate =1.2.0, sha-identical to the v1.2.0 tag the
        // vendored wasm was built from (lua-luau checklist §Grammar prep).
        "luau" => Some(tree_sitter_luau::LANGUAGE.into()),
        // R7b batch 4: vendored C compiled in build.rs, now the v0.26.2
        // release (#1823), kept byte-identical with the vendored wasm.
        "scala" => {
            Some(unsafe { tree_sitter_language::LanguageFn::from_raw(tree_sitter_scala) }.into())
        }
        // UserNobody14 0038280 vendored C compiled in build.rs.
        "dart" => {
            Some(unsafe { tree_sitter_language::LanguageFn::from_raw(tree_sitter_dart) }.into())
        }
        // Phase 4: parse-only grammars (no walker; the generic TS extractor
        // walks the serialized tree). Not in LANGUAGES, so nothing routes an
        // extract_file call here — parse_tree / tree_names are their surface.
        "objc" => Some(unsafe { tree_sitter_language::LanguageFn::from_raw(tree_sitter_objc) }.into()),
        "erlang" => Some(tree_sitter_erlang::LANGUAGE.into()),
        "nix" => Some(tree_sitter_nix::LANGUAGE.into()),
        "pascal" => Some(tree_sitter_pascal::LANGUAGE.into()),
        "solidity" => Some(unsafe { tree_sitter_language::LanguageFn::from_raw(tree_sitter_solidity) }.into()),
        "arkts" => Some(unsafe { tree_sitter_language::LanguageFn::from_raw(tree_sitter_arkts) }.into()),
        "terraform" => Some(unsafe { tree_sitter_language::LanguageFn::from_raw(tree_sitter_hcl) }.into()),
        "vbnet" => Some(unsafe { tree_sitter_language::LanguageFn::from_raw(tree_sitter_vbnet) }.into()),
        "cobol" => Some(unsafe { tree_sitter_language::LanguageFn::from_raw(tree_sitter_COBOL) }.into()),
        "cfml" => Some(unsafe { tree_sitter_language::LanguageFn::from_raw(tree_sitter_cfml) }.into()),
        "cfscript" => Some(unsafe { tree_sitter_language::LanguageFn::from_raw(tree_sitter_cfscript) }.into()),
        "cfquery" => Some(unsafe { tree_sitter_language::LanguageFn::from_raw(tree_sitter_cfquery) }.into()),
        _ => None,
    }
}

/// Parses `source` with `language`'s grammar — every walker's first step.
///
/// The JavaScript grammar reserves its keywords as JSX names, so
/// `<div class="x">`, `<label for="y">` and `<this.props.as />` are errors that
/// take the statement around them along (#3498). The TSX grammar reads those,
/// and one walker reads both trees, so a JavaScript file with an error and an
/// element in it keeps the TSX tree when that one has no error.
pub fn parse(language: &str, source: &str) -> Result<Tree, String> {
    let tree = parse_with_grammar(language, source)?;
    if matches!(language, "javascript" | "jsx")
        && tree.root_node().has_error()
        && (source.contains("/>") || source.contains("</"))
    {
        if let Ok(tsx) = parse_with_grammar("tsx", source) {
            if !tsx.root_node().has_error() {
                return Ok(tsx);
            }
        }
    }
    Ok(tree)
}

fn parse_with_grammar(language: &str, source: &str) -> Result<Tree, String> {
    let grammar = grammar_for(language).ok_or_else(|| format!("no grammar for language: {language}"))?;
    let mut parser = Parser::new();
    parser
        .set_language(&grammar)
        .map_err(|e| format!("set_language({language}) failed: {e}"))?;
    let started = Instant::now();
    let tree = parse_within(&mut parser, source, PARSE_BUDGET.get());
    PARSE_BUDGET.set(PARSE_BUDGET.get().map(|left| left.saturating_sub(started.elapsed())));
    tree
}

thread_local! {
    /// How long the next [`parse`] on this thread may run; unbounded when None.
    static PARSE_BUDGET: Cell<Option<Duration>> = const { Cell::new(None) };
}

/// Run `f` with one budget for every [`parse`] it makes. `f` must not unwind.
pub fn with_parse_budget<T>(budget_ms: Option<u32>, f: impl FnOnce() -> T) -> T {
    let previous = PARSE_BUDGET.replace(budget_ms.map(|ms| Duration::from_millis(ms.into())));
    let out = f();
    PARSE_BUDGET.set(previous);
    out
}

/// Parses `source`, cancelled with a `timeout:` error past `budget` (#3274):
/// tree-sitter's error recovery can loop without reading on, and nothing
/// outside a native parse can stop it. A cancelled parser is reset, so its next
/// parse does not resume this one.
pub fn parse_within(parser: &mut Parser, source: &str, budget: Option<Duration>) -> Result<Tree, String> {
    let Some(budget) = budget else {
        return parser.parse(source, None).ok_or_else(|| "parser returned null tree".to_string());
    };
    let started = Instant::now();
    let bytes = source.as_bytes();
    let mut cancelled = budget.is_zero();
    let mut progress = |_: &ParseState| {
        cancelled = cancelled || started.elapsed() >= budget;
        cancelled
    };
    let tree = parser.parse_with_options(
        &mut |offset, _| bytes.get(offset..).unwrap_or_default(),
        None,
        Some(ParseOptions::new().progress_callback(&mut progress)),
    );
    tree.ok_or_else(|| {
        parser.reset();
        if cancelled { "timeout: parse budget exceeded" } else { "parser returned null tree" }.to_string()
    })
}
