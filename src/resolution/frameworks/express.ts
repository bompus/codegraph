/**
 * Express/Node.js Framework Resolver
 *
 * Handles Express and general Node.js patterns.
 */

import { importNamed } from '../imports-named';
import { Node } from '../../types';
import { FrameworkResolver, UnresolvedRef, ResolvedRef, ResolutionContext } from '../types';
import { stripCommentsForRegex } from '../strip-comments';
import { resolveImportPath } from '../import-resolver';
import { dependsOn } from './package-deps';
import { extractHttpRoutes } from './http-routing';
import { parseSourceTreeSync, TreeNode } from '../../extraction/parse-tree';
import { makeLineAt } from '../synth-utils';
import { escapeRegExp } from '../../utils';


function extractTailIdent(expr: string): string | null {
  const cleaned = expr.replace(/\s+/g, '').replace(/\(\)$/, '');
  const m = cleaned.match(/(?:\.|^)([A-Za-z_][A-Za-z0-9_]*)$/);
  return m ? m[1]! : null;
}

/** Read each call boundary once; regex cannot distinguish division from literals. */
function argumentEnds(source: string): Map<number, number> {
  const ends = new Map<number, number>();
  const tree = parseSourceTreeSync(source, 'tsx');
  if (!tree) return ends;
  try {
    const pending = [tree.rootNode];
    while (pending.length) {
      const node = pending.pop()!;
      if (node.type === 'arguments') ends.set(node.startIndex, node.endIndex - 1);
      pending.push(...node.namedChildren);
    }
    return ends;
  } finally { tree.delete(); }
}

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

/**
 * The calls an inline handler's body makes at their lexical positions, framework noise aside.
 * A member call keeps its receiver (`userService.find`, `c.text`) so it
 * resolves as one: bare, hono's `c.text('…')` matched its client's
 * `ClientResponse.text` 423 times. A member of an expression (`a.b().c(`)
 * names nothing this can follow.
 */
function handlerCalls(body: TreeNode): Array<{ name: string; start: number }> {
  const out: Array<{ name: string; start: number }> = [];
  const stack = [body];
  while (stack.length) {
    const node = stack.pop()!;
    if (node.type === 'call_expression' || node.type === 'new_expression') {
      const callee = node.childForFieldName(node.type === 'new_expression' ? 'constructor' : 'function');
      const name = callee?.text.replace(/\s|\?/g, '') ?? '';
      const method = name.split('.').at(-1)!;
      if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(name)
          && !RESERVED_CALLS.has(method)) {
        out.push({ name, start: callee!.startIndex });
      }
    }
    const children = node.namedChildren;
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!);
  }
  return out;
}

/**
 * The replies an inline handler makes — `res.status(404).json({…})`,
 * `res.json(user)`, `reply.send(…)`, `ctx.body = …` aside — as references the
 * Steps view's effect table reads at their own line and column. The body's
 * plain calls above skip these names as framework noise on purpose (they are
 * not the business flow); for the endpoint's contract they are the point.
 */
const REPLY_CALL = /\b(res|response|reply|rep|ctx)\s*\.\s*(?:[A-Za-z_$][\w$]*\s*\([^()]*\)\s*\.\s*)*([A-Za-z_$][\w$]*)\s*\(/g;
export function replyRefs(safe: string, lineOf: (at: number) => number, bodyStart: number, bodyEnd: number, fromNodeId: string, filePath: string, language: 'typescript' | 'javascript' | 'tsx' | 'jsx'): UnresolvedRef[] {
  const out: UnresolvedRef[] = [];
  const body = safe.slice(bodyStart, bodyEnd);
  REPLY_CALL.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = REPLY_CALL.exec(body)) !== null) {
    const at = bodyStart + m.index;
    out.push({
      fromNodeId,
      referenceName: `${m[1]}.${m[2]}`,
      referenceKind: 'calls',
      line: lineOf(at),
      column: at - (safe.lastIndexOf('\n', at - 1) + 1),
      filePath,
      language,
    });
  }
  return out;
}

/** A file that imports Elysia or makes an instance. Its routes are the Elysia reader's (elysia.ts), which sees the prefix of the group around each. */
const ELYSIA_APP_FILE = /\bfrom\s*['"]elysia['"]|\brequire\s*\(\s*['"]elysia['"]\s*\)|\bnew\s+Elysia\b/;

/** The receivers every file registers routes on by name alone, as Express's own guide writes them. */
const NAMED_RECEIVERS: ReadonlySet<string> = new Set(['app', 'router']);

/** A module whose export is Express itself, or (`express-promise-router`) the router factory. */
const EXPRESS_MODULE = /(['"])(express|express-promise-router)\1/g;

/**
 * The arguments of a call that makes an app or a router, `()`, `({ mergeParams:
 * true })` or `(options)`, where the call is the whole value: what follows is
 * no member of it and no call of it (`express.Router().stack` and
 * `request(express()).get('/x')` bind something else).
 */
const FACTORY_ARGS = String.raw`\(\s*(?:\{[^{}]*\}|[\w$.]+)?\s*\)(?!\s*[.\[(])`;
/** After `Router`, or a name it is imported under: the call, or `)(…)` closing a compiled `(0, x.Router)`. */
const ROUTER_CALLED = new RegExp(String.raw`^\s*(\))?\s*${FACTORY_ARGS}`);
/** After `express`, or a name it is imported under; `.default` is what a compiled default import reads. */
const EXPRESS_CALLED = new RegExp(String.raw`^(?:\s*\.\s*default)?\s*(\))?\s*${FACTORY_ARGS}`);
/** After a `require` of the module: `require('express')()`, `require('express').Router()`. */
const REQUIRE_CALLED = new RegExp(String.raw`^\s*(\.\s*Router\s*)?${FACTORY_ARGS}`);

/** The types that are an Express app or router, with or without the namespace they are read through. */
const ROUTER_TYPES: ReadonlySet<string> = new Set(['Router', 'IRouter', 'Express', 'Application']);
const ROUTER_TYPE_WORD = /(?<![\w$])(?:Router|IRouter|Express|Application)(?![\w$])/;
/** What `import('express').Router` is written with before the type's own name. */
const INLINE_EXPRESS_IMPORT = /(?<![\w$.])import\s*\(\s*(['"])express(?:-[\w-]+)?\1\s*\)\s*\.\s*$/;
/**
 * The same in JSDoc: `@param {import('express').Router} api`, and `@type
 * {express.Application}` over a declaration, a class field, `this.web = …` or
 * a parameter, whatever other tags the comment has.
 */
const JSDOC_PARAM = /@param\s*\{([^{}\n]*)\}\s*\[?\s*([A-Za-z_$][\w$]*)/g;
const JSDOC_TYPE = /@type\s*\{([^{}\n]*)\}(?:(?!\*\/)[\s\S]){0,400}\*\/\s*(?:(?:export\s+)?(?:const|let|var)\s+|(?:static\s+)?(?:this\s*\.\s*)?(?=[\w$]+[ \t]*(?:=(?![=>])|[;,)}\r\n])))([A-Za-z_$][\w$]*)/g;

/** How far around a word its binding or its arguments are looked for. */
const NEAR = 240;

/** White space as a regular expression's `\s` reads it, the common characters first. */
const isSpace = (c: string | undefined): boolean =>
  c === ' ' || c === '\n' || c === '\t' || c === '\r' || (c !== undefined && (c === '\f' || c === '\v' || c > '\u007f') && /\s/.test(c));
const isNameChar = (c: string | undefined): boolean =>
  c !== undefined && ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c === '_' || c === '$');

/** The offset after the last character before `at` that is not white space. */
function codeEndBefore(text: string, at: number): number {
  while (at > 0 && isSpace(text[at - 1])) at--;
  return at;
}

/** The name that ends at `end`, or null: `routes` of `routes.get(`, nothing of `request(app).get(`. */
function nameEndingAt(text: string, end: number): { name: string; start: number } | null {
  let start = end;
  while (start > 0 && isNameChar(text[start - 1])) start--;
  return start < end && !(text[start]! >= '0' && text[start]! <= '9') ? { name: text.slice(start, end), start } : null;
}

/**
 * Where the dotted names a word is read through begin: the `express` of
 * `express.Router`, the `_express` of `_express.default.Router`; `at` itself
 * for a bare word, and -1 when it is a member of something that is no name
 * (`require('express').Router`, `make().Router`).
 */
function chainStart(text: string, at: number): number {
  for (;;) {
    const dot = codeEndBefore(text, at) - 1;
    if (text[dot] !== '.') return at;
    const owner = nameEndingAt(text, codeEndBefore(text, dot));
    if (!owner) return -1;
    at = owner.start;
  }
}

/**
 * What an expression is assigned to, read from the text that ends where it
 * starts: `const a = `, `this.b = `, `c: Router = `, a default parameter, and
 * each name of `var d = module.exports = `. A comparison (`===`, `<=`) binds
 * nothing. Most expressions are bound to nothing, which the few characters
 * before them say (ASSIGNED) without the longer look for the name.
 */
const ASSIGNED = /(?<![=!<>+\-*/%&|^~?])=\s*(?:(?:await|new)\s+)*$/;
const BOUND_NAME = /([A-Za-z_$][\w$]*)\s*(?:[?!]?\s*:[^=;,(){}\n]{1,80})?\s*(?<![=!<>+\-*/%&|^~?])=\s*(?:(?:await|new)\s+)*$/;
function boundNames(text: string, at: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < 3; i++) {
    if (!ASSIGNED.test(text.slice(Math.max(0, at - 64), at))) break;
    const from = Math.max(0, at - NEAR);
    const bound = BOUND_NAME.exec(text.slice(from, at));
    if (!bound) break;
    out.push(bound[1]!);
    // On to the name before it, past the object this one is a member of.
    at = chainStart(text, from + bound.index);
    if (at < 0) break;
  }
  return out;
}

/** Every place a file writes `express`, `Router` or one of the types, under the names it imports them as. */
function routerWords(expressNames: ReadonlySet<string>, routerNames: ReadonlySet<string>, typeNames: ReadonlySet<string> = ROUTER_TYPES): RegExp {
  const words = new Set([...typeNames, ...expressNames, ...routerNames]);
  return new RegExp(String.raw`(?<![\w$])(?:${[...words].map(escapeRegExp).join('|')})(?![\w$])`, 'g');
}
const ROUTER_WORDS = routerWords(new Set(['express']), new Set(['Router']));

/**
 * The names a file registers routes on (#3473): `app` and `router` as ever,
 * and every name the file shows to be an Express app or router —
 *
 *   const routes = Router();                 export const users = express.Router({ mergeParams: true });
 *   this.http = express();                   var admin = module.exports = express.Router();
 *   function register(api: Router) {…}       export default (web: express.Application) => {…}
 *   (a JSDoc `@param {import('express').Router} api` in JavaScript)
 *
 * — under whatever `express` and `Router` are imported as, and as TypeScript
 * and Babel compile them (`(0, express_1.Router)()`, `express_1.default()`).
 * A receiver the file says nothing about stays no route: `client.get('/users',
 * config)` is a request and `cache.delete('/k', x)` a cache, and reading
 * either as a route would also hide a real request from the cross-tier pass.
 * So a router made in another file and imported under another name is not
 * found here.
 *
 * Read once per file, and only at the places the module's name, `express`,
 * `Router` or one of four type names is written: a file with none of them
 * costs three substring searches, and each place costs a look at the
 * characters beside it unless it is a call or a type.
 */
function routeReceivers(safe: string, content: string): ReadonlySet<string> {
  if (!content.includes('Router') && !content.includes('xpress') && !content.includes('Application')) return NAMED_RECEIVERS;
  const receivers = new Set(NAMED_RECEIVERS);
  const expressNames = new Set(['express']);
  const routerNames = new Set(['Router']);
  const typeNames = new Set(ROUTER_TYPES);

  // The names the module is imported under, and what is made straight from a `require` of it.
  EXPRESS_MODULE.lastIndex = 0;
  for (let m: RegExpExecArray | null; (m = EXPRESS_MODULE.exec(safe)) !== null; ) {
    // An import's `from '…'` or a `require('…')`, by the characters before the quote.
    const quote = codeEndBefore(safe, m.index);
    const isImport = safe.startsWith('from', quote - 4);
    if (!isImport && safe[quote - 1] !== '(') continue;
    const isExpress = m[2] === 'express';
    const made = isExpress ? expressNames : routerNames;
    const from = Math.max(0, m.index - 2 * NEAR);
    const lead = safe.slice(from, m.index);
    if (isImport) {
      const imported = /\bimport\s+(?:type\s+)?([^;'"()]*?)\s*\bfrom\s*$/.exec(lead);
      if (!imported) continue;
      const clause = imported[1]!;
      const whole = /^([A-Za-z_$][\w$]*)\s*(?:,|$)/.exec(clause) ?? /\*\s*as\s+([A-Za-z_$][\w$]*)/.exec(clause);
      if (whole) made.add(whole[1]!);
      const named = isExpress ? /\{([^{}]*)\}/.exec(clause) : null;
      if (named) {
        for (const alias of named[1]!.matchAll(/(?:^|,)\s*(?:type\s+)?(\w+)\s+as\s+([A-Za-z_$][\w$]*)/g)) {
          if (alias[1] === 'Router') routerNames.add(alias[2]!);
          if (alias[1] === 'default') expressNames.add(alias[2]!);
          if (ROUTER_TYPES.has(alias[1]!)) typeNames.add(alias[2]!);
        }
      }
      continue;
    }
    const required = /\brequire\s*\(\s*$/.exec(lead);
    let rest = safe.slice(m.index + m[0].length, m.index + m[0].length + NEAR);
    const closed = required ? /^\s*\)/.exec(rest) : null;
    if (!required || !closed) continue;
    let at = from + required.index;
    rest = rest.slice(closed[0].length);
    // What a compiler wraps it in: `__importDefault(require("express"))`.
    const wrapper = /(?<![\w$.])[A-Za-z_$][\w$.]*\s*\(\s*$/.exec(lead.slice(0, required.index));
    const wrapperClosed = wrapper ? /^\s*\)/.exec(rest) : null;
    if (wrapper && wrapperClosed) {
      at = from + wrapper.index;
      rest = rest.slice(wrapperClosed[0].length);
    }
    const call = REQUIRE_CALLED.exec(rest);
    if (call) {
      // `require('express')()`, `require('express').Router()`, `require('express-promise-router')()`.
      if (isExpress || !call[1]) for (const name of boundNames(safe, at)) receivers.add(name);
    } else if (/^\s*\.\s*Router(?![\w$]|\s*[.(])/.test(rest)) {
      if (isExpress) for (const name of boundNames(safe, at)) routerNames.add(name);
    } else if (!/^\s*[.(\[]/.test(rest)) {
      for (const name of boundNames(safe, at)) made.add(name);
      const destructured = isExpress ? /\{([^{}]*)\}\s*=\s*$/.exec(safe.slice(from, at)) : null;
      if (destructured) {
        for (const alias of destructured[1]!.matchAll(/(?:^|,)\s*Router\s*:\s*([A-Za-z_$][\w$]*)/g)) routerNames.add(alias[1]!);
      }
    }
  }

  const plain = expressNames.size === 1 && routerNames.size === 1 && typeNames.size === ROUTER_TYPES.size;
  const words = plain ? ROUTER_WORDS : routerWords(expressNames, routerNames, typeNames);
  words.lastIndex = 0;
  for (let m: RegExpExecArray | null; (m = words.exec(safe)) !== null; ) {
    const word = m[0];
    const end = m.index + word.length;
    let next = end;
    while (isSpace(safe[next])) next++;
    const after = safe[next];
    // Written as a type, `api: Router` or `web?: express.Application`: the
    // name before the colon is of that type.
    let type = after !== '.' && typeNames.has(word) ? chainStart(safe, m.index) : -1;
    if (type < 0 && after !== '.' && typeNames.has(word)) {
      const from = Math.max(0, m.index - NEAR);
      const inline = INLINE_EXPRESS_IMPORT.exec(safe.slice(from, m.index));
      if (inline) type = from + inline.index;
    }
    const colon = type < 0 ? -1 : codeEndBefore(safe, type) - 1;
    if (colon >= 0 && safe[colon] === ':') {
      let nameEnd = codeEndBefore(safe, colon);
      if (safe[nameEnd - 1] === '?' || safe[nameEnd - 1] === '!') nameEnd = codeEndBefore(safe, nameEnd - 1);
      const typed = nameEndingAt(safe, nameEnd);
      if (typed) receivers.add(typed.name);
    }
    // Called: what the call is bound to is an app or a router. `Router` is
    // called through any names (`express.Router`, `_express.default.Router`);
    // a name it or `express` is imported under is called bare.
    const makesRouter = routerNames.has(word);
    if (!makesRouter && !expressNames.has(word)) continue;
    if (after !== '(' && after !== ')' && (makesRouter || after !== '.')) continue;
    let at = word === 'Router' ? chainStart(safe, m.index) : safe[codeEndBefore(safe, m.index) - 1] === '.' ? -1 : m.index;
    if (at < 0) continue;
    const call = (makesRouter ? ROUTER_CALLED : EXPRESS_CALLED).exec(safe.slice(end, end + NEAR));
    if (!call) continue;
    if (call[1]) {
      // The `)` closes a compiled `(0, express_1.Router)`.
      const compiled = /\(\s*0\s*,\s*$/.exec(safe.slice(Math.max(0, at - 12), at));
      if (!compiled) continue;
      at -= compiled[0].length;
    }
    for (const name of boundNames(safe, at)) receivers.add(name);
  }

  if (content.includes('@param') || content.includes('@type')) {
    for (const doc of [JSDOC_PARAM, JSDOC_TYPE]) {
      doc.lastIndex = 0;
      for (let m: RegExpExecArray | null; (m = doc.exec(content)) !== null; ) {
        if (ROUTER_TYPE_WORD.test(m[1]!)) receivers.add(m[2]!);
      }
    }
  }
  return receivers;
}

export const expressResolver: FrameworkResolver = {
  name: 'express',
  languages: ['javascript', 'typescript'],

  detect(context: ResolutionContext): boolean {
    // Express in a package.json — the root's, or a workspace's (`backend/`, `apps/api/`).
    if (dependsOn(context, 'express', 'fastify', 'koa', 'hapi', '@hapi/hapi')) return true;

    // Check for common Express patterns
    const allFiles = context.getAllFiles();
    for (const file of allFiles) {
      if (
        file.includes('routes') ||
        file.includes('controllers') ||
        file.includes('middleware')
      ) {
        const content = context.readFile(file);
        if (content && (content.includes('express') || content.includes('app.get') || content.includes('router.get'))) {
          return true;
        }
      }
    }

    return false;
  },

  resolve(ref: UnresolvedRef, context: ResolutionContext): ResolvedRef | null {
    // A JS/TS module reaches another file's middleware, controller or service
    // only through an `import` / `require` — the import resolver's — never by
    // name: SvelteKit's remote functions' `validate(arg)` went to the config
    // loader's `validate` in another package. The patterns below stay for the
    // file's own declarations.
    const sameFile = (id: string | null): string | null =>
      id !== null && context.getNodeById?.(id)?.filePath === ref.filePath
        && (ref.referenceKind !== 'calls' || (context.isNameCandidateVisible?.(id, ref) ?? true)) ? id : null;
    // Pattern 1: Middleware references
    if (isMiddlewareName(ref.referenceName)) {
      const result = sameFile(resolveMiddleware(ref.referenceName, context, ref.filePath));
      if (result) {
        return {
          original: ref,
          targetNodeId: result,
          confidence: 0.8,
          resolvedBy: 'framework',
        };
      }
    }

    // Pattern 2: Controller method references
    const controllerMatch = ref.referenceName.match(/^(\w+)Controller\.(\w+)$/);
    if (controllerMatch) {
      const [, controller, method] = controllerMatch;
      const result = sameFile(resolveControllerMethod(controller!, method!, context));
      if (result) {
        return {
          original: ref,
          targetNodeId: result,
          confidence: 0.85,
          resolvedBy: 'framework',
        };
      }
    }

    // Pattern 3: Service/helper references
    const serviceMatch = ref.referenceName.match(/^(\w+)(Service|Helper|Utils?)\.(\w+)$/);
    if (serviceMatch) {
      const [, name, suffix, method] = serviceMatch;
      const result = sameFile(resolveServiceMethod(name! + suffix!, method!, context));
      if (result) {
        return {
          original: ref,
          targetNodeId: result,
          confidence: 0.8,
          resolvedBy: 'framework',
        };
      }
    }

    return null;
  },

  extract(filePath, content) {
    if (!/\.(m?js|tsx?|cjs)$/.test(filePath)) return { nodes: [], references: [] };
    const nodes: Node[] = [];
    const references: UnresolvedRef[] = [];
    const now = Date.now();
    const lang = detectLanguage(filePath);
    const safe = stripCommentsForRegex(content, lang);
    if (ELYSIA_APP_FILE.test(safe)) return { nodes, references };
    let callEnds: Map<number, number> | undefined;
    const endOfCall = (open: number): number => (callEnds ??= argumentEnds(safe)).get(open) ?? -1;
    const foreignCalls = extractHttpRoutes(filePath, content).callStarts;
    // Match the route head up to the first arg: receiver.METHOD('/path',
    // (NOT the whole call — handlers are often inline arrows whose `)`/`{}` the
    // old single-regex couldn't span, so inline-handler routes connected to nothing.)
    // The scan stops at each such member call and reads its receiver back from
    // the dot: a name the file registers routes on (routeReceivers). `app` and
    // `router` also count behind a `$` (`$app`), as they always have.
    const lineOf = makeLineAt(safe, 1);
    const receivers = routeReceivers(safe, content);
    const registers = (name: string): boolean =>
      receivers.has(name) || NAMED_RECEIVERS.has(name.slice(name.lastIndexOf('$') + 1));
    const head = /\.\s*(get|post|put|patch|delete|all|use)\s*\(\s*['"]([^'"]+)['"]\s*,/g;
    let match: RegExpExecArray | null;
    while ((match = head.exec(safe)) !== null) {
      const receiver = nameEndingAt(safe, codeEndBefore(safe, match.index));
      if (!receiver || foreignCalls.has(receiver.start) || !registers(receiver.name)) continue;
      const method = match[1]!;
      const routePath = match[2]!;
      if (method === 'use' && !routePath.startsWith('/')) continue;
      const line = lineOf(receiver.start);
      const routeNode: Node = {
        id: `route:${filePath}:${line}:${method.toUpperCase()}:${routePath}`,
        kind: 'route',
        name: `${method.toUpperCase()} ${routePath}`,
        qualifiedName: `${filePath}::${method.toUpperCase()}:${routePath}`,
        filePath,
        startLine: line,
        endLine: line,
        startColumn: 0,
        endColumn: match.index + match[0].length - receiver.start,
        language: lang,
        updatedAt: now,
      };
      nodes.push(routeNode);

      // The full argument list = balanced parens from the route call's open paren.
      const openParen = safe.indexOf('(', match.index);
      const closeParen = openParen >= 0 ? endOfCall(openParen) : -1;
      const args = closeParen > openParen ? safe.slice(openParen + 1, closeParen) : '';
      const inline = inlineHandlerBody(args, filePath.endsWith('.tsx') ? 'tsx' : lang);

      if (inline) {
        // Inline handler (`router.post('/x', async (req,res) => {…})`,
        // `app.get('/x', function (req, res) {…})`). It is anonymous, so its
        // body — the actual request→service flow — would be lost. Attribute the
        // body's calls to the route node as `calls` edges so
        // `trace(route, service)` connects.
        const bodyStart = openParen + 1 + inline.start;
        for (const call of inline.calls) {
          const at = openParen + 1 + call.start;
          references.push({
            fromNodeId: routeNode.id,
            referenceName: call.name,
            referenceKind: 'calls',
            line: lineOf(at),
            column: at - (safe.lastIndexOf('\n', at - 1) + 1),
            filePath,
            language: lang,
          });
        }
        references.push(...replyRefs(safe, lineOf, bodyStart, bodyStart + inline.body.length, routeNode.id, filePath, lang));
      } else {
        // Named handler: the LAST comma-separated arg (earlier ones are middleware).
        const handler = handlerName(args);
        if (handler) {
          references.push({
            fromNodeId: routeNode.id,
            referenceName: handler,
            referenceKind: 'references',
            line,
            column: 0,
            filePath,
            language: lang,
          });
        }
      }
    }
    // The chained form: `router.route('/:id').get(getProduct).put(protect, updateProduct)`
    // — one path, several methods, each with its own handler. One route node
    // per method, at the line of its `.method(`, bound like the plain form.
    const chainHead = /\.\s*route\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
    while ((match = chainHead.exec(safe)) !== null) {
      const receiver = nameEndingAt(safe, codeEndBefore(safe, match.index));
      if (!receiver || foreignCalls.has(receiver.start) || !registers(receiver.name)) continue;
      const routePath = match[1]!;
      let at = match.index + match[0].length;
      for (;;) {
        const link = /^\s*\.\s*(get|post|put|patch|delete|all)\s*\(/.exec(safe.slice(at, at + 64));
        if (!link) break;
        const openParen = at + link[0].length - 1;
        const closeParen = endOfCall(openParen);
        if (closeParen < 0) break;
        const method = link[1]!;
        const line = lineOf(openParen);
        const args = safe.slice(openParen + 1, closeParen);
        const routeNode: Node = {
          id: `route:${filePath}:${line}:${method.toUpperCase()}:${routePath}`,
          kind: 'route',
          name: `${method.toUpperCase()} ${routePath}`,
          qualifiedName: `${filePath}::${method.toUpperCase()}:${routePath}`,
          filePath,
          startLine: line,
          endLine: line,
          startColumn: 0,
          endColumn: link[0].length,
          language: lang,
          updatedAt: now,
        };
        nodes.push(routeNode);
        const inline = inlineHandlerBody(args, filePath.endsWith('.tsx') ? 'tsx' : lang);
        if (inline) {
          for (const call of inline.calls) {
            const at = openParen + 1 + call.start;
            references.push({ fromNodeId: routeNode.id, referenceName: call.name, referenceKind: 'calls', line: lineOf(at), column: at - (safe.lastIndexOf('\n', at - 1) + 1), filePath, language: lang });
          }
          const bodyStart = openParen + 1 + inline.start;
          references.push(...replyRefs(safe, lineOf, bodyStart, bodyStart + inline.body.length, routeNode.id, filePath, lang));
        } else {
          const handler = handlerName(args);
          if (handler) {
            references.push({ fromNodeId: routeNode.id, referenceName: handler, referenceKind: 'references', line, column: 0, filePath, language: lang });
          }
        }
        at = closeParen + 1;
      }
    }
    return { nodes, references };
  },

  /**
   * Cross-file finalization for mounts. A router's routes are written
   * relative to where it is mounted —
   *
   *   app.use('/api', routes)            // app.js
   *   router.use('/users', usersRouter)  // routes/index.js
   *   router.post('/', createUser)       // routes/users.js  → POST /api/users
   *
   * — and per-file `extract()` can only see `POST /`. This pass reads every
   * `X.use('/prefix', …, router)` whose last argument names a router file
   * (an import, or an inline `require('./x')`), composes the prefixes down
   * the mount tree, and renames the routes of each mounted file to the path
   * a request actually takes. A file mounted at two different prefixes is
   * left alone: one name cannot be two paths.
   *
   * The route node's `id` and `qualifiedName` are preserved (`qualifiedName`
   * still encodes the in-file `METHOD:path`), so the pass is idempotent on
   * every sync, exactly as the NestJS `RouterModule` pass is.
   */
  postExtract(context: ResolutionContext): Node[] {
    const files = context.getAllFiles().filter((f) => /\.(m?js|tsx?|cjs)$/.test(f));
    const mounts = new Map<string, Array<{ prefix: string; target: string }>>();
    for (const file of files) {
      // Most files mount nothing: look for `.use(` before decoding the file.
      if (context.fileContains && !context.fileContains(file, '.use(')) continue;
      const content = context.readFile(file);
      if (!content || !content.includes('.use(')) continue;
      const lang = detectLanguage(file);
      const safe = stripCommentsForRegex(content, lang);
      let callEnds: Map<number, number> | undefined;
      const endOfCall = (open: number): number => (callEnds ??= argumentEnds(safe)).get(open) ?? -1;
      const mount = /\b[A-Za-z_$][\w$]*\.use\s*\(\s*(['"`])(\/[^'"`]*)\1\s*,/g;
      let m: RegExpExecArray | null;
      while ((m = mount.exec(safe)) !== null) {
        const open = safe.indexOf('(', m.index);
        const close = open >= 0 ? endOfCall(open) : -1;
        if (close < 0) continue;
        const args = splitTopLevel(safe.slice(open + 1, close));
        const last = args[args.length - 1]?.trim() ?? '';
        const target = mountTarget(last, safe, file, lang, context);
        if (!target || target === file) continue;
        const list = mounts.get(file) ?? [];
        list.push({ prefix: m[2]!, target });
        mounts.set(file, list);
      }
    }
    if (mounts.size === 0) return [];

    // Compose prefixes down the mount tree until nothing changes; a file
    // reached at two different paths is ambiguous and dropped.
    let prefixOf = new Map<string, string>();
    for (let round = 0; round < 8; round++) {
      const next = new Map<string, string>();
      const ambiguous = new Set<string>();
      for (const [file, list] of mounts) {
        const base = prefixOf.get(file) ?? '';
        for (const { prefix, target } of list) {
          const full = joinPaths(base, prefix);
          const seen = next.get(target);
          if (seen !== undefined && seen !== full) ambiguous.add(target);
          else next.set(target, full);
        }
      }
      for (const a of ambiguous) next.delete(a);
      let changed = next.size !== prefixOf.size;
      if (!changed) for (const [k, v] of next) if (prefixOf.get(k) !== v) changed = true;
      prefixOf = next;
      if (!changed) break;
    }

    const updates: Node[] = [];
    for (const [file, prefix] of prefixOf) {
      if (prefix === '' || prefix === '/') continue;
      for (const route of context.getNodesInFile(file)) {
        if (route.kind !== 'route') continue;
        const sep = route.qualifiedName.indexOf('::');
        if (sep < 0) continue;
        const colon = route.qualifiedName.indexOf(':', sep + 2);
        if (colon < 0) continue;
        const method = route.qualifiedName.slice(sep + 2, colon);
        const original = route.qualifiedName.slice(colon + 1);
        if (!original.startsWith('/')) continue;
        const name = `${method} ${joinPaths(prefix, original)}`;
        if (name !== route.name) updates.push({ ...route, name });
      }
    }
    return updates;
  },
};

/** Top-level comma split of an argument list, strings and brackets respected. */
function splitTopLevel(args: string): string[] {
  const prefix = '__route(';
  const tree = parseSourceTreeSync(`${prefix}${args})`, 'tsx');
  if (!tree) return [];
  try {
    const call = tree.rootNode.namedChildren[0]?.namedChildren[0];
    const values = call?.childForFieldName('arguments')?.namedChildren.filter((n) => n.type !== 'comment') ?? [];
    const parts: string[] = [];
    let start = 0;
    for (const value of values.slice(0, -1)) {
      const comma = args.indexOf(',', value.endIndex - prefix.length);
      if (comma < 0) return [];
      parts.push(args.slice(start, comma));
      start = comma + 1;
    }
    const last = values.at(-1);
    if (last) parts.push(args.slice(start, last.endIndex - prefix.length));
    return parts;
  } finally { tree.delete(); }
}

function handlerName(args: string): string | null {
  const parts = splitTopLevel(args).map((s) => s.trim()).filter(Boolean);
  while (parts.length > 1 && parts.at(-1)!.startsWith('{')) parts.pop();
  let last = parts.at(-1);
  if (last?.startsWith('[') && last.endsWith(']')) last = splitTopLevel(last.slice(1, -1)).at(-1)?.trim();
  return last ? extractTailIdent(last) : null;
}

/**
 * The body of a handler written inline as a registration's LAST argument — an
 * arrow (`async (req, res) => {…}`, `req => …`) or a function expression
 * (`function (req, res) {…}`, the form Express's own examples use), bare or
 * inside a wrapper call (`asyncHandler(async (req, res) => {…})`). `start` is
 * the body's offset into `args`. Null when the last argument names a handler
 * instead: an inline middleware before a named handler is not the handler.
 */
function inlineHandlerBody(args: string, language: 'javascript' | 'typescript' | 'tsx'): { body: string; start: number; calls: Array<{ name: string; start: number }> } | null {
  // A trailing comma (Prettier's default) leaves an empty last part.
  const parts = splitTopLevel(args);
  while (parts.length > 1 && (!parts.at(-1)!.trim() || /^\s*\{/.test(parts.at(-1)!))) parts.pop();
  const retainedEnd = parts.join(',').length;
  let lastStart = retainedEnd;
  let last = '';
  for (let i = parts.length - 1, end = retainedEnd; i >= 0; i--) {
    const start = end - parts[i]!.length;
    if (parts[i]!.trim() !== '') {
      last = parts[i]!;
      lastStart = start;
      break;
    }
    end = start - 1;
  }
  if (!last) return null;
  const tree = parseSourceTreeSync(`(${last})`, language);
  if (!tree) return null;
  try {
    if (tree.rootNode.hasError) return null;
    let handler: TreeNode | null = tree.rootNode.namedChildren[0]?.namedChildren[0] ?? null;
    const unwrap = (node: TreeNode | null): TreeNode | null => {
      while (node?.type === 'parenthesized_expression') node = node.namedChildren[0] ?? null;
      return node;
    };
    const inline = (node: TreeNode | null): boolean =>
      !!node && ['arrow_function', 'function_expression', 'generator_function'].includes(node.type);
    handler = unwrap(handler);
    while (handler?.type === 'call_expression') {
      handler = unwrap(handler.childForFieldName('arguments')?.namedChildren.filter((node) => node.type !== 'comment').at(-1) ?? null);
    }
    if (!inline(handler)) return null;
    const body = handler!.childForFieldName('body');
    if (!body) return null;
    const block = body.type === 'statement_block';
    // The synthetic opening parenthesis adds one character to each position.
    const start = body.startIndex - 1 + (block ? 1 : 0);
    const end = body.endIndex - 1 - (block ? 1 : 0);
    return { body: last.slice(start, end), start: lastStart + start,
      calls: handlerCalls(body).map((call) => ({ name: call.name, start: lastStart + call.start - 1 })) };
  } finally {
    tree.delete();
  }
}

/** `/api` + `/users` → `/api/users`; `/api/` + `/` → `/api`. */
export function joinPaths(prefix: string, path: string): string {
  const a = prefix.replace(/\/+$/, '');
  const b = path.replace(/^\/+/, '');
  const joined = b ? `${a}/${b}` : a;
  return joined === '' ? '/' : joined;
}

/**
 * The file a mount's last argument names: an inline `require('./x')`, an
 * identifier imported from a project file, or one bound to `require('./x')`
 * in the same file. `x.default` / `x.router` count as `x`.
 */
function mountTarget(expr: string, safe: string, file: string, lang: 'typescript' | 'javascript', context: ResolutionContext): string | null {
  const inline = /^require\s*\(\s*(['"])([^'"]+)\1\s*\)(?:\.\w+)?$/.exec(expr);
  if (inline) return resolveImportPath(inline[2]!, file, lang, context);
  const ident = /^([A-Za-z_$][\w$]*)(?:\.(?:default|router|routes))?$/.exec(expr);
  if (!ident) return null;
  const name = ident[1]!;
  const mapping = importNamed(context.getImportMappings(file, lang), name);
  if (mapping) return resolveImportPath(mapping.source, file, lang, context);
  const required = new RegExp(`\\b(?:const|let|var)\\s+${name.replace(/\$/g, '\\$')}\\s*=\\s*require\\s*\\(\\s*(['"])([^'"]+)\\1\\s*\\)`).exec(safe);
  return required ? resolveImportPath(required[2]!, file, lang, context) : null;
}

/**
 * Check if a name looks like middleware
 */
function isMiddlewareName(name: string): boolean {
  const middlewarePatterns = [
    /^auth$/i,
    /^authenticate$/i,
    /^authorization$/i,
    /^validate/i,
    /^sanitize/i,
    /^rateLimit/i,
    /^cors$/i,
    /^helmet$/i,
    /^logger$/i,
    /^errorHandler$/i,
    /^notFound$/i,
    /Middleware$/i,
  ];

  return middlewarePatterns.some((p) => p.test(name));
}

/** Node kinds a middleware can be declared as. */
const MIDDLEWARE_KINDS: ReadonlySet<string> = new Set(['function', 'method', 'variable', 'constant', 'class']);

function resolveMiddleware(
  name: string,
  context: ResolutionContext,
  fromFile?: string,
): string | null {
  // Try exact name first — the calling file's own first. A middleware is a
  // declaration (a function, a value, a class), never the file's import of a
  // package (`import cors from 'cors'`) nor a heading or a module node.
  const candidates = context.getNodesByName(name)
    .filter((n) => MIDDLEWARE_KINDS.has(n.kind))
    .sort((a, b) => Number(b.filePath === fromFile) - Number(a.filePath === fromFile));
  const match = candidates.find((n) =>
    n.kind !== 'field' &&
    (n.name.toLowerCase() === name.toLowerCase() ||
    n.name.toLowerCase() === name.replace(/Middleware$/i, '').toLowerCase())
  );
  if (match) return match.id;

  // Try without Middleware suffix
  const baseName = name.replace(/Middleware$/i, '');
  if (baseName !== name) {
    const baseCandidates = context.getNodesByName(baseName).filter((n) => MIDDLEWARE_KINDS.has(n.kind));
    const MIDDLEWARE_DIRS = ['/middleware/', '/middlewares/'];
    const preferred = baseCandidates.filter((n) =>
      MIDDLEWARE_DIRS.some((d) => n.filePath.includes(d))
    );
    if (preferred.length > 0) return preferred[0]!.id;
    if (baseCandidates.length > 0) return baseCandidates[0]!.id;
  }

  return null;
}

/**
 * Resolve controller method using name-based lookup
 */
function resolveControllerMethod(
  controller: string,
  method: string,
  context: ResolutionContext
): string | null {
  // Look for the method name directly
  const methodCandidates = context.getNodesByName(method);
  const methodNodes = methodCandidates.filter(
    (n) => (n.kind === 'method' || n.kind === 'function') &&
      n.filePath.toLowerCase().includes(controller.toLowerCase())
  );

  if (methodNodes.length > 0) return methodNodes[0]!.id;

  // Fall back: look for controller class, then find the method in its file
  const controllerName = controller + 'Controller';
  const controllerCandidates = context.getNodesByName(controllerName);
  for (const ctrl of controllerCandidates) {
    const nodesInFile = context.getNodesInFile(ctrl.filePath);
    const methodNode = nodesInFile.find(
      (n) => (n.kind === 'method' || n.kind === 'function') && n.name === method
    );
    if (methodNode) return methodNode.id;
  }

  return null;
}

/**
 * Resolve service/helper method using name-based lookup
 */
function resolveServiceMethod(
  serviceName: string,
  method: string,
  context: ResolutionContext
): string | null {
  // Look for the method in files matching the service name
  const methodCandidates = context.getNodesByName(method);
  const stripped = serviceName.replace(/(Service|Helper|Utils?)$/i, '').toLowerCase();
  const methodNodes = methodCandidates.filter(
    (n) => (n.kind === 'method' || n.kind === 'function') &&
      n.filePath.toLowerCase().includes(stripped)
  );

  if (methodNodes.length > 0) return methodNodes[0]!.id;

  return null;
}

/**
 * Detect language from file extension
 */
function detectLanguage(filePath: string): 'typescript' | 'javascript' {
  if (filePath.endsWith('.ts') || filePath.endsWith('.tsx')) {
    return 'typescript';
  }
  return 'javascript';
}
