//! Utilities shared by the language walkers: compiled regexes, UTF-16 column
//! conversion, generated-file detection, the walker predicates, and small
//! text helpers — each mirroring a helper in src/extraction/tree-sitter.ts
//! (noted inline).

use regex::Regex;
use std::sync::OnceLock;

macro_rules! re {
    ($name:ident, $pat:expr) => {
        pub fn $name() -> &'static Regex {
            static RE: OnceLock<Regex> = OnceLock::new();
            RE.get_or_init(|| Regex::new($pat).expect(concat!("regex ", stringify!($name))))
        }
    };
}

// RTK_HOOK_NAME_RE (tree-sitter.ts)
re!(rtk_hook_name, r"^use[A-Z][A-Za-z0-9]*(?:Query|Mutation)$");
// reactComponentHoc's styled test
re!(styled_callee, r"^styled(?-u:\b)");
// PascalCase component gate (#841)
re!(pascal_case, r"^[A-Z]");
// extractCall parenthesized-conversion normalization
re!(paren_conversion, r"^\(\s*\*?\s*([A-Za-z_][0-9A-Za-z_.]*)\s*\)$");
re!(dotted_chain, r"^[A-Za-z_$][0-9A-Za-z_$]*(?:\.[A-Za-z_$][0-9A-Za-z_$]*)+$");
// flushFnRefCandidates SIMPLE_NAME
re!(simple_name, r"^[A-Za-z_$][A-Za-z0-9_$]*$");
// flushFnRefCandidates QUALIFIED_IMPORT
re!(qualified_import, r"^[A-Za-z_$][A-Za-z0-9_$.\\]*[.\\]([A-Za-z_$][A-Za-z0-9_$]*)$");
// captureFnRefCandidates rhs param-storage skip — trailing identifier of LHS
re!(lhs_last_name, r"([A-Za-z_$][A-Za-z0-9_$]*)\s*$");
// extractTsTupleContractNames identifier test
re!(ident_dollar, r"^[A-Za-z_$][A-Za-z0-9_$]*$");
// looksLikeVueStoreFile signal (VUE_STORE_FILE_SIGNAL)
re!(
    vue_store_signal,
    r"(?-u:\b)defineStore(?-u:\b)|(?-u:\b)createStore(?-u:\b)|(?-u:\b)Vuex(?-u:\b)|(?-u:\b)mutations(?-u:\b)|(?-u:\b)actions(?-u:\b)|(?-u:\b)getters(?-u:\b)|(?-u:\b)namespaced(?-u:\b)"
);
// value-ref target-name distinctiveness: /[A-Z_]/
re!(has_upper_or_underscore, r"[A-Z_]");

/// isGeneratedFile (src/extraction/generated-detection.ts) — full pattern list
/// ported so future language walkers share it.
pub fn is_generated_file(file_path: &str) -> bool {
    static RES: OnceLock<Vec<Regex>> = OnceLock::new();
    let patterns = RES.get_or_init(|| {
        [
            r"\.pb\.go$",
            r"\.pulsar\.go$",
            r"_grpc\.pb\.go$",
            r"_mock\.go$",
            r"_mocks\.go$",
            r"^mock_[^/]+\.go$",
            r"\.generated\.[jt]sx?$",
            r"\.gen\.[jt]sx?$",
            r"\.pb\.[jt]s$",
            r"_pb\.[jt]s$",
            r"_grpc_pb\.[jt]s$",
            r"[.-]min\.m?js$",
            r"_pb2(_grpc)?\.py$",
            r"_pb2\.pyi$",
            r"\.pb\.(cc|h)$",
            r"\.g\.cs$",
            r"Grpc\.cs$",
            r"OuterClass\.java$",
            r"Grpc\.java$",
            r"\.pb\.swift$",
            r"\.g\.dart$",
            r"\.freezed\.dart$",
            r"\.pb\.dart$",
            r"\.pbgrpc\.dart$",
            r"\.chopper\.dart$",
            r"\.generated\.rs$",
        ]
        .iter()
        .map(|p| Regex::new(p).expect("generated pattern"))
        .collect()
    });
    patterns.iter().any(|p| p.is_match(file_path))
}

// isMinifiedContent's WEBPACK_RUNTIME (`\b` ASCII, as in JS).
re!(webpack_runtime, r"(?-u:\b)function __webpack_require__\s*\(");

/// isMinifiedContent (src/extraction/generated-detection.ts): a `.js` / `.mjs`
/// / `.cjs` file of at least 4000 UTF-16 units whose text sits mostly on lines
/// of 1000 units or more, dense with `;{}(),` — or that carries a webpack
/// runtime. Lengths are counted in UTF-16 units, as the JS string ops count
/// them, so both extractors agree on every file.
pub fn is_minified_content(file_path: &str, content: &str) -> bool {
    const LINE: usize = 1000;
    let lower = file_path.to_ascii_lowercase();
    if !(lower.ends_with(".js") || lower.ends_with(".mjs") || lower.ends_with(".cjs")) {
        return false;
    }
    // UTF-16 units never outnumber UTF-8 bytes: a short file is out at once.
    if content.len() < 4 * LINE {
        return false;
    }
    let total = content.encode_utf16().count();
    if total < 4 * LINE {
        return false;
    }
    if webpack_runtime().is_match(content) {
        return true;
    }
    let (mut long, mut punctuation) = (0usize, 0usize);
    let (mut line_len, mut line_punct) = (0usize, 0usize);
    for unit in content.encode_utf16() {
        if unit == 10 {
            if line_len >= LINE {
                long += line_len;
                punctuation += line_punct;
            }
            line_len = 0;
            line_punct = 0;
            continue;
        }
        line_len += 1;
        // ; { } ( ) ,
        if matches!(unit, 59 | 123 | 125 | 40 | 41 | 44) {
            line_punct += 1;
        }
    }
    if line_len >= LINE {
        long += line_len;
        punctuation += line_punct;
    }
    long as f64 >= total as f64 * 0.5 && punctuation as f64 >= long as f64 * 0.03
}

/// Byte offsets of each line start, for UTF-16 column conversion.
pub fn line_starts(src: &str) -> Vec<usize> {
    let mut out = vec![0usize];
    for (i, b) in src.bytes().enumerate() {
        if b == b'\n' {
            out.push(i + 1);
        }
    }
    out
}

/// UTF-16 code units in `s` — what web-tree-sitter (and JS string ops)
/// count, so kernel-emitted columns match the generic extractor's UTF-16 positions.
pub fn utf16_len(s: &str) -> usize {
    s.chars().map(|c| c.len_utf16()).sum()
}

/// Column (UTF-16 units) of `byte_pos` on line `row`, given `line_starts` —
/// the rescanning reference `Cols::col` is checked against.
#[cfg(test)]
pub fn col16(src: &str, starts: &[usize], row: usize, byte_pos: usize) -> u32 {
    let ls = starts.get(row).copied().unwrap_or(0);
    if byte_pos <= ls {
        return 0;
    }
    utf16_len(&src[ls..byte_pos]) as u32
}

/// The longest run of name characters a scan is given as written
/// (LONGEST_NAME_RUN in file-limits.ts).
const LONGEST_NAME_RUN: usize = 1024;

/// withoutLongRuns (file-limits.ts): blank, at its length, every longer run of
/// name characters and what joins them. A scan that reads a chain of names
/// starts one at each of them and reads to the run's end.
pub fn blank_long_runs(text: &mut [u8]) {
    let in_run = |b: u8| b.is_ascii_alphanumeric() || b"_$.:/+=-".contains(&b);
    let mut start = 0;
    while start < text.len() {
        let end = text[start..].iter().position(|&b| !in_run(b)).map_or(text.len(), |n| start + n);
        if end - start > LONGEST_NAME_RUN {
            text[start..end].fill(1);
        }
        start = end + 1;
    }
}

/// Prefix table: UTF-16 units before each byte offset (len + 1 entries).
pub fn utf16_prefix(src: &str) -> Vec<u32> {
    let bytes = src.as_bytes();
    let mut out = vec![0u32; bytes.len() + 1];
    let mut units = 0u32;
    let mut i = 0;
    for ch in src.chars() {
        let len = ch.len_utf8();
        for k in 0..len {
            out[i + k] = units;
        }
        units += ch.len_utf16() as u32;
        i += len;
    }
    out[bytes.len()] = units;
    out
}

/// Per-file column service for the walkers: `col` is the same UTF-16 column
/// `col16` computes, in O(1) instead of a rescan of the line prefix per
/// node — an all-ASCII file (the common case, and every minified one-liner,
/// where the rescan was quadratic) reads columns straight off the byte
/// offsets; a non-ASCII file builds the UTF-16 prefix table once, on first
/// use.
pub struct Cols {
    starts: Vec<usize>,
    ascii: bool,
    prefix: std::cell::OnceCell<Vec<u32>>,
}

impl Cols {
    pub fn new(src: &str) -> Cols {
        Cols { starts: line_starts(src), ascii: src.is_ascii(), prefix: std::cell::OnceCell::new() }
    }

    /// `split('\n').length` — the file node's endLine.
    pub fn line_count(&self) -> u32 {
        self.starts.len() as u32
    }

    /// The 1-based line and UTF-16 column at a byte offset.
    pub fn position(&self, src: &str, byte_pos: usize) -> (u32, u32) {
        let row = self.starts.partition_point(|&start| start <= byte_pos).saturating_sub(1);
        (row as u32 + 1, self.col(src, row, byte_pos))
    }

    /// Column (UTF-16 units) of `byte_pos` on line `row`.
    pub fn col(&self, src: &str, row: usize, byte_pos: usize) -> u32 {
        let ls = self.starts.get(row).copied().unwrap_or(0);
        if byte_pos <= ls {
            return 0;
        }
        if self.ascii {
            return (byte_pos - ls) as u32;
        }
        let prefix = self.prefix.get_or_init(|| utf16_prefix(src));
        let at = |b: usize| prefix.get(b).copied().unwrap_or_else(|| prefix[prefix.len() - 1]);
        at(byte_pos) - at(ls)
    }
}

/// JS `String.prototype.slice(0, n)` in UTF-16 units, without splitting a
/// surrogate pair (when the cut would split one, we stop one code unit short —
/// a lone surrogate isn't representable in Rust and never round-trips through
/// SQLite anyway).
pub fn slice_utf16(s: &str, n: usize) -> String {
    let mut used = 0usize;
    let mut out = String::new();
    for c in s.chars() {
        let w = c.len_utf16();
        if used + w > n {
            break;
        }
        used += w;
        out.push(c);
    }
    out
}

/// objectKeyName (tree-sitter.ts): strip ONE leading and ONE trailing quote
/// character (`'`, `"`, or backtick).
pub fn object_key_name(s: &str) -> String {
    let mut out = s;
    if let Some(first) = out.chars().next() {
        if first == '\'' || first == '"' || first == '`' {
            out = &out[first.len_utf8()..];
        }
    }
    if let Some(last) = out.chars().last() {
        if last == '\'' || last == '"' || last == '`' {
            out = &out[..out.len() - last.len_utf8()];
        }
    }
    out.to_string()
}

/// The `= <first 100 UTF-16 units>[...]` initializer signature used by
/// extractVariable (its `.length >= 100` check fires exactly when the slice
/// hit the cap).
pub fn init_signature(value_text: &str) -> String {
    let sliced = slice_utf16(value_text, 100);
    // A cut that stopped a unit short, before a surrogate pair, is still a cut.
    if sliced.len() < value_text.len() || utf16_len(&sliced) >= 100 {
        format!("= {sliced}...")
    } else {
        format!("= {sliced}")
    }
}


// Walker predicates shared by every language that needs them (each was
// once a byte-identical copy per walker).

/// NAME_STOPLIST (function-ref.ts).
pub fn is_stoplisted(name: &str) -> bool {
    matches!(
        name,
        "this" | "self" | "super" | "null" | "nil" | "true" | "false" | "undefined" | "new"
            | "NULL" | "nullptr" | "None"
    )
}

/// BUILTIN_TYPES (tree-sitter.ts) — the full shared table; membership is what
/// the TS code tests, so every row is ported even where only the Java/C# row
/// can fire (a C# type named `String`/`error` IS suppressed via other rows).
pub fn is_builtin_type(name: &str) -> bool {
    matches!(
        name,
        "string" | "number" | "boolean" | "void" | "null" | "undefined" | "never" | "any"
            | "unknown" | "object" | "symbol" | "bigint" | "true" | "false"
            | "str" | "bool" | "i8" | "i16" | "i32" | "i64" | "i128" | "isize"
            | "u8" | "u16" | "u32" | "u64" | "u128" | "usize" | "f32" | "f64" | "char"
            | "int" | "long" | "short" | "byte" | "float" | "double"
            | "int8" | "int16" | "int32" | "int64" | "uint8" | "uint16" | "uint32" | "uint64"
            | "float32" | "float64" | "complex64" | "complex128" | "rune" | "error"
            | "Int" | "Long" | "Short" | "Byte" | "Float" | "Double" | "Boolean" | "Char"
            | "Unit" | "String" | "Any" | "AnyRef" | "AnyVal" | "Nothing" | "Null"
    )
}

/// LITERAL_RECEIVER_TYPES (tree-sitter.ts) — full set; membership is what the
/// TS code tests even though only a few kinds occur in the c/cpp grammars.
pub fn is_literal_receiver(kind: &str) -> bool {
    matches!(
        kind,
        "string" | "string_literal" | "interpreted_string_literal" | "raw_string_literal"
            | "template_string" | "concatenated_string" | "formatted_string" | "f_string"
            | "line_string_literal" | "string_content" | "heredoc_body"
            | "number" | "number_literal" | "integer" | "integer_literal" | "float"
            | "float_literal" | "int_literal" | "decimal_integer_literal" | "real_literal"
            | "char_literal" | "character_literal" | "rune_literal" | "regex" | "regex_literal"
            | "true" | "false" | "boolean_literal" | "bool_literal" | "none" | "null" | "nil"
            | "nil_literal" | "null_literal" | "undefined"
            | "list" | "list_literal" | "array" | "array_literal" | "array_creation_expression"
            | "dictionary" | "dict_literal" | "object" | "tuple" | "set"
    )
}

/// The `new ns.Foo<T>()` name normalization shared by instantiation /
/// anonymous-class extraction: strip `<...` from the first `<` (index > 0),
/// keep the segment after the last `.`/`::`, strip ONE leading `:` or `.`,
/// trim. (The vbnet paren strip in the TS path is vbnet-gated — inert here.)
pub fn strip_generic_and_qualifier(raw: &str) -> String {
    let mut name = raw.to_string();
    if let Some(lt) = name.find('<') {
        if lt > 0 {
            name.truncate(lt);
        }
    }
    let last_dot = name
        .rfind('.')
        .map(|i| i as isize)
        .unwrap_or(-1)
        .max(name.rfind("::").map(|i| i as isize).unwrap_or(-1));
    if last_dot >= 0 {
        name = name[(last_dot as usize + 1)..].to_string();
        if name.starts_with(':') || name.starts_with('.') {
            name.remove(0);
        }
    }
    name.trim().to_string()
}

/// extractStaticMemberRef's capitalized-receiver test.
pub fn capitalized_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[A-Z][A-Za-z0-9_]*$").unwrap())
}


/// `^[A-Za-z_][0-9A-Za-z_]*$` — an ASCII identifier (JS `\w` spelling).
pub fn ascii_ident_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[A-Za-z_][0-9A-Za-z_]*$").unwrap())
}

/// `<[^>]*>` — one generic-argument group, for stripping type arguments.
pub fn generic_args_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"<[^>]*>").unwrap())
}

/// `^[A-Z]` — starts with an ASCII capital.
pub fn starts_upper_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[A-Z]").unwrap())
}

/// JavaScript's `\s` set (String.prototype.trim / `/\s/`).
pub fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\x0B' | '\x0C' | '\r' | ' ' | '\u{00A0}' | '\u{1680}'
            | '\u{2000}'..='\u{200A}' | '\u{2028}' | '\u{2029}' | '\u{202F}' | '\u{205F}'
            | '\u{3000}' | '\u{FEFF}'
    )
}

/// JS `s.trim()`.
pub fn js_trim(s: &str) -> &str {
    s.trim_matches(is_js_space)
}

/// JS regex `\s` as a `regex`-crate character class: the set `is_js_space` tests.
pub const JS_SPACE_CLASS: &str = r"[[\s\x{FEFF}]--\x{85}]";

/// The string with every JS `\s` character removed.
pub fn strip_js_ws(s: &str) -> String {
    s.chars().filter(|c| !is_js_space(*c)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utf16_cols() {
        let src = "aé😀b";
        // 'a'=1, 'é'=1, '😀'=2 utf16 units; bytes: a=1, é=2, 😀=4
        assert_eq!(utf16_len(src), 5);
        let starts = line_starts(src);
        assert_eq!(col16(src, &starts, 0, 1), 1); // after 'a'
        assert_eq!(col16(src, &starts, 0, 3), 2); // after 'é'
        assert_eq!(col16(src, &starts, 0, 7), 4); // after '😀'
        let cols = Cols::new(src);
        for (byte, want) in [(0, 0), (1, 1), (3, 2), (7, 4), (8, 5)] {
            assert_eq!(cols.col(src, 0, byte), want, "byte {byte}");
            assert_eq!(cols.col(src, 0, byte), col16(src, &starts, 0, byte));
        }
    }

    #[test]
    fn cols_match_col16_across_lines() {
        let src = "ascii line\n  x = 1\nünïcödé π\n\tlast";
        let starts = line_starts(src);
        let cols = Cols::new(src);
        assert_eq!(cols.line_count(), 4);
        for (row, &ls) in starts.iter().enumerate() {
            let end = starts.get(row + 1).map(|n| n - 1).unwrap_or(src.len());
            for byte in ls..=end {
                if !src.is_char_boundary(byte) {
                    continue;
                }
                assert_eq!(cols.col(src, row, byte), col16(src, &starts, row, byte), "row {row} byte {byte}");
                assert_eq!(cols.position(src, byte), (row as u32 + 1, col16(src, &starts, row, byte)));
            }
        }
        // ASCII fast path agrees too.
        let a = "plain\nlines only\n";
        let ac = Cols::new(a);
        let astarts = line_starts(a);
        assert_eq!(ac.col(a, 1, 8), col16(a, &astarts, 1, 8));
        assert_eq!(ac.position(a, 8), (2, 2));
        assert_eq!(ac.position(a, a.len()), (3, 0));
    }

    #[test]
    fn init_sig_short_and_long() {
        assert_eq!(init_signature("[1, 2]"), "= [1, 2]");
        let long = "x".repeat(150);
        let sig = init_signature(&long);
        assert!(sig.starts_with("= "));
        assert!(sig.ends_with("..."));
        assert_eq!(utf16_len(&sig[2..sig.len() - 3]), 100);
    }

    #[test]
    fn init_sig_never_splits_a_pair() {
        // The hundredth unit is the first half of the pair: the cut is before it, and marked.
        assert_eq!(init_signature(&format!("{}😀 more", "x".repeat(99))), format!("= {}...", "x".repeat(99)));
        assert_eq!(init_signature(&format!("{}😀 more", "x".repeat(98))), format!("= {}😀...", "x".repeat(98)));
        assert_eq!(init_signature(&"x".repeat(99)), format!("= {}", "x".repeat(99)));
    }

    #[test]
    fn generated_patterns() {
        assert!(is_generated_file("src/api.generated.ts"));
        assert!(is_generated_file("vendor/jquery.min.js"));
        assert!(!is_generated_file("src/app.ts"));
    }
}
