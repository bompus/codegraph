# Fork against upstream on Node, 2026-12-22

> Superseded by [fork-vs-upstream-2026-12-25.md](fork-vs-upstream-2026-12-25.md). Kept with its original date and commits.

Current fork against current upstream: full index and one-file sync. It supersedes the index and sync results in [fork-vs-upstream-2026-11-01.md](fork-vs-upstream-2026-11-01.md); that page's MCP server results were not re-run. It was run because one-file sync on discourse had become about 1.5 times as slow as upstream in later fork builds; [#625](https://github.com/bompus/codegraph/pull/625) fixed the cause, and this run includes it.

- Upstream: `6b9839fe` (`upstream/main` on 2026-12-22).
- Fork: `83b03569` (`fork/consolidated` with #625).
- Host: 24-core bare-metal Ubuntu, 122 GiB, Node.js 24.24.0 on both sides, release kernel.
- Index and sync: Hyperfine 2.0.0, whole commands. Two passes over seven corpora, each in the order upstream, fork, fork, upstream: 4 index and 8 sync runs per side. Figures are medians.
- A difference counts only when the gap between medians is larger than the noisier side's `(max − min) / median`. Otherwise the table says no clear change.
- Peak memory is the highest `memory_peak_resident` Hyperfine recorded.

**The two builds do not make the same graph.** The fork was last reconciled with upstream at `f72c9d2e`; the 306 upstream commits after it are not merged. On pretix, discourse and supabase, upstream now records JavaScript symbols and links the fork does not, so the fork does less JavaScript work there. The fork in turn records Markdown files and headings, which upstream does not. The graph table below gives the sizes.

## Full index

| Corpus | Upstream | Fork | Fork / upstream | Verdict (spread upstream / fork) | Upstream memory | Fork memory |
|---|---:|---:|---:|---|---:|---:|
| gin | 0.770 s | 0.836 s | 1.09 | **9% slower** (3.8% / 6.2%) | 314 MiB | 679 MiB |
| Alamofire | 1.198 s | 1.167 s | 0.97 | no clear change (3.2% / 1.6%) | 417 MiB | 1,051 MiB |
| pretix | 7.284 s | 8.565 s | 1.18 | **18% slower** (5.1% / 10.4%) | 2,343 MiB | 4,042 MiB |
| CPython | 28.839 s | 26.259 s | 0.91 | **9% faster** (0.8% / 2.8%) | 5,055 MiB | 5,507 MiB |
| discourse | 18.017 s | 13.797 s | 0.77 | **23% faster** (3.1% / 1.1%) | 3,426 MiB | 3,330 MiB |
| supabase | 51.897 s | 15.702 s | 0.30 | **3.31× faster** (9.9% / 7.4%) | 4,351 MiB | 4,573 MiB |
| n8n | 64.857 s | 49.116 s | 0.76 | **1.32× faster** (11.8% / 0.7%) | 8,735 MiB | 8,119 MiB |

The fork is faster on four corpora, slower on gin and pretix, and level on Alamofire. Its peak memory is more than twice upstream's on gin (+116%) and Alamofire (+152%), 73% higher on pretix, 9% higher on CPython and 5% higher on supabase, and slightly lower on discourse (−3%) and n8n (−7%).

Most of the change since 2026-11-01 is upstream's:

- Upstream's CPython index fell from 46.4 s to 28.8 s, so the fork's lead there went from 1.79× to 1.10×. On pretix, upstream went from 9.2 s to 7.3 s and is now ahead. The fork's own times moved by 7% or less on every corpus.
- Upstream's supabase index rose from 15.7 s to 51.9 s. A separate untimed run confirmed it: 47 s of it was reference resolution, and the busiest function was the filter upstream puts over name lookups to hide JavaScript class expressions. That filter was already there at `cd04b21a`, so it is where the time goes, not necessarily what changed; which commit made it slow was not traced.

## One-file sync

| Corpus | Upstream | Fork | Upstream / fork | Verdict (spread upstream / fork) |
|---|---:|---:|---:|---|
| gin | 0.381 s | 0.308 s | 1.24× | **19% less time** (3.6% / 5.6%) |
| Alamofire | 0.409 s | 0.290 s | 1.41× | **29% less time** (3.7% / 7.2%) |
| pretix | 1.738 s | 0.865 s | 2.01× | **50% less time** (5.2% / 5.4%) |
| CPython | 5.495 s | 2.526 s | 2.18× | **54% less time** (1.1% / 2.4%) |
| discourse | 1.598 s | 1.059 s | 1.51× | **34% less time** (2.4% / 4.2%) |
| supabase | 7.263 s | 3.440 s | 2.11× | **53% less time** (1.4% / 2.3%) |
| n8n | 12.890 s | 4.503 s | 2.86× | **65% less time** (1.2% / 1.8%) |

The fork syncs faster on all seven. The timed edit appends a comment and a line of the form `name = 1` to one file. That is not valid Go at the top level of a file, so the gin figures time an edit with a syntax error, on both sides.

**Discourse.** Both builds run a pass that types Ruby method parameters from their call sites; the fork ported it from upstream ([colbymchenry/codegraph#3195](https://github.com/colbymchenry/codegraph/pull/3195)). It read the whole project again whenever an edit added, renamed or removed a top-level variable, as this benchmark's edit does. That took the fork's sync from 1.10 s at `8313e9a0` to 1.59 s at `671171d4`. #625 leaves local variables out of that check. Upstream still has the full re-read; its own time rose from 1.07 s at `cd04b21a`, which predates the pass, to 1.60 s.

## Graph

Every fresh index of a build had the same node and edge counts.

| Corpus | Upstream nodes / edges | Fork nodes / edges | Fork database |
|---|---:|---:|---:|
| gin | 2,660 / 8,050 | 2,985 / 8,442 | +17% |
| Alamofire | 4,602 / 12,485 | 5,587 / 13,655 | +13% |
| pretix | 36,835 / 92,856 | 32,795 / 73,939 | +11% |
| CPython | 170,096 / 610,432 | 169,698 / 609,563 | +17% |
| discourse | 167,822 / 349,973 | 166,865 / 314,026 | +6% |
| supabase | 126,755 / 332,768 | 135,658 / 311,823 | +15% |
| n8n | 316,317 / 1,239,576 | 324,381 / 1,232,307 | +16% |

On pretix, upstream has 2,922 more JavaScript methods and 557 more JavaScript classes, with the calls that reach them. On discourse it has 4,125 more JavaScript functions and about 36,000 more edges, mostly calls matched by name and function references. How many of those extra links are right was not graded. On supabase it has 11,886 more JavaScript nodes, which the fork's 21,158 Markdown nodes hide in the total. The fork's extra nodes on gin, Alamofire and n8n are Markdown.

## MCP server: not re-run

This campaign also planned nine MCP server runs and eight watcher runs on n8n. None was completed: they waited behind other benchmarks on the shared host until the campaign's time limit. Two attempts at the first run were rejected for disk stalls while the server read its index, and their results are not used. The latest MCP and watcher comparison with upstream is therefore still the one in [fork-vs-upstream-2026-11-01.md](fork-vs-upstream-2026-11-01.md), for fork `8313e9a0` and upstream `cd04b21a`. The [2026-11-02 run](fork-vs-upstream-node-bun-2026-11-02.md) has later figures for the fork alone, at `671171d4`. They do not describe the two builds on this page: since then the fork's `codegraph_explore` has changed to answer with a compact map by default ([#615](https://github.com/bompus/codegraph/pull/615)).

## Reproduce

The runner is [`hyperfine-index-sync.sh`](../../scripts/benchmarks/runtime/hyperfine-index-sync.sh), run once per corpus and pass; [`hyperfine-chart.mjs`](../../scripts/benchmarks/runtime/hyperfine-chart.mjs) checks the run counts and draws the README chart. Combine the JSON of both passes into one directory, then:

```bash
node scripts/benchmarks/runtime/hyperfine-chart.mjs <combined-dir> --node 24.24.0 \
  --svg assets/fork-vs-upstream-performance.svg --date 2026-12-22 \
  --upstream 6b9839fe --fork 83b03569 --expect-index 4 --expect-sync 8
```

| Corpus | Commit | Edited file |
|---|---|---|
| gin | `1bd0ecf` | `auth.go` |
| Alamofire | `bda9ed5` | `Source/Alamofire.swift` |
| pretix | `aa14505` | `src/pretix/base/addressvalidation.py` |
| CPython | `1e8ff18a` | `Lib/__future__.py` |
| discourse | `ae5ba2c4` | `config/boot.rb` |
| supabase | `36371de1` | `apps/studio/lib/base64url.ts` |
| n8n | `7cc0450a` | `packages/cli/src/abstract-server.ts` |

Every corpus and pass was one hold of the host's benchmark lock, with a 10-second check before it (at most 4 busy cores on average, 8 GiB free, limits on memory and I/O stalls) and a monitor for the whole unit. Two of the 14 index and sync units were rejected and repeated: CPython in pass 1, because other work averaged 5.08 busy cores, and supabase in pass 2, for a disk stall on the host. Two more were refused by the check before they started and ran later. No rejected result is in the tables.
