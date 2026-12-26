# Fork against upstream on Node, 2026-12-26

This page compares the current fork with current upstream: full index, one-file sync, the MCP server and command startup. It replaces the results in [fork-vs-upstream-2026-12-25.md](fork-vs-upstream-2026-12-25.md), which were taken while the fork skipped source files over 1 MB and upstream read them up to 4 MB. Both now read files up to 4 MB.

- Upstream: `84310cbba` (`upstream/main` on 2026-12-26).
- Fork: `5c9582cb1` (`fork/consolidated`). The timed build came from the pull request that became this commit; the files are the same.
- Host: 24-core bare-metal Ubuntu, 122 GiB, memory at 5800 MT/s, Node.js 24.24.0 on both sides, release kernels.
- Index and sync: Hyperfine 2.0.0, whole commands. Three passes over seven corpora, each in the order upstream, fork, fork, upstream: 6 index and 12 sync runs per side. Times are medians; memory is the highest `memory_peak_resident` of any run.
- "Times as fast" is upstream's time divided by the fork's. It is bold where the gap between the medians is larger than the noisier side's `(max − min) / median`. The others show no clear change.

The two builds do not make the same graph. The fork indexes Markdown, which upstream does not, and leaves out links it cannot confirm. [Graph](#graph) gives the sizes.

## Full index

`codegraph init` on a project without an index.

| Corpus | Upstream, s ↓ | Fork, s ↓ | Times as fast ↑ | Upstream, MiB ↓ | Fork, MiB ↓ |
|---|---:|---:|---:|---:|---:|
| gin | 0.76 | 0.72 | 1.05 | 336 | 619 |
| Alamofire | 1.19 | 1.02 | **1.17** | 444 | 918 |
| pretix | 7.14 | 5.20 | **1.37** | 2,348 | 3,904 |
| CPython | 28.59 | 17.79 | **1.61** | 5,164 | 5,400 |
| discourse | 17.75 | 14.73 | **1.20** | 3,400 | 3,783 |
| supabase | 50.68 | 16.71 | **3.03** | 4,662 | 4,688 |
| n8n | 64.86 | 33.85 | **1.92** | 9,087 | 5,865 |

The fork is faster on six corpora and level on gin. Its peak memory is about twice upstream's on Alamofire (+107%), and higher on gin (+84%), pretix (+66%) and discourse (+11%). It is close on CPython (+5%) and supabase (+1%), and lower on n8n (−35%).

The fastest and slowest run of each side:

| Corpus | Upstream fastest, s | Upstream slowest, s | Fork fastest, s | Fork slowest, s |
|---|---:|---:|---:|---:|
| gin | 0.73 | 0.82 | 0.70 | 0.78 |
| Alamofire | 1.18 | 1.21 | 1.00 | 1.03 |
| pretix | 7.11 | 7.20 | 5.16 | 5.27 |
| CPython | 28.26 | 28.74 | 17.64 | 18.04 |
| discourse | 17.65 | 17.86 | 14.64 | 14.78 |
| supabase | 48.16 | 51.36 | 16.53 | 16.80 |
| n8n | 63.93 | 65.47 | 33.56 | 34.07 |

## One-file sync

`codegraph sync` after an edit to one file.

| Corpus | Upstream, s ↓ | Fork, s ↓ | Times as fast ↑ | Upstream, MiB ↓ | Fork, MiB ↓ |
|---|---:|---:|---:|---:|---:|
| gin | 0.369 | 0.285 | **1.29** | 181 | 213 |
| Alamofire | 0.403 | 0.284 | **1.42** | 205 | 214 |
| pretix | 1.705 | 0.958 | **1.78** | 407 | 436 |
| CPython | 5.472 | 2.133 | **2.57** | 752 | 931 |
| discourse | 1.570 | 1.014 | **1.55** | 525 | 505 |
| supabase | 7.236 | 2.728 | **2.65** | 1,006 | 1,101 |
| n8n | 12.826 | 2.802 | **4.58** | 1,139 | 1,221 |

On every corpus the slowest fork run was faster than the fastest upstream run:

| Corpus | Upstream fastest, s | Upstream slowest, s | Fork fastest, s | Fork slowest, s |
|---|---:|---:|---:|---:|
| gin | 0.360 | 0.378 | 0.281 | 0.293 |
| Alamofire | 0.392 | 0.414 | 0.282 | 0.295 |
| pretix | 1.688 | 1.715 | 0.948 | 0.969 |
| CPython | 5.441 | 5.509 | 2.114 | 2.146 |
| discourse | 1.555 | 1.603 | 1.005 | 1.026 |
| supabase | 7.187 | 7.275 | 2.712 | 2.765 |
| n8n | 12.779 | 12.874 | 2.770 | 2.852 |

The timed edit appends a comment and a line of the form `name = 1`. That is not valid Go at the top level of a file, so the gin figures time an edit with a syntax error, on both sides.

## MCP server

`codegraph serve --mcp` on n8n, two runs per side in the order upstream, fork, fork, upstream. Each figure is the mean of the two runs. Memory and CPU are summed over the server and the background daemon; the idle sample is taken 70 seconds after the last question.

| Measurement | Upstream | Fork |
|---|---:|---:|
| `initialize` answered, ms ↓ | 90 | 59 |
| Start to first explore answer, ms ↓ | 2,551 | 1,970 |
| Explore, warm median, ms ↓ | 210 | 123 |
| Explore, warm p90, ms ↓ | 256 | 156 |
| 8 explores at once, ms ↓ | 1,833 | 838 |
| Text in 12 answers, characters ↓ | 289,382 | 42,216 |
| Edited file re-indexed by the watcher, ms ↓ | 718 | 666 |
| Memory while busy, GiB ↓ | 4.19 | 2.52 |
| Memory at idle, GiB ↓ | 3.54 | 1.30 |
| CPU at idle, % of one core ↓ | 0.03 | 0.03 |

The two servers do not give the same answer. By default the fork's `codegraph_explore` returns a map of the matching symbols without their source, and upstream's returns the source. An agent that needs a body from the fork asks for it with `codegraph_node`, which is not timed here. So the explore rows compare what an agent gets by default, not equal work.

With two runs per side, the gap in the watcher row (7%) is too small to call.

These figures come from [`mcp-bench.mjs`](../../scripts/benchmarks/runtime/mcp-bench.mjs), not Hyperfine, which cannot time single questions inside a running server.

## Command startup

Whole commands on gin, mean of 20 Hyperfine runs. The last column runs the same fork build on Bun 1.5.0.

| Command | Upstream, Node, ms ↓ | Fork, Node, ms ↓ | Fork, Bun, ms ↓ |
|---|---:|---:|---:|
| `codegraph --version` | 68 | 37 | 20 |
| `codegraph status` | 154 | 119 | 71 |
| `codegraph explore "<query>"` | 182 | 119 | 70 |

## Graph

Every fresh index of a build had the same node and edge counts.

| Corpus | Upstream nodes | Fork nodes | Upstream edges | Fork edges |
|---|---:|---:|---:|---:|
| gin | 2,660 | 2,985 | 8,050 | 8,442 |
| Alamofire | 4,602 | 5,589 | 12,485 | 13,620 |
| pretix | 36,835 | 36,849 | 92,856 | 82,796 |
| CPython | 170,096 | 170,178 | 610,432 | 599,849 |
| discourse | 167,822 | 171,276 | 349,973 | 348,076 |
| supabase | 126,755 | 147,973 | 332,768 | 338,472 |
| n8n | 316,317 | 326,245 | 1,239,576 | 1,245,171 |

Size of the index database:

| Corpus | Upstream, MB ↓ | Fork, MB ↓ | Change ↓ |
|---|---:|---:|---:|
| gin | 9.0 | 6.0 | −33% |
| Alamofire | 17.0 | 10.5 | −38% |
| pretix | 131.1 | 91.6 | −30% |
| CPython | 523.4 | 374.8 | −28% |
| discourse | 427.6 | 278.5 | −35% |
| supabase | 401.1 | 298.8 | −26% |
| n8n | 1,542.5 | 894.4 | −42% |

How many of the links that only one build has are right was not graded in this run.

## Repeated runs

supabase in the second pass was repeated once, because the processor slowed down from heat during that hold of the benchmark lock. No result from the slowed hold is in the tables, and no other hold was repeated.

## Reproduce

The runner is [`hyperfine-index-sync.sh`](../../scripts/benchmarks/runtime/hyperfine-index-sync.sh), run once per corpus and pass. Run `git status` once in each corpus first: in a fresh clone it reads every file until git has stored their timestamps, and both builds run it in a sync. Combine the JSON of the three passes into one directory. [`hyperfine-chart.mjs`](../../scripts/benchmarks/runtime/hyperfine-chart.mjs) then checks the run counts and draws the README chart:

```bash
bun scripts/benchmarks/runtime/hyperfine-chart.mjs <combined-dir> --node 24.24.0 \
  --svg assets/fork-vs-upstream-performance.svg --date 2026-12-26 \
  --upstream 84310cbba --fork 5c9582cb1 --expect-index 6 --expect-sync 12
```

The corpora, their commits and the edited files are the ones in the [2026-12-22 run](fork-vs-upstream-2026-12-22.md#reproduce).
