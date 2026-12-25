/**
 * Reads a route call from a script's text: its arguments, and what its handler
 * calls. For the Elysia reader, which follows chains through text; the other
 * readers of Express-like routes use the syntax tree.
 */
import type { UnresolvedRef } from '../types';
import { REGEX_START_BEFORE } from '../strip-comments';
import { replyRefs } from './express';

export type ScriptLanguage = 'typescript' | 'javascript' | 'tsx' | 'jsx';

// Express res/req methods + common JS builtins — calls to these inside a handler
// body are framework/noise, not the business flow we want to surface as route edges.
const RESERVED_CALLS = new Set([
  'json', 'jsonp', 'send', 'sendStatus', 'sendFile', 'status', 'end', 'redirect',
  'render', 'set', 'get', 'header', 'type', 'format', 'attachment', 'download',
  'cookie', 'clearCookie', 'append', 'location', 'vary', 'links', 'accepts', 'is',
  'next', 'then', 'catch', 'finally', 'resolve', 'reject', 'all', 'race',
  'map', 'filter', 'forEach', 'reduce', 'find', 'push', 'pop', 'slice', 'splice',
  'includes', 'keys', 'values', 'entries', 'assign', 'parse', 'stringify',
  'log', 'error', 'warn', 'info', 'String', 'Number', 'Boolean', 'Array', 'Object',
  'Date', 'Math', 'JSON', 'Promise', 'require', 'fail', 'redirect',
]);

// Keywords a `name(` scan over a handler body would otherwise read as calls.
const JS_KEYWORDS = new Set([
  'if', 'for', 'while', 'switch', 'function', 'async', 'return', 'typeof', 'await', 'new', 'do', 'else', 'with', 'yield', 'void', 'delete', 'in', 'super', 'import',
]);

/**
 * What ends a regex literal: its flags, then a member access, a separator or
 * a closing bracket, an operator, or the end of the line.
 */
const REGEX_END_AFTER = /^[dgimsuyv]*[ \t]*(?:\.\s*(?:test|exec|source|flags|global|lastIndex)\b|[,;)\]}:?]|&&|\|\||\r?\n|$)/;

function extractTailIdent(expr: string): string | null {
  const cleaned = expr.replace(/\s+/g, '').replace(/\(\)$/, '');
  const m = cleaned.match(/(?:\.|^)([A-Za-z_][A-Za-z0-9_]*)$/);
  return m ? m[1]! : null;
}

/**
 * Index of the delimiter matching the one at `open`, skipping string/template
 * literals so a `)` or `}` inside a string doesn't throw off the balance.
 */
function matchDelim(s: string, open: number, oc: string, cc: string): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    const ch = s[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      const q = ch;
      i++;
      while (i < s.length && s[i] !== q) { if (s[i] === '\\') i++; i++; }
      continue;
    }
    if (ch === oc) depth++;
    else if (ch === cc) { depth--; if (depth === 0) return i; }
  }
  return -1;
}

/**
 * The calls an inline handler's body makes, each with its offset in `body`,
 * framework noise aside. A member call keeps its receiver
 * (`userService.find`, `c.text`) so it resolves as one: bare, hono's
 * `c.text('…')` matched its client's `ClientResponse.text` 423 times. A member
 * of an expression (`a.b().c(`) names nothing this can follow.
 */
export function handlerCalls(body: string): Array<{ name: string; at: number }> {
  const out: Array<{ name: string; at: number }> = [];
  const callRe = /((?:[A-Za-z_$][\w$]*\s*\??\.\s*)*)([A-Za-z_$][\w$]*)\s*\(/g;
  let cm: RegExpExecArray | null;
  while ((cm = callRe.exec(body)) !== null) {
    const method = cm[2]!;
    const receiver = cm[1]!.replace(/\s|\?/g, '').replace(/\.$/, '');
    if (!receiver && /\.\s*$/.test(body.slice(Math.max(0, cm.index - 80), cm.index))) continue;
    // A keyword is only a keyword when it isn't a member: `if (` is not a
    // call, `userService.delete(` is. `function helper(` declares helper.
    if (!receiver && JS_KEYWORDS.has(method)) continue;
    if (!receiver && /\bfunction\s*\*?\s*$/.test(body.slice(Math.max(0, cm.index - 12), cm.index))) continue;
    // `new URL(…)` makes an object. A framework's helper is called bare
    // (`redirect('/')`); a member of a name is that name's (`cache.get(key)`).
    if (/\bnew\s+$/.test(body.slice(Math.max(0, cm.index - 12), cm.index)) || (!receiver && RESERVED_CALLS.has(method))) continue;
    out.push({ name: receiver ? `${receiver}.${method}` : method, at: cm.index });
  }
  return out;
}


/**
 * The call whose `(` is at `open`, scanned from there to its matching `)`:
 * its close, and its text with string contents and regex-literal bodies
 * blanked (offsets kept) so `/[^]]/`, `/}/`, `'a, b)'` or a backtick in a regex
 * can't end an argument or a body early. Scanned per call, from the call's own
 * paren — never from the top of the file — so nothing earlier in the file can
 * throw it off. A `{` or `[` at `open` is scanned to its own match the same
 * way (a function body, for the Elysia resolver).
 */
export function scanCall(safe: string, open: number): { close: number; structure: string } | null {
  const oc = safe[open];
  const cc = oc === '{' ? '}' : oc === '[' ? ']' : ')';
  const out: string[] = [];
  let depth = 0;
  for (let i = open; i < safe.length; i++) {
    const c = safe[i]!;
    if ((c === '"' || c === "'") && !closesOnLine(safe, i)) {
      // JSX text (`<p>Don't</p>`), not a string: an apostrophe with no
      // closing quote on its line must not blank the `)` after it.
      out.push(c);
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      out.push(c);
      for (i++; i < safe.length && safe[i] !== c; i++) {
        if (c !== '`' && safe[i] === '\n') break;
        if (safe[i] === '\\' && i + 1 < safe.length) {
          out.push(' ');
          i++;
        }
        out.push(safe[i] === '\n' ? '\n' : ' ');
      }
      if (i < safe.length) out.push(safe[i]!);
      continue;
    }
    if (c === '/' && safe[i + 1] !== '/' && safe[i + 1] !== '*') {
      const end = regexLiteralEndAt(safe, i);
      if (end > i) {
        out.push('/', ...' '.repeat(end - i - 1), '/');
        i = end;
        continue;
      }
    }
    out.push(c);
    if (c === oc) depth++;
    else if (c === cc) {
      depth--;
      if (depth === 0) return { close: i, structure: out.join('') };
    }
  }
  return null;
}

/** Whether the quote at `i` has an unescaped closing quote on the same line. */
export function closesOnLine(s: string, i: number): boolean {
  const q = s[i];
  for (let k = i + 1; k < s.length && s[k] !== '\n'; k++) {
    if (s[k] === '\\') k++;
    else if (s[k] === q) return true;
  }
  return false;
}

/**
 * The closing `/` of the regex literal the `/` at `i` opens, or -1 when it
 * divides. A regex opens after punctuation or a keyword (REGEX_START_BEFORE)
 * but not after `)`, `]`, a postfix `!` (`done! / total`), `++` or `--`; it
 * closes on the same line; and what follows the close must end a regex —
 * flags, then `.test(`, `,`, `;`, `)`, … — since treating a division as one
 * (`(a - b) / total * 100) / 100`, JSX `</li>…</ul>`) would hide a bracket.
 */
export function regexLiteralEndAt(safe: string, i: number): number {
  let p = i - 1;
  while (p >= 0 && (safe[p] === ' ' || safe[p] === '\t')) p--;
  if (p >= 0 && (safe[p] === ')' || safe[p] === ']' || safe[p] === '}')) return -1;
  if (p >= 1 && safe[p] === '!' && /[\w$)\]]/.test(safe[p - 1]!)) return -1;
  if (p >= 1 && (safe[p] === '+' || safe[p] === '-') && safe[p - 1] === safe[p]) return -1;
  if (!REGEX_START_BEFORE.test(safe.slice(Math.max(0, i - 32), i))) return -1;
  let end = i + 1;
  let inClass = false;
  for (; end < safe.length && safe[end] !== '\n'; end++) {
    if (safe[end] === '\\') { end++; continue; }
    if (safe[end] === '[') inClass = true;
    else if (safe[end] === ']') inClass = false;
    else if (safe[end] === '/' && !inClass) break;
  }
  if (end >= safe.length || safe[end] !== '/') return -1;
  return REGEX_END_AFTER.test(safe.slice(end + 1, end + 24)) ? end : -1;
}

function functionBodyEnd(text: string, fnAt: number): number {
  const paramsOpen = text.indexOf('(', fnAt);
  const paramsClose = paramsOpen >= 0 ? matchDelim(text, paramsOpen, '(', ')') : -1;
  if (paramsClose < 0) return -1;
  const braceAt = text.indexOf('{', paramsClose);
  return braceAt >= 0 ? matchDelim(text, braceAt, '{', '}') : -1;
}

/** `args` split at its top-level commas, each piece with its offset into `args`. */
export function topLevelArgs(args: string): Array<{ text: string; start: number }> {
  const out: Array<{ text: string; start: number }> = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < args.length; i++) {
    const ch = args[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      const q = ch;
      i++;
      while (i < args.length && args[i] !== q) {
        if (args[i] === '\\') i++;
        i++;
      }
      continue;
    }
    if (ch === '<' && i > 0 && /[\w$]/.test(args[i - 1]!)) {
      // A type-argument list (`asyncHandler<Req, Res>(`): its commas split nothing.
      const generic = /^<[^()<>]*(?:<[^()<>]*>[^()<>]*)*>\s*\(/.exec(args.slice(i));
      if (generic) {
        i += generic[0].length - 2;
        continue;
      }
    }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    else if (ch === ',' && depth === 0) {
      out.push({ text: args.slice(start, i), start });
      start = i + 1;
    }
  }
  out.push({ text: args.slice(start), start });
  return out;
}

/** The calls in `body`, which starts at `bodyStart` of `safe`, as references at their own places. */
export function callRefs(
  safe: string,
  lineOf: (at: number) => number,
  bodyStart: number,
  body: string,
  fromNodeId: string,
  filePath: string,
  language: ScriptLanguage
): UnresolvedRef[] {
  return handlerCalls(body).map(({ name, at }) => ({
    fromNodeId, referenceName: name, referenceKind: 'calls',
    line: lineOf(bodyStart + at), column: bodyStart + at - (safe.lastIndexOf('\n', bodyStart + at - 1) + 1), filePath, language,
  }));
}

/**
 * What a route call's handler contributes. The handler is the LAST argument —
 * the ones before it are middleware, and an arrow inside one of those
 * (`rateLimit({ keyGenerator: (req) => req.ip })`, `(req, res, next) => next()`)
 * says nothing about the handler. A handler that is a function — an arrow, a
 * `function` expression, or one wrapped in a call (`asyncHandler(async (req,
 * res) => …)`) — is anonymous, so its body's calls are attributed to the route
 * as `calls` edges and `trace(route, service)` connects: the body is the
 * balanced `{…}` after the arrow or parameter list, or an arrow's expression
 * tail. Anything else is a named handler: a `references` edge to its last name
 * (`listUsers`, `userController.list`).
 *
 * `argsStart` is where `args` begins in `safe`, and `lineOf` the line of an
 * offset there: each call is recorded where it is written.
 */
export function handlerRefs(
  safe: string,
  lineOf: (at: number) => number,
  argsStart: number,
  args: string,
  fromNodeId: string,
  line: number,
  filePath: string,
  language: ScriptLanguage
): UnresolvedRef[] {
  // A trailing options object (`…, handler, { cache: true }`) is not the
  // handler; a trailing array of handlers (`[validate, ctrl.create]`) is read
  // as its last element.
  const parts = topLevelArgs(args).filter((a) => a.text.trim());
  while (parts.length > 1 && /^\s*\{/.test(parts[parts.length - 1]!.text)) parts.pop();
  const lastPart = parts[parts.length - 1];
  const arrayAt = lastPart ? lastPart.text.search(/\S/) : -1;
  if (lastPart && lastPart.text[arrayAt] === '[') {
    const close = matchDelim(lastPart.text, arrayAt, '[', ']');
    const inner = close > arrayAt ? topLevelArgs(lastPart.text.slice(arrayAt + 1, close)).filter((a) => a.text.trim()).pop() : undefined;
    if (inner) parts[parts.length - 1] = { text: inner.text, start: lastPart.start + arrayAt + 1 + inner.start };
    else parts.pop();
  }
  const handler = parts[parts.length - 1];
  if (!handler) return [];
  const text = handler.text;
  // A `function` is the handler's own only when it opens the argument —
  // directly, or inside wrapper calls (`asyncHandler(function …)`); then its
  // body starts after its parameter list, not after an arrow inside it
  // (`items.map((i) => …)`). A `function` anywhere else (a default parameter,
  // a wrapper's options object) is not the handler.
  let arrowAt = text.indexOf('=>');
  const opening = /^\s*(?:[A-Za-z_$][\w$.]*\s*\(\s*)*(?:async\s+)?function\b[^(]*\(/.exec(text);
  let fnAt = opening ? opening[0].lastIndexOf('function') : -1;
  if (fnAt >= 0) {
    // Inside a wrapper, a `function` followed by an arrow after its body is a
    // callback argument (`withErrors(function onErr(e) {…}, async (req, res) => …)`):
    // the arrow is the handler.
    const fnBodyEnd = functionBodyEnd(text, fnAt);
    const insideWrapper = opening![0].slice(0, fnAt).includes('(');
    const laterArrow = fnBodyEnd >= 0 && insideWrapper ? text.indexOf('=>', fnBodyEnd) : -1;
    if (laterArrow >= 0) {
      arrowAt = laterArrow;
      fnAt = -1;
    } else if (insideWrapper && fnBodyEnd >= 0 && !/^[\s)]*$/.test(text.slice(fnBodyEnd + 1))) {
      // A callback followed by more arguments (`withErrors(function onErr(e)
      // {…}, ctrl.list)`) is not the handler.
      arrowAt = -1;
      fnAt = -1;
    } else {
      arrowAt = -1;
    }
  }

  if (arrowAt < 0 && fnAt < 0) {
    const handlerName = extractTailIdent(text.trim()) ?? extractTailIdent(text.slice(text.lastIndexOf(',') + 1).trim());
    return handlerName
      ? [{ fromNodeId, referenceName: handlerName, referenceKind: 'references', line, column: 0, filePath, language }]
      : [];
  }

  let bodyFrom = arrowAt + 2;
  if (arrowAt < 0) {
    const paramsOpen = text.indexOf('(', fnAt);
    const paramsClose = matchDelim(text, paramsOpen, '(', ')');
    bodyFrom = paramsClose > paramsOpen ? paramsClose + 1 : text.length;
  }
  const afterParams = text.slice(bodyFrom);
  let body = afterParams;
  let bodyStart = argsStart + handler.start + bodyFrom;
  const braceAt = afterParams.indexOf('{');
  if (braceAt >= 0 && afterParams.slice(0, braceAt).trim() === '') {
    const end = matchDelim(afterParams, braceAt, '{', '}');
    if (end > braceAt) {
      body = afterParams.slice(braceAt + 1, end);
      bodyStart += braceAt + 1;
    }
  }

  // Positions came from the blanked structure; the calls are read from `safe`
  // at the same offsets, so a call inside a template interpolation counts.
  const source = safe.slice(bodyStart, bodyStart + body.length);
  const refs = callRefs(safe, lineOf, bodyStart, source, fromNodeId, filePath, language);
  refs.push(...replyRefs(safe, lineOf, bodyStart, bodyStart + body.length, fromNodeId, filePath, language));
  return refs;
}
