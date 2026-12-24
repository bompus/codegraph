# Kotlin grammar provenance and rebuild

The kernel compiles `codegraph-kernel/grammars/kotlin/`: the checked-in `src/`
of [fwcd/tree-sitter-kotlin](https://github.com/fwcd/tree-sitter-kotlin), MIT,
main commit `d6af96d2e23ef0a8ff5ab512864378cf08fba311` (2026-10-31), byte for
byte and unpatched. It is untagged; the newest tag and crate, 0.3.8, is from 2024.

| File | SHA-256 |
|---|---|
| `src/parser.c` | `d489e0ee02b320ffc1a67c55245b0e150317dfd80321678370c2a2145a0111f3` |
| `src/scanner.c` | `a3c22a33953365af2b6a9408fd7c3828d4c1e83fb95a4ce29a854410ee16e99b` |
| `src/tree_sitter/parser.h` | `a1f6ef161fbaf48a0e10fca90ef5290a062462b307b3898aa562993853b9f80a` |
| `src/tree_sitter/alloc.h` | `b29c1c9fb7cc82f58c84b376df1297d6e2737a1d655fd356db0859e3c29c2fea` |
| `src/tree_sitter/array.h` | `5bdf6ed1a78e3409fd443e085ca967a64c188a5d082aaf7f819bccd53a471c94` |

## Why this commit

0.3.8 read a modifier keyword as a modifier wherever a declaration could start,
so a call named after one, such as Gradle's `allOpen { … }` or a class's own
`open()`, was a parse error (#3410). CodeGraph upstream measured 8,945 Kotlin
files: 540 had a parse error on 0.3.8 and 2 on this commit, none of them new.

## What the extractors read

- An extension's receiver is a `receiver_type` node around the type.
- An explicit backing field (`field = MutableStateFlow(S())`) is a
  `backing_field` node under its property, walked as the property's code.
- Known limit: an object expression with two or more supertypes passed straight
  to a call, `f(object : A(), B { … })`, ends after its first supertype.

## Rebuild

1. Check the commit out in a disk-backed scratch directory, verify the hashes
   above and copy `src/` into `codegraph-kernel/grammars/kotlin/`.
2. From the CodeGraph checkout, rebuild with the supported runtime and Rust
   toolchain as described in the `codegraph-build-validation` skill.
3. Run the `kotlin-*.test.ts` files and the kernel golden dumps. Re-baseline
   and inspect dump changes, then run the Kotlin precision corpus and the full
   suite.
