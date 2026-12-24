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
 * says the query means the symbol. A definition in a test counts only when
 * the name has no other, a heading in a document never.
 */
export function namedSymbols(query: string, lookup: (name: string) => Node[]): NamedSymbol[] {
  const out = new Map<string, NamedSymbol>();
  for (const token of query.replace(PATHS, ' ').match(CODE_TOKENS) ?? []) {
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

/** Whether a query names `file`, by its path or the end of it. */
function namesFile(query: string, file: string): boolean {
  return (query.match(PATHS) ?? []).some((path) => {
    const named = path.replace(/^\.\//, '');
    return file === named || file.endsWith(`/${named}`);
  });
}

/** Words that may stand around names without asking for anything besides them. */
const AROUND_NAMES = new Set('a an and are breaks call called caller callers callee callees calls changes does how if in is it of or the to usage usages use used uses vs what where who with'.split(' '));

/** Whether a query asks about two or more symbols and nothing else: only their names, files and words like `callers`. */
export function asksOnlyForNamed(query: string, named: readonly NamedSymbol[]): boolean {
  const names = new Set(named.map((s) => s.name));
  return names.size >= 2 && query.replace(PATHS, ' ').replace(CODE_TOKENS, (token) =>
    (token.split(/\.|::/).some((part) => names.has(part)) ? ' ' : token))
    .split(/[^\w$]+/).every((word) => word === '' || AROUND_NAMES.has(word.toLowerCase()));
}

/** The longest body shown whole under a named symbol's row, in lines. */
const SHORT_BODY = 10;

/**
 * An answer without what the query did not name: the callers and links of
 * other symbols, their rows, and files that hold none of the named ones. The
 * summary, the call path between the names and any note stay. What was left
 * out is counted in a last line, so nothing goes missing in silence. With
 * `bodies`, a named symbol's row carries its source when that is short and the
 * answer has it.
 */
export function sizeToNamed(text: string, named: readonly NamedSymbol[], query: string, bodies: boolean): string {
  const names = new Set(named.map((s) => s.name));
  const at = new Map<string, Node>(named.flatMap((s) => s.definitions.map((d) => [`${s.name} ${d.filePath}:${d.startLine}`, d] as const)));
  const out: string[] = [];
  let section = '';
  let fence = '';
  let file = { path: '', header: '', rows: [] as string[], defs: [] as Node[], source: new Map<number, string>(), other: 0 };
  let symbols = 0;
  let files = 0;
  const endFile = () => {
    if (!file.path) return;
    symbols += file.other;
    if (file.rows.length > 0 || namesFile(query, file.path)) {
      out.push(file.header, ...file.rows.flatMap((row, i) => {
        const { startLine, endLine } = file.defs[i]!;
        const lines = Array.from({ length: Math.max(1, endLine - startLine + 1) }, (_, k) => file.source.get(startLine + k));
        return bodies && lines.length <= SHORT_BODY && lines.every((l) => l !== undefined) ? [row, ...lines as string[]] : [row];
      }));
    } else {
      files++;
    }
    file = { path: '', header: '', rows: [], defs: [], source: new Map(), other: 0 };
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
      file = { path: header[1]!, header: header[0], rows: [], defs: [], source: new Map(), other: 0 };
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
      if (definition) {
        file.rows.push(line);
        file.defs.push(definition);
      } else if (row) file.other++;
      else if (entry) file.other += Number(/^- \(\+(\d+) more/.exec(line)?.[1] ?? 0);
    } else if (section === 'blast' && entry) {
      const caller = /^- `([^`]+)` \((.+?):(\d+)\)/.exec(line);
      if (!caller || at.has(`${caller[1]} ${caller[2]}:${caller[3]}`)) out.push(line);
    } else if (section === 'links' && entry) {
      if (line.slice(2).split(/ → | \(|\)/).some((side) => names.has(side.split(/\.|::/).pop()!))) out.push(line);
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
