//! The names a JS or TS text may bind other than by an import, read without a
//! parse. The scope lookups parse a whole file to find that nothing binds
//! `expect` or `Effect` but the import, once per file and again each time the
//! tree leaves the cache; a name that is not in this set needs none of that.

use super::*;

/// What a binding's name follows: `function f`, `const x`.
const DECLARES: [&str; 11] =
    ["function", "const", "let", "var", "using", "class", "enum", "namespace", "module", "type", "interface"];

fn is_name_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'$') || b >= 0x80
}

/// Every name the grammar can read as declared or as a parameter in `text`,
/// and others it can't: the text decides by the byte after a name and the
/// word before it, in comments and strings too.
///
/// A parameter or a part of a pattern is followed by `, ) : ? = } ]` or `=>`;
/// a declared name follows its keyword, or a comma when it has no value.
pub(super) fn names_that_may_bind(text: &str) -> HashSet<Box<str>> {
    let bytes = text.as_bytes();
    // `import d, { a, b as c } from '…'`, `import * as ns from '…'`: the names
    // in the clause are imports. Any other text after `import` is read as code.
    let mut imports = re!(r#"(?m)^[ \t]*import\s+(?:type\s+)?(?:[\w$]+\s*,?\s*)?(?:\*\s*as\s+[\w$]+\s*|\{[\w$\s,]*\}\s*)?from\s*['"]"#)
        .find_iter(text)
        .map(|m| m.range())
        .collect::<Vec<_>>()
        .into_iter()
        .peekable();
    let mut names = HashSet::new();
    let (mut at, mut before) = (0, "");
    // The last byte that is no space, whether a line break follows it,
    // whether its line holds a `//`, and whether it closes a `/* */`.
    let (mut last, mut broke, mut commented, mut closed) = (0u8, false, false, false);
    while at < bytes.len() {
        let b = bytes[at];
        if !is_name_byte(b) {
            if matches!(b, b'\n' | b'\r') {
                broke = true;
            } else if !b.is_ascii_whitespace() {
                if broke { commented = false; }
                commented |= b == b'/' && last == b'/' && bytes[at - 1] == b'/';
                // The star of `function* f`, unlike `yield* f`, keeps what is before it.
                if b != b'*' {
                    closed = b == b'/' && at > 0 && bytes[at - 1] == b'*';
                    before = "";
                } else if before != "function" {
                    before = "";
                }
                (last, broke) = (b, false);
            }
            at += 1;
            continue;
        }
        let start = at;
        while at < bytes.len() && is_name_byte(bytes[at]) { at += 1; }
        let word = &text[start..at];
        while imports.next_if(|span| span.end <= start).is_some() {}
        if !imports.peek().is_some_and(|span| span.contains(&start)) {
            let gap = bytes[at..].iter().take_while(|b| b.is_ascii_whitespace()).count();
            let next = bytes.get(at + gap).copied().unwrap_or(0);
            let next_line = bytes[at..at + gap].contains(&b'\n');
            let binds = matches!(next, b',' | b')' | b':' | b'?' | b'=' | b'}' | b']')
                || (next == b'/' && matches!(bytes.get(at + gap + 1), Some(b'/' | b'*')))
                || DECLARES.contains(&before)
                || closed
                || (broke && commented)
                || (last == b',' && (next_line || !matches!(next, b'.' | b'(' | b'<' | b'[' | b'`')));
            if binds && !names.contains(word) { names.insert(word.into()); }
            // A no-break space is a space to the grammar.
            if !word.is_ascii() {
                names.extend(word.split(|c: char| !c.is_alphanumeric() && !matches!(c, '_' | '$')).filter(|w| !w.is_empty()).map(Into::into));
            }
        }
        if broke { commented = false; }
        (last, broke, before, closed) = (bytes[at - 1], false, word, false);
    }
    names
}

/// Every name in the head of a `for … of` or `for … in`, up to that word. None
/// when a head holds a string, a comment or a name the bytes don't settle.
fn loop_head_names(text: &str) -> Option<HashSet<Box<str>>> {
    let bytes = text.as_bytes();
    let space = |mut at: usize| { while bytes.get(at).is_some_and(u8::is_ascii_whitespace) { at += 1; } at };
    let mut names = HashSet::new();
    for (start, _) in text.match_indices("for") {
        let mut at = start + 3;
        // A no-break space is a space to the grammar, and no part of the word.
        if start > 0 && bytes[start - 1] >= 0x80 { return None; }
        if bytes.get(at).is_some_and(|b| b.is_ascii() && is_name_byte(*b)) || (start > 0 && is_name_byte(bytes[start - 1])) { continue; }
        at = space(at);
        if text[at..].starts_with("await") { at = space(at + 5); }
        match bytes.get(at) {
            Some(b'(') => at += 1,
            // A comment, or a space only the grammar knows.
            Some(b'/' | b'<' | 0x0b | 0x80..) => return None,
            _ => continue,
        }
        let (mut depth, mut head) = (0usize, Vec::new());
        while let Some(&b) = bytes.get(at) {
            if is_name_byte(b) {
                let from = at;
                while bytes.get(at).is_some_and(|b| is_name_byte(*b)) { at += 1; }
                let word = &text[from..at];
                if !word.is_ascii() { return None; }
                head.push(word);
                if depth == 0 && matches!(word, "of" | "in") {
                    names.extend(head.into_iter().map(Box::from));
                    break;
                }
                continue;
            }
            match b {
                b'\'' | b'"' | b'`' | b'/' => return None,
                b'(' | b'[' | b'{' => depth += 1,
                b')' | b']' | b'}' if depth > 0 => depth -= 1,
                // `for (let i = 0; …)`, or no loop at all: `cache.for(key)`.
                b')' | b']' | b'}' | b';' if depth == 0 => break,
                _ => {}
            }
            at += 1;
        }
    }
    Some(names)
}

/// Whether `name` can be a binding's: `./lib/a` and `node:fs` can't. An escape
/// (`\u0061`, `\u{61}`) is part of a name to the grammar.
fn can_be_bound(name: &str) -> bool {
    name.contains('\\') || (!name.is_empty() && name.bytes().all(is_name_byte))
}

/// Whether `text` holds `<name` or `, name` before `,`, `>`, `=` or `extends`,
/// as a list of type parameters that declares `name` does. False is certain.
pub(super) fn may_be_type_parameter(text: &str, name: &str) -> bool {
    !name.is_empty() && text.match_indices(name).any(|(at, _)| {
        text[..at].trim_end().ends_with(['<', ',']) && may_be_type_parameter_at(&text[at..], name)
    })
}

/// Every name `may_be_type_parameter` holds of `text`, of those that are one
/// run of name characters.
fn type_parameter_names(text: &str) -> HashSet<Box<str>> {
    let mut names = HashSet::new();
    let word = |c: char| c.is_alphanumeric() || matches!(c, '_' | '$');
    for (at, _) in text.match_indices(['<', ',']) {
        let rest = text[at + 1..].trim_start();
        let name = &rest[..rest.find(|c| !word(c)).unwrap_or(rest.len())];
        // (`Textends` may be `T extends`: the scan takes it so.)
        for name in [Some(name), name.strip_suffix("extends")].into_iter().flatten() {
            if !names.contains(name) && may_be_type_parameter_at(rest, name) { names.insert(name.into()); }
        }
    }
    names
}

/// Whether what follows `name` at the start of `text` may end a type parameter's name.
fn may_be_type_parameter_at(text: &str, name: &str) -> bool {
    let after = text[name.len()..].trim_start();
    !name.is_empty() && (after.starts_with([',', '>', '='])
        || after.strip_prefix("extends").is_some_and(|rest| !rest.starts_with(|c: char| c.is_alphanumeric() || c == '_')))
}

impl super::SourceFile {
    /// `may_be_type_parameter` of the whole text, read once for all names.
    pub(super) fn may_declare_type_parameter(&self, name: &str) -> bool {
        if !name.chars().all(|c| c.is_alphanumeric() || matches!(c, '_' | '$')) {
            return may_be_type_parameter(self.text(), name);
        }
        self.ts_type_parameters.get_or_init(|| type_parameter_names(self.text())).contains(name)
    }
}

impl KernelResolver {
    /// Whether a `for … of` or `for … in` of `file` may bind `name`. False is certain.
    pub(super) fn js_loop_may_bind(&mut self, file: &str, name: &str) -> bool {
        if !can_be_bound(name) { return false; }
        if !name.is_ascii() || name.contains('\\') { return true; }
        self.read_file(file).is_none_or(|source| source.js_loop_names.get_or_init(|| loop_head_names(source.text())).as_ref()
            .is_none_or(|names| names.contains(name)))
    }

    /// Whether `file` may bind `name` other than by an import. False is certain.
    pub(super) fn js_may_bind(&mut self, file: &str, name: &str) -> bool {
        if !can_be_bound(name) { return false; }
        if name.contains('\\') { return true; }
        self.read_file(file).is_none_or(|source| source.js_may_bind.get_or_init(|| names_that_may_bind(source.text())).contains(name))
    }
}

#[cfg(test)]
mod tests {
    use super::{can_be_bound, loop_head_names, may_be_type_parameter, names_that_may_bind, type_parameter_names};

    #[test]
    fn a_module_specifier_is_no_bound_name() {
        for name in ["", "./lib/a", "node:fs", "solid-js", "@scope/a", "Base<T>"] { assert!(!can_be_bound(name), "{name}"); }
        for name in ["x", "$", "_a1", "é", r"\u0061b", r"\u{61}b"] { assert!(can_be_bound(name), "{name}"); }
    }

    #[test]
    fn a_declared_type_parameter_is_found_in_its_list() {
        for text in ["<X>", "< X >", "<A, X>", "<A,\n  X\n>", "<X, A>", "<X = 1>", "<X extends A>", "<X\n  extends A>", "f(a, X, b)"] {
            assert!(may_be_type_parameter(text, "X"), "{text}");
            assert!(type_parameter_names(text).contains("X"), "{text}");
        }
        for text in ["", "X", "class A extends X {}", "<A extends X>", "<A = X>", "<XY>", "<YX>", "<X extendsA>", "new X<A>()", "<A>X"] {
            assert!(!may_be_type_parameter(text, "X"), "{text}");
            assert!(!type_parameter_names(text).contains("X"), "{text}");
        }
    }

    #[test]
    fn a_name_bound_in_any_way_is_in_the_set() {
        for text in [
            "function x() {}", "function* x() {}", "function *x() {}", "function /* c */ *x() {}", "function /* c */ x() {}", "function // c\nx() {}", "class // c\rx {}", "async function x<T>() {}", "f(function x() {})",
            "const x = 1", "let x;", "let x\nfoo()", "var a, x\nfoo()", "let a, x\n(b)", "let x!: T", "using x = y", "const /* c */ x = 1",
            "const // c\n  x\n  = 1", "let a = 1, x", "const { x } = y", "const { x, a } = y", "const { a: x } = y", "const { x = 1 } = y",
            "const { a, ...x } = y", "const [x] = y", "const [a, x] = y", "const [, x] = y", "const { a: { x } } = y",
            "for (const x of y) {}", "for (var x in y) {}", "for await (const x of y) {}", "for (const { x } of y) {}", "for (const\n  x\n  of y) {}",
            "function f(x) {}", "function f(x, a) {}", "function f(a, x) {}", "function f(x: T) {}", "function f(x?: T) {}", "function f(x = 1) {}",
            "function f(...x) {}", "function f({ x }) {}", "function f({ x }: P) {}", "function f(x /* c */) {}", "function f(x // c\n) {}",
            "function f(\n  // c\n  x\n) {}", "x => 1", "x\u{a0}=> 1", "async x => 1", "(x) => 1", "try {} catch (x) {}", "class A { constructor(private x: T) {} }", "class A { m(x) {} }",
            "type T = (x: A) => B", "import a from 'a'; function f(x) {}", "import { x } from 'a';\nfunction f({ x }) {}", "class x {}", "enum x {}",
            "const o = {\n  import: true\n}\nlet x!: Pick<T, 'a'>\nx()", "const env =\n  import.meta.env\nlet x: 'a' | 'b';\nx()", "/*\n  import note\n*/\nlet x: 'a' | 'b';\nx()",
        ] {
            assert!(names_that_may_bind(text).contains("x"), "{text}");
        }
    }

    #[test]
    fn an_imported_name_that_is_only_used_is_not() {
        let text = "import x from 'a';\nimport { x } from 'a';\nimport {\n  a,\n  x,\n} from \"a\";\nimport type { x } from 'a'\nimport d, { a as b, x } from 'a'\nimport * as x from 'a'\n\
            x();\nx.y(1, x.z, x(2));\nconst b = x`t` + x[0];\nyield* x.gen(function* () {});\nnew x();\nconst c: x.T<x.U> = x<V>();\n";
        assert!(!names_that_may_bind(text).contains("x"));
    }

    #[test]
    fn a_loop_variable_is_in_the_head_names() {
        for text in [
            "for (const x of y) {}", "for(let x of y);", "for (x of y);", "for (var x in y) {}", "for await (const x of y) {}", "for await(const x of y) {}",
            "for (const { x } of y) {}", "for (const { a: x, b } of y) {}", "for (const { a = b in c, x } of y) {}", "for (const [a, [x]] of y) {}",
            "for (const { a = f(1), x } of y) {}", "for (const\n  x\n  of y) {}", "for (var x = 1 in y) {}", "for (const a of b) for (const x of a) {}",
            "for (let i = 0; i < 9; i++) { for (const x of y) {} }", "for (const a of (() => { for (const x of y) {} })()) {}", "a.for(b); for (const x of y) {}",
        ] {
            assert!(loop_head_names(text).is_some_and(|names| names.contains("x")), "{text}");
        }
        assert!(loop_head_names("for (const of of y) {}").is_some_and(|names| names.contains("of")));
    }

    #[test]
    fn a_loop_head_the_bytes_do_not_settle_says_nothing() {
        for text in [
            "for (const { a = ')', x } of y) {}", "for (/* ) */ const x of y) {}", "for // c\n(const x of y) {}", "for /* c */ (const x of y) {}",
            "for (const { a = `)`, x } of y) {}", "for\u{a0}(const x of y) {}", "for (const\u{a0}x of y) {}",
            "for \u{a0}(const x of y) {}", "for await\u{a0}(const x of y) {}", "for \u{a0}await (const x of y) {}", "for\x0b(const x of y) {}", "for await \x0b(const x of y) {}",
        ] {
            assert!(loop_head_names(text).is_none(), "{text}");
        }
    }

    #[test]
    fn a_name_in_no_loop_head_is_not() {
        let text = "for (const a of x) { x(); }\nfor (let x = 0; x < 9; x++) {}\nfunction f(x) {}\nconst before = x, format = x;\ncache.for(x);\n";
        assert!(!loop_head_names(text).unwrap().contains("x"));
    }
}
