# Provenance of vendored grammar sources

Each directory holds the generated `parser.c` (+ `scanner.c`, headers) the
kernel compiles in `build.rs`. Sources are the same revisions the vendored
wasm grammars in `src/extraction/wasm/` were built from, so native and wasm
parse identically; where they are not, the kernel-only-extraction-plan.md
Phase 4 notes record the kind-table drift.

| dir | source | revision | notes |
|---|---|---|---|
| kotlin | fwcd/tree-sitter-kotlin | 0.3.8 tag + docs/grammars/tree-sitter-kotlin.patch | same-line infix scanner fix; hashes and rebuild in docs/grammars/tree-sitter-kotlin.md |
| lua | tree-sitter-grammars/tree-sitter-lua | v0.4.1 | see lua-luau checklist |
| scala | tree-sitter/tree-sitter-scala | v0.26.2 | #1823; sha256 in build.rs |
| dart | UserNobody14/tree-sitter-dart | 0038280 | Dart 3.13 primary constructors; hashes in docs/grammars/tree-sitter-dart.md |
| ruby | tree-sitter/tree-sitter-ruby | v0.23.1 (71bd32fb), `scanner.c` at ad907a69 | that commit is in no release; the difference is docs/grammars/tree-sitter-ruby.patch; ABI 14 |
| arkts, arkts-common | npm tree-sitter-arkts 0.2.0 (harmony-contrib) | package `src/` + `common/` (the shared typescript-style scanner header; include path rewritten to `../arkts-common/`) | the vendored wasm is byte-identical to the package's artifact (sha db0812971109457d…) |
| terraform | npm @tree-sitter-grammars/tree-sitter-hcl 1.2.0 | package `src/` | ABI 15 |
| vbnet | govindbanura/tree-sitter-vbnet | 538b7087 + docs/grammars/tree-sitter-vbnet.patch | regenerated with tree-sitter-cli 0.25.10 (ABI 14); see docs/grammars/tree-sitter-vbnet.md |
| cobol | yutaro-sakamoto/tree-sitter-cobol | e99dbdc3 + docs/grammars/tree-sitter-cobol.patch | regenerated with tree-sitter-cli 0.25.10 (ABI 14); see docs/grammars/tree-sitter-cobol.md. `scanner.c` additionally carries a two-line portability patch (fixed-size arrays instead of C99 VLAs in `start_with_word`), because MSVC rejects VLAs; the wasm build used clang, which accepts them |
| objc | npm tree-sitter-objc 2.1.0 (the revision tree-sitter-wasms 0.1.13 built; wasm sha 7c1b5bfdca7e64b6…) | package `src/` | ABI 14; replaces the crates.io 3.0.2 pin (35 kinds differed) |
| solidity | JoranHonig/tree-sitter-solidity | b239a95f (the revision tree-sitter-wasms 0.1.13 pinned) | ABI 14; replaces the crates.io 1.2.13 pin (39 kinds differed) |
| cfml, cfscript, cfquery, cfml-common | cfmleditor/tree-sitter-cfml | a224ff10 (2026-06-30, the last commit before the 2026-07-02 vendoring) | three grammars sharing `common/scanner.h` + `tag.h` (include paths rewritten to `../cfml-common/`); ABI 15; the cfscript and cfquery scanners carry docs/grammars/tree-sitter-cfml.patch |

The COBOL scanner also supports the `CGWIDE` sequence-area sentinel for
preprocessed free-format source. Its sequence-area loop stops at EOF and
CR/LF boundaries, so a short final line cannot spin at EOF or consume the
next line. A boundary with no consumed sequence-area text returns no token.
