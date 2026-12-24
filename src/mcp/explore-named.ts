/**
 * The symbols a query names, for the compact map of `codegraph_explore`. The
 * map is cut at a fixed length, and a definition the query asked for by name
 * could fall below the cut. One that does gets a row at the top instead.
 */
import type { Node } from '../types';
import type { GoPackageOf } from '../graph/go-package';
import { matchesSymbol } from '../graph/symbol-lookup';
import { isTestFile } from '../search/query-utils';
import { isConfigLeafNode } from '../utils';

/** A name the query gives and its definitions, those the map must place first. */
export interface NamedSymbol {
  name: string;
  definitions: readonly Node[];
}

/** A name's definitions; with `withOwner`, those an owner in the query may pick from. */
export type NameLookup = (name: string, withOwner?: boolean) => Node[];

/** A path or a file name in a query: no symbol's name. */
const PATHS = /[\w@.-]*\/[\w@./-]*|\b[\w-]+\.(?:[cm]?[jt]sx?|rs|json|md|sql|toml)\b/g;
/** A word that can be a name, with its owner: `Store.open`, `Store::open`. */
const CODE_TOKENS = /[A-Za-z_$][\w$]*(?:(?:\.|::)[A-Za-z_$][\w$]*)*/g;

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
 * `Store.open`, or its module, as in `helpers.slugify`. Each owner the query
 * gives adds its own. A definition in a test counts only when the name has no
 * other, a heading in a document never.
 */
export function namedSymbols(query: string, lookup: NameLookup, goPackageOf?: GoPackageOf): NamedSymbol[] {
  const asked = new Map<string, Set<string>>();
  for (const token of query.replace(PATHS, ' ').match(CODE_TOKENS) ?? []) {
    const parts = token.split(/\.|::/);
    parts.forEach((name, i) => {
      const owners = asked.get(name) ?? new Set<string>();
      if (i > 0) owners.add(parts[i - 1]!);
      asked.set(name, owners);
    });
  }
  const out: NamedSymbol[] = [];
  for (const [name, owners] of asked) {
    const asCode = /[a-z0-9][A-Z]|[A-Za-z0-9]_[A-Za-z0-9]|[A-Z]{2,}[a-z]|[A-Za-z]{2}\d/.test(name);
    if (!asCode && owners.size === 0) continue;
    const find = (withOwner: boolean) => lookup(name, withOwner).filter((n) => !['import', 'export', 'file', 'parameter'].includes(n.kind) && n.language !== 'markdown' && !isConfigLeafNode(n));
    const inCode = (nodes: Node[]) => {
      const code = nodes.filter((n) => !isTestFile(n.filePath));
      return code.length > 0 ? code : nodes;
    };
    const owned = [...owners].flatMap((owner) => inCode(find(true).filter((n) =>
      n.qualifiedName.split(/\.|::/).slice(0, -1).includes(owner) || matchesSymbol(n, `${owner}.${name}`, goPackageOf))));
    const meant = owned.length > 0 || !asCode ? owned : inCode(find(false));
    const definitions = [...new Map(meant.map((n) => [`${n.filePath}:${n.startLine}`, n])).values()];
    if (definitions.length > 0) out.push({ name, definitions: definitions.sort((a, b) => placeRank(a) - placeRank(b)) });
  }
  return out;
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

/** Words that may stand around names without asking for anything besides them. */
const AROUND_NAMES = new Set('a an and are breaks call called caller callers callee callees calls changes defined definition depends does find how if in is it list of on or references show the to usage usages use used uses vs what where which who with'.split(' '));

/** Whether a query asks about the symbols it names and nothing else: only their names, files and words like `callers`. */
export function asksOnlyForNamed(query: string, named: readonly NamedSymbol[]): boolean {
  const names = new Set(named.map((s) => s.name));
  return names.size > 0 && query.replace(PATHS, ' ').replace(CODE_TOKENS, (token) =>
    (token.split(/\.|::/).some((part) => names.has(part)) ? ' ' : token))
    .split(/[^\p{L}\p{N}_$]+/u).every((word) => word === '' || AROUND_NAMES.has(word.toLowerCase()));
}

/** The longest body shown whole under a named symbol's row, in lines. */
export const SHORT_BODY = 10;

/**
 * An answer without what the query did not name: the callers and links of
 * other symbols, their rows, and files that hold none of the named ones, save
 * the `pinned` ones the query gives by path. The summary, the call path
 * between the names and any note stay. What was left out is counted in a last
 * line, so nothing goes missing in silence. With `bodies`, a named symbol's row
 * carries its source when that is short and the answer has it.
 */
export function sizeToNamed(text: string, named: readonly NamedSymbol[], pinned: ReadonlySet<string>, bodies: boolean): string {
  const names = new Set(named.map((s) => s.name));
  const at = new Map<string, Node>(named.flatMap((s) => s.definitions.map((d) => [`${s.name} ${d.filePath}:${d.startLine}`, d] as const)));
  const out: string[] = [];
  let section = '';
  let fence = '';
  let file = { path: '', header: '', rows: [] as { line: string; def?: Node }[], source: new Map<number, string>(), other: 0 };
  let symbols = 0;
  let files = 0;
  const endFile = () => {
    if (!file.path) return;
    const defined = file.rows.filter((r) => r.def);
    // A line the query gave asks for the symbols around it too.
    const whole = file.rows.some((r) => r.line.startsWith('- line :')) || (defined.length === 0 && pinned.has(file.path));
    if (!whole) symbols += file.other;
    if (whole || defined.length > 0) {
      out.push(file.header, ...(whole ? file.rows : defined).flatMap(({ line: row, def }) => {
        if (!def) return [row];
        const { startLine, endLine } = def;
        const lines = Array.from({ length: Math.max(1, endLine - startLine + 1) }, (_, k) => file.source.get(startLine + k));
        return bodies && lines.length <= SHORT_BODY && lines.every((l) => l !== undefined) ? [row, ...lines as string[]] : [row];
      }));
    } else {
      files++;
    }
    file = { path: '', header: '', rows: [], source: new Map(), other: 0 };
  };
  for (const line of text.split('\n')) {
    if (fence) {
      if (line.trim() === fence) fence = '';
      else file.source.set(parseInt(line, 10), line);
      continue;
    }
    const open = section === 'source' ? /^`{3,}/.exec(line) : null;
    if (open) {
      fence = open[0];
      continue;
    }
    const header = section === 'source' ? /^\*\*`([^`]+)`\*\*/.exec(line) : null;
    if (header) {
      endFile();
      file = { path: header[1]!, header: header[0], rows: [], source: new Map(), other: 0 };
      continue;
    }
    if (line.startsWith('**') && !/^\*\*[^*]+:\*\*$/.test(line)) {
      endFile();
      section = line.startsWith('**Blast radius') ? 'blast' : line.startsWith('**Relationships') ? 'links'
        : line === '**Source Code**' ? 'source' : line.startsWith('**Not shown above') ? 'pointers' : '';
      if (section !== 'pointers') out.push(line);
      continue;
    }
    const entry = line.startsWith('- ');
    if (section === 'pointers') {
      if (entry) files++;
    } else if (section === 'source' && file.path) {
      const row = /^- `([^`]+)` \([^)]*\) :(\d+)/.exec(line);
      const definition = row && at.get(`${row[1]} ${file.path}:${row[2]}`);
      if (entry) file.rows.push({ line, def: definition || undefined });
      if (row && !definition) file.other++;
      else if (entry) file.other += Number(/^- \(\+(\d+) more/.exec(line)?.[1] ?? 0);
    } else if (section === 'blast' && entry) {
      const caller = /^- `([^`]+)` \((.+?):(\d+)\)/.exec(line);
      if (!caller || at.has(`${caller[1]} ${caller[2]}:${caller[3]}`)) out.push(line);
    } else if (section === 'links' && entry) {
      if (line.slice(2).split(/ → | [([]|\)/).some((side) => names.has(side.split(/\.|::/).pop()!))) out.push(line);
    } else {
      out.push(line);
    }
  }
  endFile();
  // A kind of link that has none left keeps no heading.
  const kept = out.filter((line, i) => !(/^\*\*[^*]+:\*\*$/.test(line) && !out.slice(i + 1).find((l) => l.trim())?.startsWith('- ')));
  const left = [symbols > 0 ? `${symbols} other symbol${symbols === 1 ? '' : 's'}` : '', files > 0 ? `${files} other file${files === 1 ? '' : 's'}` : ''].filter(Boolean).join(' and ');
  return kept.join('\n').trimEnd() + (left ? `\n\n> Only what you named is shown. The search also found ${left}; add a name or a topic to the query to see more.` : '');
}
