# AGENTS.md (docs/)

Nested Codex guidance under `docs/`. Loaded with the repo-root `AGENTS.md` when cwd is under `docs/` (Codex walks root to cwd; shared `project_doc_max_bytes` budget).

Root `AGENTS.md` already carries the non-negotiable retrieval principles (adapt-the-tool, explore budgets, end-to-end synthesis). This file holds the longer validation methodology and Excalidraw worked example that were moved out of root to fit the budget.

### Validation methodology (REQUIRED for every new language/framework)

For each **language × framework**, validate on **small, medium, and large** real repos with **≥3 different flow prompts** each:

1. **Pick the canonical flow** for the framework ("how does X reach Y": state→render, request→handler→view, query→SQL, action→reducer→store…).
2. **Deterministic probes** (`scripts/agent-eval/probe-{node,explore}.mjs` against the built `dist/`): `codegraph_explore` with the flow's symbol names connects from→to end-to-end with no break (its Flow section shows the path); **no node explosion** (`select count(*) from nodes` stable before/after re-index); synthesized-edge **precision** spot-check (`select … where provenance='heuristic'`).
3. **Agent A/B** (`scripts/agent-eval/run-all.sh <repo> "<Q>"`), for a new language or framework and once per release batch (a change to existing retrieval uses the query replay below instead): with vs without codegraph, **≥2 runs/arm** (run-to-run variance is large — never conclude from n=1). Record **duration, total tool calls, Read, Grep**. Optional forced-Read-0 sufficiency proof via the block-read hook (`scripts/agent-eval/hook-settings.json`); export `CODEGRAPH_REPO_ROOT` as this checkout's absolute path before launching Claude.
   - **Every run also reports three feedback metrics** — residual context occupancy, explore sufficiency (what the agent did NEXT after each explore), and allocation efficiency (share of returned bytes the answer cited) — under each run, plus a side-by-side arm table (`compare-arms.mjs`). Entry point: `docs/benchmarks/agent-eval-feedback-metrics.md`. Reading them: `Read a file we returned` is an allocation miss, `Read a file we did NOT return`/`Grep` is recall; allocation efficiency is **relative** (attribution is by citation) so it is only valid between builds on the same question; occupancy *shares* are Claude Code / 200k and don't transfer to another host — the arm ratio does.
   - **The `codegraph` CLI is blocked in every arm** (`no-cli-shim.sh`: sanitized PATH + a PreToolUse hook, shared by both harnesses). Without it 14 of 15 without-arm runs in one 7-repo pass reached codegraph through Bash. Check the contamination row before believing any number: `CLI calls that RETURNED output` > 0 invalidates the run (in a new-vs-baseline A/B it silently drops calls from all three metrics, since a CLI explore is not a tool call).
   - **Model selection and availability.** The Claude harness defaults to `--model sonnet --effort high` for floor-model validation. If that model is unavailable through quota, an outage or an unsupported route, use the next available eligible model and effort from the operator's current benchmark-backed bug-finding order. Primary, secondary and tertiary choices change with benchmark results; read the current selection rather than fixing fallback names here. Record the selected model, effort, ranking source and fallback reason.
   - **Keep comparison arms matched.** Both arms use the same model, effort and provider-compatible harness. If the model becomes unavailable partway through, archive the original output or use a fresh `AGENT_EVAL_OUT` before restarting both arms with the fallback; do not pool different models. Preserve the CLI contamination guard and source/correctness checks. Report unsupported host-specific metrics rather than applying Claude's context-window assumptions to another host.
   - **State the coverage.** Sonnet remains the default deliberate floor model; a stronger fallback does not demonstrate weaker-model sufficiency. A focused correctness-only regression check can use one candidate run and report that case without a speed claim. New language/framework validation and performance claims still need the comparisons and controls required above.
   - **MCP attach is a startup-latency issue, not a hard block.** On a multi-step task the agent dives into Read/grep before codegraph finishes its ~2-3s startup (worse when the eval is itself run nested inside a Claude session, under CPU contention), so it runs with no codegraph. Fix: **pre-warm a persistent daemon** for the target (`CODEGRAPH_DAEMON_IDLE_TIMEOUT_MS` high; spawn `serve --mcp --path <target> </dev/null &`; wait for `.codegraph/daemon.sock`) so claude connects before the agent's first turn. Don't trust claude's `init` snapshot — it can read `status:"pending"` / 0 tools even when it then connects; judge by actual codegraph usage in `parse-run.mjs`'s `by type`. To isolate a change — **new-build vs baseline-build, both codegraph-on** (vs run-all.sh's with-vs-without) — use `scripts/agent-eval/ab-new-vs-baseline.sh <indexed-repo> "<task>" [baseline-ref]` (it bakes in the pre-warm).
4. **Pass bar:** a normal flow question reaches **~0 Read/Grep within the repo's explore-call budget**, runs **faster** than without-codegraph, and shows **no regression on a control repo**. Record the numbers in `docs/design/dynamic-dispatch-coverage-playbook.md` (the coverage matrix).

Full playbook + per-mechanism design: `docs/design/dynamic-dispatch-coverage-playbook.md` and `docs/design/callback-edge-synthesis.md`.

### Query replay (gate for changes to existing retrieval)

A change to explore ranking, budgets, rendering or search replays real agent queries against the base and candidate builds instead of running an agent A/B. The past change-gating A/Bs mostly agreed with the deterministic probes; the defects only agents caught came from query shapes the probes lacked, and replaying those agents' queries reproduced each one. The corpus keeps those shapes.

1. Check out the corpus repository at the corpus's `commit` and index it with either build (`codegraph init -y`). The replay refuses a checkout at another commit. If the repository does not ignore `.codegraph/`, add it to the checkout's `.git/info/exclude`: an untracked index directory otherwise shows up in answers that report uncommitted changes.
2. `node scripts/agent-eval/replay-queries.mjs <checkout> --tasks scripts/agent-eval/replay/<corpus>.json --base <base build> --cand <candidate build> --out <dir>` (each build is a checkout with `dist/` built). It prints a table of answers whose text differs, the total characters, and how many of the definitions the queries name are placed (name and line together). It exits 1 when an answer lost its source section, a file the base rendered (marked when the query names the file), a `mustMatch` pattern or a named definition. Run it again with `--mode map`, the answer an agent gets by default; there only a file the query names counts as lost. Answers are saved under `<dir>/base` and `<dir>/cand`.
3. Read every changed and regressed answer. A lost file can be a fix (a peripheral file swapped for a better one); say so per query in the PR. Same-build replay is identical, so any change comes from the candidate.
4. Once per release batch, before a build is promoted or released, run one agent A/B (`ab-new-vs-baseline.sh`) on a flow question the corpus covers least, then harvest its queries: `node scripts/agent-eval/harvest-queries.mjs --public <owner/repo> <transcript dir>...`. It keeps queries only on repositories named with `--public` and writes no paths; still read every prompt before committing, since a public query can quote a private name. `__tests__/query-replay.test.ts` fails a committed corpus that contains a local path.

Corpora: `replay/codegraph.json` (this repository) and `replay/t3code.json` (21 queries on `bompus/t3code` at `1451e7cb`, about 28,000 files; same build 21 of 21 identical in 27 s; one query about a UI panel named "Changes" currently gets an empty uncommitted-changes answer, kept as a known weak shape).

The ten `own-*` queries of `replay/codegraph.json` were written by hand: one symbol, or two or three. On its 56 queries today's map places 102 of 118 named definitions in 233,598 characters, `source` mode 107 in 1,339,876.

Measured on `replay/codegraph.json` before those ten (46 queries, this repository at `2a4af7c3`; 29 replay the agent's own `maxFiles`): same build 46 of 46 identical in 9 s; a build whose default limit is two files flagged 16 of the 17 queries that use the default, 4 of them for a file the query named; the root `__tests__/` test-path fix (#500) changed 6 answers and flagged none, one of them with the same length and different text.

### Worked example — Excalidraw (TS/React, medium, 643 files)

This table records the historical trace-era evaluation; current validation uses
`codegraph_explore` and its Flow section as described above.

The template to replicate per language/framework. Question: *"how does updating an element re-render the canvas on screen?"* (the full flow crosses three React boundaries: observer callback, `setState`→`render`, and JSX child).

| Stage | duration | Read | Grep | codegraph |
|---|---|---|---|---|
| Without codegraph | 115–139s | 9–10 | 10–11 | 0 |
| Broken (explore-budget regression) | 131–139s | 5–10 | 3–5 | 6–14 |
| Fixed (budget + msgs + synthesis) | 64–112s | 0–2 | 2–4 | 3–**10** |

n=4 unhooked runs/stage, same prompt. Run-to-run variance is real; report the range, never a single run. **Residual reads/greps are all the nonce data-flow** (`canvasNonce` — a local prop with no graph edges); that's the def-use/data-flow frontier, left deliberately uncovered (tracking every local would explode the graph). The same six-hop flow is now validated through `codegraph_explore`: `mutateElement → triggerUpdate → [callback] triggerRender → [react-render] render → [jsx] StaticCanvas → renderStaticScene`; node count stable at 9,289; 1 callback + 46 react-render + 280 jsx-render synthesized edges (no explosion, precision-checked).


Also see: `docs/design/dynamic-dispatch-coverage-playbook.md`, `docs/design/callback-edge-synthesis.md`, `docs/benchmarks/call-sequence-analysis.md`, `docs/benchmarks/agent-eval-feedback-metrics.md`.
