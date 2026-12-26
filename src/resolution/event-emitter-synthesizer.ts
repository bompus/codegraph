/**
 * EventEmitter channels: `x.on('e', handler)` ↔ `y.emit('e')`.
 *
 * An emitter calls each listener from inside `emit`, so the function holding
 * an `emit('e')` reaches every handler registered for `'e'` on the same object.
 * Static parsing sees neither half of that hop; this pass synthesizes
 * `dispatcher → handler` (`provenance: 'heuristic'`, `synthesizedBy:
 * 'event-emitter'`, the event, the registration site, and the line of the
 * `emit`).
 *
 * The event name alone pairs too much: two modules that each keep their own
 * emitter and both use `'save'` are two channels, not one (#2973). So a pair
 * needs three things:
 *
 *  - The handler is the function the registration is written in, for an inline
 *    listener, or the function it names IN ITS OWN SCOPE: the
 *    function reference the resolver already resolved at that argument, else a
 *    function of the registering file, else the one it imports under that name.
 *    Never a namesake elsewhere in the project.
 *  - The `emit` and the `on` are made on what can be the same object. Each
 *    receiver gets the identities the code gives it (see `receiverKeys`): the
 *    module binding it is, the import it came from, the class whose instance
 *    `this` is or `new C()` made (or a TypeScript or JSDoc type names), a field
 *    of such an instance, a local of one function, or a global like `process`.
 *    Two receivers that both have identities pair when one is shared — classes
 *    related by `extends` count as shared, since a method of the base runs on
 *    the subclass's instances. A receiver the code doesn't tie to anything (an
 *    untyped parameter, a call's result) pairs only with another such receiver
 *    in the same file, and never with one that has an identity.
 *  - The event is specific enough: more than `EVENT_FANOUT_CAP` handlers or
 *    dispatchers for one event name project-wide skips it, as before.
 *
 * See docs/design/callback-edge-synthesis.md.
 */
import { importNamed } from './imports-named';
import type { Edge, Language, Node } from '../types';
import type { QueryBuilder } from '../db/queries';
import type { ResolutionContext } from './types';
import type { MaybeYield } from './cooperative-yield';
import { skipped, recordSkip } from './synth-skips';
import { FN_KINDS, enclosingValue } from './synth-utils';
import { resolveImportPath } from './import-resolver';
import { isManualMockHiddenFrom } from '../search/query-utils';
import { nodesAroundLineIn, nodesNamedIn } from './nodes-around';

/** `.on('e', handler)`: 1 the event; 2 an inline `function name`, or 3 `this.` and 4 a name. */
const ON_RE = /\.(?:on|once|addListener)\(\s*['"]([^'"]+)['"]\s*,\s*(?:(?:async\s+)?function\s+(\w+)|(this\.)?(\w+))/g;
/**
 * An inline listener: `.on('x', (e) => {…})`, `.on('x', e => …)`, `.on('x',
 * function () {…})`, `async` or not. It has no node, and its calls belong to
 * the function around it, so that function is the handler, or the smallest
 * constant around it for an object literal's.
 */
const ON_INLINE_RE =
  /\.(?:on|once|addListener)\(\s*['"]([^'"]+)['"]\s*,\s*(?:async\s+)?(?:\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>|function\s*\()/g;
/**
 * What group 4 reads where the handler is no name at all: `on('e', function
 * (x) {…})` gives `function`. A word no binding can have names no handler, and
 * looking for its declaration finds none in every function around the call.
 */
const NOT_A_NAME: ReadonlySet<string> = new Set([
  'function', 'class', 'new', 'typeof', 'void', 'delete', 'null', 'true', 'false',
]);
const EMIT_RE = /\.(?:emit|fire|dispatchEvent)\(\s*['"]([^'"]+)['"]/g;
/** Skip events with more handlers/dispatchers than this, project-wide: the name is too generic to pair on. */
const EVENT_FANOUT_CAP = 6;
/** The languages whose receivers this pass reads: JavaScript's `this`, bindings and imports. */
const RECEIVER_LANGUAGES: ReadonlySet<string> = new Set(['javascript', 'jsx', 'typescript', 'tsx', 'vue', 'svelte']);
/** One object wherever the code runs. */
const GLOBAL_OBJECTS: ReadonlySet<string> = new Set(['process', 'window', 'document', 'globalThis', 'global']);
/** Node kinds a class-typed receiver can name. */
const CLASS_KINDS: ReadonlySet<string> = new Set(['class', 'struct', 'component']);

interface FileFacts {
  file: string;
  language: Language;
  content: string;
  nodes: Node[];
  /** Offset of each line's first character: line n starts at lineStarts[n - 1]. */
  lineStarts: number[];
  /** name → the offsets of the file's `const|let|var` declarations of it. */
  declarations: Map<string, number[]>;
  /** line → the functions around it (see `fnChain`). */
  chains: Map<number, Node[]>;
  /**
   * What a stretch of lines says of a name, by stretch and name (see
   * `linesKey`). Functions that share their lines share their text, and a
   * script minified to one line has every function of the file on it: read
   * once for each function around a registration, that text was the whole
   * file, some thousand times, for each registration (#3501).
   */
  declared: Map<string, HandlerDeclaration>;
  bindings: Map<string, LocalBinding | null>;
  blocks: Map<string, Blocks>;
  /** `line:name` → the handler a registration on that line names so (see `handlerAt`). */
  handlers: Map<string, Node | null>;
  /** line → the nodes a reference on it can belong to (see `referenceSources`). */
  sources: Map<number, string[]>;
  /** line → what each name's reference resolves to there, for a line with many nodes around it (see `resolvedOnLine`). */
  resolvedAtLine: Map<number, Map<string, Node>>;
  resolvedAny: Map<number, Map<string, Node>>;
}

interface Site {
  file: string;
  /** Offset of the `.` before `on` / `emit`. */
  index: number;
  line: number;
  /** The function nodes around the call, innermost first. */
  chain: Node[];
  /** The receiver's identities (see `receiverKeys`); null when the code ties it to nothing. */
  keys?: readonly string[] | null;
}

interface EmitSite extends Site { dispatcher: Node }
interface OnSite extends Site { handler: Node }

/** What one run reads more than once. */
interface Env {
  ctx: ResolutionContext;
  queries: QueryBuilder;
  /** `source id` → its function references by name (`refName` → edges). */
  fnRefs: Map<string, Map<string, Edge[]>>;
  /** method id → the class it belongs to (or null). */
  owners: Map<string, Node | null>;
  /** class id → the classes it extends, transitively. */
  ancestors: Map<string, Set<string>>;
  /** `class id#field` → the class of what the class stores in that field. */
  fields: Map<string, Node | null>;
  /** file, name and line → the class the name is there (see `classNamed`). */
  classes: Map<string, Node | null>;
  /** file, name and tail → a module binding's identities (see `moduleKeys`). */
  modules: Map<string, readonly string[] | null>;
  /** module and name → what it exports by that name (see `exportedBinding`). */
  exported: Map<string, ExportedBinding>;
  /** module → what it exports (see `exportsOf`). */
  moduleExports: Map<string, ModuleExports>;
  /** node id → its `instantiates` and type `references` edges. */
  typeEdges: Map<string, Edge[]>;
}

export async function eventEmitterEdges(queries: QueryBuilder, ctx: ResolutionContext, onYield: MaybeYield): Promise<Edge[]> {
  const env: Env = {
    ctx, queries, fnRefs: new Map(), owners: new Map(), ancestors: new Map(), fields: new Map(), classes: new Map(), modules: new Map(), exported: new Map(), moduleExports: new Map(), typeEdges: new Map(),
  };
  const emitsByEvent = new Map<string, EmitSite[]>();
  const onsByEvent = new Map<string, OnSite[]>();

  let scanned = 0;
  for (const file of ctx.getAllFiles()) {
    if ((++scanned & 15) === 0) await onYield();
    if (skipped(ctx, 'emitterEdges', file)) continue;
    const content = ctx.readFile(file);
    if (!content) continue;
    const hasEmit = content.includes('.emit(') || content.includes('.fire(') || content.includes('.dispatchEvent(');
    const hasOn = content.includes('.on(') || content.includes('.once(') || content.includes('.addListener(');
    if (!hasEmit && !hasOn) { recordSkip(ctx, 'emitterEdges', file, content); continue; }
    const facts = fileFacts(ctx, file, content);

    if (hasEmit) {
      EMIT_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = EMIT_RE.exec(content))) {
        const line = lineOf(facts, m.index);
        const chain = fnChain(facts, line);
        const dispatcher = chain[0];
        if (!dispatcher) continue;
        push(emitsByEvent, m[1]!, { file, index: m.index, line, chain, dispatcher });
      }
    }
    if (hasOn) {
      const inline = new Set<number>();
      ON_INLINE_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = ON_INLINE_RE.exec(content))) {
        inline.add(m.index);
        const line = lineOf(facts, m.index);
        const chain = fnChain(facts, line);
        const handler = chain[0] ?? enclosingValue(facts.nodes, line);
        if (handler) push(onsByEvent, m[1]!, { file, index: m.index, line, chain, handler });
      }
      ON_RE.lastIndex = 0;
      while ((m = ON_RE.exec(content))) {
        if (inline.has(m.index) || (!m[2] && (!m[4] || (!m[3] && NOT_A_NAME.has(m[4]))))) continue;
        const line = lineOf(facts, m.index);
        const chain = fnChain(facts, line);
        const handler = handlerAt(env, facts, m, line, chain);
        // A manual mock's function is a handler only test code registers (#2455).
        if (!handler || isManualMockHiddenFrom(handler.filePath, file)) continue;
        push(onsByEvent, m[1]!, { file, index: m.index, line, chain, handler });
      }
    }
  }

  // The events that can pair. Precision guard: a name with many handlers or
  // dispatchers is a generic one (`error`, `close`, `data`) — too common to
  // pair on, receivers or not.
  const channels: Array<{ event: string; emits: EmitSite[]; ons: OnSite[] }> = [];
  const byFile = new Map<string, Site[]>();
  for (const [event, emits] of emitsByEvent) {
    const ons = onsByEvent.get(event);
    if (!ons) continue;
    if (distinct(emits, (e) => e.dispatcher.id) > EVENT_FANOUT_CAP || distinct(ons, (o) => o.handler.id) > EVENT_FANOUT_CAP) continue;
    channels.push({ event, emits, ons });
    for (const site of [...emits, ...ons]) push(byFile, site.file, site);
  }
  // Each file's receivers, read with the file once.
  for (const [file, sites] of byFile) {
    await onYield();
    const content = ctx.readFile(file);
    const facts = content ? fileFacts(ctx, file, content) : null;
    for (const site of sites) site.keys = facts ? receiverKeys(env, facts, site) : null;
  }

  const edges: Edge[] = [];
  const seen = new Set<string>();
  let paired = 0;
  for (const channel of channels) {
    const { event } = channel;
    // Sites of one dispatcher (or one handler) on one object in one file pair
    // alike, and the first pair found for a dispatcher and a handler is the
    // edge: so the first of each such group stands for the rest. A minified
    // script emits one event from a thousand sites that are all the same to
    // this loop, which went through every pair of them.
    const emits = firstOfEach(channel.emits, (e) => `${e.dispatcher.id}\n${e.file}\n${keysSignature(e.keys)}`);
    const ons = firstOfEach(channel.ons, (o) => `${o.handler.id}\n${o.file}\n${keysSignature(o.keys)}`);
    for (const e of emits) {
      for (const o of ons) {
        if ((++paired & 255) === 0) await onYield();
        const d = e.dispatcher.id;
        const h = o.handler.id;
        if (d === h) continue;
        const key = `${d}>${h}`;
        if (seen.has(key) || !sameObject(env, e, o)) continue;
        seen.add(key);
        edges.push({
          source: d,
          target: h,
          kind: 'calls',
          line: e.line,
          provenance: 'heuristic',
          metadata: { synthesizedBy: 'event-emitter', event, registeredAt: `${o.file}:${o.line}` },
        });
      }
    }
  }
  return edges;
}

/** The answer `map` has for `key`, found the first time it is asked for. */
function kept<T>(map: Map<string, T>, key: string, find: () => T): T {
  if (!map.has(key)) map.set(key, find());
  return map.get(key)!;
}

function push<T>(map: Map<string, T[]>, key: string, value: T): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/** The first item for each key, in the order given. */
function firstOfEach<T>(items: readonly T[], key: (item: T) => string): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const k = key(item);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** A site's receiver identities as one string: sites with the same one are on the same object to `sameObject`. */
function keysSignature(keys: readonly string[] | null | undefined): string {
  return keys ? keys.join('\u0001') : '\u0000';
}

function distinct<T>(items: readonly T[], key: (item: T) => string): number {
  return new Set(items.map(key)).size;
}

function fileFacts(ctx: ResolutionContext, file: string, content: string): FileFacts {
  const nodes = ctx.getNodesInFile(file);
  const language = (nodes.find((n) => n.kind === 'file')?.language ?? 'javascript') as Language;
  const lineStarts = [0];
  for (let i = content.indexOf('\n'); i !== -1; i = content.indexOf('\n', i + 1)) lineStarts.push(i + 1);
  return {
    file, language, content, nodes, lineStarts,
    declarations: new Map(), chains: new Map(), declared: new Map(), bindings: new Map(), blocks: new Map(),
    handlers: new Map(), sources: new Map(), resolvedAtLine: new Map(), resolvedAny: new Map(),
  };
}

function lineOf(facts: FileFacts, index: number): number {
  const starts = facts.lineStarts;
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid]! <= index) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

/** The source of `node`'s lines, and the offset it starts at. */
function textOf(facts: FileFacts, node: Pick<Node, 'startLine' | 'endLine'>): { text: string; start: number } {
  const start = facts.lineStarts[node.startLine - 1] ?? 0;
  const end = facts.lineStarts[node.endLine ?? node.startLine] ?? facts.content.length;
  return { text: facts.content.slice(start, end), start };
}

/**
 * The function/method nodes whose lines contain `line`, innermost first. Kept
 * for each line asked about: every call on a line has the same answer, and a
 * minified script makes its thousands of calls from one line. The list is
 * shared, so a caller that wants a part of it takes a copy (`slice`).
 */
function fnChain(facts: FileFacts, line: number): Node[] {
  let chain = facts.chains.get(line);
  if (!chain) {
    chain = nodesAroundLineIn(facts.nodes, line)
      .filter((n) => FN_KINDS.has(n.kind) && n.startLine <= line && (n.endLine ?? n.startLine) >= line)
      .sort((a, b) => b.startLine - a.startLine || (a.endLine ?? a.startLine) - (b.endLine ?? b.startLine));
    facts.chains.set(line, chain);
  }
  return chain;
}

/** Whether two nodes are on the same lines, and so have the same source as this pass reads it. */
function sameLines(a: Pick<Node, 'startLine' | 'endLine'>, b: Pick<Node, 'startLine' | 'endLine'>): boolean {
  return a.startLine === b.startLine && (a.endLine ?? a.startLine) === (b.endLine ?? b.startLine);
}

/** The key of what `node`'s lines say of `name`: nodes on the same lines have the same text. */
function linesKey(node: Pick<Node, 'startLine' | 'endLine'>, name: string): string {
  return `${node.startLine}:${node.endLine ?? node.startLine}:${name}`;
}

// =============================================================================
// The handler a registration names
// =============================================================================

function handlerAt(env: Env, facts: FileFacts, m: RegExpExecArray, line: number, chain: readonly Node[]): Node | null {
  const inline = m[2];
  if (inline) {
    // `on('mount', function onmount(parent) {…})`: the function expression is its own node.
    const nameLine = lineOf(facts, m.index + m[0].length - inline.length);
    return nodesNamedIn(facts.nodes, inline).find((n) => FN_KINDS.has(n.kind) && n.name === inline && n.startLine === nameLine) ?? null;
  }
  // Every registration on one line that names its handler the same way names
  // the same function: nothing below reads more of the call than its line and
  // that name. A minified script registers its thousands of handlers from one
  // line, most of them by a few short names.
  const key = `${line}:${m[3] !== undefined ? 'this.' : ''}${m[4]!}`;
  let handler = facts.handlers.get(key);
  if (handler === undefined) {
    handler = namedHandlerAt(env, facts, m[4]!, m[3] !== undefined, line, chain);
    facts.handlers.set(key, handler);
  }
  return handler;
}

function namedHandlerAt(env: Env, facts: FileFacts, name: string, viaThis: boolean, line: number, chain: readonly Node[]): Node | null {
  // The reference the resolver made for this very argument already went
  // through the scope a bare call would: the file's own functions, its
  // imports, `this`'s class and the classes it extends.
  const refName = viaThis ? `this.${name}` : name;
  const sources = referenceSources(facts, line, chain);
  if (!viaThis) {
    // A name a function around the registration declares is that local:
    // `const onPacket = this.onPacket.bind(this)` is the method, a nested
    // `const onReady = () => …` is its own node, and a parameter or any other
    // local is no function this pass can name.
    for (let i = 0; i < chain.length; i++) {
      const fn = chain[i]!;
      const said = handlerDeclaration(facts, fn, name);
      if (said.kind === 'bound') return ownMethod(env, facts, said.method, chain.slice(i)) ?? resolvedOnLine(env, facts, line, sources, `this.${said.method}`, false);
      if (said.kind === 'function') {
        const end = fn.endLine ?? fn.startLine;
        return nodesNamedIn(facts.nodes, name).find((x) => x.kind === 'function' && x.name === name && x.startLine >= fn.startLine && (x.endLine ?? x.startLine) <= end) ?? null;
      }
      const local = said.local;
      if (local?.kind === 'import') break;
      if (local?.kind === 'field') {
        // `const onEnd = this.onEnd`: the method, when the class has one.
        return ownMethod(env, facts, local.name, chain.slice(i)) ?? resolvedOnLine(env, facts, line, sources, `this.${local.name}`, false);
      }
      if (local) return null;
      // Nothing here, so nothing in any function on the same lines: their source is this one's.
      while (i + 1 < chain.length && sameLines(chain[i + 1]!, fn)) i++;
    }
  }
  const atLine = resolvedOnLine(env, facts, line, sources, refName, true);
  if (atLine) return atLine;
  // The extractor keeps one reference per scope and name, at its first use. A
  // later registration names the same function unless the file defines
  // several of that name — one per test callback, say — so the file's own
  // definitions are read first.
  const own = viaThis ? ownMethod(env, facts, name, chain) : ownFunction(facts, name, line, chain);
  if (own !== undefined) return own;
  return resolvedOnLine(env, facts, line, sources, refName, false) ?? (viaThis ? null : importedFunction(env, facts, name));
}

/** How a function's source declares a name a registration passes as its handler. */
type HandlerDeclaration =
  /** `const onPacket = this.onPacket.bind(this)`. */
  | { kind: 'bound'; method: string }
  /** `const onReady = () => …`, `function onReady(…)`. */
  | { kind: 'function' }
  /** Any other binding (see `localBinding`), or none. */
  | { kind: 'other'; local: LocalBinding | null };

/** What `fn`'s source says the handler `name` is, read once for its lines and that name. */
function handlerDeclaration(facts: FileFacts, fn: Node, name: string): HandlerDeclaration {
  const key = linesKey(fn, name);
  let said = facts.declared.get(key);
  if (said) return said;
  const { text } = textOf(facts, fn);
  const n = escapeRe(name);
  const bound = new RegExp(String.raw`\b(?:const|let|var)\s+${n}\s*=\s*this\.([A-Za-z_$][\w$]*)\.bind\s*\(`).exec(text);
  if (bound) said = { kind: 'bound', method: bound[1]! };
  else if (new RegExp(String.raw`\b(?:const|let|var)\s+${n}\s*=\s*(?:async\s+)?(?:function\b|\([^()]*\)\s*(?::[^=]*)?=>|[\w$]+\s*=>)|\bfunction\s*\*?\s*${n}\s*\(`).test(text)) said = { kind: 'function' };
  else said = { kind: 'other', local: localBindingIn(facts, fn, name, '') };
  facts.declared.set(key, said);
  return said;
}

/** `localBinding` of `name` in `fn`'s source, read once for its lines, that name and that doc comment. */
function localBindingIn(facts: FileFacts, fn: Node, name: string, jsDoc: string): LocalBinding | null {
  const key = `${linesKey(fn, name)}:${jsDoc}`;
  let binding = facts.bindings.get(key);
  if (binding === undefined) {
    binding = localBinding(textOf(facts, fn).text, name, jsDoc);
    facts.bindings.set(key, binding);
  }
  return binding;
}

/** The function the first of `sources` with a matching resolved reference to `refName` points at. */
function resolvedReference(env: Env, sources: readonly string[], refName: string, accept: (ref: Edge) => boolean): Node | null {
  for (const sourceId of sources) {
    const ref = fnRefsOf(env, sourceId).get(refName)?.find(accept);
    if (!ref) continue;
    const target = env.ctx.getNodeById?.(ref.target) ?? env.queries.getNodeById(ref.target);
    if (target && (target.kind === 'function' || target.kind === 'method')) return target;
  }
  return null;
}

/** Past this many nodes around a line, what their references resolve to is read once for the line. */
const MANY_SOURCES = 64;

/**
 * `resolvedReference` for a reference on `line`, `atLine` only or anywhere.
 * A line of ordinary code has a few nodes around it and they are asked one by
 * one. A line of a minified script has every node of the file around it, and
 * asking each of them for each handler registered there is the file times its
 * registrations: what every name resolves to is read from them once, in the
 * same order, and looked up.
 */
function resolvedOnLine(env: Env, facts: FileFacts, line: number, sources: readonly string[], refName: string, atLine: boolean): Node | null {
  if (sources.length <= MANY_SOURCES) return resolvedReference(env, sources, refName, atLine ? (r) => r.line === line : () => true);
  const memo = atLine ? facts.resolvedAtLine : facts.resolvedAny;
  let byName = memo.get(line);
  if (!byName) {
    byName = new Map();
    for (const sourceId of sources) {
      for (const [name, refs] of fnRefsOf(env, sourceId)) {
        // The first source with a reference that points at a function decides, as in `resolvedReference`.
        if (byName.has(name)) continue;
        const ref = atLine ? refs.find((r) => r.line === line) : refs[0];
        if (!ref) continue;
        const target = env.ctx.getNodeById?.(ref.target) ?? env.queries.getNodeById(ref.target);
        if (target && (target.kind === 'function' || target.kind === 'method')) byName.set(name, target);
      }
    }
    memo.set(line, byName);
  }
  return byName.get(refName) ?? null;
}

/** The nodes a reference at `line` can be attributed to: the enclosing functions, then whatever else spans the line, then the file. */
function referenceSources(facts: FileFacts, line: number, chain: readonly Node[]): string[] {
  let ids = facts.sources.get(line);
  if (!ids) {
    ids = chain.map((n) => n.id);
    for (const n of nodesAroundLineIn(facts.nodes, line)) {
      if (n.kind === 'file' || FN_KINDS.has(n.kind)) continue;
      if (n.startLine <= line && (n.endLine ?? n.startLine) >= line) ids.push(n.id);
    }
    ids.push(`file:${facts.file}`);
    facts.sources.set(line, ids);
  }
  return ids;
}

function fnRefsOf(env: Env, sourceId: string): Map<string, Edge[]> {
  let byName = env.fnRefs.get(sourceId);
  if (!byName) {
    byName = new Map();
    for (const e of env.queries.getOutgoingEdges(sourceId, ['references'])) {
      const refName = e.metadata?.fnRef === true ? e.metadata.refName : undefined;
      if (typeof refName === 'string') push(byName, refName, e);
    }
    env.fnRefs.set(sourceId, byName);
  }
  return byName;
}

/**
 * `this.name`: the method of that name of the class around the registration.
 * Undefined when the file has none (it may come from a class elsewhere), null
 * when it can't tell which.
 */
function ownMethod(env: Env, facts: FileFacts, name: string, chain: readonly Node[]): Node | null | undefined {
  const methods = nodesNamedIn(facts.nodes, name).filter((n) => n.kind === 'method' && n.name === name);
  if (methods.length === 0) return undefined;
  const owner = thisFunction(facts, chain);
  const cls = owner ? ownerClass(env, owner) : null;
  if (cls) {
    const own = methods.filter((n) => ownerClass(env, n)?.id === cls.id);
    if (own.length === 1) return own[0]!;
    // The class's own file has none: an inherited method, which the
    // resolved reference finds.
    if (own.length === 0) return undefined;
  }
  return methods.length === 1 ? methods[0]! : null;
}

/**
 * A bare name: the file's function of that name the registration can see, one
 * at the file's top level or in a function around it. Of several, the innermost
 * scope's, and there (a `listener` per test callback, which has no node) the
 * nearest before the registration. Undefined when it sees none: another
 * function's own namesake is not it.
 */
function ownFunction(facts: FileFacts, name: string, line: number, chain: readonly Node[]): Node | undefined {
  let best: { fn: Node; depth: number } | undefined;
  for (const fn of nodesNamedIn(facts.nodes, name)) {
    if (fn.kind !== 'function' || fn.name !== name) continue;
    const outer = fnChain(facts, fn.startLine).find((f) => f.id !== fn.id);
    const depth = outer ? chain.findIndex((f) => f.id === outer.id) : chain.length;
    if (depth < 0) continue;
    const nearer = (a: Node, b: Node): boolean => (a.startLine <= line) !== (b.startLine <= line)
      ? a.startLine <= line
      : a.startLine <= line ? a.startLine >= b.startLine : a.startLine < b.startLine;
    if (!best || depth < best.depth || (depth === best.depth && nearer(fn, best.fn))) best = { fn, depth };
  }
  return best?.fn;
}

/** A bare name the file imports: the function the module exports under it. */
function importedFunction(env: Env, facts: FileFacts, name: string): Node | null {
  const imported = importedModule(env, facts, name);
  if (!imported || imported.module === null) return null;
  const exported = env.ctx.getNodesInFile(imported.module).filter((n) =>
    n.kind === 'function' && (imported.exported === 'default' ? n.isExported === true : n.name === imported.exported));
  return exported.length === 1 ? exported[0]! : null;
}

// =============================================================================
// Which object a receiver is
// =============================================================================

/** Can the `emit` and the `on` be made on the same object? */
function sameObject(env: Env, e: Site, o: Site): boolean {
  const ke = e.keys ?? null;
  const ko = o.keys ?? null;
  // Neither tied to anything: the old event-name pairing, kept to one file.
  if (ke === null || ko === null) return ke === null && ko === null && e.file === o.file;
  for (const a of ke) for (const b of ko) if (keysMatch(env, a, b)) return true;
  return false;
}

function keysMatch(env: Env, a: string, b: string): boolean {
  if (a === b) return !a.startsWith('made:');
  if (a.startsWith('obj:') && b.startsWith('obj:')) return related(env, a.slice(4), b.slice(4));
  // An imported `new C()` and `this` in one of C's own or inherited methods. Two
  // objects of a class are two channels, so nothing else ties it to the class.
  for (const [made, self] of [[a, b], [b, a]] as const) {
    if (!made.startsWith('made:') || !self.startsWith('this:')) continue;
    const cls = made.slice(5);
    return cls === self.slice(5) || ancestorsOf(env, cls).has(self.slice(5));
  }
  if (a.startsWith('field:') && b.startsWith('field:')) {
    const ia = a.lastIndexOf('#');
    const ib = b.lastIndexOf('#');
    return a.slice(ia) === b.slice(ib) && related(env, a.slice(6, ia), b.slice(6, ib));
  }
  return false;
}

/** One class extends the other, or they are one class. */
function related(env: Env, a: string, b: string): boolean {
  return a === b || ancestorsOf(env, a).has(b) || ancestorsOf(env, b).has(a);
}

function ancestorsOf(env: Env, id: string): Set<string> {
  let out = env.ancestors.get(id);
  if (out) return out;
  out = new Set();
  env.ancestors.set(id, out);
  const queue = [id];
  for (let depth = 0; queue.length > 0 && depth < 16; depth++) {
    const next = queue.shift()!;
    const parents = env.ctx.getSuperclassNodes?.(next)
      ?? env.queries.getOutgoingEdges(next, ['extends']).map((e) => ({ id: e.target }));
    for (const p of parents) {
      if (out.has(p.id) || p.id === id) continue;
      out.add(p.id);
      queue.push(p.id);
    }
  }
  return out;
}

/**
 * The identities of the receiver of the call at `site`, or null when the code
 * ties it to nothing:
 *  - `obj:<class id>` — `this` in a method of the class, or a binding made by `new C()` / typed `C`;
 *  - `this:<class id>` — `this` in a method of the class, and no other instance;
 *  - `made:<class id>` — an imported binding declared as `new C()`;
 *  - `field:<class id>#<path>` — `this.<path>` in a method of the class, or the same path on a `new C()` binding;
 *  - `bind:<file>#<name>` — a module-level binding of the file;
 *  - `mod:<file>#<export>` — what a module exports: the binding of its own that it exports, or an import of it;
 *  - `pkg:<specifier>#<export>` — an import from a package;
 *  - `local:<scope>#<path>` — a local of one function (or anonymous callback) that no class types;
 *  - `global:<path>` — `process`, `window`, …
 * A parameter typed with a class outside the project gets none (`[]`): it
 * is a known object, but no project emitter.
 */
function receiverKeys(env: Env, facts: FileFacts, site: Site): readonly string[] | null {
  if (!RECEIVER_LANGUAGES.has(facts.language)) return null;
  const path = receiverPathAt(facts.content, site.index);
  if (!path) return null;
  const segs = path.split('.');
  const head = segs[0] === 'super' ? 'this' : segs[0]!;
  const tail = segs.slice(1).join('.');
  if (head === 'this') return thisKeys(env, facts, site, site.chain, tail, true);
  return bindingKeys(env, facts, site, head, tail);
}

/** The plain path a call is made on (`emitter`, `this.bus`, `server.events`), or null for anything else. */
function receiverPathAt(src: string, dot: number): string | null {
  let end = dot;
  if (src[end - 1] === '?') end--; // `emitter?.emit(`
  let i = end - 1;
  while (i >= 0 && (src[i] === ' ' || src[i] === '\t' || src[i] === '\n' || src[i] === '\r')) i--; // `emitter\n  .on(`
  const stop = i + 1;
  while (i >= 0 && /[\w$#.?]/.test(src[i]!)) i--;
  const path = src.slice(i + 1, stop).replace(/\?\./g, '.');
  // The tail of a call or an index (`make().on(`, `list[0].on(`) is no plain path.
  if (!/^[A-Za-z_$#][\w$#]*(?:\.[A-Za-z_$#][\w$#]*)*$/.test(path)) return null;
  return path;
}

/**
 * The identities of `this` (`tail` '') or `this.<tail>` in the innermost of
 * `chain`. `atSite`: the call itself is the one read, so an anonymous
 * `function` around it — which rebinds `this` — is looked for.
 */
function thisKeys(env: Env, facts: FileFacts, site: Site, chain: readonly Node[], tail: string, atSite: boolean): readonly string[] | null {
  const fn = thisFunction(facts, chain);
  if (!fn) return null;
  const owner = ownerClass(env, fn);
  if (!owner || (atSite && insideAnonymousFunction(facts, fn, site.index))) return null;
  if (!tail) return [`obj:${owner.id}`, `this:${owner.id}`];
  const keys = [`field:${owner.id}#${tail}`];
  if (!tail.includes('.')) {
    const cls = fieldClass(env, owner, tail);
    if (cls) keys.push(`obj:${cls.id}`);
  }
  return keys;
}

/** The function whose `this` code in the innermost of `chain` sees: an arrow function has none of its own. */
function thisFunction(facts: FileFacts, chain: readonly Node[]): Node | null {
  for (const fn of chain) if (fn.kind !== 'function' || !isArrowFunction(facts, fn)) return fn;
  return null;
}

/** `const f = (…) => …`: its head, up to the body, holds `=>` and no `function`. */
function isArrowFunction(facts: FileFacts, fn: Node): boolean {
  const { text } = textOf(facts, { startLine: fn.startLine, endLine: fn.startLine });
  const brace = text.indexOf('{');
  const head = brace === -1 ? text : text.slice(0, brace);
  return head.includes('=>') && !/\bfunction\b/.test(head);
}

/** The class `fn` is a method of. */
function ownerClass(env: Env, fn: Node): Node | null {
  if (fn.kind !== 'method') return null;
  if (env.owners.has(fn.id)) return env.owners.get(fn.id)!;
  let owner: Node | null = null;
  for (const e of env.queries.getIncomingEdges(fn.id, ['contains'])) {
    const n = env.ctx.getNodeById?.(e.source) ?? env.queries.getNodeById(e.source);
    if (n && CLASS_KINDS.has(n.kind)) {
      owner = n;
      break;
    }
  }
  env.owners.set(fn.id, owner);
  return owner;
}

/**
 * Whether the call at `index` sits inside an anonymous `function () {…}` within
 * `fn` — a callback whose `this` is whatever calls it, not `fn`'s. Asked of the
 * blocks that enclose the call; an arrow's block keeps `this`. The blocks of
 * `fn`'s lines are found once: on a script's one line they are the whole file's.
 */
function insideAnonymousFunction(facts: FileFacts, fn: Node, index: number): boolean {
  const { opens, inner } = blocksOf(facts, fn);
  // The block the last brace before the call left open, and those around it.
  let lo = 0;
  let hi = opens.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (opens[mid]!.at < index) lo = mid + 1;
    else hi = mid;
  }
  for (let block = lo > 0 ? inner[lo - 1]! : -1; block > 0; block = opens[block]!.outer) {
    const at = opens[block]!.at;
    opens[block]!.rebinds ??= /\bfunction\b\s*\*?\s*[\w$]*\s*\([^()]*(?:\([^()]*\)[^()]*)*\)\s*$/.test(facts.content.slice(Math.max(0, at - 160), at));
    if (opens[block]!.rebinds) return true;
  }
  return false;
}

/** The braces of a stretch of lines, in order: where each is, for a `{` the block around it, and whether it is a `function`'s. */
interface Blocks {
  opens: Array<{ at: number; outer: number; rebinds?: boolean }>;
  /** For each brace, the innermost block open after it (its place in `opens`), or -1. */
  inner: number[];
}

/** `fn`'s blocks, its body first. */
function blocksOf(facts: FileFacts, fn: Node): Blocks {
  const key = linesKey(fn, '');
  const hit = facts.blocks.get(key);
  if (hit) return hit;
  const { text, start } = textOf(facts, fn);
  const blocks: Blocks = { opens: [], inner: [] };
  let open = -1;
  for (const m of text.matchAll(/[{}]/g)) {
    const place = blocks.opens.length;
    if (m[0] === '{') {
      blocks.opens.push({ at: start + m.index, outer: open });
      open = place;
    } else {
      blocks.opens.push({ at: start + m.index, outer: -1 });
      if (open >= 0) open = blocks.opens[open]!.outer;
    }
    blocks.inner.push(open);
  }
  facts.blocks.set(key, blocks);
  return blocks;
}

/**
 * The class of what `owner` keeps in a field: the type its declaration names
 * (`transport: Transport`, as the resolver bound it), else the class a
 * constructor parameter property or a `this.field = new C(…)` names.
 */
function fieldClass(env: Env, owner: Node, field: string): Node | null {
  const memoKey = `${owner.id}#${field}`;
  if (env.fields.has(memoKey)) return env.fields.get(memoKey)!;
  let cls: Node | null = null;
  const content = env.ctx.readFile(owner.filePath);
  if (content) {
    const facts = fileFacts(env.ctx, owner.filePath, content);
    const declared = nodesNamedIn(facts.nodes, field).find((n) => (n.kind === 'property' || n.kind === 'field') && n.name === field &&
      n.startLine >= owner.startLine && (n.endLine ?? n.startLine) <= (owner.endLine ?? owner.startLine));
    if (declared) cls = classReferencedAt(env, owner.filePath, [declared.id], declared.startLine, null);
    if (!cls) {
      const { text, start } = textOf(facts, owner);
      const f = escapeRe(field);
      const m =
        new RegExp(String.raw`\b(?:public|private|protected|readonly)\s+(?:readonly\s+)?${f}\s*[?!]?\s*:\s*([A-Z][\w$]*)`).exec(text) ??
        new RegExp(String.raw`\bthis\.${f}\s*=\s*[^;\n]*?\bnew\s+([A-Za-z_$][\w$]*)`).exec(text);
      if (m) cls = classNamed(env, facts, m[1]!, lineOf(facts, start + m.index));
    }
  }
  env.fields.set(memoKey, cls);
  return cls;
}

/**
 * The identities of a receiver whose path starts with the binding `name`
 * (then `.tail`). The innermost function that declares the name decides what
 * it is; a name no named function declares is a local of an anonymous
 * callback (a test's `it(() => { const r = new Receiver() … })`), a module
 * binding or import, or a global.
 */
function bindingKeys(env: Env, facts: FileFacts, site: Site, name: string, tail: string): readonly string[] | null {
  for (let i = 0; i < site.chain.length; i++) {
    const fn = site.chain[i]!;
    const binding = localBindingIn(facts, fn, name, jsDocBefore(facts, fn));
    if (binding) return bindingIdentity(env, facts, site, site.chain.slice(i), fn.id, textOf(facts, fn).start, binding, name, tail);
    // No binding in this source is none in the same source read for another
    // function: a doc comment only says what a binding found is.
    while (i + 1 < site.chain.length && sameLines(site.chain[i + 1]!, fn)) i++;
  }
  const decl = anonymousLocal(facts, site, name);
  if (decl !== null) {
    const binding = localBinding(facts.content.slice(decl, facts.content.indexOf('\n', decl) >>> 0), name, '');
    if (binding) return bindingIdentity(env, facts, site, [], `${facts.file}:${decl}`, decl, binding, name, tail);
  }
  const keys = moduleKeys(env, facts, name, tail);
  if (keys) return keys;
  return GLOBAL_OBJECTS.has(name) ? [`global:${tail ? `${name}.${tail}` : name}`] : null;
}

/** Types that say nothing about which object a parameter holds. */
const GENERIC_TYPES: ReadonlySet<string> = new Set(['EventEmitter', 'Emitter', 'EventTarget', 'Object', 'Function']);

type LocalBinding =
  | { kind: 'this' }
  | { kind: 'field'; name: string }
  | { kind: 'import' }
  | { kind: 'typed'; type: string; index: number; param: boolean }
  | { kind: 'param' }
  | { kind: 'local' };

/**
 * How `text` (one function's source, `jsDoc` its doc comment) binds `name`,
 * when it declares it at all: `const self = this`, `const con =
 * this.connection`, a `require`, a binding made by `new C(…)` or typed `C`
 * (TypeScript, or a JSDoc `@param {C} name`), any other parameter (of the
 * function or of a callback in it) or local.
 */
function localBinding(text: string, name: string, jsDoc: string): LocalBinding | null {
  const n = escapeRe(name);
  if (new RegExp(String.raw`(?:\b(?:const|let|var)\s+|[,(]\s*)${n}\s*=\s*this\b(?!\s*[.[])`).test(text)) return { kind: 'this' };
  const alias = new RegExp(String.raw`\b(?:const|let|var)\s+${n}\s*=\s*this\.([A-Za-z_$][\w$]*)\s*(?:[;,)\n]|$)`).exec(text);
  if (alias) return { kind: 'field', name: alias[1]! };
  if (new RegExp(String.raw`\b(?:const|let|var)\s+(?:${n}\b|\{[^}]*\b${n}\b[^}]*\})\s*=\s*require\s*\(`).test(text)) return { kind: 'import' };
  const made = new RegExp(String.raw`(?<![\w$.])${n}\s*(?::\s*[\w$.<>, ]+)?=\s*(?:await\s+)?new\s+([A-Za-z_$][\w$]*)`).exec(text);
  if (made) return { kind: 'typed', type: made[1]!, index: made.index, param: false };
  const typed = new RegExp(String.raw`(\b(?:const|let|var)\s+|[(,]\s*)${n}\s*\??\s*:\s*([A-Z][\w$]*)\b(?!\s*[.\[])`).exec(text);
  if (typed) return { kind: 'typed', type: typed[2]!, index: typed.index, param: !/^(?:const|let|var)/.test(typed[1]!) };
  if (new RegExp(String.raw`^[^(]*\([^()]*\b${n}\b[^()]*\)`).test(text)) {
    // A parameter of the function itself: its doc comment may type it.
    const doc = new RegExp(String.raw`@param\s*\{\s*([A-Z][\w$]*)\s*\}\s*\[?${n}\b`).exec(jsDoc);
    return doc ? { kind: 'typed', type: doc[1]!, index: 0, param: true } : { kind: 'param' };
  }
  if (new RegExp(String.raw`(?:\bfunction\b[^(]*|=>\s*|[=(,:]\s*(?:async\s*)?)\([^()]*\b${n}\b[^()]*\)|\b${n}\s*=>`).test(text)) return { kind: 'param' };
  if (new RegExp(String.raw`\b(?:const|let|var)\s+(?:${n}\b|[{[][^}\]]*\b${n}\b)`).test(text)) return { kind: 'local' };
  return null;
}

/**
 * What a binding a function (`scope`, its source starting at `start`) declares
 * is: `this` or a field of it, an import, an instance of a project class, or a
 * local of that scope. An untyped parameter is tied to nothing; one typed with
 * a class outside the project is a known object no project class makes.
 */
function bindingIdentity(
  env: Env, facts: FileFacts, site: Site, chain: readonly Node[], scope: string, start: number,
  binding: LocalBinding, name: string, tail: string,
): readonly string[] | null {
  switch (binding.kind) {
    case 'this':
      return thisKeys(env, facts, site, chain, tail, false);
    case 'field':
      return thisKeys(env, facts, site, chain, tail ? `${binding.name}.${tail}` : binding.name, false);
    case 'import':
      return moduleKeys(env, facts, name, tail);
    case 'typed': {
      const cls = classNamed(env, facts, binding.type, lineOf(facts, start + binding.index));
      if (cls) return objectKeys(cls, tail);
      if (!binding.param) return [`local:${scope}#${tail ? `${name}.${tail}` : name}`];
      return GENERIC_TYPES.has(binding.type) ? null : [];
    }
    case 'param':
      return null;
    case 'local':
      return [`local:${scope}#${tail ? `${name}.${tail}` : name}`];
  }
}

/** The doc comment right above `fn`, or ''. */
function jsDocBefore(facts: FileFacts, fn: Node): string {
  const start = facts.lineStarts[fn.startLine - 1] ?? 0;
  const before = facts.content.slice(Math.max(0, start - 4000), start).trimEnd();
  if (!before.endsWith('*/')) return '';
  const open = before.lastIndexOf('/*');
  return open !== -1 && before.startsWith('/**', open) ? before.slice(open) : '';
}

/**
 * The offset of the declaration of `name` nearest before the call, when it is
 * a local of an anonymous callback: not a module binding (a node of its own),
 * not inside a named function around something else.
 */
function anonymousLocal(facts: FileFacts, site: Site, name: string): number | null {
  let offsets = facts.declarations.get(name);
  if (!offsets) {
    const n = escapeRe(name);
    offsets = [...facts.content.matchAll(new RegExp(String.raw`\b(?:const|let|var)\s+(?:${n}\b|[{[][^}\]]*\b${n}\b)`, 'g'))].map((m) => m.index!);
    facts.declarations.set(name, offsets);
  }
  let found: number | null = null;
  for (const offset of offsets) {
    if (offset >= site.index) break;
    const line = lineOf(facts, offset);
    const inOther = nodesAroundLineIn(facts.nodes, line).some((f) => FN_KINDS.has(f.kind) && f.startLine <= line && (f.endLine ?? f.startLine) >= line &&
      !site.chain.some((c) => c.id === f.id));
    if (!inOther) found = offset;
  }
  if (found === null) return null;
  const line = lineOf(facts, found);
  const moduleLevel = nodesNamedIn(facts.nodes, name).some((x) => (x.kind === 'constant' || x.kind === 'variable') && x.name === name && x.startLine === line);
  return moduleLevel ? null : found;
}

function objectKeys(cls: Node, tail: string): string[] {
  return tail ? [`field:${cls.id}#${tail}`] : [`obj:${cls.id}`];
}

/** A module-level binding of the file: what it is imported from, or the file's own (and what it exports it as). */
function moduleKeys(env: Env, facts: FileFacts, name: string, tail: string): readonly string[] | null {
  return kept(env.modules, `${facts.file}\n${name}\n${tail}`, () => findModuleKeys(env, facts, name, tail));
}

function findModuleKeys(env: Env, facts: FileFacts, name: string, tail: string): readonly string[] | null {
  const suffix = tail ? `.${tail}` : '';
  const imported = importedModule(env, facts, name);
  if (imported) {
    if (imported.module === null) return [`pkg:${imported.source}#${imported.exported}${suffix}`];
    const own = `mod:${imported.module}#${imported.exported}${suffix}`;
    // `import * as events from './events'`: `events.bus` is what that module exports as `bus`.
    const segs = tail ? tail.split('.') : [];
    let binding: ExportedBinding = imported.exported === '*' ? { keys: [], made: null, namespace: imported.module } : exportedBinding(env, imported.module, imported.exported);
    while (binding.namespace && segs.length > 0) binding = exportedBinding(env, binding.namespace, segs.shift()!);
    const path = segs.join('.');
    const keys = new Set([own, ...binding.keys.map((key) => (path ? `${key}.${path}` : key))]);
    if (binding.made && !path) keys.add(`made:${binding.made.id}`);
    return [...keys];
  }
  const decl = nodesNamedIn(facts.nodes, name).find((n) =>
    (n.kind === 'constant' || n.kind === 'variable') && n.name === name &&
    !nodesAroundLineIn(facts.nodes, n.startLine).some((f) => FN_KINDS.has(f.kind) && f.startLine < n.startLine && (f.endLine ?? f.startLine) >= n.startLine));
  if (!decl) return null;
  const keys = [`bind:${facts.file}#${name}${suffix}`];
  for (const exported of exportNamesOf(env, facts, name)) keys.push(`mod:${facts.file}#${exported}${suffix}`);
  const cls = madeClass(env, facts, decl);
  if (cls) keys.push(...objectKeys(cls, tail));
  return keys;
}

/** The class `C` of a binding declared as `new C()`. */
function madeClass(env: Env, facts: FileFacts, decl: Node): Node | null {
  const { text, start } = textOf(facts, decl);
  const made = new RegExp(String.raw`(?<![\w$.])${escapeRe(decl.name)}\s*(?::\s*[\w$.<>, ]+)?=\s*(?:await\s+)?new\s+([A-Za-z_$][\w$]*)`).exec(text);
  return made ? classNamed(env, facts, made[1]!, lineOf(facts, start + made.index)) : null;
}

/** What a module hands out under one name: the identities of the binding it leads to, and the class that one is made of; or, for `export * as`, another module. */
interface ExportedBinding { keys: string[]; made: Node | null; namespace?: string }

/** `export default new Bus()`, `module.exports = new Bus()`: an object no name in the module holds. */
const DEFAULT_MADE = /(?:\bexport\s+default|\bmodule\.exports\s*=)\s*new\s+([A-Za-z_$][\w$]*)/;
/** `module.exports = require('./bus')`: everything that module exports. */
const WHOLE_MODULE = /\bmodule\.exports\s*=\s*require\s*\(\s*(['"])([^'"\n]+)\1\s*\)\s*(?:;|$)/m;

/**
 * The binding `module` exports as `exported`, followed through the modules
 * that hand it on (`export { bus } from './bus'`, `export * from './bus'`,
 * `module.exports = require('./bus')`, or imported and exported again, under
 * another name too), so that an import of it through one of them
 * is the same object as an import from where it is declared.
 */
function exportedBinding(env: Env, module: string, exported: string): ExportedBinding {
  return kept(env.exported, `${module}\n${exported}`, () => findExportedBinding(env, module, exported, 0) ?? { keys: [], made: null });
}

function findExportedBinding(env: Env, module: string, exported: string, depth: number): ExportedBinding | null {
  const content = env.ctx.readFile(module);
  if (!content || depth > 4) return null;
  const locals = exportsOf(env, module, content).locals.get(exported) ?? [];
  const language = env.ctx.getNodesInFile(module).find((n) => n.kind === 'file')?.language ?? 'typescript';
  const next = (source: string, name: string): ExportedBinding | null => {
    const file = resolveImportPath(source, module, language, env.ctx);
    return file ? findExportedBinding(env, file, name, depth + 1) ?? { keys: [`mod:${file}#${name}`], made: null } : null;
  };
  const values = locals.length === 0 ? [] : env.ctx.getNodesInFile(module).filter((n) => (n.kind === 'constant' || n.kind === 'variable') && !n.qualifiedName.includes('::'));
  const decl = values.find((n) => locals.includes(n.name));
  if (decl) {
    const facts = fileFacts(env.ctx, module, content);
    const keys = [`bind:${module}#${decl.name}`, `mod:${module}#${exported}`];
    // `const bus = realBus`: the same object as that name's.
    const other = new RegExp(String.raw`(?<![\w$.])${escapeRe(decl.name)}\s*(?::\s*[\w$.<>, ]+)?=\s*([A-Za-z_$][\w$]*)\s*(?:;|$)`, 'm').exec(textOf(facts, decl).text)?.[1];
    // (`const bus = require('./bus').bus` is an import of its own name.)
    const source = env.ctx.getImportMappings(module, language).find((m) => m.localName === (other ?? decl.name) && !m.isNamespace);
    if (!other && !source) return { keys, made: madeClass(env, facts, decl) };
    const same = other ? values.find((n) => n.name === other) : undefined;
    const origin = source ? next(source.source, source.isDefault ? 'default' : source.exportedName)
      : same ? { keys: [`bind:${module}#${other}`, ...exportNamesOf(env, facts, same.name).map((name) => `mod:${module}#${name}`)], made: madeClass(env, facts, same) } : null;
    return { keys: [...keys, ...(origin?.keys ?? [])], made: origin?.made ?? null };
  }
  const rows = (env.ctx.getBindings?.(module) ?? []).filter((row) => row.kind === 'reexport' && row.targetSpec);
  const named = rows.find((row) => row.name !== '*' && (row.exportedAs ?? row.name) === exported);
  if (named) return next(named.targetSpec!, named.name);
  const whole = (source: string): ExportedBinding | null => {
    const file = resolveImportPath(source, module, language, env.ctx);
    return file ? { keys: [], made: null, namespace: file } : null;
  };
  const space = rows.find((row) => row.name === '*' && row.exportedAs === exported);
  if (space) return whole(space.targetSpec!);
  const passed = env.ctx.getImportMappings(module, language).find((m) => locals.includes(m.localName));
  if (passed) return passed.isNamespace ? whole(passed.source) : next(passed.source, passed.isDefault ? 'default' : passed.exportedName);
  const required = WHOLE_MODULE.exec(content);
  if (required) return next(required[2]!, exported);
  if (exported === 'default') {
    const made = DEFAULT_MADE.exec(content);
    if (made) {
      const facts = fileFacts(env.ctx, module, content);
      return { keys: [`mod:${module}#default`], made: classNamed(env, facts, made[1]!, lineOf(facts, made.index)) };
    }
    // `const events = require('./bus')`: a CommonJS module is the object of its exports.
    return /\bexports\b/.test(content) ? { keys: [], made: null, namespace: module } : null;
  }
  for (const row of rows) {
    if (row.name !== '*' || (row.exportedAs ?? '*') !== '*') continue;
    const file = resolveImportPath(row.targetSpec!, module, language, env.ctx);
    const found = file ? findExportedBinding(env, file, exported, depth + 1) : null;
    if (found) return found;
  }
  return null;
}

/** The module `name` is imported from in `facts.file` (null for a package), and the export the import names. */
function importedModule(env: Env, facts: FileFacts, name: string): { module: string | null; source: string; exported: string } | null {
  const binding = importNamed(env.ctx.getImportMappings(facts.file, facts.language), name);
  if (!binding) return null;
  const module = binding.resolvedPath ?? resolveImportPath(binding.source, facts.file, facts.language, env.ctx);
  const exported = binding.isNamespace ? '*' : binding.isDefault || binding.exportedName === 'default' ? 'default' : binding.exportedName;
  return { module: module ?? null, source: binding.source, exported };
}

/** The names `facts.file` exports its module-level binding `name` under (`default` for `module.exports = name`). */
function exportNamesOf(env: Env, facts: FileFacts, name: string): readonly string[] {
  return exportsOf(env, facts.file, facts.content).names.get(name) ?? [];
}

/** What a module exports of its own bindings, each way round: local name → the names it is exported under, and back. */
interface ModuleExports { names: Map<string, string[]>; locals: Map<string, string[]> }

/** Read once for a module: it may have thousands of constants, and be asked for one name by each file that imports it. */
function exportsOf(env: Env, module: string, src: string): ModuleExports {
  return kept(env.moduleExports, module, () => {
    const out: ModuleExports = { names: new Map(), locals: new Map() };
    const add = (local: string, exported: string): void => {
      if (out.names.get(local)?.includes(exported)) return;
      push(out.names, local, exported);
      push(out.locals, exported, local);
    };
    for (const m of src.matchAll(/\bexport\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g)) add(m[1]!, m[1]!);
    for (const m of src.matchAll(/(?:\bexport\s+default|\bmodule\.exports\s*=)\s*([A-Za-z_$][\w$]*)\s*;?\s*$/gm)) add(m[1]!, 'default');
    for (const m of src.matchAll(/(?<![\w$])([A-Za-z_$][\w$]*)\s*=\s*(?:exports\s*=\s*)?module\.exports\s*=/g)) add(m[1]!, 'default');
    for (const m of src.matchAll(/\b(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=\s*([A-Za-z_$][\w$]*)\s*;?\s*$/gm)) add(m[2]!, m[1]!);
    for (const m of src.matchAll(/\bexport\s*\{([^}]*)\}(?!\s*from)|\bmodule\.exports\s*=\s*\{([^}]*)\}/g)) {
      const esm = m[1] !== undefined;
      for (const part of (m[1] ?? m[2]!).split(',')) {
        const as = esm ? /^([\w$]+)(?:\s+as\s+([\w$]+))?$/.exec(part.trim()) : /^(?:([\w$]+)\s*:\s*)?([\w$]+)$/.exec(part.trim());
        if (!as) continue;
        if (esm) add(as[1]!, as[2] ?? as[1]!);
        else add(as[2]!, as[1] ?? as[2]!);
      }
    }
    return out;
  });
}

/**
 * The class `name` names in `facts.file` at `line`: the one the resolver bound
 * a `new name(…)` there to, else the file's own, else the one it imports —
 * declared in the module it names, or, behind an index that hands it on
 * (`const { WebSocket } = require('..')`), the project's only class of that name.
 */
function classNamed(env: Env, facts: FileFacts, name: string, line: number): Node | null {
  return kept(env.classes, `${facts.file}\n${name}\n${line}`, () => findClassNamed(env, facts, name, line));
}

function findClassNamed(env: Env, facts: FileFacts, name: string, line: number): Node | null {
  const spanning = nodesAroundLineIn(facts.nodes, line).filter((n) => n.startLine <= line && (n.endLine ?? n.startLine) >= line).map((n) => n.id);
  const bound = classReferencedAt(env, facts.file, spanning, line, name);
  if (bound) return bound;
  const own = nodesNamedIn(facts.nodes, name).filter((n) => CLASS_KINDS.has(n.kind) && n.name === name);
  if (own.length > 0) return own.length === 1 ? own[0]! : null;
  const imported = importedModule(env, facts, name);
  if (!imported || imported.module === null) return null;
  const exported = exportedClass(env, imported.module, imported.exported, 0);
  if (exported !== undefined) return exported;
  // Behind an entry point no source declares (`require('..')`, a workspace
  // package's built `main`): the only class of that name in its package.
  const wanted = imported.exported === 'default' || imported.exported === '*' ? name : imported.exported;
  const pkg = packageDirOf(env, imported.module);
  const named = env.ctx.getNodesByName(wanted).filter((n) =>
    CLASS_KINDS.has(n.kind) && RECEIVER_LANGUAGES.has(n.language) && (pkg === '' || n.filePath.startsWith(`${pkg}/`)));
  return named.length === 1 ? named[0]! : null;
}

/** The directory of the package.json nearest above `file` ('' for the project root). */
function packageDirOf(env: Env, file: string): string {
  for (let dir = file.slice(0, Math.max(0, file.lastIndexOf('/'))); dir; dir = dir.slice(0, Math.max(0, dir.lastIndexOf('/')))) {
    if (env.ctx.fileExists(`${dir}/package.json`)) return dir;
  }
  return '';
}

/**
 * The class `module` exports as `exported`: declared there, or handed on —
 * `export { Server } from './server'`, or imported and exported again
 * (`import { Server } from './server'; export { Server }`). Undefined when
 * the trail ends without one, null when it finds several.
 */
function exportedClass(env: Env, module: string, exported: string, depth: number): Node | null | undefined {
  const classes = env.ctx.getNodesInFile(module).filter((n) =>
    CLASS_KINDS.has(n.kind) && (exported === 'default' ? n.isExported === true : n.name === exported));
  if (classes.length > 0) return classes.length === 1 ? classes[0]! : null;
  if (depth >= 4 || exported === 'default') return undefined;
  const language = (env.ctx.getNodesInFile(module).find((n) => n.kind === 'file')?.language ?? 'typescript') as Language;
  const next = (source: string, name: string): Node | null | undefined => {
    const file = resolveImportPath(source, module, language, env.ctx);
    return file ? exportedClass(env, file, name, depth + 1) : undefined;
  };
  for (const row of env.ctx.getBindings?.(module) ?? []) {
    if (row.kind === 'reexport' && row.targetSpec && row.name !== '*' && (row.exportedAs ?? row.name) === exported) return next(row.targetSpec, row.name);
  }
  const binding = env.ctx.getImportMappings(module, language).find((m) => m.localName === exported && !m.isNamespace);
  if (binding) return next(binding.source, binding.isDefault ? 'default' : binding.exportedName);
  return undefined;
}

/**
 * The class an `instantiates` or type `references` edge of one of `sources`
 * at `line` of `file` binds (named `name`, when given). Only an edge the
 * resolver bound through an import or to the file's own class: a project-wide
 * guess at a common class name (`Socket`) would tie unrelated objects.
 */
function classReferencedAt(env: Env, file: string, sources: readonly string[], line: number, name: string | null): Node | null {
  for (const id of sources) {
    let edges = env.typeEdges.get(id);
    if (!edges) {
      edges = env.queries.getOutgoingEdges(id, ['instantiates', 'references']).filter((e) => e.metadata?.fnRef !== true);
      env.typeEdges.set(id, edges);
    }
    for (const e of edges) {
      if (e.line !== line) continue;
      const target = env.ctx.getNodeById?.(e.target) ?? env.queries.getNodeById(e.target);
      if (!target || !CLASS_KINDS.has(target.kind) || (name !== null && target.name !== name)) continue;
      if (e.metadata?.resolvedBy === 'import' || target.filePath === file) return target;
    }
  }
  return null;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
