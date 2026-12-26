/**
 * Go Framework Resolver
 *
 * Handles Gin, Echo, Fiber, Chi, and standard library patterns.
 */

import { Node } from '../../types';
import { FrameworkResolver, UnresolvedRef, ResolvedRef, ResolutionContext } from '../types';
import { stripCommentsForRegex } from '../strip-comments';
import { GO_TYPE_KINDS, isGoBareName } from '../go-type-visibility';
import { pickByNameAndKind } from './name-heuristic';
import { lineAt } from '../synth-utils';

export const goResolver: FrameworkResolver = {
  name: 'go',
  languages: ['go'],

  detect(context: ResolutionContext): boolean {
    // Check for go.mod file (Go modules)
    const goMod = context.readFile('go.mod');
    if (goMod) {
      return true;
    }

    // Check for .go files
    const allFiles = context.getAllFiles();
    return allFiles.some((f) => f.endsWith('.go'));
  },

  resolve(ref: UnresolvedRef, context: ResolutionContext): ResolvedRef | null {
    // The patterns below guess a declaration from the shape of a name, but Go
    // reads a name from one package only: one written bare from the
    // reference's own, `pkg.Node` from that import's (the import resolver's
    // job), `x[i].Error()` from whatever type `x[i]` has. So they guess only
    // for a bare name, only in its own package, and never for an embedded
    // type, which name matching and the import resolver work out. Past that,
    // promql/parser's `Node` parameters and embeddings went to
    // discovery/kubernetes's struct `Node` beside the package's own `Node`
    // interface, `apiv1.Node` to the struct in the same file, etcd's `Client`
    // embedding its own `Lease` interface to the server's `Lease` struct, and
    // every `.String()` called through an expression to the struct
    // `promql.String`, as an instantiation.
    if (ref.referenceKind === 'extends' || ref.referenceKind === 'implements') return null;
    if (!isGoBareName(ref, context)) return null;

    // Pattern 1: Handler references
    if (ref.referenceName.endsWith('Handler') || ref.referenceName.startsWith('Handle')) {
      const result = resolveInOwnPackage(ref, FUNCTION_KINDS, context);
      if (result) {
        return {
          original: ref,
          targetNodeId: result,
          confidence: 0.8,
          resolvedBy: 'framework',
        };
      }
    }

    // Pattern 2: Service/Repository references
    if (ref.referenceName.endsWith('Service') || ref.referenceName.endsWith('Repository') || ref.referenceName.endsWith('Store')) {
      const result = resolveInOwnPackage(ref, SERVICE_KINDS, context);
      if (result) {
        return {
          original: ref,
          targetNodeId: result,
          confidence: 0.8,
          resolvedBy: 'framework',
        };
      }
    }

    // Pattern 3: Middleware references
    if (ref.referenceName.endsWith('Middleware') || ref.referenceName.startsWith('Auth') || ref.referenceName.startsWith('Log')) {
      const result = resolveInOwnPackage(ref, FUNCTION_KINDS, context);
      if (result) {
        return {
          original: ref,
          targetNodeId: result,
          confidence: 0.75,
          resolvedBy: 'framework',
        };
      }
    }

    // Pattern 4: Model/Entity references — a PascalCase type of any kind: the
    // package's `Node` interface or `Entry` type, not only its structs. Left
    // to name matching, the result type of `func (f *fanout) Appender(…)
    // Appender` linked to the method the line declares.
    if (/^[A-Z][a-zA-Z]+$/.test(ref.referenceName)) {
      const result = resolveInOwnPackage(ref, GO_TYPE_KINDS, context);
      if (result) {
        return {
          original: ref,
          targetNodeId: result,
          confidence: 0.7,
          resolvedBy: 'framework',
        };
      }
    }

    return null;
  },

  extract(filePath, content) {
    if (!filePath.endsWith('.go')) return { nodes: [], references: [] };
    const nodes: Node[] = [];
    const references: UnresolvedRef[] = [];
    const now = Date.now();
    const safe = stripCommentsForRegex(content, 'go');

    // Group-prefix tracking: a registration on a GROUP var serves the group's
    // prefix + its own literal — `v1 := r.Group("/v1"); v1.GET("/x", h)` is
    // `/v1/x`, not `/x` — so the group bind must be composed onto the label.
    // Three shapes: gin/echo `x := r.Group("p")` (var-scoped), gorilla
    // `s := r.PathPrefix("p").Subrouter()` (var-scoped), chi
    // `r.Route("p", func(r chi.Router) { … })` (the literal's param, scoped to
    // its braces). Group vars are function-locals, so bindings reset at each
    // top-level `func` decl — two funcs may both declare a `v1` group with
    // different prefixes. Nested groups/Route literals compose.
    interface SpanPrefix { param: string; prefix: string; start: number; end: number; }
    const spans: SpanPrefix[] = [];
    type Event =
      | { pos: number; k: 'reset' }
      | { pos: number; k: 'assign'; lhs: string; rhs: string; path: string }
      | { pos: number; k: 'span'; recv: string; path: string; param: string; start: number; end: number }
      | { pos: number; k: 'route'; m: RegExpExecArray };
    const events: Event[] = [];
    const RESET_RE = /^func\s/gm;
    const GROUP_ASSIGN_RE = /(\w+)\s*:?=\s*(\w+)\s*\.\s*(?:Group|PathPrefix)\s*\(\s*"([^"]*)"/g;
    const ROUTE_SPAN_RE = /(\w+)\s*\.\s*Route\s*\(\s*"([^"]+)"\s*,\s*func\s*\(\s*(\w+)[^)]*\)\s*\{/g;
    let match: RegExpExecArray | null;
    while ((match = RESET_RE.exec(safe)) !== null) events.push({ pos: match.index, k: 'reset' });
    while ((match = GROUP_ASSIGN_RE.exec(safe)) !== null) {
      events.push({ pos: match.index, k: 'assign', lhs: match[1]!, rhs: match[2]!, path: match[3]! });
    }
    while ((match = ROUTE_SPAN_RE.exec(safe)) !== null) {
      const brace = match.index + match[0].length - 1;
      const close = findMatchingBrace(safe, brace);
      if (close < 0) continue;
      // exec resumes INSIDE the literal's body, so a nested `r.Route` is found
      // as its own span and composes on top.
      events.push({
        pos: match.index, k: 'span',
        recv: match[1]!, path: match[2]!, param: match[3]!, start: brace, end: close,
      });
    }

    // <anyVar>.METHOD("/path", handler) — Gin (GET/POST/...), Chi (Get/Post/...),
    // net/http (HandleFunc/Handle). The receiver is ANY identifier, not just
    // router|r|mux|app|e: real apps route on GROUP vars (`v1.GET`, `PublicGroup.GET`,
    // `userRouter.POST`), which the fixed name list missed (gin-vue-admin: 4 routes
    // for 625 files). The verb + string-path + handler-arg gates keep it route-specific.
    const routeRegex = /\b(\w+)\.(GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD|Get|Post|Put|Patch|Delete|Handle|HandleFunc)\s*\(\s*"([^"]+)"\s*,\s*([^)]+)\)/g;
    while ((match = routeRegex.exec(safe)) !== null) {
      events.push({ pos: match.index, k: 'route', m: match });
    }
    events.sort((a, b) => a.pos - b.pos);

    // Sequential fold: `varPrefix` is the last-seen group binding per var
    // (function-scope approximated by the top-level `func` resets); `spans`
    // accumulates chi Route literals — innermost enclosing span wins, else
    // fall back to the var binding.
    const varPrefix = new Map<string, string>();
    const innermostSpan = (pos: number, param: string): SpanPrefix | null => {
      let best: SpanPrefix | null = null;
      for (const sp of spans) {
        if (sp.start < pos && pos < sp.end && sp.param === param && (!best || sp.start > best.start)) best = sp;
      }
      return best;
    };
    const prefixOf = (recv: string, pos: number): string =>
      innermostSpan(pos, recv)?.prefix ?? varPrefix.get(recv) ?? '';
    const routeMatches: { m: RegExpExecArray; prefix: string }[] = [];
    for (const ev of events) {
      if (ev.k === 'reset') varPrefix.clear();
      else if (ev.k === 'assign') {
        varPrefix.set(ev.lhs, joinUrlPath(prefixOf(ev.rhs, ev.pos), ev.path));
      } else if (ev.k === 'span') {
        spans.push({ param: ev.param, prefix: joinUrlPath(prefixOf(ev.recv, ev.pos), ev.path), start: ev.start, end: ev.end });
      } else {
        const recv = ev.m[1]!;
        routeMatches.push({ m: ev.m, prefix: prefixOf(recv, ev.pos) });
      }
    }

    for (const { m, prefix } of routeMatches) {
      match = m;
      const [, , rawMethod, routePath, handlerExpr] = match;

      // The first argument must be URL-shaped, or this is just a method that
      // happens to share a verb name — `cache.Put("key", val)`, `store.Get(...)`,
      // `bus.Handle("user.created", h)` all polluted the route index (#1259).
      // Real registrations use "/path" (every router), or net/http's Go 1.22
      // "METHOD /path" patterns on Handle/HandleFunc.
      const methodPrefix = matchGo122MethodPattern(routePath!, rawMethod!);
      if (!routePath!.startsWith('/') && !methodPrefix) continue;

      const line = lineAt(safe, match.index);
      // "GET /users/{id}" -> method GET, path /users/{id}. The group prefix is
      // composed AFTER the Go 1.22 method-pattern strip (`"GET /x"` → `/x`
      // then gains the prefix — a group var could front a HandleFunc too).
      const literal = methodPrefix ? routePath!.slice(methodPrefix.length).trimStart() : routePath!;
      const path = prefix ? joinUrlPath(prefix, literal) : literal;
      const method = methodPrefix
        ? methodPrefix
        : rawMethod === 'Handle' || rawMethod === 'HandleFunc'
          ? 'ANY'
          : rawMethod!.toUpperCase();

      const routeNode: Node = {
        id: `route:${filePath}:${line}:${method}:${path}`,
        kind: 'route',
        name: `${method} ${path}`,
        qualifiedName: `${filePath}::route:${path}`,
        filePath,
        startLine: line,
        endLine: line,
        startColumn: 0,
        endColumn: match[0].length,
        language: 'go',
        updatedAt: now,
      };
      nodes.push(routeNode);

      const handlerName = extractGoTailIdent(handlerExpr!);
      if (handlerName) {
        references.push({
          fromNodeId: routeNode.id,
          referenceName: handlerName,
          referenceKind: 'references',
          line,
          column: 0,
          filePath,
          language: 'go',
        });
      }
    }

    return { nodes, references };
  },
};

/** `/v1` + `/x` → `/v1/x` — slash-tolerant join for route-group prefixes. */
function joinUrlPath(prefix: string, sub: string): string {
  if (!prefix) return sub;
  const p = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix;
  const s = sub.startsWith('/') ? sub : `/${sub}`;
  return `${p}${s}`;
}

/** Index of the `}` matching the `{` at `open` (Go `"`/`'`/backtick strings), -1 if unbalanced. */
function findMatchingBrace(s: string, open: number): number {
  let depth = 0;
  let inStr: string | null = null;
  for (let i = open; i < s.length; i++) {
    const c = s[i]!;
    if (inStr) {
      if (c === '\\' && inStr !== '`') i++;
      else if (c === inStr) inStr = null;
      continue;
    }
    if (c === '"' || c === '`' || c === "'") inStr = c;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return i;
  }
  return -1;
}

/**
 * Go 1.22 net/http mux patterns: `mux.HandleFunc("GET /users/{id}", h)`.
 * Returns the HTTP method when the pattern starts with one, null otherwise.
 * Only Handle/HandleFunc take these — Gin/Chi verb methods take a bare path.
 */
function matchGo122MethodPattern(routePath: string, rawMethod: string): string | null {
  if (rawMethod !== 'Handle' && rawMethod !== 'HandleFunc') return null;
  const m = routePath.match(/^(GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD|CONNECT|TRACE)\s+\S/);
  return m ? m[1]! : null;
}

/** Extract the last identifier from an expression like `pkg.Sub.handler` or `handler`. */
function extractGoTailIdent(expr: string): string | null {
  const cleaned = expr.trim().replace(/\s+/g, '').replace(/\(\)$/, '');
  const m = cleaned.match(/(?:\.|^)([A-Za-z_][A-Za-z0-9_]*)$/);
  return m ? m[1]! : null;
}

const FUNCTION_KINDS: ReadonlySet<string> = new Set(['function']);
const SERVICE_KINDS: ReadonlySet<string> = new Set(['struct', 'interface']);

/**
 * A framework name heuristic's pick (see name-heuristic.ts) among the
 * declarations of the reference's own package — its directory — its own
 * file's first. No folder convention applies: Go never reads a bare name from
 * another package, a dot import aside.
 */
function resolveInOwnPackage(ref: UnresolvedRef, kinds: ReadonlySet<string>, context: ResolutionContext): string | null {
  const dir = ref.filePath.slice(0, ref.filePath.lastIndexOf('/') + 1);
  const inPackage = (n: Node) => n.filePath.startsWith(dir) && !n.filePath.slice(dir.length).includes('/');
  return pickByNameAndKind(ref, kinds, () => false, context, { accept: inPackage });
}
