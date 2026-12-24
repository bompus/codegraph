/** What the C++ template pass reads from text: heads, arguments, namespaces, and code past literals. */
import { describe, it, expect } from 'vitest';
import {
  argumentsBetween, closingAngle, cppCodeText, cppNamespaceBlocks, cppTemplateHeads, cppTypeNamesDeclared, cppTypeSegments, qualifiersBefore,
} from '../src/resolution/cpp-template-text';

describe('a namespace head', () => {
  const names = (text: string): string[] => cppNamespaceBlocks(text).map((b) => b.path.join('::'));

  it.each([
    ['one name', 'namespace a { }', ['a']],
    ['a qualified name', 'namespace a::b { }', ['a::b']],
    ['spaces in a qualified name', 'namespace a :: b { }', ['a::b']],
    ['no name', 'namespace { }', ['']],
    ['an inline namespace', 'inline namespace v1 { }', ['v1']],
    ['a brace on the next line', 'namespace a\n{\n}', ['a']],
    ['a blanked comment in the head', `namespace a${' '.repeat(40)}{ }`, ['a']],
    ['a blanked comment before the name', `namespace${' '.repeat(40)}a { }`, ['a']],
    ['nesting', 'namespace a { namespace b { } }', ['a', 'a::b']],
    ['an alias, which opens nothing', 'namespace a = b::c;', []],
    ['a using directive, which opens nothing', 'using namespace a;', []],
  ])('reads %s', (_form, text, expected) => {
    expect(names(text)).toEqual(expected);
  });

  it('keeps where each block ends', () => {
    const text = 'namespace a { void f() { } } int x;';
    expect(cppNamespaceBlocks(text)).toEqual([{ start: 0, end: text.indexOf('} int'), path: ['a'] }]);
  });

  it('passes a long run of spaces after a name in linear time', () => {
    const text = `namespace a${' '.repeat(160 * 1024)};`;
    const start = performance.now();
    expect(cppNamespaceBlocks(text)).toEqual([]);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

describe('C++ code past its literals', () => {
  it.each([
    ['a line comment', 'a; // Box<Foo>\nb;', 'a;\nb;'],
    ['a block comment', 'a /* Box<Foo>\n*/ b', 'a\n b'],
    ['a string', 'f("Box<Foo>", x)', 'f( , x)'],
    ['an escaped quote', 'f("a\\"Box<Foo>", x)', 'f( , x)'],
    ['a raw string over lines', 'f(R"cc(\n"Box<Foo>"\n)cc", x)', 'f(\n\n , x)'],
    ['a character', "f('\"', Box<Foo>())", 'f( , Box<Foo>())'],
    ['digit separators', "Bits<1'000'000> b;", "Bits<1'000'000> b;"],
  ])('blanks %s', (_form, text, expected) => {
    const code = cppCodeText(text);
    expect(code).toHaveLength(text.length);
    expect(code.replace(/ +/g, ' ').replace(/ \n/g, '\n').replace(/\n (?!\s*,)/g, '\n')).toBe(expected.replace(/ +/g, ' ').replace(/\n (?!\s*,)/g, '\n'));
  });
});

describe('written template arguments', () => {
  const read = (text: string): string[] => {
    const open = text.indexOf('<');
    return argumentsBetween(text, open, closingAngle(text, open)).map((a) => `${a.text}@${a.offset}`);
  };

  it('splits at the top level, past nested lists, parentheses and an arrow', () => {
    expect(read('Map<Key, Box<A, B>, (N > 1), decltype(f)->x>')).toEqual(['Key@4', 'Box<A, B>@9', '(N > 1)@20', 'decltype(f)->x@29']);
  });

  it('takes no comparison for a list', () => {
    expect(closingAngle('a < b; c > d', 2)).toBe(-1);
    expect(closingAngle('if (a < b) { c > d; }', 6)).toBe(-1);
  });

  it('reads the qualifiers before a name, with their arguments', () => {
    const text = 'void ns::Outer<T, U>::Inner::f()';
    expect(qualifiersBefore(text, text.indexOf('f()'))).toEqual([
      { name: 'ns', args: null }, { name: 'Outer', args: ['T', 'U'] }, { name: 'Inner', args: null },
    ]);
  });

  it('gives the names of a written type', () => {
    expect(cppTypeSegments('const ns::Foo<A, B>::Part&')).toEqual(['ns', 'Foo', 'Part']);
    expect(cppTypeSegments('unsigned int')).toBeNull();
    expect(cppTypeSegments('void (*)(int)')).toBeNull();
  });
});

describe('a template head', () => {
  const heads = (...lines: string[]) => cppTemplateHeads(lines, lines.length, lines[lines.length - 1]!.search(/\S/));

  it('gives the parameters in order, with a pack and a default', () => {
    expect(heads('template <typename A, class, class B = Def<A, int>, typename... Rest>', 'struct X {')).toEqual([[
      { name: 'A', pack: false, fallback: null },
      { name: null, pack: false, fallback: null },
      { name: 'B', pack: false, fallback: 'Def<A, int>' },
      { name: 'Rest', pack: true, fallback: null },
    ]]);
  });

  it('gives both heads of a member template defined outside its class', () => {
    expect(heads('template <class T>', 'template <class U>', 'void C<T>::f(U u) {').map((h) => h.map((p) => p.name))).toEqual([['T'], ['U']]);
  });

  it('reads past specifiers and macros, and no other declaration', () => {
    expect(heads('template <class T>', 'MY_INLINE_MACRO static', 'T* Create();')).toHaveLength(1);
    expect(heads('template <class T> struct A;', 'struct B {')).toHaveLength(0);
  });

  it('collects the names a file declares as parameters or aliases', () => {
    const text = 'template <class T, int N> struct A;\nusing Key = T;\ntypedef struct { int x; } Rec;\ntypedef void (*Fn)(int);';
    expect([...cppTypeNamesDeclared(text)].sort()).toEqual(['Fn', 'Key', 'N', 'Rec', 'T']);
  });
});
