/**
 * The compact map for a query that names one symbol: where it is defined, what
 * it calls or holds, and every place that uses it, tests last. The general map
 * also searches a name by its parts, so `getExploreBudget` filled most of its
 * length with functions named `get`. Everything here is read from the index's
 * links; no file is searched for the name.
 */
import type CodeGraph from '../codegraph';
import type { Edge, Node } from '../types';
import type { GoPackageOf } from '../graph/go-package';
import { isTestFile } from '../search/query-utils';
import { callSiteLines, formatCallSiteLines } from '../graph/call-sites';
import { asksOnlyForNamed, namedSymbols, SHORT_BODY, type NamedSymbol, type NameLookup } from './explore-named';

/** A name with more definitions than this is left to the general map, which ranks them. */
const MAX_DEFINITIONS = 3;

const CALLABLE = new Set(['function', 'method', 'component']);
const USES = ['calls', 'imports', 'exports', 'extends', 'implements', 'references', 'type_of', 'returns', 'instantiates', 'overrides', 'decorates', 'navigates'] as const;

/**
 * The one symbol a query asks about and nothing else, or null. Null too when
 * only a test defines it under the owner given while the project defines the
 * name (`res.send`, a mock's member beside the project's own `send`): the
 * general map then shows both.
 */
export function onlyNamed(query: string, lookup: NameLookup, goPackageOf?: GoPackageOf): NamedSymbol | null {
  const named = namedSymbols(query, lookup, goPackageOf);
  const one = named.length === 1 ? named[0]! : null;
  if (!one || one.definitions.length > MAX_DEFINITIONS || !asksOnlyForNamed(query, named)) return null;
  const mocked = one.definitions.every((n) => isTestFile(n.filePath)) && lookup(one.name).some((n) => n.kind !== 'import' && !isTestFile(n.filePath));
  return mocked ? null : one;
}

export interface OneNameContext {
  cg: CodeGraph;
  maxChars: number;
  /** A file's lines, or null when it cannot be read or changed since it was indexed. */
  readLines: (filePath: string) => readonly string[] | null;
  isTest: (node: Node) => boolean;
  /** How a link other than a call is named: `import`, `dynamic: callback …`. */
  label: (edge: Edge) => string | null;
  isStale: (filePath: string) => boolean;
  /** For a symbol no test uses directly: whether tests reach it through what uses it. */
  indirectTests: (users: Node[]) => string;
}

/** How much of a long list is written out; the next size is tried when the answer is too long. */
const SIZES = [
  { lines: 10, symbols: Infinity, files: Infinity, members: 60 },
  { lines: 3, symbols: 12, files: Infinity, members: 40 },
  { lines: 1, symbols: 4, files: 40, members: 25 },
  { lines: 0, symbols: 0, files: 25, members: 10 },
  { lines: 0, symbols: 0, files: 5, members: 4 },
];
type Size = (typeof SIZES)[number];

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** A symbol with every link it has to the one asked about. */
interface User { node: Node; edges: Edge[] }

/** The answer's text and the files it names; null when a definition's file cannot be read as it was indexed, or nothing short enough says it. */
export function oneNameAnswer(ctx: OneNameContext, symbol: NamedSymbol): { text: string; files: Set<string> } | null {
  const parts = [];
  for (const node of symbol.definitions) {
    const lines = ctx.readLines(node.filePath);
    if (!lines) return null;
    parts.push(definitionParts(ctx, node, lines));
  }
  const files = new Set(parts.flatMap((part) => part.files));
  const stale = [...files].filter(ctx.isStale).map((file) => `\`${file}\``);
  const note = stale.length > 0 ? `\n\n> ⚠ Changed since indexed, so lines given in them may be off: ${capped(stale, 5)}` : '';
  for (const size of SIZES) {
    const text = parts.map((part) => part.render(size)).join('\n\n') + note;
    if (text.length <= ctx.maxChars) return { text, files };
  }
  return null;
}

function definitionParts(ctx: OneNameContext, node: Node, lines: readonly string[]) {
  const { cg } = ctx;
  // The graph records what uses the object, not which member of it.
  const holder = cg.getMemberHolder(node);
  const incoming = cg.getIncomingEdgesTo([(holder ?? node).id], [...USES]);
  const outgoing = CALLABLE.has(node.kind) ? cg.getOutgoingEdgesFrom([node.id], ['calls', 'instantiates']) : [];
  const nodes = cg.getNodesByIds([...new Set([...incoming.map((e) => e.source), ...outgoing.map((e) => e.target)])]);
  const users = new Map<string, User>();
  for (const edge of incoming) {
    const user = nodes.get(edge.source);
    if (!user || user.language === 'markdown') continue;
    const known = users.get(user.id);
    if (known) known.edges.push(edge);
    else users.set(user.id, { node: user, edges: [edge] });
  }
  const byFile = new Map<string, User[]>();
  for (const user of users.values()) byFile.set(user.node.filePath, [...(byFile.get(user.node.filePath) ?? []), user]);
  const code = new Map<string, User[]>();
  const tests = new Map<string, User[]>();
  for (const [file, all] of byFile) {
    // An import says nothing that a use in the same file does not.
    const using = all.map((u) => ({ ...u, edges: u.edges.filter((e) => e.kind !== 'imports') })).filter((u) => u.edges.length > 0);
    for (const user of using.length > 0 ? using : all) {
      const side = ctx.isTest(user.node) ? tests : code;
      side.set(file, [...(side.get(file) ?? []), user]);
    }
  }
  const callees = [...new Set(outgoing.map((e) => e.target))].flatMap((id) => nodes.get(id) ?? []).filter((n) => n.id !== node.id);
  const members = CALLABLE.has(node.kind) ? [] : cg.getChildren(node.id).filter((n) => n.kind !== 'parameter').sort((a, b) => Number(CALLABLE.has(b.kind)) - Number(CALLABLE.has(a.kind)) || a.startLine - b.startLine);
  const sites = cg.getUnresolvedSites(node.name);
  const looseNodes = cg.getNodesByIds(sites.map((site) => site.id));
  const loose = sites.flatMap(({ id, line }) => ({ ...looseNodes.get(id)!, line })).filter((n) => n.id);
  const end = node.endLine || node.startLine;
  const short = end - node.startLine < SHORT_BODY && end <= lines.length;
  const signature = node.signature && !short ? ` — ${node.signature.replace(/\s+/g, ' ').trim().slice(0, 200)}` : '';

  const render = (size: Size): string => {
    const out = [`**\`${node.filePath}\`**`, `- \`${node.name}\` (${node.kind}) :${node.startLine}${end > node.startLine ? `-${end}` : ''}${signature}`];
    if (short) out.push(...lines.slice(node.startLine - 1, end).map((line, i) => `${node.startLine + i}\t${line}`));
    if (members.length > 0) out.push(`Members: ${capped(members.map((m) => `\`${m.name}\` :${m.startLine}`), size.members)}`);
    if (callees.length > 0) {
      out.push(`Calls: ${capped(callees.map((n) => `\`${n.name}\` ${n.filePath === node.filePath ? '' : n.filePath}:${n.startLine}`), Math.min(size.members, 20))}`);
    }
    const used = [...code.values()].flat();
    if (used.length > 0) out.push('', `**${holder ? `\`${holder.name}\` (${holder.filePath}:${holder.startLine}), which holds it, is used` : 'Used'} by ${count(used.length, 'symbol')} in ${count(code.size, 'file')}**`, ...fileLines(ctx, code, size, node));
    else out.push('', tests.size > 0 ? '**Used only by tests**' : loose.length > 0 ? '**No use is tied to it**' : '**Nothing in the index uses it**');
    if (loose.length > 0) {
      out.push(`${count(loose.length, 'symbol')} with a \`${node.name}\` not tied to any definition: ${capped(loose.map((n) => `\`${n.name}\` ${n.filePath}:${n.line}`), 5)}`);
    }
    if (tests.size > 0) out.push('', `**Tests: ${count(tests.size, 'file')}**`, ...fileLines(ctx, tests, { ...size, files: Math.min(size.files, 8) }, node));
    else if (used.length > 0) out.push('', `No test uses it directly${ctx.indirectTests(used.map((u) => u.node))}`);
    return out.join('\n');
  };
  return { render, files: [node.filePath, ...byFile.keys(), ...[...callees, ...loose].map((n) => n.filePath)] };
}

/** `items` joined, those past `max` counted. */
function capped(items: readonly string[], max: number): string {
  return items.slice(0, max).join(', ') + (items.length > max ? ` (+${items.length - max} more)` : '');
}

/** One line per file, the files with the most users first. */
function fileLines(ctx: OneNameContext, files: ReadonlyMap<string, User[]>, size: Size, target: Node): string[] {
  const sorted = [...files].sort(([a, x], [b, y]) => y.length - x.length || (a < b ? -1 : 1));
  const out = sorted.slice(0, size.files).map(([file, users]) => `- \`${file}\`: ${size.symbols === 0
    ? count(users.length, 'symbol') : capped(users.map((user) => userText(ctx, user, size.lines, target)), size.symbols)}`);
  if (sorted.length > size.files) out.push(`- (+${count(sorted.length - size.files, 'more file')})`);
  if (size.symbols === 0) out.push('> Grouped by file, as there are many. Add one user\'s name to the query to see how it uses this.');
  return out;
}

/** `handleExplore` :4600, 4712 (import). A link from a file's top level has no symbol to name. */
function userText(ctx: OneNameContext, { node, edges }: User, lines: number, target: Node): string {
  const at = callSiteLines(edges);
  // Most uses of a type are plain references; saying so on each line adds nothing.
  const labels = [...new Set(edges.map(ctx.label).filter((label) => label && (label !== 'reference' || CALLABLE.has(target.kind))))];
  const name = node.kind === 'file' ? 'top level' : `\`${node.name}\``;
  return `${name} :${at.length > 0 ? formatCallSiteLines(at, lines) : node.startLine}`
    + (labels.length > 0 ? ` (${labels.join(', ')})` : '')
    + (node.id === target.id ? ' (itself)' : '');
}
