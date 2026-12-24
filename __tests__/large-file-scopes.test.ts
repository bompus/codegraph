/**
 * A call in a scope of ten thousand statements costs what it asks about, not
 * the whole scope (#3504).
 *
 * A call's own scope says what its name means there: a C# `using`, a Scala
 * parameter, a Rust `use` or `let`. Each call read its scope again from the
 * start, so a generated file of one long function, table or list of `using`s
 * took 10 to 20 seconds. What a scope says is now read once and kept, and has
 * to say the same: a binder counts from where it is written, not before, and
 * not from a block that has closed.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

/** What a case may take on a loaded machine. Each takes about two seconds. */
const ALLOWED_MS = 60_000;

describe('calls in a scope of thousands of statements', () => {
  let dir: string | undefined;
  let cg: CodeGraph | undefined;
  afterEach(() => {
    cg?.close();
    cg = undefined;
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  async function index(files: Record<string, string>): Promise<number> {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-large-scopes-'));
    for (const [rel, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), content);
    }
    const started = Date.now();
    cg = await CodeGraph.init(dir, { index: true });
    return Date.now() - started;
  }
  /** Each call in `file`: its line, and the file and name it links to. */
  const calls = (file: string): string[] => cg!.getNodesInFile(file)
    .flatMap((n) => cg!.getOutgoingEdges(n.id)).filter((e) => e.kind === 'calls')
    .map((e) => { const t = cg!.getNode(e.target)!; return `${e.line} -> ${t.filePath}:${t.name}`; }).sort();
  const lines = (count: number, line: (i: number) => string): string => Array.from({ length: count }, (_, i) => line(i)).join('\n');

  it('one Scala function, one Rust function, one Rust table and a C# file of `using`s', async () => {
    const count = 20_000;
    const took = await index({
      'src/Big.scala': `object Big {\n  def helper(x: Int): Int = x\n  def run(): Unit = {\n${lines(count, (i) => `    helper(${i})`)}\n  }\n}\n`,
      'src/run.rs': `fn helper(x: i32) -> i32 { x }\n\nfn run() {\n${lines(count, (i) => `    helper(${i});`)}\n}\n`,
      'src/table.rs': `const fn entry(x: i32) -> i32 { x }\n\nstatic ROWS: &[(i32, i32)] = &[\n${lines(count, (i) => `    (${i}, entry(${i})),`)}\n];\n`,
      'src/Big.cs': `${lines(count, (i) => `using Pkg.Mod${i};`)}\npublic class Big { }\n`,
    });
    expect(took).toBeLessThan(ALLOWED_MS);
    expect(calls('src/run.rs')).toHaveLength(count);
    expect(calls('src/Big.scala')).toHaveLength(count);
  }, 300_000);

  it('a Scala name bound in a function counts from there on, and in it alone', async () => {
    await index({
      'src/Tools.scala': 'package app\n\nobject Tools {\n  def render(x: Int): Int = x\n  def paint(x: Int): Int = x\n}\n',
      'src/Use.scala': [
        'package app', '', 'import app.Tools._', '', 'object Use {',
        '  def early(): Int = {',
        '    render(1)', // 7: before the local one
        '    val render = (x: Int) => x + 1',
        '    render(2)', // 9: the local one
        '  }',
        '  def bound(paint: Int => Int): Int = {',
        '    paint(3)', // 12: the parameter
        '  }',
        '  def free(): Int = paint(4)', // 14
        '  test("in a block no function is around") {',
        '    val local = (x: Int) => x',
        '    local(5)', // 17: the block's own
        '  }',
        '}', '',
      ].join('\n'),
    });
    expect(calls('src/Use.scala').filter((c) => !c.includes('local'))).toEqual(['14 -> src/Tools.scala:paint', '7 -> src/Tools.scala:render']);
    const locals = cg!.getNodesByName('local').flatMap((n) => cg!.getIncomingEdges(n.id).filter((e) => e.kind === 'calls').map((e) => `${e.line} -> ${n.startLine}`)).sort();
    expect(locals).toEqual(['17 -> 16']);
  }, 120_000);

  it("a Rust block's own `use` and `let` hold in it alone", async () => {
    await index({
      'Cargo.toml': '[package]\nname = "app"\nversion = "0.1.0"\n',
      'src/lib.rs': [
        'mod a;', 'mod b;', '',
        'pub fn run() {',
        '    {',
        '        use crate::a::make;',
        '        make();', // 7
        '        let part = crate::a::Part;',
        '        part.fit();', // 9
        '    }',
        '    use crate::b::make;',
        '    make();', // 12
        '    let part = crate::b::Part;',
        '    part.fit();', // 14
        '}', '',
      ].join('\n'),
      'src/a.rs': 'pub fn make() {}\npub struct Part;\nimpl Part { pub fn fit(&self) {} }\n',
      'src/b.rs': 'pub fn make() {}\npub struct Part;\nimpl Part { pub fn fit(&self) {} }\n',
    });
    expect(calls('src/lib.rs')).toEqual(['12 -> src/b.rs:make', '14 -> src/b.rs:fit', '7 -> src/a.rs:make', '9 -> src/a.rs:fit']);
  }, 120_000);

  it("a C# namespace's own `using` and alias hold in it alone", async () => {
    const type = (ns: string): string => `namespace ${ns} { public class Part { public static int Fit() { return 1; } } }\n`;
    await index({
      'src/A.cs': type('Lib.A'), 'src/B.cs': type('Lib.B'),
      'src/Use.cs': [
        'namespace One { using Lib.A;', '  class U {', '    int F() { return Part.Fit(); }', '  } }', // 3
        'namespace Two { using P = Lib.B.Part;', '  class U {', '    int F() { return P.Fit(); }', '  } }', '', // 7
      ].join('\n'),
    });
    expect(calls('src/Use.cs')).toEqual(['3 -> src/A.cs:Fit', '7 -> src/B.cs:Fit']);
  }, 120_000);
});
