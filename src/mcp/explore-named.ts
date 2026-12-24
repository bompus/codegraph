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
 * says the query means the symbol, unless its owner stands before it, as in
 * `Store.open`. A definition in a test counts only when
 * the name has no other, a heading in a document never.
 */
export function namedSymbols(query: string, lookup: (name: string) => Node[]): NamedSymbol[] {
  const out = new Map<string, NamedSymbol>();
  // (A path or a file name is not a symbol's.)
  for (const token of query.replace(/[\w@.-]*\/[\w@./-]*|\b[\w-]+\.(?:[cm]?[jt]sx?|rs|json|md|sql|toml)\b/g, ' ').match(/[A-Za-z_$][\w$]*(?:(?:\.|::)[A-Za-z_$][\w$]*)*/g) ?? []) {
    const parts = token.split(/\.|::/);
    parts.forEach((name, i) => {
      const owner = parts[i - 1];
      const asCode = /[a-z0-9][A-Z]|[A-Za-z0-9]_[A-Za-z0-9]|[A-Z]{2,}[a-z]|[A-Za-z]{2}\d/.test(name);
      if (out.has(name) || (!asCode && !owner)) return;
      const found = lookup(name).filter((n) => !['import', 'export', 'file', 'parameter'].includes(n.kind) && n.language !== 'markdown' && !isConfigLeafNode(n));
      const owned = owner ? found.filter((n) => n.qualifiedName.split(/\.|::/).slice(0, -1).includes(owner)) : [];
      const meant = owned.length > 0 || !asCode ? owned : found;
      const inCode = meant.filter((n) => !isTestFile(n.filePath));
      const definitions = [...new Map((inCode.length > 0 ? inCode : meant).map((n) => [`${n.filePath}:${n.startLine}`, n])).values()];
      if (definitions.length > 0) out.set(name, { name, definitions: definitions.sort((a, b) => placeRank(a) - placeRank(b)) });
    });
  }
  return [...out.values()];
}

/** Whether `text` holds `path` whole: `a.ts` is in `(a.ts:2)`, not in `data.ts` or `src/a.ts`. */
function holdsPath(text: string, path: string): boolean {
  for (let at = text.indexOf(path); at >= 0; at = text.indexOf(path, at + 1)) {
    if (!/[\w/.@-]/.test(text[at - 1] ?? ' ') && !/^(?:[\w/-]|\.\w)/.test(text.slice(at + path.length, at + path.length + 2))) return true;
  }
  return false;
}

/** Whether `text` places the first `count` definitions of `symbol`: its name and line together, under the file's header or beside its path. */
function places(text: string, symbol: NamedSymbol, count = PLACES): boolean {
  const missing = new Set(symbol.definitions.slice(0, count));
  let file = '';
  for (const line of text.split('\n')) {
    file = /^\*\*`([^`]+)`\*\*/.exec(line)?.[1] ?? file;
    if (!line.includes(symbol.name)) continue;
    const words = new Set(line.match(/[\w$]+/g));
    if (!words.has(symbol.name)) continue;
    for (const d of missing) {
      if (words.has(String(d.startLine)) && (file === d.filePath || holdsPath(line, d.filePath))) missing.delete(d);
    }
  }
  return missing.size === 0;
}

/** One name's row: `full` with its signature, `places` without, `short` with its first place alone. */
type RowSize = 'full' | 'places' | 'short';
function row({ name, definitions }: NamedSymbol, size: RowSize): string {
  const count = size === 'short' ? 1 : PLACES;
  const kind = definitions.every((d) => d.kind === definitions[0]!.kind) ? ` (${definitions[0]!.kind})` : '';
  const shown = definitions.slice(0, count).map((d) => `${d.filePath}:${d.startLine}${kind ? '' : ` (${d.kind})`}`).join(', ');
  const signature = size === 'full' && definitions.length === 1 ? definitions[0]!.signature?.replace(/\s+/g, ' ').trim() : undefined;
  return `- \`${name}\`${kind} ${shown}`
    + (definitions.length > count ? ` (+${definitions.length - count} more)` : '')
    + (signature ? ` — ${signature.length > 120 ? `${signature.slice(0, 117)}…` : signature}` : '');
}

/**
 * `body` cut to length by `cut`, with no named symbol lost: those the cut text
 * does not place get a row under its headline, or above everything when
 * another section comes before that. Rows move the cut up, so the
 * text is looked at again until none is missing. Rows too long for the cut
 * themselves are shortened. A body that places every name is cut as it
 * always was.
 */
export function cutKeepingNamed(body: string, named: readonly NamedSymbol[], cut: (body: string) => string): string {
  const lost: NamedSymbol[] = [];
  const sizes: RowSize[] = ['full', 'places', 'short'];
  const headline = /^(?:\*\*Exploration: [^\n]*)?/.exec(body)![0].length;
  for (;;) {
    const text = cut(lost.length === 0 ? body
      : [body.slice(0, headline), `**Named in the query**\n${named.filter((s) => lost.includes(s)).map((s) => row(s, sizes[0]!)).join('\n')}`, body.slice(headline).trimStart()]
        .filter(Boolean).join('\n\n'));
    const more = named.filter((s) => !lost.includes(s) && !places(text, s));
    const cutOff = lost.some((s) => !places(text, s, sizes[0] === 'short' ? 1 : PLACES));
    if (cutOff && sizes.length > 1) sizes.shift();
    else if (more.length === 0) return text;
    lost.push(...more);
  }
}
