/** Fold embedded scripts into one SFC file/component hierarchy, preserving nested owners. */

import type { Binding, Edge, ExtractionError, ExtractionResult, Language, Node, UnresolvedReference } from '../types';
import * as path from 'path';

const TS_LANG_ATTR = /lang\s*=\s*["'](ts|typescript)["']/;
const TSX_LANG_ATTR = /lang\s*=\s*["']tsx["']/;

/**
 * The grammar a `<script>` block is read with, from its opening tag's
 * attributes — by the Vue and Svelte extractors, and by the viewer's syntax
 * regions, so a component's code is highlighted with the grammar its symbols
 * came from.
 *
 * `ts` / `typescript` is TypeScript. A Vue block can also be `tsx` (#2570):
 * TypeScript with JSX, which only the TSX grammar reads — the TypeScript
 * grammar has no JSX, and the JavaScript one stops at the first type, so a
 * `defineProps<{…}>()` or an `interface` was lost. Svelte has no TSX scripts.
 * Anything else is JavaScript, whose grammar reads JSX (`lang="jsx"`) already.
 */
export function sfcScriptLanguage(attrs: string, host: Language): Language {
  if (TS_LANG_ATTR.test(attrs)) return 'typescript';
  if (host === 'vue' && TSX_LANG_ATTR.test(attrs)) return 'tsx';
  return 'javascript';
}

/**
 * A `<script>` element of a Vue, Svelte or Astro file: group 1 its opening
 * tag's attributes, `content` its body. A self-closing tag is matched on its
 * own, with no `content`. Read by the Vue and Razor extractors and, for Vue, the
 * viewer's syntax regions; Svelte and Astro use {@link sfcMarkupElements}. It
 * carries the `g` flag, so each loop runs on its own copy.
 */
export const SFC_SCRIPT_ELEMENT = /<script(\s[^>]*?)?(?:\/>|>(?<content>[\s\S]*?)<\/script\s*>)/g;



/**
 * A `<script>` or `<style>` element, which the template scans skip: what it
 * holds is code or CSS, not markup. A self-closing one (see
 * {@link SFC_SCRIPT_ELEMENT}) has no body to skip, and its attributes, like
 * `set:html={serializeJsonLd(schema)}`, are template expressions like any
 * other's: {@link sfcElementHasBody} says which a match is.
 */
export const SFC_SCRIPT_OR_STYLE_ELEMENT = /<(script|style)(\s[^>]*?)?(?:\/>|>[\s\S]*?<\/\1\s*>)/g;

/** Whether a match of {@link SFC_SCRIPT_OR_STYLE_ELEMENT} has a body: false for a self-closing tag. */
export function sfcElementHasBody(element: string): boolean {
  return !element.endsWith('/>');
}

/**
 * The lines (0-indexed, inclusive) of each `<script>` and `<style>` element
 * with a body in `source`, which a template scan skips. A self-closing tag
 * covers nothing.
 */
export function sfcBlockLineRanges(source: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const elements = new RegExp(SFC_SCRIPT_OR_STYLE_ELEMENT);
  let match: RegExpExecArray | null;
  while ((match = elements.exec(source)) !== null) {
    if (!sfcElementHasBody(match[0])) continue;
    const startLine = (source.substring(0, match.index).match(/\n/g) || []).length;
    ranges.push([startLine, startLine + (match[0].match(/\n/g) || []).length]);
  }
  return ranges;
}

/**
 * Whether a `<script>` element's attributes leave it JavaScript or
 * TypeScript: no `type`, or one a browser or a build step runs. Any other
 * `type` makes the element a block of data (`application/ld+json`,
 * `importmap`, a `text/template`), which no script grammar reads.
 */
export function isJavaScriptBlock(attrs: string): boolean {
  // `type`, not `data-type`; and the type itself, not its `; charset=…`.
  const type = /(?:^|\s)type\s*=\s*["']([^"']*)["']/i.exec(attrs)?.[1]?.split(';')[0]!.trim().toLowerCase();
  if (type === undefined || type === '') return true;
  // A browser's (`module`, `text/javascript`), a build step's (`text/babel`,
  // svelte-preprocess's bare `ts`), and Partytown's, which runs it in a worker.
  return /^(?:module|(?:(?:text|application)\/)?(?:x-)?(?:javascript|ecmascript|typescript|babel|jsx|tsx|js|ts)|text\/partytown)$/.test(type);
}

/** The hosts whose markup {@link sfcMarkupElements} reads. */
export type SfcMarkupHost = 'svelte' | 'astro';

/** A `<script>` or `<style>` element written in a component's markup. */
export interface SfcMarkupElement {
  tag: 'script' | 'style';
  /** The offset of its `<`. */
  index: number;
  /** Its opening tag's attributes, with the whitespace before them. */
  attrs: string;
  /** Its body and the offset the body starts at; neither for a self-closing tag. */
  content?: string;
  contentIndex?: number;
  /** The offset after its closing tag, or after `/>`. */
  end: number;
}

/**
 * {@link SFC_SCRIPT_OR_STYLE_ELEMENT} at one offset, with the body kept. A
 * quoted attribute value may hold a `>` (Svelte's
 * `generics="T extends Record<string, unknown>"`), which does not end the tag.
 */
const MARKUP_ELEMENT_AT = /<(script|style)(\s(?:[^>"']|"[^"]*"|'[^']*')*?)?(?:\/>|>(?<content>[\s\S]*?)<\/\1\s*>)/y;

/** How many opening tags that never close one scan looks into. */
const MAX_UNCLOSED_ELEMENTS = 64;
/** How deep a template literal's `${…}` may nest in the scan. */
const MAX_TEMPLATE_NESTING = 64;

/** The character codes the scan below steps on. */
const Ch = {
  Newline: 10, DoubleQuote: 34, Dollar: 36, SingleQuote: 39, Star: 42, Slash: 47, Less: 60,
  Equals: 61, Greater: 62, Backslash: 92, Backtick: 96, OpenBrace: 123, CloseBrace: 125,
} as const;

/**
 * The `<script>` and `<style>` elements of a Svelte or Astro file: those
 * written as elements, in the order they are written (#3489). {@link SFC_SCRIPT_ELEMENT}
 * finds the text `<script` wherever it is, and structured data puts it in a
 * string:
 *
 *     {@html `<script type="application/ld+json">${JSON.stringify(schema)}</script>`}
 *
 * So the markup is read from the top, and what is not markup is stepped over:
 * an HTML comment, a template expression `{…}` to its own closing brace, a
 * quoted attribute value, Astro's frontmatter, and the body of each element
 * found. Svelte has no markup inside an expression. Astro does (JSX), so an
 * element there counts, outside the expression's strings.
 *
 * Whatever cannot be closed (a `{` with no `}`, a quote alone on its line, a
 * regex literal read as something else) is left as text and the scan goes on
 * behind it. A Svelte expression that reaches a `<script>` or `<style>` tag outside
 * a string has left its expression, so an element is never hidden behind a
 * construct that did not end. The steps that end nowhere are bounded by the
 * file's length, so the scan stays linear.
 */
export function sfcMarkupElements(source: string, host: SfcMarkupHost): SfcMarkupElement[] {
  const n = source.length;
  const found = new Map<number, SfcMarkupElement>();
  const elementAt = new RegExp(MARKUP_ELEMENT_AT);
  // Characters read by steps that ended nowhere, and the bound on them.
  let wasted = 0;
  const limit = 4 * n + 4096;
  let unclosedElements = 0;
  // Where no `-->` and no `*/` follows: asked once, not once for each opener.
  let noCommentEndFrom = n + 1;
  let noBlockCommentEndFrom = n + 1;

  /** The offset after the HTML comment at `at`, or `at + 4` when it never closes. */
  const commentEnd = (at: number): number => {
    if (at >= noCommentEndFrom) return at + 4;
    const end = source.indexOf('-->', at + 4);
    if (end < 0) noCommentEndFrom = Math.min(noCommentEndFrom, at);
    return end < 0 ? at + 4 : end + 3;
  };

  /** The offset after the `<script>` or `<style>` element at `at`, or -1. */
  const elementEnd = (at: number): number => {
    if (!source.startsWith('script', at + 1) && !source.startsWith('style', at + 1)) return -1;
    const known = found.get(at);
    if (known) return known.end;
    if (unclosedElements >= MAX_UNCLOSED_ELEMENTS) return -1;
    elementAt.lastIndex = at;
    const match = elementAt.exec(source);
    if (!match) {
      // Not this element's name (`<scripts>`), or an opening tag that never closes.
      const next = source.charCodeAt(at + (source.startsWith('script', at + 1) ? 7 : 6));
      if (next === Ch.Greater || next === Ch.Slash || next <= 32) unclosedElements++;
      return -1;
    }
    const tag = match[1] as 'script' | 'style';
    const attrs = match[2] ?? '';
    const content = match.groups?.content;
    const end = at + match[0].length;
    found.set(at, content === undefined
      ? { tag, index: at, attrs, end }
      : { tag, index: at, attrs, content, contentIndex: at + 1 + tag.length + attrs.length + 1, end });
    return end;
  };

  /** Whether a `<script>` or `<style>` tag, opening or closing, starts at `at`. */
  const isElementTag = (at: number): boolean => {
    const name = source.charCodeAt(at + 1) === Ch.Slash ? at + 2 : at + 1;
    const length = source.startsWith('script', name) ? 6 : source.startsWith('style', name) ? 5 : 0;
    if (length === 0) return false;
    const next = source.charCodeAt(name + length);
    return next === Ch.Greater || next === Ch.Slash || next <= 32;
  };

  /** The offset after the quoted JavaScript string at `at`, or -1: a string ends on its own line. */
  const stringEnd = (at: number, quote: number): number => {
    for (let j = at + 1; j < n; j++) {
      const c = source.charCodeAt(j);
      if (c === Ch.Backslash) j++;
      else if (c === quote) return j + 1;
      else if (c === Ch.Newline) break;
    }
    return -1;
  };

  /** The offset after the template literal at `at`, or -1. */
  const templateEnd = (at: number, nesting: number): number => {
    if (nesting > MAX_TEMPLATE_NESTING || wasted > limit) return -1;
    let j = at + 1;
    while (j < n) {
      const c = source.charCodeAt(j);
      if (c === Ch.Backslash) j += 2;
      else if (c === Ch.Backtick) return j + 1;
      else if (c === Ch.Dollar && source.charCodeAt(j + 1) === Ch.OpenBrace) {
        const end = expressionEnd(j + 1, nesting + 1);
        if (end < 0) break;
        j = end;
      } else j++;
    }
    wasted += j - at;
    return -1;
  };

  /** The offset after the `}` that closes the `{` at `at`, or -1. */
  const expressionEnd = (at: number, nesting: number): number => {
    if (wasted > limit) return -1;
    let open = 0;
    let j = at;
    scan: while (j < n) {
      const c = source.charCodeAt(j);
      switch (c) {
        case Ch.OpenBrace:
          open++;
          j++;
          break;
        case Ch.CloseBrace:
          j++;
          if (--open === 0) return j;
          break;
        case Ch.DoubleQuote:
        case Ch.SingleQuote: {
          const end = stringEnd(j, c);
          j = end < 0 ? j + 1 : end;
          break;
        }
        case Ch.Backtick: {
          const end = templateEnd(j, nesting);
          j = end < 0 ? j + 1 : end;
          break;
        }
        case Ch.Slash: {
          const next = source.charCodeAt(j + 1);
          if (next === Ch.Slash) {
            const end = source.indexOf('\n', j);
            j = end < 0 ? n : end;
          } else if (next === Ch.Star) {
            const end = j >= noBlockCommentEndFrom ? -1 : source.indexOf('*/', j + 2);
            if (end < 0) noBlockCommentEndFrom = Math.min(noBlockCommentEndFrom, j);
            j = end < 0 ? j + 2 : end + 2;
          } else j++;
          break;
        }
        case Ch.Less: {
          if (host === 'astro') {
            if (source.startsWith('<!--', j)) j = commentEnd(j);
            else {
              const end = elementEnd(j);
              j = end < 0 ? j + 1 : end;
            }
          } else if (isElementTag(j)) break scan;
          else j++;
          break;
        }
        default:
          j++;
      }
    }
    wasted += j - at;
    return -1;
  };

  /** The offset after the quoted attribute value at `at`, or -1. */
  const attributeEnd = (at: number, quote: number): number => {
    let j = at + 1;
    while (j < n) {
      const c = source.charCodeAt(j);
      if (c === quote) return j + 1;
      if (c === Ch.OpenBrace && host === 'svelte') {
        // `class="row {odd ? "odd" : ''}"`: the expression may hold the quote.
        const end = expressionEnd(j, 0);
        j = end < 0 ? j + 1 : end;
      } else j++;
    }
    wasted += j - at;
    return -1;
  };

  /** The offset after the tag that starts at `at`, or `at + 1` when no tag does (`a < b`). */
  const tagEnd = (at: number): number => {
    let j = at + 1;
    let c = source.charCodeAt(j);
    if (c === Ch.Slash) c = source.charCodeAt(++j);
    if (!((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) || wasted > limit) return at + 1;
    // A quote opens a value only after `=`.
    let afterEquals = false;
    for (j++; j < n; j++) {
      c = source.charCodeAt(j);
      if (c === Ch.Greater) return j + 1;
      // A second tag before this one closed: this was text.
      if (c === Ch.Less) break;
      if (c === Ch.OpenBrace) {
        const end = expressionEnd(j, 0);
        if (end > 0) j = end - 1;
      } else if (afterEquals && (c === Ch.DoubleQuote || c === Ch.SingleQuote || (c === Ch.Backtick && host === 'astro'))) {
        const end = c === Ch.Backtick ? templateEnd(j, 0) : attributeEnd(j, c);
        if (end > 0) j = end - 1;
      }
      if (c === Ch.Equals) afterEquals = true;
      else if (c > 32) afterEquals = false;
    }
    wasted += j - at;
    return at + 1;
  };

  let i = host === 'astro' ? astroFrontmatterEnd(source) : 0;
  while (i < n) {
    const c = source.charCodeAt(i);
    if (c === Ch.Less) {
      if (source.startsWith('<!--', i)) {
        i = commentEnd(i);
        continue;
      }
      const end = elementEnd(i);
      i = end < 0 ? tagEnd(i) : end;
    } else if (c === Ch.OpenBrace) {
      const end = expressionEnd(i, 0);
      i = end < 0 ? i + 1 : end;
    } else i++;
  }
  return [...found.values()].sort((a, b) => a.index - b.index);
}

/**
 * The offset after Astro's frontmatter: a `---` fence on the first non-blank
 * line and the next line that is one. 0 when there is none, or it never closes.
 */
function astroFrontmatterEnd(source: string): number {
  let open = false;
  for (let at = 0; at < source.length; ) {
    const newline = source.indexOf('\n', at);
    const line = source.slice(at, newline < 0 ? source.length : newline).trim();
    const next = newline < 0 ? source.length : newline + 1;
    if (open) {
      if (line === '---') return next;
    } else if (line !== '') {
      if (line !== '---') return 0;
      open = true;
    }
    at = next;
  }
  return 0;
}

/** {@link sfcBlockLineRanges} for the elements {@link sfcMarkupElements} found. */
export function sfcElementLineRanges(source: string, elements: SfcMarkupElement[]): Array<[number, number]> {
  const newlines = (from: number, to: number) => (source.slice(from, to).match(/\n/g) || []).length;
  return elements.filter((e) => e.content !== undefined).map((e) => {
    const start = newlines(0, e.index);
    return [start, start + newlines(e.index, e.end)];
  });
}

/** The SFC's own file node — the whole file, as the tree-sitter extractor makes one. */
export function sfcFileNode(filePath: string, source: string, language: Language): Node {
  return {
    id: `file:${filePath}`,
    kind: 'file',
    name: path.basename(filePath),
    qualifiedName: filePath,
    filePath,
    language,
    startLine: 1,
    endLine: source.split('\n').length,
    startColumn: 0,
    endColumn: 0,
    isExported: false,
    updatedAt: Date.now(),
  };
}

const NAME = /[A-Za-z_$][\w$]*/g;
/** Quoted text and comments, which can hold arrow-like text that declares nothing. */
const QUOTED_OR_COMMENT = /'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`|\/\*[\s\S]*?\*\/|\/\/.*$/gm;

/** The parameter names of one arrow function and the span of its body in the expression. */
export interface ArrowScope {
  names: Set<string>;
  start: number;
  end: number;
}

function closeOf(code: string, open: number): number {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if ('([{'.includes(code[i]!)) depth++;
    else if (')]}'.includes(code[i]!) && --depth === 0) return i;
  }
  return code.length;
}

function openOf(code: string, close: number): number {
  let depth = 0;
  for (let i = close; i >= 0; i--) {
    if (')]}'.includes(code[i]!)) depth++;
    else if ('([{'.includes(code[i]!) && --depth === 0) return i;
  }
  return 0;
}

/** Where an expression-bodied arrow stops: a comma or closer its own nesting does not open. */
function bodyEnd(code: string, start: number): number {
  let depth = 0;
  for (let i = start; i < code.length; i++) {
    const ch = code[i]!;
    if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) {
      if (--depth < 0) return i;
    } else if (ch === ',' && depth === 0) return i;
  }
  return code.length;
}

function paramNames(list: string): string[] {
  const names: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i <= list.length; i++) {
    const ch = list[i];
    if (ch !== undefined && '([{'.includes(ch)) depth++;
    else if (ch !== undefined && ')]}'.includes(ch)) depth--;
    else if ((ch === ',' || ch === undefined) && depth === 0) {
      const param = list.slice(from, i);
      const declared = param.slice(0, topLevelEquals(param)).trim();
      const pattern = declared.startsWith('{') || declared.startsWith('[');
      names.push(...(declared.match(NAME)?.slice(0, pattern ? undefined : 1) ?? []));
      from = i + 1;
    }
  }
  return names;
}

function topLevelEquals(param: string): number {
  let depth = 0;
  for (let i = 0; i < param.length; i++) {
    if ('([{'.includes(param[i]!)) depth++;
    else if (')]}'.includes(param[i]!)) depth--;
    else if (param[i] === '=' && depth === 0) return i;
  }
  return param.length;
}

/**
 * The arrow functions in one markup expression, each with the names it declares
 * as parameters and the span of its body (`rows.map((count) => …)`,
 * `rows.map(count => …)`, `({ count }) => …`). Markup has no binding rows, so a
 * call on one of these names inside the body would otherwise link to a script
 * import of the same name; a call outside the body still does.
 */
export function arrowScopes(expr: string): ArrowScope[] {
  const code = expr.replace(QUOTED_OR_COMMENT, (text) => ' '.repeat(text.length));
  const scopes: ArrowScope[] = [];
  for (const arrow of code.matchAll(/=>/g)) {
    let end = arrow.index - 1;
    while (end >= 0 && /\s/.test(code[end]!)) end--;
    let names: string[];
    if (code[end] === ')') names = paramNames(code.slice(openOf(code, end) + 1, end));
    else names = code.slice(0, end + 1).match(/[A-Za-z_$][\w$]*$/)?.slice(0, 1) ?? [];
    if (names.length === 0) continue;
    let start = arrow.index + 2;
    while (/\s/.test(code[start] ?? '')) start++;
    scopes.push({ names: new Set(names), start, end: code[start] === '{' ? closeOf(code, start) + 1 : bodyEnd(code, start) });
  }
  return scopes;
}

/** Whether `name`, used at `index` in the expression, is a parameter of an arrow function around it. */
export function declaredByArrow(scopes: ArrowScope[], name: string, index: number): boolean {
  return scopes.some((scope) => index >= scope.start && index < scope.end && scope.names.has(name));
}

export interface ScriptFold {
  filePath: string;
  componentNodeId: string;
  /** Lines before the block in the SFC file: the block's line 1 is `lineOffset + 1`. */
  lineOffset: number;
  language: Language;
  /** The block runs once per component instance — Vue `<script setup>`, a Svelte instance script, Astro frontmatter. */
  perInstance: boolean;
}

export interface ScriptSink {
  nodes: Node[];
  edges: Edge[];
  unresolvedReferences: UnresolvedReference[];
  errors: ExtractionError[];
  bindings: Binding[];
}

/** What a per-instance block does at its top level, as opposed to what it imports. */
const INSTANCE_REF_KINDS: ReadonlySet<string> = new Set(['calls', 'references', 'instantiates', 'function_ref']);

export function foldScriptResult(result: ExtractionResult, fold: ScriptFold, sink: ScriptSink): void {
  const blockFile = `file:${fold.filePath}`;
  // Nested symbols retain their script parent; top-level symbols belong to the component.
  const parented = new Set<string>();
  for (const edge of result.edges) {
    if (edge.kind === 'contains' && edge.source !== blockFile) parented.add(edge.target);
  }

  // A per-instance block's top-level `const data = useFetch(…)` is component
  // state: its initializer runs on every instance, as the component's doing.
  const instanceValues = new Set<string>();
  if (fold.perInstance) {
    for (const node of result.nodes) {
      if ((node.kind === 'constant' || node.kind === 'variable') && !parented.has(node.id)) instanceValues.add(node.id);
    }
  }
  const runsAsComponent = (id: string) => id === blockFile || instanceValues.has(id);

  for (const node of result.nodes) {
    if (node.kind === 'file') continue;
    node.startLine += fold.lineOffset;
    node.endLine += fold.lineOffset;
    node.language = fold.language;
    // A list of members gives its first line, and the rest as steps from it.
    if (node.objectMembers) node.objectMembers.lines = node.objectMembers.lines.replace(/^\d+/, (line) => String(Number(line) + fold.lineOffset));
    sink.nodes.push(node);
    if (!parented.has(node.id)) sink.edges.push({ source: fold.componentNodeId, target: node.id, kind: 'contains' });
  }

  for (const edge of result.edges) {
    if (edge.kind === 'contains' && edge.source === blockFile) continue;
    if (edge.line) edge.line += fold.lineOffset;
    // What a top-level value DOES is the component's; what it HOLDS stays its
    // own — `const api = { load() {…} }` keeps `api::load` (#2300).
    if (fold.perInstance && runsAsComponent(edge.source) && edge.kind !== 'imports' && edge.kind !== 'contains') {
      edge.source = fold.componentNodeId;
    }
    sink.edges.push(edge);
  }

  for (const ref of result.unresolvedReferences) {
    ref.line += fold.lineOffset;
    ref.filePath = fold.filePath;
    ref.language = fold.language;
    if (fold.perInstance && runsAsComponent(ref.fromNodeId) && INSTANCE_REF_KINDS.has(ref.referenceKind)) {
      ref.fromNodeId = fold.componentNodeId;
    }
    sink.unresolvedReferences.push(ref);
  }

  for (const binding of result.bindings ?? []) {
    sink.bindings.push({
      ...binding,
      filePath: fold.filePath,
      scopeStart: binding.scopeStart + fold.lineOffset,
      scopeEnd: binding.scopeEnd + fold.lineOffset,
      line: binding.line + fold.lineOffset,
    });
  }

  for (const error of result.errors) {
    if (error.line) error.line += fold.lineOffset;
    sink.errors.push(error);
  }
}
