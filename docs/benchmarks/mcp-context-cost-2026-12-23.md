# What CodeGraph costs an agent's context, 2026-12-23

Question: does CodeGraph save an agent anything once its own text is counted, and does it have to be an MCP server? An October run on Claude models had found fewer tool calls but 34–61% more tokens.

**Result.** The bloat is gone, and what is left is a small saving, not a large one. As an MCP server CodeGraph now reads as many tokens as the built-in tools do, with a small saving in final context and cost that these runs do not prove. Called from the shell, it left 13% less in the context window. No setup changed how many answers were right.

## Setup

- Model: Claude Opus 5.6, medium effort, `claude -p` 2.1.357, one question per session, no user or project settings. Tools: Bash, Read, Grep, Glob, ToolSearch.
- Repository: one private TypeScript project, 645 indexed files, at a fixed commit. 13 read-only questions with pattern-checked answers: 3 blast-radius, 3 concept, 3 walkthrough, 2 long traces, 2 lookups.
- Setups ran interleaved, 10 to 16 sessions at a time. Every repetition ran beside its own built-in-tools session.
- Tests: exact sign-flip permutation test over the 13 per-question means. About 30 contrasts, no correction, so treat p near 0.05 as weak.

## Fixed cost per request

| Setup | Added tokens |
|---|---:|
| MCP, before (compact map default) | 4,726 |
| MCP, after | 890 |
| Shell command, one paragraph in the system prompt | 124 |

## Per question, against built-in tools in the same runs

| Setup | Sessions | Tokens read, all requests | Final context | List cost | Tool calls | Time |
|---|---:|---:|---:|---:|---:|---:|
| MCP, before | 78 | +11% (p=0.015) | +6% (p=0.23) | −6% (p=0.21) | −9% (p=0.19) | −10% (p=0.015) |
| MCP, after | 195 | 0% (p=0.95) | −6% (p=0.12) | −7% (p=0.080) | +4% (p=0.53) | 0% (p=0.97) |
| Shell command | 260 | −9% (p=0.17) | **−13% (p=0.021)** | −13% (p=0.046) | −6% (p=0.38) | −3% (p=0.45) |

All but one of the sessions in the table answered correctly, built-in tools included, so these questions cannot show a quality difference.

The shell command's saving is uneven. It read 23–36% fewer tokens on three multi-file questions and between 16% fewer and 17% more on the rest; on the lookups it cost more.

## Why the old default did not save anything

The compact map is 4,000 characters against 23,000–26,000 for `mode: "source"`. The instructions and schema described both, and the agent asked for `source` in most of its explore calls, which undid the map. With the mode unmentioned it did not ask for it.

## Not shown

- One model, one mid-size repository, short sessions. Long sessions and other vendors' models were not run with this build. On this repository (2,170 indexed files) 8 short questions, 32 sessions per setup, showed the shell command reading 15% fewer tokens, not clearly (p=0.11).
- A first run of 78 sessions per setup showed −13% tokens for a prototype of the trimmed text; a later 78 showed none. The table pools every valid run of the shipped text and of the shell command.
- Runs in which the MCP server failed to connect are excluded: with `CODEGRAPH_NO_DAEMON=1`, parallel sessions on one project lock each other out. Check the `mcp_servers` status in the `init` event before believing an arm.
