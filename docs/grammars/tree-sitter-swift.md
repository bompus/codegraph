# tree-sitter-swift — provenance & the patch

The kernel's vendored C (`codegraph-kernel/grammars/swift/`) is the `src/` of
the [alex-pinkus/tree-sitter-swift](https://github.com/alex-pinkus/tree-sitter-swift)
(MIT) **0.7.4 crates.io tarball** (see
`docs/design/swift-kernel-port-checklist.md` §Grammar prep for why the
tarball and not the tag) — with the patch in `tree-sitter-swift.patch`
applied to `src/scanner.c` and to two rules of `src/grammar.json`, from which
`src/parser.c` is generated.

| file | upstream sha256 | patched sha256 |
|---|---|---|
| `src/parser.c` | `1d332e60ec28e6b398db36e06bf05414061dfbbd3e981b33ff1edfd5159e3e08` | `88317a165007d85b979fa6856ca10696872fc6a9b891b894c5adc01ac8d64f4f` |
| `src/scanner.c` | `b0abca0bb8d9e34da210ef0fac14f67c4fb40cb2625c4e51bd42ea80ac59d1b1` | `c4f30429af024fbb1f5641bf98c1dfcf1857f390a9699634e4d4baba80c222c5` |

(sha256 of the files as the tarball ships them, LF line endings.)

## Why 0.7.4

0.7.3 read the `{` that opens the body of `if try await f() {` (and
`while try await …`, `if let v = try await f(x) {`) as a trailing closure on
`f`, so the condition became an `ERROR` node (#3212): a method's range could
run past its own closing brace, the next member of its type was indexed as a
local function, and calls were recorded under names made of source text.
Upstream fixed it in commit `28fe3a8a85` ("Fix `if let x = try await f() { ...
}` parsing the block as a trailing closure"), released in 0.7.4. 0.7.4 also
writes `1ULL << FAKE_TRY_BANG` in the scanner, the fix the previous patch here
carried for MSVC (where `1UL << 32` folded to 0 and `try!` lost its `!`).

What else 0.7.4 changes that the extractor reads: `nil` is a named
`nil_literal` node (a literal receiver, as `nil` was), and Swift 6.2's strict
memory safety adds an `unsafe` expression wrapper (`unsafe_expression`, a
call wrapper like `try` and `await`). The extractor handles them.

## What the patch fixes

0.7.4's `tree_sitter_swift_external_scanner_create` reports a failed `calloc`
with `fprintf(stderr, …)` and `exit(1)`, which would end the whole process. The
patch returns `calloc`'s result, as 0.7.3 did.

It also carries upstream's commit `0c5444e4` ("Fix out-of-bounds read when a
compiler directive ends the input"), which is in no release yet. A directive
such as `#endif` followed by a NUL or the end of the file was matched on, past
the end of its string.

**A line of a multi-line string that ends in a backslash, with CRLF line
endings.** The rule for an escaped character, `_escaped_identifier`, took a
backslash and a line feed, which continues the line, but not a backslash and a
carriage return. The string broke there, and declarations around and below it
could be lost. The rule now takes the carriage return too. A file with no
carriage return right after a backslash gets the tree it got before.
`__tests__/swift-crlf-string-continuation.test.ts` covers it.

**A regex literal over several lines, with CRLF line endings.** The rule
`_multiline_regex_literal` opened with a slash and a line feed (`#/` at the end of
a line). It now takes a carriage return there too. Before, the literal broke at
its first line, and the type around it and the members below it could be lost.
`__tests__/swift-crlf-multiline-regex.test.ts` covers it.

The vendored `src/parser.c` is the file upstream CodeGraph generated from the
patched `src/grammar.json` (its commit `41fdaae16`), as below.

## Rebuild

```
curl -sL https://crates.io/api/v1/crates/tree-sitter-swift/0.7.4/download -o ts-swift-0.7.4.crate
tar xzf ts-swift-0.7.4.crate && cd tree-sitter-swift-0.7.4
git apply /path/to/codegraph/docs/grammars/tree-sitter-swift.patch
# The tarball has no tree-sitter.json: write one naming the grammar `swift`, version 0.7.4.
# Then generate src/parser.c and keep its first line:
head -1 src/parser.c > first-line
npx --package tree-sitter-cli@0.25.10 tree-sitter generate --abi 15 src/grammar.json
{ cat first-line; tail -n +2 src/parser.c; } > parser.c && mv parser.c src/parser.c
cp src/parser.c src/scanner.c /path/to/codegraph/codegraph-kernel/grammars/swift/
cp src/tree_sitter/*.h /path/to/codegraph/codegraph-kernel/grammars/swift/tree_sitter/
```

Then rebuild the kernel (`npm run build:kernel`) and run
`__tests__/kernel-golden-dumps.test.ts` and the Swift tests.
