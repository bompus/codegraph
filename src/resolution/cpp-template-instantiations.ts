/**
 * A C++ template parameter reaches the classes the template is instantiated
 * with.
 *
 * `Txn::PutEntity(…)` in rocksdb's `template <typename Txn> class
 * SecondaryIndexMixin` is a member of whatever class the template is given, so
 * no lookup at the call can answer it, and the resolver leaves it failed. What
 * decides the target is written elsewhere, in
 * `new SecondaryIndexMixin<WriteCommittedTxn>(…)`, and with several
 * instantiations each really runs its own. So this is a whole-graph pass over
 * the references that failed: one reference gets one edge per class the
 * project writes as the argument.
 *
 *  - The template that declares the parameter is the class template around the
 *    reference or, for a member defined outside its class, the one whose head
 *    matches `C<T>::`; or the function template the reference is in. A gtest
 *    `TYPED_TEST(Fixture, Name)` body's `TypeParam` is the fixture's first.
 *  - An alias of a member of a parameter counts as that member, `using KeyGen =
 *    typename T::KeyGen;`, and so does a variable declared with such a type:
 *    `shard.Clear()` on a `CacheShard& shard`.
 *  - Its instantiations are wherever `Name<…>` is written and `Name` is that
 *    class by C++ lookup: a base clause, a variable, member or `new`, an
 *    alias, `template class Name<Foo>;`, gtest's `::testing::Types` through
 *    `TYPED_TEST_SUITE`. A function template's are the calls the
 *    graph holds, read for the `f<Foo>(…)` they write, or for the type of the
 *    argument that decides what `f(x)` deduces.
 *  - An argument that is itself a parameter of a template around the site is
 *    followed to that template's instantiations, a few hops at most.
 *  - An argument is a project class by the lookup a declared type gets, in a
 *    file that sees it. Anything else (`std::string`, `int`, a pointer) gives
 *    no edge, and takes nothing from the other instantiations.
 *  - An instantiation a specialization takes runs the specialization's members,
 *    not the members of the template it specializes.
 *  - The member must be that class's own or inherited; a constructor is the one
 *    that takes as many arguments.
 *
 * The argument's site is the edge's `registeredAt`: a file holding only an
 * instantiation is what the edge depends on, so a sync that touches it runs
 * this pass again. A reference with no answer stays failed.
 */
import type { Edge, EdgeKind, Node } from '../types';
import type { QueryBuilder } from '../db/queries';
import { isCppFileName } from '../extraction/grammars';
import type { CppPlace } from '../extraction/kernel/loader';
import type { MaybeYield } from './cooperative-yield';
import type { ResolutionContext, UnresolvedRef } from './types';
import {
  addNamesBeforeAngle, argumentsBetween, closingAngle, cppCodeText, cppNamespaceBlocks, cppTemplateHeads, cppTemplateParametersIn, cppTypeNamesDeclared,
  cppTypeSegments, isGlobalCppName, qualifiersBefore, splitTopLevel, stripCppTemplateArguments, type CppNamespaceBlock, type CppTemplateParameter,
} from './cpp-template-text';
import { cppSpecializationArguments, cppTemplateArgumentKey } from './cpp-specializations';
import { escapeRegExp } from '../utils';
import { LRUCache } from './lru-cache';
import { makeLineAt } from './synth-utils';
import { nodesNamedIn } from './nodes-around';

/**
 * How many classes one parameter may reach before it reaches none. A template
 * written with more than this is a container or a test helper, whose every
 * instantiation is no hop a flow takes. A template over the cap gets no edges,
 * not some.
 */
export const CPP_TEMPLATE_ARGUMENT_CAP = 40;

/**
 * How many files may write a class template's name, or how many calls a
 * function template may take, before it reaches nothing either. The classes a template reaches can only be known by reading all of
 * them, so on a very large project a name like `SmallVector`, in tens of
 * thousands of files, would cost every template of its kind a walk over them
 * all. It is decided from what `read` has counted, before any is read.
 */
export const CPP_TEMPLATE_SITE_CAP = 1024;

/** How many templates an argument is followed through, from a parameter to the parameter it is written as. */
const MAX_TEMPLATE_HOPS = 4;
/** How much text before a `Name<` tells what is written there: a template head, at most. */
const HEAD_WINDOW = 400;
/** How many files' text and declarations are kept: every file of most projects, and a bound on the rest. */
const MAX_FILES_HELD = 4096;

const CLASS_KINDS: ReadonlySet<string> = new Set(['class', 'struct', 'union']);
const FUNCTION_KINDS: ReadonlySet<string> = new Set(['function', 'method']);
/** What a template argument is written in, and so what a site can sit in. */
const DECLARATION_KINDS: ReadonlySet<string> = new Set([...CLASS_KINDS, ...FUNCTION_KINDS, 'type_alias', 'variable', 'constant']);
const IDENTIFIER = /^[A-Za-z_]\w*$/;
/** What may stand beside a class keyword: an attribute, `__declspec(…)`, `alignas(…)`, an export macro. */
const CLASS_SPECIFIER = String.raw`(?:\[\[[^\]]*\]\]\s*|(?:__attribute__|__declspec|alignas)\s*\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)\s*|[A-Z][A-Z0-9_]*(?:\s*\([^()]*\)\s*|\s+))`;
/** A class head right before a name: `struct EXPORT ns::`. */
const CLASS_HEAD = new RegExp(String.raw`\b(?:class|struct|union)\b\s*${CLASS_SPECIFIER}*(?:[\w:]+::\s*)?$`);
/** The template head a class keyword follows: `template <class T> EXPORT `. */
const HEAD_BEFORE_CLASS = new RegExp(String.raw`\btemplate\s*<([^;{}]*)>\s*${CLASS_SPECIFIER}*$`);

/** gtest's macros that give a typed fixture its list of types, with the fixture. */
const TYPED_SUITE = /\b(?:TYPED_TEST_(?:SUITE|CASE)\s*\(|INSTANTIATE_TYPED_TEST_(?:SUITE|CASE)_P\s*\(\s*[A-Za-z_]\w*\s*,)\s*((?:::\s*)?[A-Za-z_]\w*(?:\s*::\s*[A-Za-z_]\w*)*)\s*,/g;
/** How the index names a class it reads no name for, such as a specialization. */
const ANONYMOUS = '<anonymous>';
/** A class declaration that writes template arguments after its name, up to the `<`. */
const SPECIALIZATION_HEAD = new RegExp(String.raw`^(?:class|struct|union)\b\s*${CLASS_SPECIFIER}*((?:[A-Za-z_]\w*\s*::\s*)*[A-Za-z_]\w*)\s*<`);
/** Something only the arguments decide, which no comparison of what is written can: `std::enable_if_t<…>`. */
const CONDITION = /\b(?:enable_if|void_t|disjunction|conjunction|negation|conditional|requires)\w*|\bis_\w+/;

/** A template's head, as the declaration it belongs to writes it. */
interface Template {
  /** One per template, whichever declaration of it a reference is in. */
  key: string;
  kind: 'class' | 'alias' | 'function';
  /** The declaration of the template itself. */
  node: Node;
  parameters: readonly CppTemplateParameter[];
  /** What a specialization writes after the name (`T*`, `int`), as it compares; null for the template itself. */
  pattern: string | null;
}

/** A parameter of a template. */
interface Slot {
  template: Template;
  index: number;
}

/** A reference that goes through a parameter. */
interface Through {
  slot: Slot;
  /** The parameter as the code around the reference names it. */
  parameter: string;
  /** Member types between the parameter and what is named: `Key` of `T::Key::Make`, or of an alias of `T::Key`. */
  types: readonly string[];
  /** The member called: `Make`; null for the type itself. */
  member: string | null;
  /** The argument count of a constructor call: `T x(a, b);`. */
  arity: number | null;
}

/** Where a type name is written. */
interface Place extends CppPlace {
  /** The templates around it, innermost first. */
  templates: readonly Template[];
  /** The names that are parameters there, those of a head no node holds as well. */
  parameters: ReadonlySet<string>;
}

/** A template argument as written. */
interface Argument {
  text: string;
  place: Place;
}

/** A call of a function template. */
interface Call {
  place: Place;
  ref: UnresolvedRef;
  /** The template arguments it writes; the rest are deduced. */
  written: readonly string[];
  /** The written type of each argument, once one is deduced from. */
  types?: readonly string[];
}

/** A specialization of a class template, `template <class T> class Name<T*>`: how each argument it writes reads one it is given. */
interface Specialization {
  written: string;
  items: ReadonlyArray<{
    /** Takes the argument, and reads the parameters it names out of it; null for one only the arguments decide (`enable_if_t<…>`), or that takes any. */
    shape: RegExp | null;
    text: string;
    names: readonly string[];
    pack: boolean;
  }>;
}

/** What a template's name is written as across the project: the arguments of each site, and its specializations. */
interface Written {
  instantiations: Argument[][];
  specializations: Specialization[];
}

const slotKey = (slot: Slot): string => `${slot.template.key}#${slot.index}#${slot.template.pattern ?? ''}`;
const scopeOf = (qualified: string): string => qualified.slice(0, Math.max(0, qualified.lastIndexOf('::')));
const endOf = (n: Node): number => n.endLine ?? n.startLine;

/** Do the arguments a declaration writes for its template repeat its head: `C<T, U>` under `template <class T, class U>`? */
const isOwnHead = (args: readonly string[], head: readonly CppTemplateParameter[]): boolean =>
  args.length === head.length && args.every((a, k) => a.replace(/\s*\.\.\.$/, '') === head[k]!.name);

/** An argument without what may stand in front of a type's name and names no other: `typename`, `struct`, a leading `::`. */
const plainArgument = (text: string): string => text.replace(/^(?:(?:typename|class|struct|union|enum)\s+)*(?:::)?/, '');
/** Do two arguments name one type, for all that is written? (One side may spell a scope the other leaves out: `ns::Foo` and `Foo`.) */
const sameArgument = (a: string, b: string): boolean => a === b || a.endsWith(`::${b}`) || b.endsWith(`::${a}`);

/** One template argument, as a pattern: `Foo` or `Box<A, B>`, but not `Foo, int`; brackets nest five deep. */
const ONE_ARGUMENT = (() => {
  let inner = '[^<>()]*';
  for (let depth = 1; depth < 5; depth++) inner = String.raw`(?:[^<>()]|<${inner}>|\(${inner}\))*`;
  return String.raw`(?:[^<>(),]|<${inner}>|\(${inner}\))+`;
})();

/** A specialization, from the arguments it writes and its head. */
function specializationOf(args: readonly string[], parameters: readonly CppTemplateParameter[]): Specialization {
  const own = new Set(parameters.flatMap((p) => (p.name ? [p.name] : [])));
  const items = args.map(plainArgument).map((text) => {
    const bare = text.replace(/\.\.\.$/, '');
    if (own.has(bare)) return { text, names: [bare], pack: bare !== text, shape: null };
    const names = (text.match(/[A-Za-z_]\w*/g) ?? []).filter((w) => own.has(w));
    if (names.length > 0 && CONDITION.test(text)) return { text, names: [], pack: false, shape: null };
    const shape = (s: string): string => s.split(/([A-Za-z_]\w*)/).map((part) => (own.has(part) ? `(${ONE_ARGUMENT})` : escapeRegExp(part))).join('');
    // (`const Box<T>` written in `ns` takes `const ns::Box<Foo>`.)
    const cv = /^(?:(?:const|volatile) )*/.exec(text)![0];
    const first = /^[A-Za-z_]\w*/.exec(text.slice(cv.length))?.[0];
    const scope = first && !own.has(first) ? String.raw`(?:[\w:]+::)?` : '';
    return { text, names, pack: false, shape: new RegExp(`^${cv}${scope}${shape(text.slice(cv.length))}$`) };
  });
  return { written: args.join(), items };
}

/**
 * What a specialization binds its parameters to, when `args` can be taken by
 * it: `Foo` for `T` of `Name<T*>` given `Name<Foo*>`, and which of them come
 * from the template's defaults. Null when what each side writes tells it isn't
 * taken; what can't be told counts as taken.
 */
function bindings({ items }: Specialization, primary: readonly CppTemplateParameter[], args: readonly string[]): { bound: Map<string, string[]>; defaults: Set<string> } | null {
  const bound = new Map<string, string[]>();
  const defaults = new Set<string>();
  // The defaults written with an argument: `class U = Box<T>` is `Box<Foo>` where `T` is `Foo`.
  const filled = new Set<number>();
  const defaultOf = (i: number): string | null => {
    if (!primary[i]?.fallback) return null;
    let known = true;
    const text = cppTemplateArgumentKey(primary[i]!.fallback!).replace(/(?<!::)\b[A-Za-z_]\w*/g, (word) => {
      const at = primary.findIndex((p) => p.name === word);
      if (at < 0 || at >= i) return word;
      const value = args[at] ?? defaultOf(at);
      if (value === null) known = false;
      if (args[at] !== undefined || filled.has(at)) filled.add(i);
      return value ?? word;
    });
    return known ? plainArgument(text) : null;
  };
  for (const [i, { shape, text, names, pack }] of items.entries()) {
    const given = args[i] ?? defaultOf(i);
    let values: string[][];
    if (!shape) values = names[0] && (pack || given !== null) ? [pack ? args.slice(i) : [given!]] : [];
    else {
      if (given === null) return null;
      if (names.length === 0 && sameArgument(given, text)) continue;
      const m = shape.exec(given);
      if (!m) return null;
      values = names.map((_, k) => [m[k + 1]!]);
    }
    for (const [k, value] of values.entries()) {
      const before = bound.get(names[k]!);
      // (`Pair<T, T>` takes two of one type only.)
      if (before && !(before.length === value.length && before.every((b, n) => sameArgument(b, value[n]!)))) return null;
      if (before) continue;
      bound.set(names[k]!, value);
      if (args[i] === undefined && !filled.has(i)) defaults.add(names[k]!);
    }
  }
  // An argument past those it writes has to be the template's default for it,
  // for all that can be told: not what a member type or a condition comes to.
  if (primary.length > 0 && !items[items.length - 1]?.pack) {
    for (let i = items.length; i < args.length; i++) {
      const fallback = defaultOf(i);
      if (fallback === null) return null;
      const told = !filled.has(i) || !(/\btypename\b/.test(primary[i]!.fallback!) || CONDITION.test(fallback));
      if (told && !sameArgument(fallback, args[i]!)) return null;
    }
  }
  return { bound, defaults };
}

class TemplateInstantiations {
  private readonly sources = new LRUCache<string, { text: string; lineAt: (offset: number) => number; blocks?: CppNamespaceBlock[] } | null>(MAX_FILES_HELD);
  private readonly declarations = new LRUCache<string, Node[]>(MAX_FILES_HELD);
  private readonly templates = new Map<string, readonly Template[]>();
  private readonly written = new Map<string, Written>();
  private readonly calls = new Map<string, readonly Call[] | null>();
  private readonly seen = new Map<string, boolean>();
  private readonly includers = new Map<string, ReadonlySet<string>>();
  private includedBy: Map<string, string[]> | null = null;
  /** The C and C++ files that write each name before a `<`. */
  private readonly filesNaming = new Map<string, string[]>();
  /** The files that use gtest's typed tests, and the suites they give types, by the fixture's last name. */
  private readonly typedFiles: string[] = [];
  private suites: Map<string, Array<{ file: string; offset: number; fixture: string }>> | null = null;
  private scanned = 0;

  constructor(
    private readonly queries: QueryBuilder,
    private readonly ctx: ResolutionContext,
    private readonly lookups: NonNullable<ResolutionContext['cppTemplates']>,
    private readonly onYield: MaybeYield,
  ) {}

  /** Read every C and C++ file once for the names it writes before a `<`, and return the names each file that uses templates declares as a parameter or an alias. */
  async read(): Promise<Map<string, ReadonlySet<string>>> {
    const declared = new Map<string, ReadonlySet<string>>();
    for (const file of this.ctx.getAllFiles()) {
      if (!isCppFileName(file)) continue;
      if ((++this.scanned & 63) === 0) await this.onYield();
      const text = this.ctx.scanFile ? this.ctx.scanFile(file) : this.ctx.readFile(file);
      if (!text) continue;
      const names = new Set<string>();
      addNamesBeforeAngle(text, names);
      for (const name of names) {
        const list = this.filesNaming.get(name);
        if (list) list.push(file);
        // (A copy: V8 keeps a whole text alive for a part of it.)
        else this.filesNaming.set(`_${name}`.slice(1), [file]);
      }
      const typed = text.includes('TYPED_TEST');
      if (typed) this.typedFiles.push(file);
      if (!typed && !text.includes('template')) continue;
      const types = new Set([...cppTypeNamesDeclared(text)].map((n) => `_${n}`.slice(1)));
      if (typed) types.add('TypeParam');
      declared.set(file, types);
    }
    return declared;
  }

  private lines(file: string): readonly string[] {
    return this.ctx.getFileLines?.(file) ?? this.ctx.readFile(file)?.split(/\r?\n/) ?? [];
  }

  private source(file: string) {
    let source = this.sources.get(file);
    if (source === undefined) {
      const raw = this.ctx.readFile(file);
      const text = raw === null ? null : cppCodeText(raw);
      source = text === null ? null : { text, lineAt: makeLineAt(text, 1) };
      this.sources.set(file, source);
    }
    return source;
  }

  /** The declaration of a class or function around `node`, whose lines hold it, in the scope its qualified name gives. */
  private declarationAround(node: Node): Node | null {
    for (let scope = scopeOf(node.qualifiedName); scope; scope = scopeOf(scope)) {
      const around = this.ctx.getNodesByQualifiedName(scope).find((n) =>
        n.id !== node.id && (CLASS_KINDS.has(n.kind) || FUNCTION_KINDS.has(n.kind)) && n.filePath === node.filePath &&
        n.startLine <= node.startLine && endOf(n) >= endOf(node));
      if (around) return around;
    }
    return null;
  }

  private headsOf(node: Node): CppTemplateParameter[][] {
    return cppTemplateHeads(this.lines(node.filePath), node.startLine, node.startColumn);
  }

  /** The class template `decl`, or with `args` that aren't its own head, the specialization of it that writes them. */
  private classTemplate(decl: Node, parameters: readonly CppTemplateParameter[], args: readonly string[] | null): Template {
    const pattern = args && !isOwnHead(args, parameters) ? args.map(cppTemplateArgumentKey).join() : null;
    return { key: `class:${decl.qualifiedName}@${decl.filePath}`, kind: 'class', node: decl, parameters, pattern };
  }

  /**
   * The class template a class declaration's head belongs to. A specialization
   * has no name of its own in the index, so that is read from what it writes,
   * `struct Traits<T*, int>`, and found as any name is.
   */
  private templateOfClass(node: Node, head: readonly CppTemplateParameter[]): Template | null {
    const text = this.lines(node.filePath).slice(node.startLine - 1, node.startLine + 7).join('\n').slice(node.startColumn);
    const written = SPECIALIZATION_HEAD.exec(text);
    const close = written ? closingAngle(text, written[0].length - 1) : -1;
    const args = close < 0 ? null : argumentsBetween(text, written![0].length - 1, close).map((a) => a.text);
    if (node.name !== ANONYMOUS) return this.classTemplate(node, head, args);
    const found = args && this.named(written![1]!.replace(/\s+/g, ''), {
      filePath: node.filePath, line: node.startLine, column: 0, fromNodeId: '', scope: scopeOf(node.qualifiedName), templates: [], parameters: new Set(),
    });
    return found && CLASS_KINDS.has(found.kind) ? this.classTemplate(found, head, args) : null;
  }

  /**
   * The class templates a definition outside its class writes in its
   * declarator (`template <class T> void C<T>::f()`), innermost first, after a
   * member template's own head.
   */
  private outOfLineTemplates(node: Node, heads: ReadonlyArray<readonly CppTemplateParameter[]>): Template[] {
    const text = this.lines(node.filePath).slice(node.startLine - 1, node.startLine + 11).join('\n').slice(node.startColumn);
    const name = new RegExp(String.raw`(?:::\s*(?:template\s+)?~?${escapeRegExp(node.name)}\s*[({<:]|::\s*${escapeRegExp(node.name)}\b)`).exec(text);
    const written = name ? qualifiersBefore(text, name.index + 2).filter((q) => q.args) : [];
    const out: Template[] = [];
    if (heads.length !== written.length && heads.length !== written.length + 1) return out;
    if (heads.length === written.length + 1) out.push({ key: `own:${node.id}`, kind: CLASS_KINDS.has(node.kind) ? 'class' : 'function', node, parameters: heads[heads.length - 1]!, pattern: null });
    const segments = node.qualifiedName.split('::');
    for (let i = written.length - 1; i >= 0; i--) {
      const { name: owner, args } = written[i]!;
      const at = segments.lastIndexOf(owner, segments.length - 2);
      const decls = at < 0 ? [] : this.ctx.getNodesByQualifiedName(segments.slice(0, at + 1).join('::')).filter((n) => CLASS_KINDS.has(n.kind));
      const decl = decls.find((n) => n.filePath === node.filePath) ?? decls.find((n) => this.sees(node.filePath, n));
      if (decl && heads[i]!.length > 0) out.push(this.classTemplate(decl, heads[i]!, args));
    }
    return out;
  }

  /** The class a name in a macro's arguments names, one the file it is written in sees. */
  private fixtureClass(name: string, place: Place): Node | null {
    const found = this.named(name.replace(/\s+/g, ''), place);
    return found && CLASS_KINDS.has(found.kind) && this.sees(place.filePath, found) ? found : null;
  }

  /** The typed fixture a gtest `TYPED_TEST` body is a member of, with `TypeParam` as its first parameter. */
  private typedTestTemplate(caller: Node): Template | null {
    if (caller.kind !== 'function' || !/^TYPED_TEST(?:_P)?$/.test(caller.name)) return null;
    const head = cppCodeText(this.lines(caller.filePath).slice(caller.startLine - 1, caller.startLine + 9).join('\n').slice(caller.startColumn));
    const fixture = /^\s*TYPED_TEST(?:_P)?\s*\(\s*((?:::\s*)?[A-Za-z_]\w*(?:\s*::\s*[A-Za-z_]\w*)*)\s*,/.exec(head)?.[1];
    const found = fixture && this.fixtureClass(fixture, {
      filePath: caller.filePath, line: caller.startLine, column: 0, fromNodeId: caller.id, scope: scopeOf(caller.qualifiedName), templates: [], parameters: new Set(),
    });
    return found ? this.classTemplate(found, [{ name: 'TypeParam', pack: false, fallback: null }], null) : null;
  }

  /** The instantiations `TYPED_TEST_SUITE(Fixture, Types)` writes for a fixture: one per listed type. */
  private typedLists(template: Template): Argument[][] {
    if (!this.suites) {
      this.suites = new Map();
      for (const file of this.typedFiles) {
        const source = this.source(file);
        for (const m of source?.text.matchAll(TYPED_SUITE) ?? []) {
          if (this.isDirective(file, source!.lineAt(m.index!))) continue;
          const fixture = m[1]!.replace(/\s+/g, '');
          const last = fixture.slice(fixture.lastIndexOf(':') + 1);
          this.suites.set(last, [...(this.suites.get(last) ?? []), { file, offset: m.index! + m[0].length, fixture }]);
        }
      }
    }
    return (this.suites.get(template.node.name) ?? []).flatMap(({ file, offset, fixture }) => {
      const found = this.fixtureClass(fixture, this.placeAt(file, offset));
      return found?.qualifiedName === template.node.qualifiedName && this.sees(file, template.node) ? this.typeList(file, offset, 0).map((arg) => [arg]) : [];
    });
  }

  /**
   * The types a `::testing::Types<…>` written at `offset` of `file` lists,
   * directly or through an alias of it. `declared` is the name a `typedef`
   * gives what is written there, right after it.
   */
  private typeList(file: string, offset: number, hops: number, declared = ''): Argument[] {
    const source = this.source(file);
    if (!source || hops > 3) return [];
    const { text, lineAt } = source;
    const from = text.slice(offset, offset + HEAD_WINDOW);
    const end = /[,;)]/.exec(from)?.index ?? from.length;
    const list = /\bTypes\s*</.exec(from);
    if (list && list.index < end) {
      const open = offset + list.index + list[0].length - 1;
      const close = closingAngle(text, open);
      const place = this.placeAt(file, open);
      return close < 0 ? [] : argumentsBetween(text, open, close).map((a) => ({ text: a.text, place: { ...place, line: lineAt(a.offset) } }));
    }
    const written = from.slice(0, end).trimEnd();
    const name = declared && written.endsWith(declared) ? written.slice(0, -declared.length) : written;
    const alias = this.named(name.replace(/\s+/g, ''), this.placeAt(file, offset), true);
    const declaring = alias?.kind === 'type_alias' && this.sees(file, alias) ? this.source(alias.filePath) : null;
    if (!alias || !declaring) return [];
    let start = 0;
    for (let i = 1; i < alias.startLine; i++) start = declaring.text.indexOf('\n', start) + 1;
    start += alias.startColumn;
    // What it is declared as: after `using Name =`, or between `typedef` and the name.
    const head = /^\s*(?:using\s+[A-Za-z_]\w*[^=;]*=|typedef\b)/.exec(declaring.text.slice(start, start + HEAD_WINDOW))?.[0];
    return head ? this.typeList(alias.filePath, start + head.length, hops + 1, head.trimStart().startsWith('typedef') ? alias.name : '') : [];
  }

  /** The templates around a declaration, innermost first, each with the parameters its body sees. */
  templatesAround(node: Node): readonly Template[] {
    const hit = this.templates.get(node.id);
    if (hit) return hit;
    const out: Template[] = [];
    this.templates.set(node.id, out);
    const heads = this.headsOf(node);
    const around = this.declarationAround(node);
    if (heads.length > 0) {
      const own = heads[heads.length - 1]!;
      const text = (this.lines(node.filePath)[node.startLine - 1] ?? '').slice(node.startColumn);
      if (CLASS_KINDS.has(node.kind)) {
        // `template <class T> struct List<T>::Node {`: its head is `List`'s.
        if (/^(?:class|struct|union)\s[^{;]*>\s*::/.test(text)) out.push(...this.outOfLineTemplates(node, heads));
        else {
          const template = this.templateOfClass(node, own);
          if (template) out.push(template);
        }
      } else if (node.kind === 'type_alias') out.push({ key: `alias:${node.qualifiedName}@${node.filePath}`, kind: 'alias', node, parameters: own, pattern: null });
      else if (FUNCTION_KINDS.has(node.kind)) {
        if (around || !scopeOf(node.qualifiedName)) out.push({ key: `own:${node.id}`, kind: 'function', node, parameters: own, pattern: null });
        else out.push(...this.outOfLineTemplates(node, heads));
      }
    }
    const typed = this.typedTestTemplate(node);
    if (typed) out.push(typed);
    if (around) out.push(...this.templatesAround(around));
    return out;
  }

  private slotNamed(name: string, templates: readonly Template[]): Slot | null {
    for (const template of templates) {
      const index = template.parameters.findIndex((p) => p.name === name);
      if (index >= 0) return { template, index };
    }
    return null;
  }

  /**
   * The parameter a type written as `segments` in `around` starts with, itself
   * or through aliases `ref` sees, with the member types after it, and whether
   * an alias on the way is a pointer.
   */
  private parameterOf(segments: readonly string[], ref: UnresolvedRef, around: Node): (Pick<Through, 'slot' | 'parameter' | 'types'> & { pointer: boolean }) | null {
    let [head, ...types] = segments as [string, ...string[]];
    let pointer = false;
    let slot = this.slotNamed(head, this.templatesAround(around));
    for (const seen = new Set<string>(); !slot; ) {
      const alias = this.lookups.aliasWritten(head, ref);
      const written = alias && cppTypeSegments(alias.text);
      if (!written || seen.has(`${alias.node.id}:${head}`)) return null;
      seen.add(`${alias.node.id}:${head}`);
      pointer ||= stripCppTemplateArguments(alias.text).includes('*');
      [head, types] = [written[0]!, [...written.slice(1), ...types]];
      slot = this.slotNamed(head, this.templatesAround(alias.node));
      if (alias.node.id !== ref.fromNodeId) ref = { ...ref, fromNodeId: alias.node.id, filePath: alias.node.filePath, line: alias.node.startLine, column: alias.node.startColumn };
    }
    return { slot, parameter: head, types, pointer };
  }

  /** Is the call at `ref` written `receiver->member`, on one line or over a break? */
  private isArrow(ref: UnresolvedRef, receiver: string, member: string): boolean {
    const text = this.lines(ref.filePath).slice(ref.line - 1, ref.line + 3).join('\n').slice(ref.column);
    return new RegExp(String.raw`\b${receiver}\s*(->|\.)\s*(?:template\s+)?${member}\b`).exec(text)?.[1] === '->';
  }

  /** How a reference goes through a parameter, or null when it doesn't. `types` are the names its file declares as parameters or aliases. */
  through(ref: UnresolvedRef, caller: Node, types: ReadonlySet<string>): Through | null {
    if (this.templatesAround(caller).length === 0) return null;
    const value = /^([A-Za-z_]\w*)\.([A-Za-z_]\w*)$/.exec(ref.referenceName);
    if (value) {
      // `shard.Clear()` on a `CacheShard& shard`, `p->Clear()` on a `T* p`.
      const [, receiver, member] = value as unknown as [string, string, string];
      const declared = this.lookups.valueType(receiver, ref);
      const written = declared && cppTypeSegments(declared.text);
      const type = written && types.has(written[0]!) ? this.parameterOf(written, ref, declared.node) : null;
      // (A `->` on a value of the parameter's type is the argument's own `operator->`.)
      const pointer = type && (type.pointer || stripCppTemplateArguments(declared!.text).includes('*'));
      return type && this.isArrow(ref, receiver, member) === pointer ? { ...type, member, arity: null } : null;
    }
    const constructor = /^(.*)::([^:]+)\/(\d+)$/.exec(ref.referenceName);
    const segments = (constructor ? constructor[1]! : ref.referenceName).replace(/::\s*template\s+/g, '::').split('::');
    if (!types.has(segments[0]!) || !segments.every((s) => IDENTIFIER.test(s))) return null;
    const type = this.parameterOf(segments, ref, caller);
    if (!type || type.pointer) return null;
    if (constructor) return { ...type, member: null, arity: Number(constructor[3]) };
    if (ref.referenceKind === 'instantiates') return { ...type, member: null, arity: null };
    return type.types.length === 0 ? null : { ...type, types: type.types.slice(0, -1), member: type.types[type.types.length - 1]!, arity: null };
  }

  /** What a reference through a parameter names in the class its argument is, or null. */
  target(cls: Node, { types, member, arity }: Through, ref: UnresolvedRef): Node | null {
    if (member === null && arity === null) return types.length === 0 ? cls : this.lookups.memberType(cls, types, false, ref);
    const owner = types.length === 0 ? cls : this.lookups.memberType(cls, types, true, ref);
    if (!owner || !CLASS_KINDS.has(owner.kind)) return null;
    return arity !== null ? this.lookups.constructorOf(owner, arity, ref) : this.lookups.classMethod(owner, member!, ref);
  }

  /** The tightest declaration whose lines hold `line`. */
  private declarationAt(file: string, line: number): Node | null {
    let decls = this.declarations.get(file);
    if (!decls) {
      decls = this.ctx.getNodesInFile(file).filter((n) => DECLARATION_KINDS.has(n.kind) && (n.language === 'cpp' || n.language === 'c'));
      this.declarations.set(file, decls);
    }
    let best: Node | null = null;
    for (const n of decls) {
      if (n.startLine > line || endOf(n) < line) continue;
      if (!best || n.startLine > best.startLine || (n.startLine === best.startLine && endOf(n) < endOf(best))) best = n;
    }
    return best;
  }

  /** The namespace at `offset`, outside every declaration: the index holds no node for one. */
  private namespaceAt(file: string, offset: number, line: number): string {
    const source = this.source(file)!;
    let path: readonly string[] = [];
    for (const block of (source.blocks ??= cppNamespaceBlocks(source.text))) {
      if (block.start > offset) break;
      if (offset < block.end) path = block.path;
    }
    const macros = this.lookups.namespaceFrames(file).filter((f) => f.start <= line && f.end >= line).flatMap((f) => f.path);
    return [...macros, ...path].join('::');
  }

  /** Where a declaration writes a name at `line`. */
  private placeIn(around: Node, line: number): Place {
    const templates = this.templatesAround(around);
    return {
      filePath: around.filePath, line, column: 0, fromNodeId: around.id, templates,
      scope: CLASS_KINDS.has(around.kind) ? around.qualifiedName : scopeOf(around.qualifiedName),
      parameters: new Set(templates.flatMap((t) => t.parameters.flatMap((p) => (p.name ? [p.name] : [])))),
    };
  }

  /** Where the text at `offset` of `file` is written. */
  private placeAt(file: string, offset: number): Place {
    const { text, lineAt } = this.source(file)!;
    const line = lineAt(offset);
    const around = this.declarationAt(file, line);
    const place: Place = around ? this.placeIn(around, line)
      : { filePath: file, line, column: 0, fromNodeId: '', templates: [], parameters: new Set(), scope: this.namespaceAt(file, offset, line) };
    // A head no node holds: a prototype's, or a default's in a head.
    const before = text.slice(Math.max(0, offset - HEAD_WINDOW), offset);
    const statement = before.slice(Math.max(before.lastIndexOf(';'), before.lastIndexOf('{'), before.lastIndexOf('}')) + 1);
    if (statement.includes('template')) place.parameters = new Set([...place.parameters, ...cppTypeNamesDeclared(`${statement}>`)]);
    return place;
  }

  /** Every file that includes `file`, directly or through others, by the include edges the graph holds. */
  private includersOf(file: string): ReadonlySet<string> {
    const hit = this.includers.get(file);
    if (hit) return hit;
    if (!this.includedBy) {
      this.includedBy = new Map();
      for (const { source, target } of this.queries.getCppIncludeEdges()) {
        const list = this.includedBy.get(target);
        if (list) list.push(source);
        else this.includedBy.set(target, [source]);
      }
    }
    const found = new Set<string>();
    const queue = [file];
    for (let i = 0; i < queue.length; i++) {
      for (const source of this.includedBy.get(queue[i]!) ?? []) {
        if (found.has(source)) continue;
        found.add(source);
        queue.push(source);
      }
    }
    this.includers.set(file, found);
    return found;
  }

  /**
   * Can code in `file` see `decl`: its own, what it includes, or a header
   * beside it in one translation unit? A project's vendored copy of itself
   * declares the same names, and nothing it declares is any other file's.
   */
  private sees(file: string, decl: Node): boolean {
    if (decl.filePath === file) return true;
    const key = `${file}\0${decl.filePath}`;
    let seen = this.seen.get(key);
    if (seen === undefined) {
      const includers = this.includersOf(decl.filePath);
      seen = includers.has(file) || this.includersOf(file).has(decl.filePath) || [...this.includersOf(file)].some((unit) => includers.has(unit));
      this.seen.set(key, seen);
    }
    return seen;
  }

  /** Is the line a preprocessor directive, or a continuation of one? */
  private isDirective(file: string, line: number): boolean {
    const lines = this.lines(file);
    let at = line - 1;
    while (at > 0 && /\\\s*$/.test(lines[at - 1] ?? '')) at--;
    return /^\s*#/.test(lines[at] ?? '');
  }

  /** What C++ lookup finds for a name written at a place: null for a parameter there, or a name no project class has. */
  private named(written: string, place: Place, declared = false): Node | null {
    const head = cppTypeSegments(written)?.[0];
    if (!head || (place.parameters.has(head) && !isGlobalCppName(written))) return null;
    const found = this.lookups.classWritten(written, place, declared);
    return found?.exact ? found.node : null;
  }

  /** Every `name<…>` a class or alias template is written as, and its specializations, in file and offset order. */
  private async writtenAs(template: Template): Promise<Written> {
    const hit = this.written.get(template.key);
    if (hit) return hit;
    const out: Written = { instantiations: [], specializations: [] };
    this.written.set(template.key, out);
    const { name } = template.node;
    for (const file of this.filesNaming.get(name) ?? []) {
      if ((++this.scanned & 15) === 0) await this.onYield();
      const source = this.source(file);
      if (!source) continue;
      const { text } = source;
      for (const m of text.matchAll(new RegExp(String.raw`(?<!\w)${escapeRegExp(name)}\s*<`, 'g'))) {
        const at = m.index!;
        const open = at + m[0].length - 1;
        const close = closingAngle(text, open);
        const before = text.slice(Math.max(0, at - HEAD_WINDOW), at);
        // (`x.get<Foo>()` and `p->get<Foo>()` call a member template.)
        if (close < 0 || /(?:\.|->)\s*(?:template\s+)?$/.test(before) || /\bfriend\s+(?:class|struct)\s+[\w:\s]*$/.test(before)) continue;
        if (this.isDirective(file, source.lineAt(at))) continue;
        const place = this.placeAt(file, at);
        const found = this.named([...qualifiersBefore(text, at).map((q) => q.name), name].join('::'), place, template.kind === 'alias');
        if (found?.qualifiedName !== template.node.qualifiedName || !this.sees(file, template.node)) continue;
        // `template class Name<Foo>;` instantiates; `template <…> class Name<T*> {` specializes.
        const keyword = CLASS_HEAD.exec(before);
        const head = keyword && /^\s*(?:[{;]|:(?!:)|final\b)/.test(text.slice(close + 1, close + 8)) ? HEAD_BEFORE_CLASS.exec(before.slice(0, keyword.index)) : null;
        const args = argumentsBetween(text, open, close);
        if (head) {
          // (Declared and then defined, it is one.)
          const spec = specializationOf(args.map((a) => cppTemplateArgumentKey(a.text)), cppTemplateParametersIn(head[1]!));
          if (!out.specializations.some((other) => other.written === spec.written)) out.specializations.push(spec);
        } else out.instantiations.push(args.map((a) => ({ text: a.text, place: { ...place, line: source.lineAt(a.offset) } })));
      }
    }
    if (template.kind === 'class') out.instantiations.push(...this.typedLists(template));
    return out;
  }

  /** A function template's calls, in file and line order; null past the cap. */
  private callsOf({ key, node }: Template): readonly Call[] | null {
    const hit = this.calls.get(key);
    if (hit !== undefined) return hit;
    const edges = this.queries.getIncomingEdges(node.id, ['calls', 'references']);
    const out: Call[] = [];
    if (edges.length <= CPP_TEMPLATE_SITE_CAP) {
      for (const edge of edges) {
        const caller = this.ctx.getNodeById?.(edge.source);
        if (!caller || !edge.line || !this.sees(caller.filePath, node)) continue;
        const ref: UnresolvedRef = {
          fromNodeId: caller.id, referenceName: node.name, referenceKind: 'calls',
          line: edge.line, column: edge.column ?? 0, filePath: caller.filePath, language: 'cpp',
        };
        out.push({ ref, place: { ...this.placeIn(caller, edge.line), column: ref.column }, written: this.lookups.writtenArguments(ref) });
      }
      out.sort(({ place: a }, { place: b }) => (a.filePath < b.filePath ? -1 : a.filePath > b.filePath ? 1 : 0) || a.line - b.line || a.column - b.column);
    }
    const calls = edges.length <= CPP_TEMPLATE_SITE_CAP ? out : null;
    this.calls.set(key, calls);
    return calls;
  }

  /** The parameters a function writes, each on one line. */
  private ownParameters(node: Node): string[] | null {
    const text = cppCodeText(this.lines(node.filePath).slice(node.startLine - 1, node.startLine + 19).join('\n').slice(node.startColumn));
    const open = new RegExp(String.raw`\b${escapeRegExp(node.name)}\s*\(`).exec(text);
    if (!open) return null;
    let depth = 0;
    let end = open.index + open[0].length - 1;
    for (; end < text.length; end++) if (text[end] === '(') depth++; else if (text[end] === ')' && --depth === 0) break;
    return splitTopLevel(text.slice(open.index + open[0].length, end)).map((p) => p.trim().replace(/\s+/g, ' '));
  }

  /**
   * What a call deduces for a parameter one of the function's own has as its
   * whole type (`T`, `const T&`, `T&&`, `T*`), from the written type of the
   * argument there: the deduction has nothing else to go on, so it is exact.
   */
  private deduced({ node, parameters }: Template, index: number, call: Call): string | null {
    const name = parameters[index]!.name;
    const own = name ? this.ownParameters(node) : null;
    if (!name || !own) return null;
    const whole = new RegExp(String.raw`^(?:const )?${escapeRegExp(name)}\b ?(?:const ?)?(\*|&&?)? ?(?:const )?(?:[A-Za-z_]\w*)? ?(?:=.*)?$`);
    for (const [at, parameter] of own.entries()) {
      const match = whole.exec(parameter);
      const given = match ? ((call.types ??= this.lookups.argumentTypes(node.name, call.ref))[at] ?? '').replace(/&+\s*$/, '').trim() : '';
      if (!given) continue;
      if (match![1] !== '*') return given;
      if (/\*\s*(?:const\s*)?$/.test(given)) return given.replace(/\*\s*(?:const\s*)?$/, '').trim();
    }
    return null;
  }

  /**
   * Does an explicit specialization of a function template take a call, for
   * all that is written? One that leaves its own arguments to be deduced
   * takes a call whose arguments its parameters write, or that has none known.
   */
  private specialized(template: Template, call: Call): boolean {
    const { node, parameters } = template;
    const specializations = this.ctx.getNodesByQualifiedName(node.qualifiedName).filter((n) =>
      n.id !== node.id && FUNCTION_KINDS.has(n.kind) && this.sees(call.place.filePath, n) &&
      // (One a macro defines has its head in its signature.)
      (cppSpecializationArguments(n, this.ctx) !== null || /\btemplate\s*<\s*>/.test(n.signature ?? '') || this.headsOf(n).some((head) => head.length === 0)));
    if (specializations.length === 0) return false;
    const given = parameters.map((_, k) => call.written[k] ?? this.deduced(template, k, call));
    const known = given.filter((arg) => arg !== null);
    return specializations.some((n) => cppSpecializationArguments(n, this.ctx)?.every((arg, k) =>
      !given[k] || sameArgument(arg, cppTemplateArgumentKey(given[k]!.replace(/\bconst\b/g, ' ').trim()))) ??
      (known.length === 0 || known.some((arg) => {
        const type = /(\w+)[\s*&]*$/.exec(arg)?.[1];
        return type && this.ownParameters(n)?.some((p) => new RegExp(String.raw`\b${type}\b`).test(p));
      })));
  }

  /** The head of the template itself, whichever declaration of it or its specializations a reference is in. */
  private primaryParameters({ node, parameters, pattern }: Template): readonly CppTemplateParameter[] {
    return pattern === null ? parameters : this.headsOf(node).pop() ?? [];
  }

  /** The arguments each instantiation gives a parameter, once specializations have taken theirs; its default for one it doesn't write. Null past the cap. */
  private async argumentsOf({ template, index }: Slot): Promise<Argument[] | null> {
    if (template.kind === 'function') {
      return this.callsOf(template)?.filter((call) => !this.specialized(template, call)).flatMap((call): Argument[] => {
        if (template.parameters[index]!.pack) return call.written.slice(index).map((text) => ({ text, place: call.place }));
        const text = call.written[index] ?? this.deduced(template, index, call);
        return text ? [{ text, place: call.place }] : [];
      }) ?? null;
    }
    if ((this.filesNaming.get(template.node.name)?.length ?? 0) > CPP_TEMPLATE_SITE_CAP) return null;
    const parameter = template.parameters[index]!;
    const decl = template.node;
    const declared = this.placeIn(decl, decl.startLine);
    const fallback: Argument[] = parameter.fallback === null ? [] : [{ text: parameter.fallback, place: declared }];
    const { instantiations, specializations } = await this.writtenAs(template);
    const primary = this.primaryParameters(template);
    return instantiations.flatMap((args) => {
      const given = specializations.length > 0 ? args.map((a) => plainArgument(cppTemplateArgumentKey(a.text))) : [];
      const taken = specializations.flatMap((spec) => {
        const match = bindings(spec, primary, given);
        return match ? [{ spec, ...match }] : [];
      });
      if (template.pattern !== null) {
        // A specialization's own members, from the instantiations only it takes.
        if (taken.length !== 1 || taken[0]!.spec.written !== template.pattern || !args[0]) return [];
        const { bound, defaults } = taken[0]!;
        const name = parameter.name ?? '';
        return (bound.get(name) ?? []).map((text) => ({ text, place: defaults.has(name) ? declared : args[0]!.place }));
      }
      if (taken.length > 0) return [];
      if (parameter.pack) return args.slice(index);
      return args[index] ? [args[index]!] : fallback;
    });
  }

  /**
   * The classes a parameter reaches, each once, with the argument that writes
   * it: those its own instantiations write, then those of each template whose
   * parameter they pass on, a hop at a time and each parameter once, so a
   * cycle ends. It stops past the class cap, and gives null at a template
   * whose instantiations aren't read.
   */
  async classesOf(start: Slot): Promise<Map<string, { node: Node; at: Argument }> | null> {
    const classes = new Map<string, { node: Node; at: Argument }>();
    const seen = new Set([slotKey(start)]);
    let frontier = [start];
    for (let hop = 0; hop <= MAX_TEMPLATE_HOPS && frontier.length > 0; hop++) {
      const next: Slot[] = [];
      for (const slot of frontier) {
        const args = await this.argumentsOf(slot);
        if (!args) return null;
        for (const arg of args) {
          const text = arg.text.replace(/\s*\.\.\.$/, '').trim();
          const name = text.replace(/\b(?:const|volatile|typename)\b/g, ' ').trim();
          const outer = IDENTIFIER.test(name) ? this.slotNamed(name, arg.place.templates) : null;
          if (outer) {
            if (!seen.has(slotKey(outer))) next.push(outer);
            seen.add(slotKey(outer));
            continue;
          }
          const node = this.classWritten(text, arg.place);
          if (node && !classes.has(node.id)) classes.set(node.id, { node, at: arg });
          if (classes.size > CPP_TEMPLATE_ARGUMENT_CAP) return classes;
        }
      }
      frontier = next;
    }
    return classes;
  }

  /** The project class an argument names, or null: a class local to the function that writes it first. */
  private classWritten(text: string, place: Place): Node | null {
    if (/[&*()[\]]|\bdecltype\b/.test(stripCppTemplateArguments(text))) return null;
    const segments = cppTypeSegments(text);
    if (!segments) return null;
    const fn = place.fromNodeId ? this.ctx.getNodeById?.(place.fromNodeId) : null;
    if (segments.length === 1 && !isGlobalCppName(text) && fn && FUNCTION_KINDS.has(fn.kind)) {
      const local = nodesNamedIn(this.ctx.getNodesInFile(place.filePath), segments[0]).filter((n) => CLASS_KINDS.has(n.kind) && n.name === segments[0] &&
        n.startLine >= fn.startLine && endOf(n) <= endOf(fn) && n.startLine <= place.line);
      if (local.length > 0) return local[local.length - 1]!;
    }
    const found = this.named(text, place);
    return found && CLASS_KINDS.has(found.kind) && this.sees(place.filePath, found) ? found : null;
  }
}

const position = (a: UnresolvedRef, b: UnresolvedRef): number =>
  (a.filePath < b.filePath ? -1 : a.filePath > b.filePath ? 1 : 0) || a.line - b.line || a.column - b.column ||
  (a.referenceName < b.referenceName ? -1 : a.referenceName > b.referenceName ? 1 : 0) || (a.referenceKind < b.referenceKind ? -1 : a.referenceKind > b.referenceKind ? 1 : 0);

/**
 * One edge per class a failed reference through a template parameter reaches
 * (see the top of this file), in file and line order. Reads the graph and
 * source only. A shard takes the references of a run of the C++ files.
 */
export async function cppTemplateArgumentEdges(
  queries: QueryBuilder, ctx: ResolutionContext, onYield: MaybeYield, shard?: { index: number; count: number; from?: number; to?: number },
): Promise<Edge[]> {
  if (!ctx.cppTemplates) return [];
  const reader = new TemplateInstantiations(queries, ctx, ctx.cppTemplates, onYield);
  // The names in a file's template heads: most references go no further.
  const declared = await reader.read();
  if (declared.size === 0) return [];
  const refs: UnresolvedRef[] = [];
  const files = ctx.getAllFiles().filter(isCppFileName);
  const from = shard ? (shard.from ?? Math.floor((files.length * shard.index) / shard.count)) : 0;
  const to = shard ? (shard.to ?? Math.floor((files.length * (shard.index + 1)) / shard.count)) : files.length;
  for (const ref of queries.iterateFailedCppMemberReferences(files.slice(from, to).filter((file) => declared.has(file)))) refs.push(ref as UnresolvedRef);
  const groups = new Map<string, { slot: Slot; refs: Array<{ ref: UnresolvedRef; through: Through }> }>();
  let scanned = 0;
  for (const ref of refs.sort(position)) {
    if ((++scanned & 255) === 0) await onYield();
    const caller = ctx.getNodeById?.(ref.fromNodeId);
    const through = caller && reader.through(ref, caller, declared.get(ref.filePath)!);
    if (!through) continue;
    const group = groups.get(slotKey(through.slot));
    if (group) group.refs.push({ ref, through });
    else groups.set(slotKey(through.slot), { slot: through.slot, refs: [{ ref, through }] });
  }
  const found = new Map<UnresolvedRef, Edge[]>();
  for (const { slot, refs: through } of groups.values()) {
    await onYield();
    const classes = await reader.classesOf(slot);
    if (!classes || classes.size > CPP_TEMPLATE_ARGUMENT_CAP) continue;
    for (const { ref, through: way } of through) {
      const edges: Edge[] = [];
      found.set(ref, edges);
      const kind: EdgeKind = ref.referenceKind === 'function_ref' ? 'references' : ref.referenceKind === 'instantiates' ? 'instantiates' : 'calls';
      for (const { node, at } of classes.values()) {
        const target = reader.target(node, way, ref);
        if (!target || target.id === ref.fromNodeId) continue;
        edges.push({
          source: ref.fromNodeId, target: target.id, kind, line: ref.line, column: ref.column, provenance: 'heuristic',
          metadata: {
            synthesizedBy: 'cpp-template-argument', via: way.parameter, argument: node.name, registeredAt: `${at.place.filePath}:${at.place.line}`,
            ...(ref.referenceKind === 'function_ref' ? { fnRef: true } : {}),
          },
        });
      }
    }
  }
  return refs.flatMap((ref) => found.get(ref) ?? []);
}
