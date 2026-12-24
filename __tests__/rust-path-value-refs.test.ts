/**
 * What the native walker, and the generic one that reads files nested too
 * deeply for it, keep of a Rust function passed through its path
 * (`map(Graph::counts)`): the whole path, placed at its last segment. Which
 * item it names is the resolver's (rust-method-path-value.test.ts).
 */
import { afterEach, beforeAll, expect, it } from 'vitest';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { tryKernelExtract } from '../src/extraction/kernel';

const kernelSetting = process.env.CODEGRAPH_KERNEL;

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['rust']);
});

afterEach(() => {
  if (kernelSetting === undefined) delete process.env.CODEGRAPH_KERNEL;
  else process.env.CODEGRAPH_KERNEL = kernelSetting;
});

const SOURCE = `
pub struct Graph { n: u32 }
impl Graph {
    pub fn counts(&self) -> u32 { self.n }
    fn all(v: Vec<u32>) -> Vec<u32> { v.into_iter().map(Self::double).collect() }
    fn double(x: u32) -> u32 { x * 2 }
}
fn report(g: Option<&Graph>, v: Vec<u32>, mut h: Holder) {
    let _ = g.map(Graph::counts); let _ = v.iter().map(crate::util::helper);
    register(m::helper2); h.cb = other::handler; let s = Holder { cb: r#mod::r#fn };
    let arr = [m::cb_a, m::cb_b]; let _ = "ü"; let _ = g.map(m ::  spaced);
    let _ = v.iter().map(Kind::Wrap); let _ = v.iter().map(Limits::MAX);
    let _ = v.iter().map(Vec::<u8>::new); let _ = v.iter().map(m::/* c */commented);
    let _ = Graph::counts(&Graph { n: 1 });
}
`;

it.each([
  ['native', 'LF', SOURCE],
  ['native', 'CRLF', SOURCE.replace(/\n/g, '\r\n')],
  ['generic', 'LF', SOURCE],
])('keeps a function passed through its path (%s walker, %s)', (walker, _eol, source) => {
  if (walker === 'generic') process.env.CODEGRAPH_KERNEL = '0';
  const extracted = walker === 'generic' ? extractFromSource('path-values.rs', source, 'rust') : tryKernelExtract('path-values.rs', source, 'rust')!;
  const lines = source.split('\n');
  const values = extracted.unresolvedReferences
    .filter((r) => r.referenceKind === 'function_ref' && r.referenceName.includes('::'))
    .map((r) => `${r.referenceName}@${lines[r.line - 1]!.slice(r.column).match(/^\w+/)?.[0]}`);
  // No variant, constant, generic path, path with a comment in it, or called path.
  expect(values.sort()).toEqual([
    'Graph::counts@counts', 'Self::double@double', 'crate::util::helper@helper', 'm::cb_a@cb_a', 'm::cb_b@cb_b',
    'm::helper2@helper2', 'm::spaced@spaced', 'other::handler@handler', 'r#mod::r#fn@r',
  ]);
});
