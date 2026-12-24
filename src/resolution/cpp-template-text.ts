/**
 * C++ templates as text: the `template <…>` heads, written argument lists and
 * namespace blocks the index holds no node for, read from source whose
 * comments and literals are blank (cppCodeText) so offsets stay the file's.
 */

/** How far an argument list may run: a gtest list of types takes a line per type. */
const MAX_ARGUMENT_LIST = 64 * 1024;
/** How far a `template <…>` head may run; one that runs longer is not read. */
const MAX_TEMPLATE_HEAD = 1000;

const isWord = (code: number): boolean =>
  (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
const isSpace = (code: number): boolean => code === 32 || code === 9 || code === 10 || code === 13;

/** A file's text with its comments, strings, raw strings and characters blank, offsets and lines kept. */
export function cppCodeText(text: string): string {
  // (A `'` after a word character separates digits, `1'000`, but for a literal's prefix: `u'x'`.)
  const literal = /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|(?<!\w)(?:u8|[uUL])?R"([^\s()\\]{0,16})\([\s\S]*?(?:\)\1"|$)|"(?:[^"\\\n]|\\[\s\S])*"?|(?:(?<!\w)|(?<=\b(?:u8|[uUL])))'(?:[^'\\\n]|\\.)*'?/g;
  return text.replace(literal, (all) => all.replace(/[^\n\r]/g, ' '));
}

/** `SkipList<const char*, Cmp<int>>::Iterator` → `SkipList::Iterator`. */
export function stripCppTemplateArguments(text: string): string {
  let out = '';
  let depth = 0;
  for (const c of text) {
    if (c === '<') depth++;
    else if (c === '>') depth = Math.max(0, depth - 1);
    else if (depth === 0) out += c;
  }
  return out;
}

/** The `::` segments of a written type, `const ns::Foo<T>&` → `['ns', 'Foo']`; null for one that is no plain name: `unsigned int`, a function type. */
export function cppTypeSegments(raw: string): string[] | null {
  const name = stripCppTemplateArguments(raw).replace(/\b(?:const|volatile|mutable|typename|template|class|struct|union|enum)\b|[*&]/g, ' ').trim();
  const names = name.replace(/^::/, '').split('::').map((s) => s.trim());
  return names.every((s) => /^[A-Za-z_]\w*$/.test(s)) ? names : null;
}

/** Split `text` on commas outside `<>`, `()`, `[]` and `{}`. */
function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if ('<([{'.includes(c)) depth++;
    else if ('>)]}'.includes(c)) depth = Math.max(0, depth - 1);
    else if (c === ',' && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/** The `>` closing the argument list opened at `open`, or -1 when `<` opens none there. (What is in parentheses compares: `N > 0`.) */
export function closingAngle(text: string, open: number, limit = MAX_ARGUMENT_LIST): number {
  let depth = 0;
  let parens = 0;
  const end = Math.min(text.length, open + limit);
  for (let i = open; i < end; i++) {
    const c = text[i]!;
    if (c === '(' || c === '[') parens++;
    else if (c === ')' || c === ']') {
      if (--parens < 0) return -1;
    } else if (parens > 0) continue;
    else if (c === '<') depth++;
    else if (c === '>') {
      if (text[i - 1] === '-') continue;
      if (--depth === 0) return i;
    } else if (c === ';' || c === '{' || c === '}') return -1;
  }
  return -1;
}

/** The arguments between the `<` at `open` and the `>` at `close`, each with where it starts. */
export function argumentsBetween(text: string, open: number, close: number): Array<{ text: string; offset: number }> {
  const out: Array<{ text: string; offset: number }> = [];
  let at = open + 1;
  for (const part of splitTopLevel(text.slice(at, close).replace(/->/g, '  '))) {
    const raw = text.slice(at, at + part.length);
    const written = raw.trim();
    if (written) out.push({ text: written, offset: at + raw.indexOf(written) });
    at += part.length + 1;
  }
  return out;
}

/** Add the names `text` writes right before a `<`. */
export function addNamesBeforeAngle(text: string, names: Set<string>): void {
  for (let open = text.indexOf('<'); open >= 0; open = text.indexOf('<', open + 1)) {
    let end = open;
    while (end > 0 && isSpace(text.charCodeAt(end - 1))) end--;
    let start = end;
    while (start > 0 && isWord(text.charCodeAt(start - 1))) start--;
    if (start < end) names.add(text.slice(start, end));
  }
}

/** The qualifiers `A<T>::B::` written right before `end`, outermost first, each with the arguments it writes. */
export function qualifiersBefore(text: string, end: number): Array<{ name: string; args: string[] | null }> {
  const out: Array<{ name: string; args: string[] | null }> = [];
  let at = end;
  const back = (while_: (code: number) => boolean): void => { while (at > 0 && while_(text.charCodeAt(at - 1))) at--; };
  for (;;) {
    back(isSpace);
    if (text.slice(at - 2, at) !== '::') return out;
    at -= 2;
    back(isSpace);
    let args: string[] | null = null;
    if (text[at - 1] === '>') {
      let depth = 0;
      let i = at - 1;
      const floor = Math.max(0, at - MAX_ARGUMENT_LIST);
      for (; i >= floor; i--) {
        if (text[i] === '>') depth++;
        else if (text[i] === '<' && --depth === 0) break;
      }
      if (i < floor) return out;
      args = argumentsBetween(text, i, at - 1).map((a) => a.text);
      at = i;
      back(isSpace);
    }
    const stop = at;
    back(isWord);
    if (at === stop) return out;
    out.unshift({ name: text.slice(at, stop), args });
  }
}

/** One parameter of a `template <…>` head, in order: an unnamed one holds its place. */
export interface CppTemplateParameter {
  name: string | null;
  /** `typename... Ts`: every argument from here on. */
  pack: boolean;
  /** Its default, as written: `TcParser` of `typename Parser = TcParser`. */
  fallback: string | null;
}

/** The parameters of a `template <…>` head, from what its brackets hold. */
export function cppTemplateParametersIn(inner: string): CppTemplateParameter[] {
  if (!inner.trim()) return [];
  return splitTopLevel(inner).map((item) => {
    const declared = stripCppTemplateArguments(item);
    const at = declared.indexOf('=');
    const name = /([A-Za-z_]\w*)\s*$/.exec(at < 0 ? declared : declared.slice(0, at))?.[1];
    return {
      name: name && name !== 'typename' && name !== 'class' ? name : null,
      pack: declared.includes('...'),
      // (A default can hold a `=` of its own, so it is read from the item as written.)
      fallback: at < 0 ? null : item.slice(item.indexOf('=') + 1).trim(),
    };
  });
}

/** What may come between a head and its declaration: protobuf's `template <…>` / `PROTOBUF_NDEBUG_INLINE static T* Create(…)`. */
const ONLY_SPECIFIERS = /^(?:\s*(?:\[\[[^\]]*\]\]|(?:static|inline|constexpr|consteval|virtual|explicit|friend|extern)\b|[A-Z][A-Z0-9]*_[A-Z0-9_]*\b(?:\s*\([^()]*\))?))*\s*$/;

/**
 * The `template <…>` heads right before the declaration that starts at a
 * 1-based line and a column, outermost first: one for a template, two for a
 * member template defined outside its class template.
 */
export function cppTemplateHeads(lines: readonly string[], startLine: number, startColumn: number): CppTemplateParameter[][] {
  const before = [...lines.slice(Math.max(0, startLine - 13), startLine - 1), (lines[startLine - 1] ?? '').slice(0, startColumn)].join('\n');
  const heads: CppTemplateParameter[][] = [];
  let end = before.length;
  for (const m of [...before.matchAll(/\btemplate\s*</g)].reverse()) {
    const open = m.index! + m[0].length - 1;
    const close = closingAngle(before, open, MAX_TEMPLATE_HEAD);
    if (close < 0 || !ONLY_SPECIFIERS.test(before.slice(close + 1, end))) break;
    heads.unshift(cppTemplateParametersIn(before.slice(open + 1, close)));
    end = m.index!;
  }
  return heads;
}

/** The names a text declares as template parameters or as aliases (`using X = …;`, `typedef … X;`), those no node holds included. */
export function cppTypeNamesDeclared(text: string): Set<string> {
  const names = new Set<string>();
  for (const m of text.matchAll(/\btemplate\s*</g)) {
    const open = m.index! + m[0].length - 1;
    const close = closingAngle(text, open, MAX_TEMPLATE_HEAD);
    if (close > open) for (const p of cppTemplateParametersIn(text.slice(open + 1, close))) if (p.name) names.add(p.name);
  }
  for (const m of text.matchAll(/\busing\s+([A-Za-z_]\w*)\s*(?:\[\[[^\]]*\]\]\s*)?=(?!=)/g)) names.add(m[1]!);
  for (const m of text.matchAll(/\btypedef\b([^;{}]*(?:\{[^{}]*\})?[^;{}]*);/g)) {
    // `(*Handler)` of a pointer to a function; else the last name, past an array's bounds.
    const name = /\(\s*(?:\w+\s*::\s*)*[*&^]+\s*(?:const\s+)?([A-Za-z_]\w*)\s*\)/.exec(m[1]!)?.[1] ?? /([A-Za-z_]\w*)\s*(?:\[[^\]]*\]\s*)*$/.exec(m[1]!)?.[1];
    if (name) names.add(name);
  }
  return names;
}

export interface CppNamespaceBlock {
  start: number;
  end: number;
  path: readonly string[];
}

/**
 * The `namespace a { … }` blocks of a blanked file, by offset, outermost first.
 * (A blanked comment is a run of spaces, so each run in a head must lead to a
 * name character: `[\w:\s]*?\s*\{` backtracks through one quadratically.)
 */
export function cppNamespaceBlocks(text: string): CppNamespaceBlock[] {
  const blocks: CppNamespaceBlock[] = [];
  const open: Array<CppNamespaceBlock | null> = [];
  let path: readonly string[] = [];
  for (const m of text.matchAll(/\bnamespace\b(?:\s+([A-Za-z_][\w:]*(?:\s+[\w:]+)*))?\s*\{|[{}]/g)) {
    if (m[0] === '{') open.push(null);
    else if (m[0] === '}') {
      const block = open.pop();
      if (block) {
        block.end = m.index!;
        path = open.reduce<readonly string[]>((p, b) => b?.path ?? p, []);
      }
    } else {
      const names = m[1]?.replace(/\s+/g, '') ?? '';
      const block = { start: m.index!, end: text.length, path: names ? [...path, ...names.split('::')] : path };
      blocks.push(block);
      open.push(block);
      path = block.path;
    }
  }
  return blocks;
}
