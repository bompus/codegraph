/**
 * Which type or module a Rust path means when the project has another of the
 * same name: a dependency's type, or one in an inline module.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

let root = '';
let cg: CodeGraph | undefined;

afterEach(() => {
  cg?.close();
  cg = undefined;
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

/** What each function of `src/lib.rs` calls or references as a function, `kind file:qualified name`. */
async function linksOf(files: Record<string, string>): Promise<(fn: string) => string[]> {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-rust-namesakes-'));
  for (const [rel, content] of Object.entries({ 'Cargo.toml': '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n', ...files })) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  const graph = (cg = await CodeGraph.init(root, { index: true }));
  return (fn) => {
    const node = graph.getNodesInFile('src/lib.rs').find((n) => n.name === fn && (n.kind === 'function' || n.kind === 'method'));
    expect(node, fn).toBeDefined();
    return graph
      .getOutgoingEdges(node!.id)
      .map((e) => ({ kind: e.kind, target: graph.getNode(e.target)! }))
      .filter((e) => e.target.kind === 'function' || e.target.kind === 'method')
      .map((e) => `${e.kind} ${e.target.filePath}:${e.target.startLine} ${e.target.qualifiedName}`)
      .sort();
  };
}

describe('a Rust path to a name the project declares twice', () => {
  it("is a dependency's type when its head is no module of the project's", async () => {
    const links = await linksOf({
      'src/lib.rs': `pub mod stream;
pub struct Entry { inner: walkdir::Entry }
impl Entry {
    pub fn new() -> Entry { todo!() }
    pub fn path(&self) -> u8 { self.inner.path() }
}
pub fn make() { walkdir::Entry::new(); }
pub fn pass(v: Vec<u8>) { v.into_iter().map(walkdir::Entry::new); }
pub fn own() { stream::Entry::new(); }
`,
      'src/stream.rs': 'pub struct Entry;\nimpl Entry { pub fn new() -> Entry { Entry } }\n',
    });
    expect(links('path')).toEqual([]);
    expect(links('make')).toEqual([]);
    expect(links('pass')).toEqual([]);
    expect(links('own')).toEqual(['calls src/stream.rs:2 Entry::new']);
  });

  it("tells the file's import from the type an inline module declares", async () => {
    const links = await linksOf({
      'src/lib.rs': `pub mod shapes;
use crate::shapes::Graph;
pub mod inner {
    pub struct Graph;
    impl Graph { pub fn counts(&self) -> u32 { 1 } }
}
pub fn called(g: &Graph) { Graph::counts(g); }
pub fn passed(g: Option<&Graph>) { g.map(Graph::counts); }
pub fn nested(g: Option<&inner::Graph>) { g.map(inner::Graph::counts); }
`,
      'src/shapes.rs': 'pub struct Graph;\nimpl Graph { pub fn counts(&self) -> u32 { 0 } }\n',
    });
    expect(links('called')).toEqual(['calls src/shapes.rs:2 Graph::counts']);
    expect(links('passed')).toEqual(['references src/shapes.rs:2 Graph::counts']);
    expect(links('nested')).toEqual(['references src/lib.rs:5 Graph::counts']);
  });

  it("is a dependency's type for the project's trait impls too, unless the impl is for that type", async () => {
    const links = await linksOf({
      'src/lib.rs': `pub struct Error;
impl std::error::Error for Error { fn source(&self) -> Option<&(dyn std::error::Error + 'static)> { None } }
pub fn cause(e: std::io::Error) { e.source(); }
pub fn own(e: Error) { e.source(); }

pub struct Entry;
pub trait Depth { fn depth(&self) -> u8; }
impl Depth for Entry { fn depth(&self) -> u8 { 0 } }
pub trait Hidden { fn hidden(&self) -> bool; }
impl Hidden for walkdir::Entry { fn hidden(&self) -> bool { false } }
pub fn walk(e: walkdir::Entry) { e.hidden(); }
pub fn deep(e: walkdir::Entry) { e.depth(); }
`,
    });
    expect(links('cause')).toEqual([]);
    expect(links('own')).toEqual(['calls src/lib.rs:2 Error::source']);
    expect(links('walk')).toEqual(['calls src/lib.rs:10 Entry::hidden']);
    expect(links('deep')).toEqual([]);
  });

  it('is what a glob inside the function brings in, ahead of the module around it', async () => {
    const links = await linksOf({
      'src/lib.rs': `pub mod shapes;
use crate::shapes::Graph;
pub mod inner {
    pub struct Graph;
    impl Graph { pub fn counts(&self) -> u32 { 1 } }
    pub fn through_glob(g: Option<&super::Graph>) { use super::*; g.map(Graph::counts); }
    pub fn plain(g: Option<&Graph>) { g.map(Graph::counts); }
}
`,
      'src/shapes.rs': 'pub struct Graph;\nimpl Graph { pub fn counts(&self) -> u32 { 0 } }\n',
    });
    expect(links('through_glob')).toEqual(['references src/shapes.rs:2 Graph::counts']);
    expect(links('plain')).toEqual(['references src/lib.rs:5 Graph::counts']);
  });

  it('ends at a head whose modules glob and alias each other', async () => {
    const links = await linksOf({
      'src/lib.rs': `pub mod a;
pub mod b;
use a::*;
pub use aaa::item as bbb;
pub use bbb::item as aaa;
pub struct Entry;
impl Entry { pub fn go(&self) {} pub fn new() -> Entry { Entry } }
pub fn through(v: aaa::Entry) { v.go(); }
pub fn made() { missing::Entry::new(); }
pub fn passed(v: Vec<u8>) { v.into_iter().map(bbb::Entry::new); }
pub fn held(v: b::Entry) { v.go(); }
`,
      'src/a.rs': 'pub use crate::b::*;\npub use ccc::item as ddd;\n',
      'src/b.rs': 'pub use crate::a::*;\npub use ddd::item as ccc;\npub struct Entry;\nimpl Entry { pub fn go(&self) {} }\n',
    });
    for (const fn of ['through', 'made', 'passed']) expect(links(fn), fn).toEqual([]);
    expect(links('held')).toEqual(['calls src/b.rs:4 Entry::go']);
  });
});
