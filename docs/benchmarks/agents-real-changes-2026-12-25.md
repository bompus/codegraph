# CodeGraph for agents on real code changes, 2026-12-25

Does an agent finish real work faster or better with CodeGraph? On 28 real changes it read about 10% less text, and finished about as fast and about as often as without it.

## Setup

- **Tasks:** 28 past commits from two private TypeScript repositories. The agent gets the commit's message at the parent commit, and in 9 tasks also the names of the hidden tests and the strings they expect.
- **Grading:** the commit's own tests, which the agent never sees, together with every test that passed before. Before any agent ran, the real change had to pass and the untouched parent had to fail.
- **Agents:** Claude Opus 5.6 (medium effort) in Claude Code and GPT-6.3 Astra (high effort) in Codex, one run per task, model and setup: 112 runs.
- **With CodeGraph:** the `codegraph` shell command, an index of the parent commit and one paragraph about it at the top of the agent's instructions. **Without:** the same instructions without that paragraph and no command. No MCP server in either.
- Each run had its own sandbox. The two setups of a task ran one after the other, eight runs at a time.

## Results

| 56 runs per setup | Without | With | Chance alone (p) |
|---|---:|---:|---:|
| Passed every test | 44 | 41 | 0.38 |
| Claude Opus 5.6, of 28 | 21 | 21 | |
| GPT-6.3 Astra, of 28 | 23 | 20 | |
| Runs that broke a test that passed before | 7 | 7 | |
| Time per task | 100% | 96.5% | 0.11 |
| Tokens read per task, all requests | 100% | 90.0% | 0.01 |
| New (uncached) tokens read per task | 100% | 93.0% | 0.006 |
| Tool calls per task | 100% | 97.9% | 0.39 |

Percentages are geometric means of the per-task ratios. The p-values come from 20,000 random sign changes of the paired log ratios; the one for passed tasks is an exact sign test on the five pairs that differ (four passed only without CodeGraph, one only with it).

Agents with CodeGraph used it in 50 of 56 runs, typically once.

## Limits

One run per setup, two repositories, single changes that stand on their own. Long sessions, questions about unfamiliar code and very large repositories were not tested here.
