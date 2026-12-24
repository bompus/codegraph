/**
 * Typing a Rust receiver stays cheap in a long function and on a trait with
 * many impls. Both used to multiply at every level of the recursion: a name's
 * lookup typed each earlier `let` before checking that it binds the name, and
 * a method lookup typed the call's argument again for every impl. With either,
 * the matching fixture here does not finish indexing.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

let root = '';
let cg: CodeGraph | undefined;

async function index(main: string[]): Promise<CodeGraph> {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-rust-typing-cost-'));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'Cargo.toml'), '[package]\nname = "app"\nversion = "0.1.0"\n');
  fs.writeFileSync(path.join(root, 'src', 'main.rs'), main.join('\n') + '\n');
  cg = await CodeGraph.init(root, { index: true });
  return cg;
}

const callersOf = (graph: CodeGraph, qualified: string) => {
  const target = graph.getNodesByKind('method').find((n) => n.qualifiedName === qualified);
  return graph.getCallers(target!.id).map(({ node }) => node.name);
};

afterEach(() => {
  cg?.close();
  cg = undefined;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('Rust receiver typing cost', () => {
  it('types a name from its own let, whatever came before it', async () => {
    const lets = Array.from({ length: 60 }, (_, i) =>
      `    let step${i + 2} = step${i + 1}.mix(step${i}.mix(step${i + 1}));`);
    const graph = await index([
      'pub struct Paint;',
      'impl Paint { pub fn mix(&self, other: Paint) -> Paint { other } }',
      'pub struct Wall;',
      'impl Wall { pub fn dry(&self) {} }',
      'pub struct Floor;',
      'impl Floor { pub fn dry(&self) {} }',
      'pub fn job(step0: Paint, step1: Paint) {',
      '    let wall = Wall;',
      ...lets,
      '    wall.dry();',
      '}',
      'fn main() {}',
    ]);
    expect(callersOf(graph, 'Wall::dry')).toEqual(['job']);
    expect(callersOf(graph, 'Floor::dry')).toEqual([]);
  }, 30_000);

  it('types a call argument once, not once per impl of the trait', async () => {
    const impls = Array.from({ length: 40 }, (_, i) =>
      `pub struct Kind${i};\nimpl Join<Kind${i}> for Hub { fn join(&self, other: Kind${i}) -> Hub { Hub } }`);
    const graph = await index([
      'pub trait Join<T> { fn join(&self, other: T) -> Hub; }',
      'pub struct Hub;',
      'impl Hub { pub fn done(&self) {} }',
      ...impls,
      'pub fn wire(hub: Hub, k: Kind3) {',
      '    hub.join(hub.join(hub.join(hub.join(hub.join(hub.join(k)))))).done();',
      '}',
      'fn main() {}',
    ]);
    expect(callersOf(graph, 'Hub::done')).toEqual(['wire']);
  }, 30_000);
});
