/**
 * A C# call through a null-conditional or null-forgiving receiver —
 * `_maybe?.Send("b")`, `_maybe!.Send("c")` — calls the member a plain `.`
 * would (#2906). The extractor kept the receiver's raw text, `_maybe?.Send`,
 * which no receiver rule reads, so every such call went unlinked: in the
 * issue's sample only `_mailer.Send("a")` reached `Mailer.Send`. The chain is
 * now spelled with plain dots, and the receiver is typed as `_maybe.Send` is:
 * a field, a property or a parameter declared `Mailer?`.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { tryKernelExtract } from '../src/extraction/kernel';
import { TreeSitterExtractor } from '../src/extraction/tree-sitter';

const CONSUMER = `public class Mailer
{
    public void Send(string to) { }
}

public class Queue
{
    public void Send(string to) { }
}

public class Consumer
{
    private readonly Mailer _mailer = new Mailer();
    private Mailer? _maybe;
    private Mailer? Maybe { get; set; }

    public void Plain() { _mailer.Send("a"); }
    public void NullConditional() { _maybe?.Send("b"); }
    public void NullForgiving() { _maybe!.Send("c"); }
    public void ThisNullConditional() { this._maybe?.Send("d"); }
    public void Property() { Maybe?.Send("e"); }
    public void Parameter(Mailer? m) { m?.Send("f"); }
    public void Wrapped()
    {
        _maybe
            ?.Send("g");
    }
}
`;

describe('C# null-conditional receivers are recorded with plain dots (#2906)', () => {
  it('names every call as its plain form does', () => {
    const names = tryKernelExtract('Consumer.cs', CONSUMER, 'csharp')!.unresolvedReferences
      .filter((r) => r.referenceKind === 'calls')
      .map((r) => r.referenceName.replace(/\s+/g, ''))
      .sort();
    expect(names).toEqual([
      'Maybe.Send',
      '_mailer.Send',
      '_maybe.Send',
      '_maybe.Send',
      '_maybe.Send',
      'm.Send',
      'this._maybe.Send',
    ]);
  });
});

it('reads every spelling as the plain dot, in the kernel and the generic extractor alike', () => {
  for (const call of ['p!!.Force()', 'p! .Force()', 'p!!?.Force()', 'p?.Force()', 'p!?.Force()']) {
    const source = `class C { void M() { ${call}; } }\n`;
    for (const result of [tryKernelExtract('C.cs', source, 'csharp')!, new TreeSitterExtractor('C.cs', source, 'csharp').extract()]) {
      expect(result.unresolvedReferences.map((r) => r.referenceName.replace(/\s/g, '')), call).toEqual(['p.Force']);
    }
  }
});

describe('C# null-conditional calls link the receiver type\'s method', () => {
  let root = '';
  let cg: CodeGraph | undefined;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cs-nullcond-'));
    fs.writeFileSync(
      path.join(root, 'App.csproj'),
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework><Nullable>enable</Nullable></PropertyGroup></Project>\n',
    );
    fs.writeFileSync(path.join(root, 'Consumer.cs'), CONSUMER);
    cg = await CodeGraph.init(root, { index: true });
  }, 60_000);

  afterAll(() => {
    cg?.close();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  /** `<caller> -> <callee>` for every call edge into a `Send`. */
  function sends(): string[] {
    const out: string[] = [];
    for (const target of cg!.getNodesInFile('Consumer.cs').filter((n) => n.name === 'Send')) {
      for (const e of cg!.getIncomingEdges(target.id).filter((x) => x.kind === 'calls')) {
        out.push(`${cg!.getNode(e.source)!.name} -> ${target.qualifiedName}`);
      }
    }
    return out.sort();
  }

  // (Wrapped's receiver sits alone on the line above `?.Send(…)`. It links no
  // better than the same call written with a plain `.`: the chain keeps its
  // line break.)
  it("links `_maybe?.Send(…)` and its kin to Mailer's Send, never Queue's", () => {
    expect(sends()).toEqual([
      'NullConditional -> Mailer::Send',
      'NullForgiving -> Mailer::Send',
      'Parameter -> Mailer::Send',
      'Plain -> Mailer::Send',
      'Property -> Mailer::Send',
      'ThisNullConditional -> Mailer::Send',
    ]);
  });
});
