# Fork against upstream on Node, 2026-12-25

> Superseded by [fork-vs-upstream-2026-12-26.md](fork-vs-upstream-2026-12-26.md), measured with both builds reading source files up to 4 MB. Kept with its original date and commits.

Current fork against current upstream: full index and one-file sync. It supersedes the index and sync results in [fork-vs-upstream-2026-12-22.md](fork-vs-upstream-2026-12-22.md). It was run because the fork has since merged upstream's newer commits and landed a round of speed and memory work. The MCP server was not re-run.

- Upstream: `d1dba8b8a` (`upstream/main` on 2026-12-25).
- Fork: `c5b50bc0b` (`fork/consolidated`). The timed build came from the pull request that became this commit; the two differ only in two files under `docs/grammars/`.
- Host: 24-core bare-metal Ubuntu, 122 GiB, Node.js 24.24.0 on both sides, release kernel.
- Index and sync: Hyperfine 2.0.0, whole commands. Two passes over seven corpora, each in the order upstream, fork, fork, upstream: 4 index and 8 sync runs per side. Figures are medians.
- A difference counts only when the gap between medians is larger than the noisier side's `(max − min) / median`. Otherwise the table says no clear change.
- Peak memory is the highest `memory_peak_resident` Hyperfine recorded.

The host's memory ran at 5800 MT/s, down from 6000 MT/s in the 2026-12-22 run. Compare the two builds on this page with each other, not with the seconds on that page.

**The two builds do not make the same graph.** The fork indexes Markdown, which upstream does not, and leaves out links it cannot confirm. The graph table below gives the sizes.

**The fork reads less on five of these projects.** Upstream indexes source files up to 4 MB, the fork up to 1 MB. The files in between, in languages both builds index, are `Parser/parser.c` and `Modules/unicodename_db.h` in CPython, `pdf.worker.js` in pretix, `viz-3.0.1.js` in discourse and `editor.main.js` in supabase, and data files in supabase and n8n. A trial build of the fork with a 4 MB limit (2026-12-26, `0b538b1a8` with only the limit changed, two runs beside two of the fork as it is) took:

| Corpus | 1 MB limit, first run, s ↓ | 1 MB limit, second run, s ↓ | 4 MB limit, first run, s ↓ | 4 MB limit, second run, s ↓ |
|---|---:|---:|---:|---:|
| pretix | 4.40 | 4.49 | 5.54 | 5.44 |
| CPython | 18.36 | 18.13 | 19.08 | 18.50 |
| discourse | 13.88 | 12.32 | 18.39 | 16.73 |
| supabase | 15.86 | 11.42 | 74.60 | 70.48 |

So most of the fork's lead on supabase below, and most of its lead on discourse, comes from files it does not read.

## Full index

| Corpus | Upstream | Fork | Fork / upstream | Verdict (spread upstream / fork) | Upstream memory | Fork memory |
|---|---:|---:|---:|---|---:|---:|
| gin | 0.765 s | 0.786 s | 1.03 | no clear change (2.7% / 4.7%) | 326 MiB | 673 MiB |
| Alamofire | 1.189 s | 1.170 s | 0.98 | no clear change (4.1% / 2.9%) | 442 MiB | 994 MiB |
| pretix | 7.220 s | 5.211 s | 0.72 | **28% faster** (13.4% / 10.5%) | 2,299 MiB | 3,270 MiB |
| CPython | 29.040 s | 20.509 s | 0.71 | **29% faster** (5.6% / 2.4%) | 5,154 MiB | 5,377 MiB |
| discourse | 17.877 s | 13.417 s | 0.75 | **25% faster** (21.1% / 8.3%) | 3,245 MiB | 3,195 MiB |
| supabase | 49.294 s | 12.924 s | 0.26 | **3.81× faster** (5.7% / 1.5%) | 4,512 MiB | 4,034 MiB |
| n8n | 66.349 s | 40.415 s | 0.61 | **1.64× faster** (8.6% / 1.0%) | 8,760 MiB | 5,889 MiB |

The fork is faster on five corpora and level on gin and Alamofire. On 2026-12-22 it was slower on pretix (18%) and gin (9%). Its peak memory is still about twice upstream's on gin (+106%) and Alamofire (+125%) and higher on pretix (+42%). On CPython (+4%) and discourse (−2%) the two are close, and the fork needs less on supabase (−11%) and n8n (−33%).

## One-file sync

| Corpus | Upstream | Fork | Upstream / fork | Verdict (spread upstream / fork) |
|---|---:|---:|---:|---|
| gin | 0.370 s | 0.300 s | 1.24× | **19% less time** (3.6% / 5.8%) |
| Alamofire | 0.405 s | 0.299 s | 1.35× | **26% less time** (5.2% / 3.3%) |
| pretix | 1.715 s | 0.933 s | 1.84× | no clear change (58.5% / 7.7%) |
| CPython | 5.502 s | 2.276 s | 2.42× | **59% less time** (2.9% / 1.2%) |
| discourse | 1.589 s | 1.028 s | 1.55× | **35% less time** (12.2% / 4.6%) |
| supabase | 7.246 s | 2.718 s | 2.67× | **62% less time** (1.0% / 9.4%) |
| n8n | 13.242 s | 3.498 s | 3.79× | **74% less time** (20.5% / 1.5%) |

pretix fails the rule because of one slow upstream run (2.70 s; the other seven took 1.70 to 1.96 s). Every fork run there took 0.90 to 0.97 s, so all eight were faster than every upstream run.

The timed edit appends a comment and a line of the form `name = 1` to one file. That is not valid Go at the top level of a file, so the gin figures time an edit with a syntax error, on both sides.

## Graph

Every fresh index of a build had the same node and edge counts.

| Corpus | Upstream nodes / edges | Fork nodes / edges | Fork database |
|---|---:|---:|---:|
| gin | 2,660 / 8,050 | 2,985 / 8,442 | +8% |
| Alamofire | 4,602 / 12,485 | 5,589 / 13,620 | +4% |
| pretix | 36,835 / 92,856 | 33,667 / 75,046 | +2% |
| CPython | 170,096 / 610,432 | 169,702 / 595,132 | +11% |
| discourse | 167,822 / 349,973 | 167,435 / 314,841 | −1% |
| supabase | 126,755 / 332,768 | 136,141 / 312,190 | +9% |
| n8n | 316,317 / 1,239,576 | 325,276 / 1,244,191 | +9% |

Later that day the fork changed how it stores references that found no target (schema 27) and links (schema 28): both point at their symbols by row number. Indexed again with those builds (`84ea7b55a` for "before", `acc8e1bc2` for schema 27, `38eae13bd` for schema 28), same node and edge counts, against the same upstream databases:

| Corpus | Upstream database | Fork before | Schema 27 | Schema 28 | Schema 28 against upstream |
|---|---:|---:|---:|---:|---:|
| gin | 9.0 MB | 9.7 MB | 8.1 MB | 6.0 MB | −33% |
| Alamofire | 17.0 MB | 17.7 MB | 14.0 MB | 10.5 MB | −38% |
| pretix | 131 MB | 134 MB | 103 MB | 84 MB | −36% |
| CPython | 523 MB | 582 MB | 514 MB | 372 MB | −29% |
| discourse | 428 MB | 425 MB | 353 MB | 269 MB | −37% |
| supabase | 401 MB | 437 MB | 373 MB | 278 MB | −31% |
| n8n | 1,543 MB | 1,681 MB | 1,312 MB | 893 MB | −42% |

How many of the links that only one build has are right was not graded in this run.

## Rejected runs

- **The first pass, all seven corpora.** The corpora were fresh clones, and git had not yet stored the files' timestamps in its index. Until it does, each `git status` reads every file, and both builds run `git status` in a sync. On a new clone of pretix one `git status` took 0.34 s before a refresh and less than 0.01 s after it. That added up to 1.8 s to a sync on both sides. The pass was repeated after a plain `git status` in each corpus.
- **CPython, twice in the repeated pass.** The processor slowed down from heat during those holds of the benchmark lock. Every hold used here had none.

## Reproduce

The runner is [`hyperfine-index-sync.sh`](../../scripts/benchmarks/runtime/hyperfine-index-sync.sh), run once per corpus and pass; [`hyperfine-chart.mjs`](../../scripts/benchmarks/runtime/hyperfine-chart.mjs) checks the run counts and draws the README chart. Run `git status` once in each corpus first. Combine the JSON of both passes into one directory, then:

```bash
node scripts/benchmarks/runtime/hyperfine-chart.mjs <combined-dir> --node 24.24.0 \
  --svg assets/fork-vs-upstream-performance.svg --date 2026-12-25 \
  --upstream d1dba8b8a --fork c5b50bc0b --expect-index 4 --expect-sync 8
```

The corpora, their commits and the edited files are the ones in the [2026-12-22 run](fork-vs-upstream-2026-12-22.md#reproduce).
