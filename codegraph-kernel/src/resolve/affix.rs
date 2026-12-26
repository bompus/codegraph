//! Name-in-pattern matching without a regex per name: `Affix` finds the name as a literal and runs only the fixed head and tail, compiled once.

use super::*;

/// TYPE_ARGS (name-matcher.ts) for Swift: a constructor's optional type
/// arguments (two levels of nesting) and array brackets.
const SWIFT_TYPE_ARGS: &str = r"(?:<[^;=(){}<>]*(?:<[^;=(){}<>]*>[^;=(){}<>]*)*>)?\s*(?:\[[\s,]*\]\s*)*";

/// SWIFT_UNCHAINED_CALL's closed arm (name-matcher.ts): an argument list that
/// closes on the line, two levels of nested parentheses deep.
pub(super) fn swift_closed_call_re() -> Rc<Regex> {
    re!(r"^\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)")
}
/// A member taken of a call's result: `.write`, `?.write`.
pub(super) fn swift_member_tail_re() -> Rc<Regex> {
    re!(r"^\s*\??\.")
}

/// buildLocalReceiverTypePatterns for the migrated set (name-matcher.ts).
/// Each entry is (pattern, guard): guard 1 reproduces the TS annotation
/// pattern's `(?![\w.$]|\s*(?:<[^>]*>)?\s*[\[|&])` lookahead in
/// infer_match_line, guard 2 the lua annotation pattern's
/// `(?![\w.]|\s*[({"'\[])`, guard 3 the objc declarator's `(?!\s*\()`, guard 5 the TS inject/createInstance `(?![^;]*\)\s*(?:\?\.|\.|\[))`, guard 6 SWIFT_UNCHAINED_CALL (a Swift constructor call no member follows);
/// the go param-type lookahead `(?=\s*[,)]|\s*$)` is folded into its
/// pattern as a consuming suffix (equivalent — the capture cannot absorb
/// `[,)]`/EOL, and shrinking it can never satisfy the suffix either). Languages outside the switch (cpp, pascal, cfml — the latter two
/// unrouted) get no patterns, same as the TS `default: return []`.
/// JS `\w` / the crate's `(?-u:\b)` word class.
pub(super) fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

/// Whether `(?-u:\b)` holds at byte offset `at` of `hay` (a non-ASCII byte
/// is non-word, as in the ASCII boundary).
pub(super) fn word_boundary_at(hay: &str, at: usize) -> bool {
    let bytes = hay.as_bytes();
    let before = at > 0 && is_word_byte(bytes[at - 1]);
    let after = at < bytes.len() && is_word_byte(bytes[at]);
    before != after
}

/// Every byte offset of `needle` in `hay` at or after `from`, overlapping
/// occurrences included (a regex examines every start position too). A
/// whole file gets memchr's SIMD substring search (`str::find` is the
/// two-way algorithm, several times slower there); a line keeps `str::find`,
/// since building the searcher costs more than scanning 80 bytes and the
/// receiver scans call this once per line.
pub(super) fn occurrences<'a>(hay: &'a str, needle: &'a str, from: usize) -> impl Iterator<Item = usize> + 'a {
    let step = needle.chars().next().map_or(1, char::len_utf8);
    let finder = (hay.len() >= 512).then(|| memchr::memmem::Finder::new(needle));
    let mut pos = from;
    std::iter::from_fn(move || {
        if needle.is_empty() || pos > hay.len() {
            return None;
        }
        let rel = match &finder {
            Some(f) => f.find(&hay.as_bytes()[pos..])?,
            None => hay[pos..].find(needle)?,
        };
        let at = pos + rel;
        pos = at + step;
        Some(at)
    })
}

/// Whether `\w` takes `c`.
pub(super) fn is_word(c: char) -> bool {
    if c.is_ascii() { c.is_ascii_alphanumeric() || c == '_' } else { re!(r"\w").is_match(c.encode_utf8(&mut [0; 4])) }
}

/// Where `(?:^|[^\w…])(name)\s*(?:open|…)` finds `name` in `line`, `…` being
/// `not_after`: a name written before one of `opens`, without a pattern
/// compiled for each name. A match goes on from where the one before it ended.
pub(super) fn opened_names<'a>(line: &'a str, name: &'a str, not_after: &'static str, opens: &'static [&'static str]) -> impl Iterator<Item = usize> + 'a {
    let mut from = 0;
    std::iter::from_fn(move || {
        for at in occurrences(line, name, from) {
            let clear = match line[from..at].chars().next_back() {
                Some(c) => !is_word(c) && !not_after.contains(c),
                None => at == 0,
            };
            if !clear {
                continue;
            }
            let rest = line[at + name.len()..].trim_start();
            if let Some(open) = opens.iter().find(|open| rest.starts_with(**open)) {
                from = line.len() - rest.len() + open.len();
                return Some(at);
            }
        }
        from = line.len();
        None
    })
}

/// `(?-u:\b)word(?-u:\b)` anywhere in `hay`.
pub(super) fn has_word(hay: &str, word: &str) -> bool {
    occurrences(hay, word, 0)
        .any(|at| word_boundary_at(hay, at) && word_boundary_at(hay, at + word.len()))
}

/// A pattern of the form `HEAD word TAIL`, kept apart so the word is found
/// as a literal and only the fixed parts are regexes, compiled once for the
/// process. The resolver used to format the word into the pattern and
/// compile the result per reference — tens of thousands of regexes per pool
/// worker on a large corpus, about 2 GB, plus the compile time.
///
/// With a `head`, the search runs on the head — its literal (`const`,
/// `type`, `$this->`) is what the regex engine prefilters on, where a short
/// receiver like `e` occurs in every line — and the word must start where
/// the head match ends; `tail` is anchored at its start (`^…`) and matched
/// against the text after the word. Without a head the word is found as a
/// literal. A `(?-u:\b)` that sat directly against the word is
/// `bound_before` / `bound_after`, checked on the whole line (an anchor at a
/// slice edge would see the wrong neighbour). Matches are taken in order and
/// never overlap, the sequence `captures_iter` produces for these shapes:
/// every head ends in whitespace, a literal, or an identifier the word's own
/// boundary keeps apart, so a head's leftmost match is the one the whole
/// pattern would use.
pub(super) struct Affix {
    pub(super) head: Option<Regex>,
    pub(super) tail: Option<Regex>,
    pub(super) bound_before: bool,
    pub(super) bound_after: bool,
    /// Capture group 1 lives in `head` (else in `tail`).
    pub(super) group_in_head: bool,
    /// The bytes the tail can start with after optional whitespace, when
    /// known — a lookahead cheaper than the regex for a headless pattern
    /// whose word is common (`e` in minified code occurs a thousand times a
    /// line; `e.target` fails on `.` without a regex call).
    pub(super) tail_lead: Option<&'static [u8]>,
    pub(super) field_start: bool,
}

/// One match: where it ends in the line, and group 1's span when any.
pub(super) struct AffixMatch {
    pub(super) end: usize,
    pub(super) group: Option<(usize, usize)>,
}

impl Affix {
    pub(super) fn new(head: &str, tail: &str, bound_before: bool, bound_after: bool, group_in_head: bool) -> Affix {
        let compile = |p: String| Regex::new(&p).unwrap_or_else(|e| panic!("affix pattern {p:?}: {e}"));
        Affix {
            head: (!head.is_empty()).then(|| compile(head.to_string())),
            tail: (!tail.is_empty()).then(|| compile(format!("^{tail}"))),
            bound_before,
            bound_after,
            group_in_head,
            tail_lead: None,
            field_start: false,
        }
    }

    /// Bound the word like a TS class field name (see `finish_at`).
    pub(super) fn field_start(mut self) -> Affix {
        self.field_start = true;
        self
    }

    /// The tail's possible first bytes after optional whitespace (see
    /// `tail_lead`); the equivalence tests keep a hint honest.
    pub(super) fn lead(mut self, bytes: &'static [u8]) -> Affix {
        self.tail_lead = Some(bytes);
        self
    }

    /// This thread's clones of the head and tail, fetched once per line set.
    pub(super) fn local(&'static self) -> (Option<Rc<Regex>>, Option<Rc<Regex>>) {
        (self.head.as_ref().map(thread_regex), self.tail.as_ref().map(thread_regex))
    }

    /// The first match at or after `from`.
    pub(super) fn find_from(&'static self, line: &str, word: &str, from: usize) -> Option<AffixMatch> {
        let (head, tail) = self.local();
        self.find_with(line, word, from, head.as_deref(), tail.as_deref())
    }

    pub(super) fn find_with(&self, line: &str, word: &str, from: usize, head: Option<&Regex>, tail: Option<&Regex>) -> Option<AffixMatch> {
        match head {
            Some(head) => {
                // A miss on the whole line is the common case and the plain
                // search answers it from the prefilter alone.
                if from == 0 && !head.is_match(line) {
                    return None;
                }
                let mut pos = from;
                while pos <= line.len() {
                    let caps = head.captures_at(line, pos)?;
                    let m0 = caps.get(0)?;
                    let at = m0.end();
                    if line[at..].starts_with(word) {
                        let group = self.group_in_head.then(|| caps.get(1).map(|g| (g.start(), g.end()))).flatten();
                        if let Some(m) = self.finish_at(line, word, at, group, tail) {
                            return Some(m);
                        }
                    }
                    pos = m0.end().max(m0.start() + 1);
                }
                None
            }
            None => occurrences(line, word, from).find_map(|at| self.finish_at(line, word, at, None, tail)),
        }
    }

    /// The match for a word at `at`, once the head (if any) has matched up
    /// to it: the word's boundaries, then the tail.
    pub(super) fn finish_at(
        &self,
        line: &str,
        word: &str,
        at: usize,
        group: Option<(usize, usize)>,
        tail: Option<&Regex>,
    ) -> Option<AffixMatch> {
        let word_end = at + word.len();
        // TS field names: no word, `$` or `#` byte may precede, so a public
        // `items` never matches `#items` and a private name needs no `\b` (#1987).
        let bounded_before = if self.field_start {
            at == 0 || !matches!(line.as_bytes()[at - 1], b'$' | b'#') && !is_word_byte(line.as_bytes()[at - 1])
        } else {
            word_boundary_at(line, at)
        };
        if (self.bound_before && !bounded_before)
            || (self.bound_after && !word_boundary_at(line, word_end))
        {
            return None;
        }
        if let Some(lead) = self.tail_lead {
            let next = line[word_end..].trim_start().bytes().next();
            if !next.is_some_and(|b| lead.contains(&b)) {
                return None;
            }
        }
        let mut group = group;
        let mut end = word_end;
        if let Some(tail) = tail {
            let caps = tail.captures(&line[word_end..])?;
            end = word_end + caps.get(0).map_or(0, |m| m.end());
            if !self.group_in_head {
                group = caps.get(1).map(|g| (word_end + g.start(), word_end + g.end()));
            }
        }
        Some(AffixMatch { end, group })
    }

    pub(super) fn is_match(&'static self, line: &str, word: &str) -> bool {
        self.find_from(line, word, 0).is_some()
    }

    /// Group 1 of the first match.
    pub(super) fn capture<'l>(&'static self, line: &'l str, word: &str) -> Option<&'l str> {
        self.find_from(line, word, 0)?.group.map(|(s, e)| &line[s..e])
    }
}

/// A receiver-type pattern (name-matcher.ts buildLocalReceiverTypePatterns)
/// with its guard (see infer_match_line).
pub(super) struct ReceiverPattern {
    pub(super) affix: Affix,
    pub(super) guard: u8,
}

pub(super) fn rp(head: &str, tail: &str, bound_before: bool, bound_after: bool, group_in_head: bool, guard: u8) -> ReceiverPattern {
    ReceiverPattern { affix: Affix::new(head, tail, bound_before, bound_after, group_in_head), guard }
}

/// buildLocalReceiverTypePatterns, split around the receiver (`R` in the
/// TypeScript source): the receiver's own `\b`s become the bound flags and
/// every other anchor stays in the head or tail.
pub(super) static RECEIVER_TYPE_PATTERNS: LazyLock<HashMap<&'static str, Vec<ReceiverPattern>>> = LazyLock::new(|| {
    // `\bR\b TAIL` — the common shape; `lead` is the tail's first byte set.
    let both = |tail: &str, lead: &'static [u8], guard: u8| {
        ReceiverPattern { affix: Affix::new("", tail, true, true, false).lead(lead), guard }
    };
    let mut m: HashMap<&'static str, Vec<ReceiverPattern>> = HashMap::new();
    for lang in ["typescript", "javascript", "tsx", "jsx", "arkts", "vue", "svelte", "astro"] {
        m.insert(
            lang,
            vec![
                // `= new T(…)`, or wrapped in a Svelte rune
                // (`$state(new T())`, `$state.raw(…)`, `$derived(…)`).
                both(r"\s*=\s*(?:\$(?:state|derived)(?:\.raw)?\s*\(\s*)?new\s+([A-Za-z_$][A-Za-z0-9_.$]*)", b"=", 0),
                // `= inject(T)` / `= this.instantiationService.createInstance(T, …)`:
                // a dependency-injection call that hands back an instance of
                // the class it is given — unless a member of it is taken
                // (guard 5). A type argument is the type returned:
                // `inject<Params>(DIALOG_DATA)`.
                both(r"\s*=\s*(?:inject|(?:this\.)?(?:[A-Za-z0-9_$#]+\.)*createInstance)\s*<\s*([A-Z][A-Za-z0-9_.$]*)[^;=(){}]*>\s*\(", b"=", 5),
                both(r"\s*=\s*(?:inject|(?:this\.)?(?:[A-Za-z0-9_$#]+\.)*createInstance)\s*\(\s*([A-Z][A-Za-z0-9_.$]*)", b"=", 5),
                // `g: T` or an optional `g?: T`.
                // A type followed by brackets is captured whole, so an array of
                // it (`items: Item[]`, `items: Item<K>[]`), whose own methods
                // aren't an element's, is told from one of its properties
                // (`groupIds: Element["groupIds"]`).
                both(r"\s*\??\s*:\s*([A-Z][A-Za-z0-9_.$]*(?:(?:\s*<[^;=(){}<>]*(?:<[^;=(){}<>]*>[^;=(){}<>]*)*>)?\s*\[[^\]]*\])?)", b"?:", 1),
            ],
        );
    }
    m.insert(
        "python",
        vec![
            rp(r"(?m)(?:^|;)\s*", r"\s*=\s*([A-Z]\w*)\.objects\.(?:create|get|first|last|latest|earliest|get_by_natural_key)\s*\(", false, true, false, 4),
            // A class named through its module (`pkg.Blueprint(`, `c.Blueprint(`)
            // types the local like a class imported by name; the type is
            // resolved against the file's imports, so a call on another local
            // object (`factory.Blueprint(`) names no project class.
            rp(r"(?m)(?:^|;)\s*", r"\s*=\s*((?:[A-Za-z_][A-Za-z0-9_]*\.)*_*[A-Z][A-Za-z0-9_.]*)\s*\(", false, true, false, 4),
            both(r#"\s*:\s*["']([A-Z][A-Za-z0-9_.]*)["']"#, b":", 0),
            both(r"\s*:\s*([A-Z][A-Za-z0-9_.]*)", b":", 0),
        ],
    );
    m.insert(
        "java",
        vec![
            both(r"\s*=\s*new\s+([A-Za-z_][A-Za-z0-9_.]*)", b"=", 0),
            // A package written before the type is kept (`org.app.Message message`):
            // it, not a same-named import, says which type the local is.
            rp(r"(?-u:\b)((?:[a-z_$][A-Za-z0-9_$]*\.)*[A-Z][A-Za-z0-9_.]*)(?:\s*<[^;=(){}<>]*(?:<[^;=(){}<>]*>[^;=(){}<>]*)*>)?(?:\s*\[[\s,]*\])*\s+", r"\s*[=;,:)]", false, true, true, 0),
        ],
    );
    m.insert(
        "kotlin",
        vec![
            both(r"\s*=\s*(_*[A-Z][A-Za-z0-9_.]*)\s*\(", b"=", 0),
            both(r"\s*:\s*([A-Z][A-Za-z0-9_.]*)", b":", 0),
        ],
    );
    m.insert(
        "rust",
        vec![
            // let r [mut] [: T] = [&][mut] Type::new()/Type{}/Type — a `let`
            // binding with an optional annotation; the capture is the
            // initializer's type, not the annotation's.
            rp(
                r"(?-u:\b)let\s+(?:mut\s+)?",
                r"(?:\s*:[^=]+)?\s*=\s*&?(?:mut\s+)?([A-Z][A-Za-z0-9_]*)",
                false,
                true,
                false,
                0,
            ),
            // r : [&][mut] Type — a `let r: T` binding OR a typed parameter
            // (`fn f(r: &T)`, closure `|r: T|`) — the same shape (#1125).
            ReceiverPattern { affix: Affix::new("", r"\s*:\s*&?(?:mut\s+)?([A-Z][A-Za-z0-9_]*)", true, false, false).lead(b":"), guard: 0 },
        ],
    );
    m.insert(
        "go",
        vec![
            rp("", r"\s+\*?([a-z_][A-Za-z0-9_]*\.[A-Z][A-Za-z0-9_]*)(?:\s*[,)]|\s*$)", true, false, false, 0),
            both(r"\s*:=\s*&?([A-Za-z_][A-Za-z0-9_.]*)\s*\{", b":", 0),
            rp(r"(?-u:\b)var\s+", r"\s+\*?([A-Za-z_][A-Za-z0-9_.]*)", false, false, false, 0),
            rp(r"(?:^|[(,])\s*", r"\s+\*?([a-z_][A-Za-z0-9_]*)\s*(?:\[[^\]]*\])?\s*(?:[,)]|$)", false, false, false, 0),
            rp("", r"\s+\*?([A-Z][A-Za-z0-9_.]*)", true, false, false, 0),
        ],
    );
    m.insert(
        "php",
        vec![
            // `\$?R\b …` — the optional `$` never decides whether a line matches.
            rp("", r"\s*=\s*new\s+([A-Za-z_\\][A-Za-z0-9_\\]*)", false, true, false, 0),
            rp(r"(?-u:\b)([A-Za-z_\\][A-Za-z0-9_\\]*)\s+&?\$", "", false, true, true, 0),
        ],
    );
    // `struct ops *o` / `ops_t *o` / `ops o` — a declared parameter or
    // local carrying an aggregate or typedef'd type; mirrors the cfnptr
    // receiver-decl scan (`recv_decl_types`). Single `*` only — a
    // pointer-to-pointer receiver can't be called through. The captured
    // word is validated by the member lookup, so a loose hit is a miss,
    // never a wrong edge.
    m.insert(
        "c",
        vec![rp(
            r"(?-u:\b)(?:(?:struct|union)\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\*?\s*",
            r"\s*(?:[,)=;]|\[)",
            true,
            true,
            true,
            0,
        )],
    );
    m.insert(
        "csharp",
        vec![
            both(r"\s*=\s*new\s+([A-Za-z_][A-Za-z0-9_.]*)", b"=", 0),
            rp(r"(?-u:\b)([A-Z][A-Za-z0-9_.]*)(?:\s*<[^;=(){}<>]*(?:<[^;=(){}<>]*>[^;=(){}<>]*)*>)?(?:\s*\[[\s,]*\])*\??\s+", r"\s*(?:[=;,)]|in\b)", false, true, true, 0),
            // `int year = 0`, `foreach (string name in …)`: a keyword type
            // names no project class.
            rp(r"(?-u:\b)((?:bool|byte|sbyte|char|decimal|double|float|int|uint|long|ulong|short|ushort|string))\??\s+", r"\s*(?:[=;,)]|in\b)", false, true, true, 0),
        ],
    );
    m.insert(
        "swift",
        vec![
            // `let lg = Logger(…)`, also with type arguments: `let p = Pool<String>(…)`.
            both(&format!(r"\s*=\s*(_*[A-Z][A-Za-z0-9_.]*)\s*{SWIFT_TYPE_ARGS}\("), b"=", 0),
            // ...and through `try` / `try!` / `try?` / `await` when it declares
            // the local: `let storage = try! DiskStorage.Backend<String>(…)`. Not
            // in a bare assignment — `channel = try ServerBootstrap(…)` goes on
            // into `.bind(…).wait()` on the lines below, a value of another type,
            // and must not hide what `var channel: Channel?` declared — nor when
            // a member follows the call (guard 6): `try! Realm().write { … }` is
            // a value of what `write` returns.
            rp(
                r"(?-u:\b)(?:let|var)\s+",
                &format!(r"\s*=\s*(?:try[!?]\s*|(?:try|await)\s+)+([A-Z][A-Za-z0-9_.]*)\s*{SWIFT_TYPE_ARGS}"),
                false,
                true,
                false,
                6,
            ),
            both(r"\s*:\s*([A-Z][A-Za-z0-9_.]*)", b":", 0),
        ],
    );
    m.insert("ruby", vec![both(r"\s*=\s*([A-Z][A-Za-z0-9_:]*)\.new(?-u:\b)", b"=", 0)]);
    m.insert(
        "objc",
        vec![
            // `FMResultSet *rs = …` / `NSString * _Nullable name;` / a block's
            // `^(FMResultSet *rs)`; guard 3 rejects a function pointer's `(`.
            rp(
                r"(?-u:\b)([A-Z][A-Za-z0-9_]*)\s*(?:<[^<>;]*>\s*|[A-Z][A-Z0-9_]*\s*\([^;{}]*?\)\s*)?\*\s*(?:(?:_Nullable|_Nonnull|__strong|__weak|__unsafe_unretained|const)\s+)*",
                "",
                false,
                true,
                true,
                3,
            ),
            // A method parameter: `- (void)read:(nullable FMResultSet *)rs`.
            rp(
                r"\(\s*(?:(?:nullable|nonnull|__kindof)\s+)*([A-Z][A-Za-z0-9_]*)\s*(?:<[^<>)]*>\s*|[A-Z][A-Z0-9_]*\s*\([^;{}]*?\)\s*)?\*[^)]*\)\s*",
                "",
                false,
                true,
                true,
                0,
            ),
            // The same two in the Objective-C part of a `.mm` file, with a C++
            // type: `- (void)run:(const app::Tracker &)tracker`, `app::Tracker t;`.
            // A `::` is written nowhere else. The qualifiers are namespaces, in lower
            // case: `Node::ConcreteState::Shared _state` is an alias a class holds.
            rp(
                r"\(\s*(?:const\s+)?(?:[a-z_]\w*::)+([A-Z][A-Za-z0-9_]*)\s*(?:<[^<>)]*>\s*)?[*&][^)]*\)\s*",
                "",
                false,
                true,
                true,
                0,
            ),
            rp(
                r"(?-u:\b)(?:[a-z_]\w*::)+([A-Z][A-Za-z0-9_]*)(?:\s*<[^<>;]*>)?(?:\s*&\s*|\s+)",
                "",
                false,
                true,
                true,
                0,
            ),
        ],
    );
    m.insert(
        "scala",
        vec![
            both(r"\s*=\s*(?:new\s+)?([A-Z][A-Za-z0-9_.]*)", b"=", 0),
            both(r"\s*:\s*([A-Z][A-Za-z0-9_.]*)", b":", 0),
        ],
    );
    m.insert(
        "dart",
        vec![
            both(r"\s*=\s*(_*[A-Z][A-Za-z0-9_.]*)\s*\(", b"=", 0),
            rp(r"(?-u:\b)([A-Z][A-Za-z0-9_.]*)\s+", r"\s*[=;,)]", false, true, true, 0),
        ],
    );
    // The annotation arm's lookahead rejects Lua's `receiver:Name(` /
    // `"s"` / `{t}` call forms (#1124) — guard 2 in infer_match_line.
    for lang in ["lua", "luau"] {
        m.insert(
            lang,
            vec![
                both(r"\s*=\s*([A-Z][A-Za-z0-9_]*)\.new(?-u:\b)", b"=", 0),
                both(r"\s*=\s*([A-Z][A-Za-z0-9_]*)\s*\(", b"=", 0),
                both(r"\s*:\s*([A-Z][A-Za-z0-9_.]*)", b":", 2),
            ],
        );
    }
    m.insert("r", vec![both(r"\s*(?:<-|<<-|=)\s*([A-Z][A-Za-z0-9_.]*)\$new(?-u:\b)", b"<=", 0)]);
    // `var lg: TLogger` / a `lg: TLogger` parameter, then `lg := TLogger.Create`.
    m.insert(
        "pascal",
        vec![
            both(r"\s*:\s*([A-Z][A-Za-z0-9_]*)", b":", 0),
            both(r"\s*:=\s*([A-Z][A-Za-z0-9_.]*)\.Create(?-u:\b)", b":", 0),
        ],
    );
    m
});

pub(super) fn local_receiver_type_patterns(language: &str) -> &'static [ReceiverPattern] {
    RECEIVER_TYPE_PATTERNS.get(language).map_or(&[], Vec::as_slice)
}

/// buildPhpPropertyTypePatterns — only property-shaped declarations qualify
/// for `$this->prop` receivers (typed/promoted property, `new` assignment).
pub(super) static PHP_PROPERTY_TYPE_PATTERNS: LazyLock<Vec<ReceiverPattern>> = LazyLock::new(|| {
    vec![
        rp(
            r"(?-u:\b)(?:(?:private|protected|public|readonly|static|final)(?:\(set\))?\s+)+\??([A-Za-z_\\][A-Za-z0-9_\\]*)\s+&?\$",
            "",
            false,
            true,
            true,
            0,
        ),
        rp(r"\$this->", r"\s*=\s*new\s+([A-Za-z_\\][A-Za-z0-9_\\]*)", false, true, false, 0),
    ]
});

/// Guard 5's lookahead `(?![^;]*\)\s*(?:\?\.|\.|\[))`: a member or index is taken
/// of the call's result.
pub(super) fn guard5_tail_re() -> Rc<Regex> {
    re!(r"^[^;]*\)\s*(?:\?\.|\.|\[)")
}
/// The lookahead tails of infer_match_line's guards 1 and 2.
pub(super) fn guard1_tail_re() -> Rc<Regex> {
    re!(r"^\s*(?:<[^>]*>)?\s*[\[|&]")
}
/// `T | undefined` / `T | null` (any number of them, nothing else) still
/// types the receiver as `T`: the call site dereferences it.
pub(super) fn nullable_union_tail_re() -> Rc<Regex> {
    re!(r"^\s*(?:<[^>]*>)?(?:\s*\|\s*(?:undefined|null)(?-u:\b))+\s*(?:$|[^\s\[|&])")
}
pub(super) fn guard2_tail_re() -> Rc<Regex> {
    re!(r#"^\s*[({"'\[]"#)
}
/// `^NAME\s*[(<]` / `(^|[^A-Za-z0-9_])NAME\s*\(` after the literal name.
pub(super) fn bare_call_opener_re() -> Rc<Regex> {
    re!(r"^\s*(?:\?\.\s*)?[(<]")
}
pub(super) fn cpp_call_opener_re() -> Rc<Regex> {
    re!(r"^\s*\(")
}

/// The TypeScript class-field type shapes matchTsFieldCall reads off an
/// owner's body — `field?: Type`, `field: typeof Ns` (the bool: a value
/// type), `field = new Type` — around the literal field name.
pub(super) static TS_FIELD_TYPE_PATTERNS: LazyLock<[(Affix, bool); 3]> = LazyLock::new(|| {
    [
        (
            Affix::new("", r"\s*[?!]?\s*:\s*(?:readonly\s+)?typeof\s+([A-Za-z_$][A-Za-z0-9_.$]*)", true, true, false).lead(b"?!:").field_start(),
            true,
        ),
        (
            Affix::new("", r"\s*[?!]?\s*:\s*(?:readonly\s+)?([A-Za-z_$][A-Za-z0-9_.$]*)", true, true, false).lead(b"?!:").field_start(),
            false,
        ),
        (Affix::new("", r"\s*=\s*new\s+([A-Za-z_$][A-Za-z0-9_.$]*)", true, true, false).lead(b"=").field_start(), false),
    ]
});

/// matchSelectedStoreCall's selector names: every `NAME` in
/// `const NAME = f((s) =>` / `const NAME = f(s =>` over the raw source, with
/// TS's ASCII `\w`.
pub(super) fn js_selector_names(text: &str) -> HashSet<String> {
    static SELECTOR: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(
            r"(?-u:\b)const\s+([0-9A-Za-z_$]+)\s*=\s*[0-9A-Za-z_$]+\s*\(\s*(?:\(\s*[0-9A-Za-z_$]+\s*\)|[0-9A-Za-z_$]+)\s*=>",
        )
        .expect("selector regex")
    });
    SELECTOR.captures_iter(text).map(|c| c[1].to_string()).collect()
}
