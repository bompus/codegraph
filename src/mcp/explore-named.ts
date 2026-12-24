/**
 * The symbols a query names, for the compact map of `codegraph_explore`. The
 * map is cut at a fixed length, and a definition the query asked for by name
 * could fall below the cut. One that does gets a row at the top instead.
 */
import type { Node } from '../types';
import { isTestFile } from '../search/query-utils';
import { isConfigLeafNode } from '../utils';

/** A name the query gives and its definitions, those the map must place first. */
export interface NamedSymbol {
  name: string;
  definitions: readonly Node[];
}

/** Definitions a row lists for one name; the rest are counted. */
const PLACES = 5;

/** What a name most likely means comes first: code before members and values, a hidden folder (vendored code) last. */
function placeRank(n: Node): number {
  return (/^\.|\/\./.test(n.filePath) ? 2 : 0) + (['property', 'field', 'enum_member', 'variable', 'constant'].includes(n.kind) ? 1 : 0);
}

/**
 * The names a query writes as code (`getNodeById`, `match_by_name`,
 * `FTS_LIMIT`, `col16`, `Store.open`), each looked up exactly as written. A plain word
 * that is also a symbol (`timeout`, `exact`) is left to the search: nothing
 * says the query means the symbol. A definition in a test counts only when
 * the name has no other, a heading in a document never.
 */
export function namedSymbols(query: string, lookup: (name: string) => Node[]): NamedSymbol[] {
  const out = new Map<string, NamedSymbol>();
  // (A path or a file name is not a symbol's.)
  for (const token of query.replace(/[\w@.-]*\/[\w@./-]*|\b[\w-]+\.(?:[cm]?[jt]sx?|rs|json|md|sql|toml)\b/g, ' ').match(/[A-Za-z_$][\w$]*(?:(?:\.|::)[A-Za-z_$][\w$]*)*/g) ?? []) {
    const parts = token.split(/\.|::/);
    parts.forEach((name, i) => {
      if (out.has(name) || !/[a-z0-9][A-Z]|[A-Za-z0-9]_[A-Za-z0-9]|[A-Z]{2,}[a-z]|[A-Za-z]{2}\d/.test(name)) return;
      const found = lookup(name).filter((n) => !['import', 'export', 'file', 'parameter'].includes(n.kind) && n.language !== 'markdown' && !isConfigLeafNode(n));
      const owner = parts[i - 1];
      const owned = owner ? found.filter((n) => n.qualifiedName.split(/\.|::/).slice(0, -1).includes(owner)) : [];
      const meant = owned.length > 0 ? owned : found;
      const inCode = meant.filter((n) => !isTestFile(n.filePath));
      const definitions = [...new Map((inCode.length > 0 ? inCode : meant).map((n) => [`${n.filePath}:${n.startLine}`, n])).values()];
      if (definitions.length > 0) out.set(name, { name, definitions: definitions.sort((a, b) => placeRank(a) - placeRank(b)) });
    });
  }
  return [...out.values()];
}

/** Whether `text` places every definition a row of `symbol` would: its name and line together, under its file's header or beside its path. */
function places(text: string, symbol: NamedSymbol): boolean {
  const missing = new Set(symbol.definitions.slice(0, PLACES));
  let file = '';
  for (const line of text.split('\n')) {
    file = /^\*\*`([^`]+)`\*\*/.exec(line)?.[1] ?? file;
    if (!line.includes(symbol.name)) continue;
    const words = new Set(line.match(/[\w$]+/g));
    if (!words.has(symbol.name)) continue;
    for (const d of missing) {
      if (words.has(String(d.startLine)) && (file === d.filePath || line.includes(d.filePath))) missing.delete(d);
    }
  }
  return missing.size === 0;
}

function row({ name, definitions }: NamedSymbol): string {
  const kind = definitions.every((d) => d.kind === definitions[0]!.kind) ? ` (${definitions[0]!.kind})` : '';
  const shown = definitions.slice(0, PLACES).map((d) => `${d.filePath}:${d.startLine}${kind ? '' : ` (${d.kind})`}`).join(', ');
  const signature = definitions.length === 1 ? definitions[0]!.signature?.replace(/\s+/g, ' ').trim() : undefined;
  return `- \`${name}\`${kind} ${shown}`
    + (definitions.length > PLACES ? ` (+${definitions.length - PLACES} more)` : '')
    + (signature ? ` — ${signature.length > 120 ? `${signature.slice(0, 117)}…` : signature}` : '');
}

/**
 * `body` cut to length by `cut`, with no named symbol lost: those the cut text
 * does not place get a row under its headline, or above everything when
 * another section comes before that. Rows move the cut up, so the
 * text is looked at again until none is missing. A body that places them all
 * is cut as it always was.
 */
export function cutKeepingNamed(body: string, named: readonly NamedSymbol[], cut: (body: string) => string): string {
  const lost: NamedSymbol[] = [];
  const headline = /^(?:\*\*Exploration: [^\n]*)?/.exec(body)![0].length;
  for (;;) {
    const text = cut(lost.length === 0 ? body
      : [body.slice(0, headline), `**Named in the query**\n${named.filter((s) => lost.includes(s)).map(row).join('\n')}`, body.slice(headline).trimStart()]
        .filter(Boolean).join('\n\n'));
    const more = named.filter((s) => !lost.includes(s) && !places(text, s));
    if (more.length === 0) return text;
    lost.push(...more);
  }
}
