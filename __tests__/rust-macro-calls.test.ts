/**
 * A call written in the arguments of a Rust expression macro — `format!`,
 * `assert_eq!`, `vec!`, `write!`, `println!`, `json!` — links as it does
 * outside one, and a variant path in a `matches!` pattern references its enum
 * (#3251). A macro with a syntax of its own is left alone.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodeGraph } from '../src';
import { tryKernelExtract } from '../src/extraction/kernel';
import { getKernel } from '../src/extraction/kernel/loader';
import { TreeSitterExtractor } from '../src/extraction/tree-sitter';

let root = '';
let cg: CodeGraph | undefined;

afterEach(() => {
  cg?.close();
  cg = undefined;
  if (root) fs.rmSync(root, { recursive: true, force: true });
  root = '';
});

async function index(main: string): Promise<CodeGraph> {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-rust-macro-calls-'));
  const files: Record<string, string> = {
    'Cargo.toml': '[package]\nname = "repro_macro"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\nserde_json = "1"\n',
    'src/main.rs': main,
  };
  for (const [rel, text] of Object.entries(files)) {
    const dest = path.join(root, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, text);
  }
  cg = await CodeGraph.init(root, { index: true });
  return cg;
}

/** `kind target` for each edge out of `fn` (calls and references), sorted. */
function outOf(graph: CodeGraph, fn: string): string[] {
  const node = graph.getNodesByName(fn).find((n) => n.kind === 'function' || n.kind === 'method');
  expect(node, fn).toBeDefined();
  return graph.getOutgoingEdges(node!.id)
    .filter((e) => e.kind === 'calls' || e.kind === 'references')
    .map((e) => `${e.kind} ${graph.getNode(e.target)!.qualifiedName}`)
    .sort();
}

const ISSUE = `use serde_json::json;
use std::fmt;

pub enum Code {
    Bad,
    Good,
}

impl Code {
    pub fn is_known(self) -> bool {
        matches!(self, Code::Bad | Code::Good)
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Code::Bad => "bad",
            Code::Good => "good",
        }
    }
}

pub struct Error {
    code: Code,
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        write!(f, "error {}", self.code.as_str())
    }
}

fn label() -> String {
    "x".to_string()
}

fn count() -> usize {
    3
}

fn size() -> usize {
    2
}

fn in_format() -> String {
    format!("label {}", label())
}

fn in_assert() {
    assert_eq!(count(), 3);
}

fn in_vec() -> Vec<bool> {
    vec![false; size()]
}

fn in_json() -> serde_json::Value {
    json!({"label": label(), "count": count()})
}

fn plain() -> String {
    label()
}

fn main() {
    let e = Error { code: Code::Good };
    println!("{e} {} {} {:?}", in_format(), plain(), in_vec());
    in_assert();
    let _ = in_json();
    let _ = Code::Good.is_known();
}
`;

describe('Rust: calls in the arguments of an expression macro (#3251)', () => {
  it('links the issue\'s calls in format!, assert_eq!, vec!, json!, write! and println!', async () => {
    const graph = await index(ISSUE);
    expect(outOf(graph, 'in_format')).toEqual(['calls label']);
    expect(outOf(graph, 'in_assert')).toEqual(['calls count']);
    expect(outOf(graph, 'in_vec')).toEqual(['calls size']);
    expect(outOf(graph, 'in_json')).toEqual(['calls count', 'calls label']);
    expect(outOf(graph, 'fmt')).toContain('calls Code::as_str');
    expect(outOf(graph, 'main')).toEqual(expect.arrayContaining(['calls in_format', 'calls in_vec', 'calls plain']));
  });

  it('references an enum through the variants of a matches! pattern', async () => {
    const graph = await index(ISSUE);
    expect([...new Set(outOf(graph, 'is_known'))]).toEqual(['references Code']);
  });

  it('leaves a macro with a syntax of its own, a pattern\'s tuple variant and a literal\'s method alone', async () => {
    const graph = await index(`macro_rules! dsl { ($($t:tt)*) => {}; }
fn helper() -> u8 { 1 }
fn other() -> u8 { 2 }
fn guarded(x: Option<u8>) -> bool {
    matches!(x, Some(helper) if other() > 0)
}
fn untouched() {
    dsl!(helper() => other());
    println!("{}", dsl!(helper()));
    let _ = format!("{}", "s".len());
}
fn main() { let _ = guarded(None); untouched(); }
`);
    expect(outOf(graph, 'guarded')).toEqual(['calls other']);
    expect(outOf(graph, 'untouched')).toEqual([]);
  });

  it('calls and variant paths in expression macros are named as they are outside one', () => {
    const source = `
impl Code {
    fn is_known(self) -> bool { matches!(self, Code::Bad | Code::Good(_) | m::Code::Odd { .. }) }
}
fn shapes(f: &mut Formatter, v: &Vis, x: Option<u8>) {
    write!(f, "{} {}", self.code.as_str(), v.a.b().c.d());
    let _ = "ü"; println!("{e} {}", label(), crate::util::take::<u8>(3), ::std::mem::take(&mut y));
    assert_eq!(Foo::new().a().b(), u8::max(1, 2), "{}", (j).k());
    let _ = vec![false; size()]; let _ = vec![a(), b.c()];
    let _ = serde_json::json!({"k": v(), "n": [w(), x?.y()], "z": Mode::A});
    assert!(matches!(x, Some(n) if n.ok()), "{}", format!("{}", inner()).len());
    debug_assert!(v.get::<u8>(1).put(2) && z.await.h() && "s".len() > 0 && 1.5.s() == 0.0);
    dsl!(hidden() => other()); println!("{}", dsl!(hidden2()));
    let _ = format!("{}", |q| q.r(), );
    let _ = format!("{:?}", Foo { a: t(), ..Default::default() });
    let _ = format!("{:?} {:?} {:?}", a.union(b), x.default(), gen());
}
`;
    // Each where its expression starts, and the expression macros' only.
    const viaKernel = tryKernelExtract('macros.rs', source, 'rust')!;
    const lines = source.split('\n');
    const got = viaKernel.unresolvedReferences
      .filter((r) => r.referenceKind === 'calls' || r.referenceKind === 'references')
      .map((r) => `${r.referenceKind === 'calls' ? 'C' : 'R'} ${r.referenceName}@${lines[r.line - 1]!.slice(r.column).match(/^(?:::)?\w+/)?.[0]}`);
    for (const ref of [
      'R Code@Code', 'C self.code.as_str@self', 'C v.a.b().c.d@v', 'C label@label', 'C crate::util::take@crate',
      'C ::std::mem::take@::std', 'C Foo::new().a@Foo', 'C b@Foo', 'C u8::max@u8', 'C size@size', 'C a@a', 'C b.c@b',
      'C v@v', 'C w@w', 'C y@x', 'R Mode@Mode', 'C n.ok@n', 'C inner@inner', 'C len@format', 'C v.get@v',
      'C v.get().put@v', 'C h@z', 'C q.r@q', 'C t@t', 'C Default::default@Default', 'C a.union@a', 'C x.default@x',
      'C gen@gen',
    ]) {
      expect(got, ref).toContain(ref);
    }
    for (const ref of ['C hidden@hidden', 'C other@other', 'C hidden2@hidden2', 'C Some@Some', 'C len@undefined', 'C s@1']) {
      expect(got, ref).not.toContain(ref);
    }
  });

  it('names a qualified path and a parenthesized callee as outside a macro', () => {
    const calls = (body: string) => tryKernelExtract('a.rs', `fn f() { ${body} }`, 'rust')!.unresolvedReferences.map((r) => r.referenceName);
    for (const call of ['<Foo as Bar>::make()', '(helper)()', '(*helper)(1)']) {
      expect(calls(`assert_eq!(${call}, 1);`), call).toEqual(calls(`${call};`));
    }
    // Broken off in the middle, a macro names nothing and stops nothing.
    expect(tryKernelExtract('a.rs', 'fn f() { format!("{}", ready()); matches!(é }', 'rust')!.unresolvedReferences.map((r) => r.referenceName)).toEqual(['ready']);
    // The comma of a subject's type arguments does not start the pattern; a `<` is no bracket.
    expect(calls('matches!(from_str::<Map<K, Vec<V>>>(text()), Ok(_));').sort()).toEqual(['from_str', 'text']);
    expect(calls('matches!(a() < b(), Some(_) if c());')).toEqual(['a', 'b', 'c']);
    expect(calls('matches!(<Map<K, V> as Trait>::make(arg()), Some(_));').sort()).toEqual(calls('<Map<K, V> as Trait>::make(arg());').sort());
    for (const call of ['foo::<{ SIZE }>()', 'Foo::<{ SIZE }>::bar()']) {
      expect(calls(`assert_eq!(${call}, 1);`), call).toEqual(calls(`${call};`));
    }
    const owner = tryKernelExtract('a.rs', 'impl Code { fn f(self) -> bool { matches!(self, Self::Bad | Self::T(_)) } }', 'rust')!;
    expect(owner.unresolvedReferences.map((r) => `${r.referenceKind} ${r.referenceName}`)).toEqual(['references Code', 'references Code']);
    // A function named like a primitive type, and an attribute in a pattern.
    expect(calls('assert_eq!(str(1), 2);')).toEqual(['str']);
    expect(calls('matches!(a, #[cfg(unix)] Some(_) if ready());')).toEqual(['ready']);
    expect(calls('assert!(a < b && b > ::std::cmp::min(a, b));')).toEqual(['::std::cmp::min']);
    // What a cast or an await ends is an operand: the `|` or `<` after it opens nothing.
    expect(calls('assert_eq!(flags as u32 | build_mask(), 9);')).toEqual(['build_mask']);
    expect(calls('assert!(ready().await < limit && limit > ::std::cmp::min(a, b));')).toEqual(['ready', '::std::cmp::min']);
  });

  it('leaves the generic extractor its own references when the kernel can\'t read the macros', () => {
    const source = 'fn f() { ready(); println!("{}", label()); }\nfn g() { done(); }\n';
    const refs = () => new TreeSitterExtractor('a.rs', source, 'rust').extract().unresolvedReferences.map((r) => r.referenceName);
    expect(refs()).toEqual(['ready', 'label', 'done']);
    const kernel = getKernel()!;
    expect(() => kernel.rustMacroRefs!(source, 0)).toThrow(/timeout/);
    const read = vi.spyOn(kernel, 'rustMacroRefs').mockImplementation(() => { throw new Error('timeout'); });
    try {
      expect(refs()).toEqual(['ready', 'done']);
    } finally {
      read.mockRestore();
    }
  });

  it('references the enum of a struct variant built in a macro, and of a Self:: pattern', async () => {
    const graph = await index(`pub enum Mode { D { v: u8 }, E }
pub struct Plain { v: u8 }
mod shapes { pub struct Square { pub v: u8 } }
impl Mode { fn is_e(self) -> bool { matches!(self, Self::E) } }
fn built() { let _ = vec![Mode::D { v: 1 }]; }
fn other() { let _ = vec![shapes::Square { v: 1 }]; let _ = vec![Plain { v: 1 }]; }
fn main() {}
`);
    expect(outOf(graph, 'is_e')).toEqual(['references Mode']);
    expect(outOf(graph, 'built')).toEqual(['references Mode']);
    expect(outOf(graph, 'other')).toEqual([]);
  });

  it('links a macro in a trait constant to the trait', async () => {
    const graph = await index(`pub trait Bar { const READY: bool = matches!(helper(), 1); }
const fn helper() -> u8 { 1 }
fn main() {}
`);
    expect(graph.getCallers(graph.getNodesByName('helper')[0]!.id).map((c) => c.node.name)).toEqual(['Bar']);
  });

  it('calls nothing in a pattern inside a block, an arm or a closure', async () => {
    const graph = await index(`pub enum Mode { A(u8), B }
fn label(v: u8) -> bool { v > 0 }
fn mode() -> Mode { Mode::B }
fn if_let() { assert!({ if let Mode::A(v) = mode() { label(v) } else { false } }); }
fn arms() { assert!(match mode() { Mode::A(v) if label(v) => { label(1) } Mode::A(_) => label(2), Mode::B => false }); }
fn blocks() { assert!(match mode() { Mode::A(v) => unsafe { label(v) } Mode::A(_) => if label(1) { true } else { label(2) } Mode::A(3) => false }); }
fn closure(xs: Vec<Mode>) { println!("{}", xs.iter().filter(|Mode::A(v)| label(*v)).count()); }
fn looped(xs: Vec<Mode>) { dbg!({ for Mode::A(v) in xs { label(v); } }); }
fn main() {}
`);
    const calls = (fn: string) => [...new Set(outOf(graph, fn).filter((e) => e.startsWith('calls ')))];
    expect(calls('if_let')).toEqual(['calls label', 'calls mode']);
    expect(calls('arms')).toEqual(['calls label', 'calls mode']);
    expect(calls('blocks')).toEqual(['calls label', 'calls mode']);
    expect(calls('closure')).toEqual(['calls label']);
    expect(calls('looped')).toEqual(['calls label']);
  });
});
