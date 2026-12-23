/**
 * Server-level instructions emitted in the MCP `initialize` response.
 *
 * MCP clients (Claude Code, Cursor, opencode, LangChain, OpenAI Agent
 * SDK, …) surface this text in the agent's system prompt automatically,
 * giving the agent a high-level playbook for the codegraph toolset
 * before it sees individual tool descriptions.
 *
 * Goals when editing this:
 *   - Lead the agent to codegraph_explore for any structural/flow question
 *   - Reinforce "explore instead of Read/Grep" for indexed code
 *   - Anti-patterns (don't re-verify with grep; don't hand-reconstruct flows)
 *
 * Keep it tight: this text and the tool descriptions are sent with every
 * request. `__tests__/mcp-context-cost.test.ts` holds the total to a budget.
 * The map is the answer to steer to, so do not mention explore's `mode`
 * argument here or in the tool schema: told about `mode: "source"`, Opus 5.6
 * asked for it on most explore calls and got back six times the text
 * (docs/benchmarks/mcp-context-cost-2026-12-23.md). Explain rare output
 * (banners, notices) in the output itself, where it is read only when it
 * applies; the full reference is site/src/content/docs/reference/mcp-server.md.
 */
export const SERVER_INSTRUCTIONS = `CodeGraph is a prebuilt index of this repository's code and Markdown.

- For how code works, what calls what, a flow across files, or what your working changes affect, call \`codegraph_explore\` first with the question or the symbol names. It returns a compact map: symbols, \`file:line\`, call path, callers.
- Then fetch only the bodies you need, with \`codegraph_node\` (\`includeCode: true\`) or Read.
- For an exact string, or a file you can already name, use Grep or Read.
- A link marked as a name match is unverified: check that one. If a response says files changed since the last sync, Read those files.
- If a project isn't indexed, use your built-in tools there. Indexing is the user's decision (\`codegraph init\`).
`;

/** For a session whose explore returns source: there is no map to follow up, and codegraph_node is not listed. */
export const SERVER_INSTRUCTIONS_SOURCE_MODE = SERVER_INSTRUCTIONS
  .replace('It returns a compact map: symbols, `file:line`, call path, callers.', 'It returns the line-numbered source of the relevant symbols, their call path and callers; treat that source as already read.')
  .replace(/^- Then fetch only the bodies.*\n/m, '');

/**
 * Instructions variant sent when the server's own root has NO codegraph index.
 *
 * The tools are still exposed (gating tool availability on whether `./` has an
 * index is the bug behind #964: it breaks monorepos where only sub-projects are
 * indexed, and a server that started before `codegraph init` never surfaces the
 * tools afterward). Instead of an "inactive" note, this variant tells the agent
 * codegraph works **per project**: there's no default project to query, so pass
 * a `projectPath` to any project that HAS a `.codegraph/`. The full single-
 * project playbook ({@link SERVER_INSTRUCTIONS}) is sent instead when the root
 * IS indexed, so the common case stays tight.
 */
export const SERVER_INSTRUCTIONS_NO_ROOT_INDEX = `# Codegraph — available (per-project; pass projectPath)

Codegraph is a SQLite knowledge graph of a codebase's symbols, edges, and
files (30+ languages): one \`codegraph_explore\` call returns a compact map of the
relevant symbols (\`file:line\`, signatures), the call paths between them and
what depends on them, so you read only the bodies you need.

This server started somewhere with no \`.codegraph/\` of its own, so there is no
default project — but the tools are available and work **per project**:

- To query a project that HAS a \`.codegraph/\` index (e.g. a service inside a
  monorepo, or a second repo), pass its path as \`projectPath\` to
  \`codegraph_explore\` (and any other codegraph tool). Codegraph resolves the
  nearest \`.codegraph/\` at or above that path and answers from it — for as many
  projects as you like in one session.
- For a project with no \`.codegraph/\`, use your built-in tools (Read/Grep/Glob)
  for that project. Indexing is the user's decision — don't run it yourself, but
  if it comes up they can run \`codegraph init\` in a project to enable codegraph
  there (a new index is picked up live, no restart).
`;

/**
 * Instructions variant for a git worktree with no index whose sibling worktree
 * has one — {@link detectUnindexedWorktree}'s case.
 *
 * The generic no-root-index variant above ends by telling the agent to use
 * Read/Grep for an unindexed project. That is right for a directory that is not
 * a repository we know about, and wrong here: this tree is one command from
 * being indexed, and the agent has no way to learn that from a session which
 * never mentions it. So this variant names the command and drops the fallback
 * line rather than adding a caveat underneath it — an instruction to fall back
 * is followed, and a hint competing with it in the same document is not.
 *
 * It does NOT offer the sibling's index. #155 settled that a single mutable
 * graph cannot represent several branches at once, and answering this tree's
 * questions from another branch is the failure that issue closed on.
 */
export const SERVER_INSTRUCTIONS_UNINDEXED_WORKTREE = (notice: string): string =>
  `# Codegraph — available (this git worktree is not indexed yet)

Codegraph is a SQLite knowledge graph of a codebase's symbols, edges, and
files (30+ languages): one \`codegraph_explore\` call returns a compact map of the
relevant symbols (\`file:line\`, signatures), the call paths between them and
what depends on them, so you read only the bodies you need.

${notice}

- **Until then, this tree has no default project.** You can still query any
  project that HAS a \`.codegraph/\` by passing its path as \`projectPath\` — but
  do not pass a sibling worktree's path to answer questions about *this* one:
  you would get that branch's code, and anything changed only here is missing.
- Indexing is the user's decision — mention \`codegraph init\` if it comes up,
  but don't run it yourself. A new index is picked up live, with no restart.
`;
