/**
 * A C# method group through a receiver — `Task.Run(worker.Run)`, `Action
 * later = worker.Run;` — names a method as a value (#2906). The extractor
 * kept such a value only when the receiver was `this`, so `callers` and
 * `impact` on `Worker.Run` said nothing used it. The value now keeps its
 * receiver, as Go's and Python's member values do, and links the method of
 * the receiver's declared type (or of the type it names), or nothing: a
 * property read is captured the same way and links nothing.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { extractFromSource } from '../src/extraction';

const CONSUMER = `using System;
using System.Threading.Tasks;

namespace App;

public class Worker
{
    public string Name { get; set; } = "";
    public void Run() { }
    public static void Tick() { }
}

public class Runner
{
    public void Run() { }
}

public class Consumer
{
    private readonly Worker _worker = new Worker();

    public Task MethodGroupArgument()
    {
        var worker = new Worker();
        return Task.Run(worker.Run);
    }

    public Action MethodGroupAssignment()
    {
        var worker = new Worker();
        Action later = worker.Run;
        return later;
    }

    public void Field() { Task.Run(this._worker.Run); }

    public void Static() { Task.Run(Worker.Tick); }

    public string Property(Worker w) { var name = w.Name; return name; }

    public void Keyword(string s) { Func<string> f = s.Trim; }
}
`;

describe('C# method groups through a receiver are recorded with it (#2906)', () => {
  it('keeps the receiver, at the member name', () => {
    const refs = extractFromSource('Consumer.cs', CONSUMER, 'csharp').unresolvedReferences
      .filter((r) => r.referenceKind === 'function_ref')
      .map((r) => `${r.referenceName} ${r.line}:${r.column}`)
      .sort();
    expect(refs).toEqual([
      'Worker.Tick 37:43',
      '_worker.Run 35:48',
      'w.Name 39:52',
      'worker.Run 25:31',
      'worker.Run 31:30',
      's.Trim 41:55',
    ].sort());
  });
});

describe('C# method groups link the method of the receiver\'s type', () => {
  let root = '';
  let cg: CodeGraph | undefined;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cs-groups-'));
    fs.writeFileSync(
      path.join(root, 'App.csproj'),
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n',
    );
    fs.writeFileSync(path.join(root, 'Consumer.cs'), CONSUMER);
    cg = await CodeGraph.init(root, { index: true });
  }, 60_000);

  afterAll(() => {
    cg?.close();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  /** `<caller> -> <target>` for every `references` edge out of Consumer's methods. */
  function references(): string[] {
    const out: string[] = [];
    for (const m of cg!.getNodesInFile('Consumer.cs').filter((n) => n.kind === 'method' && n.qualifiedName.includes('Consumer::'))) {
      for (const e of cg!.getOutgoingEdges(m.id).filter((x) => x.kind === 'references')) {
        const t = cg!.getNode(e.target)!;
        if (t.kind === 'method') out.push(`${m.name} -> ${t.qualifiedName}`);
      }
    }
    return out.sort();
  }

  it("links `worker.Run` to Worker's Run, never Runner's, and a property read or a string's method to nothing", () => {
    expect(references()).toEqual([
      'Field -> App::Worker::Run',
      'MethodGroupArgument -> App::Worker::Run',
      'MethodGroupAssignment -> App::Worker::Run',
      'Static -> App::Worker::Tick',
    ]);
  });
});

const PATHS = `using System;
using System.Threading.Tasks;
using W = App.Worker;
using Inner = App.Outer.Worker;

namespace App;

public class Worker { public static void Tick() { } public void Run() { } }

public class Outer { public class Worker { public static void Tick() { } } }

public class Factory { public Worker Worker { get; set; } }

public interface IRun { void Close(); }

public class Base { public virtual void Run() { } }

public class Middle : Base { }

public class Child : Middle, IRun
{
    public override void Run() { }
    public void Nested() { Task.Run(Outer.Worker.Tick); }
    public void Namespaced() { Task.Run(App.Worker.Tick); }
    public void Alias() { Task.Run(W.Tick); }
    public void NestedAlias() { Task.Run(Inner.Tick); }
    public void AliasTyped(W w) { Task.Run(w.Run); }
    public void Unknown(Factory factory) { Task.Run(factory.Worker.Missing); Task.Run(Other.Worker.Tick); }
    public void OnBase() { Action a = base.Run; }
    public void Close() { }
}

public class Stream { public void Close() { } }

public class Line : Base { public class In : Worker { public void Oneline() { Action a = base.Run; } } }

public partial class Split : IRun { public void Half() { Action a = base.Run; } public void Close() { } }
public partial class Split : Base { }

public class Outside : System.IO.Stream, IRun
{
    public override void Close() { Action a = base.Close; }
}
`;

/** An alias that shares its name with the last name of a type written in full. */
const SHADOW = `using System;
using Worker = Other.Worker;

namespace Other { public class Worker { public void Run() { } } }

namespace Shadow
{
    public class User : App.Worker
    {
        public void Parameter(App.Worker b) { Task.Run(b.Run); }
        public void Local() { var b = new App.Worker(); Task.Run(b.Run); }
        public void OnBase() { Action a = base.Run; }
        public void Aliased(Worker b) { Task.Run(b.Run); }
    }
}
`;

describe('C# method groups through a type path, an alias or base', () => {
  let root = '';
  let cg: CodeGraph | undefined;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cs-group-paths-'));
    fs.writeFileSync(path.join(root, 'Paths.cs'), PATHS);
    fs.writeFileSync(path.join(root, 'Shadow.cs'), SHADOW);
    fs.writeFileSync(path.join(root, 'Twins.cs'), `namespace App.One { public class Twin : Base { public override void Run() { } public void Wire() { Action a = base.Run; } } }
namespace App.Two { public class Twin : Worker { public void Wire() { Action a = base.Run; } } }
`);
    cg = await CodeGraph.init(root, { index: true });
  }, 60_000);

  afterAll(() => {
    cg?.close();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ['Nested', ['App::Outer::Worker::Tick']],
    ['Namespaced', ['App::Worker::Tick']],
    ['Alias', ['App::Worker::Tick']],
    ['NestedAlias', ['App::Outer::Worker::Tick']],
    ['AliasTyped', ['App::Worker::Run']],
    ['Unknown', []],
    ['OnBase', ['App::Base::Run']],
  ])('%s links %j', (name, expected) => {
    const from = cg!.getNodesInFile('Paths.cs').find((n) => n.qualifiedName === `App::Child::${name}`)!;
    const methods = cg!.getOutgoingEdges(from.id).filter((e) => e.kind === 'references').map((e) => cg!.getNode(e.target)!).filter((t) => t.kind === 'method');
    expect(methods.map((t) => t.qualifiedName)).toEqual(expected);
  });

  it('never takes an interface\'s method for a base class outside the project', () => {
    const from = cg!.getNodesInFile('Paths.cs').find((n) => n.qualifiedName === 'App::Outside::Close')!;
    expect(cg!.getOutgoingEdges(from.id).filter((e) => e.kind === 'references').map((e) => cg!.getNode(e.target)!.qualifiedName)).toEqual([]);
  });

  it.each([
    ['App::One::Twin::Wire', 'App::Base::Run'],
    ['App::Two::Twin::Wire', 'App::Worker::Run'],
    ['App::Line::In::Oneline', 'App::Worker::Run'],
    ['App::Split::Half', 'App::Base::Run'],
  ])("base in %s is that class's own base: %s", (name, expected) => {
    const from = [...cg!.getNodesInFile('Paths.cs'), ...cg!.getNodesInFile('Twins.cs')].find((n) => n.qualifiedName.replace('App.', 'App::') === name)!;
    const methods = cg!.getOutgoingEdges(from.id).filter((e) => e.kind === 'references').map((e) => cg!.getNode(e.target)!).filter((t) => t.kind === 'method');
    expect(methods.map((t) => t.qualifiedName)).toEqual([expected]);
  });

  it('never reads a type written with its namespace as an alias of its last name', () => {
    const calls = (name: string) => {
      const from = cg!.getNodesInFile('Shadow.cs').find((n) => n.name === name)!;
      return cg!.getOutgoingEdges(from.id).filter((e) => e.kind === 'references').map((e) => cg!.getNode(e.target)!).filter((t) => t.kind === 'method').map((t) => t.qualifiedName);
    };
    expect(calls('Parameter')).toEqual(['App::Worker::Run']);
    expect(calls('Local')).toEqual(['App::Worker::Run']);
    expect(calls('OnBase')).toEqual(['App::Worker::Run']);
    expect(calls('Aliased')).toEqual(['Other::Worker::Run']);
  });
});

const TWO_NAMES: Record<string, string> = {
  'Types.cs': `namespace My.App
{
    public class Worker { public static void Tick() { } public void Run() { } }
    public class Base { public void Run() { } }
}
public class Plain { public static void Tick() { } }
namespace Lib.Core { public class Root { public void Run() { } } }
namespace Third.Core { public class Root { public void Run() { } } }
`,
  'Use.cs': `using System;
using W = My.App.Worker;
using Lib.Core;

namespace Mine.Code
{
    public class User
    {
        public void Path() { Task.Run(My.App.Worker.Tick); }
        public void RootedPath() { Task.Run(global::My.App.Worker.Tick); }
        public void RootedType() { Task.Run(global::Plain.Tick); }
        public void RootedParameter(global::My.App.Worker worker) { Task.Run(worker.Run); }
        public void Alias() { Task.Run(W.Tick); }
        public void Parameter(My.App.Worker worker) { Task.Run(worker.Run); }
        public void AliasParameter(W worker) { Task.Run(worker.Run); }
    }
    public class Written : My.App.Base { public void OnBase() { Action a = base.Run; } }
    public class Rooted : global::My.App.Base { public void OnRooted() { Action a = base.Run; } }
    public class Imported : Root { public void OnImported() { Action a = base.Run; } }
}
`,
};

describe('C# method groups on types of a namespace of two names', () => {
  let root = '';
  let cg: CodeGraph | undefined;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cs-group-names-'));
    for (const [rel, content] of Object.entries(TWO_NAMES)) fs.writeFileSync(path.join(root, rel), content);
    cg = await CodeGraph.init(root, { index: true });
  }, 60_000);

  afterAll(() => {
    cg?.close();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ['Path', 'My.App::Worker::Tick'],
    ['RootedPath', 'My.App::Worker::Tick'],
    ['RootedType', 'Plain::Tick'],
    ['RootedParameter', 'My.App::Worker::Run'],
    ['Alias', 'My.App::Worker::Tick'],
    ['Parameter', 'My.App::Worker::Run'],
    ['AliasParameter', 'My.App::Worker::Run'],
    ['OnBase', 'My.App::Base::Run'],
    ['OnRooted', 'My.App::Base::Run'],
    ['OnImported', 'Lib.Core::Root::Run'],
  ])('%s links %s', (name, expected) => {
    const from = cg!.getNodesInFile('Use.cs').find((n) => n.name === name)!;
    const methods = cg!.getOutgoingEdges(from.id).filter((e) => e.kind === 'references').map((e) => cg!.getNode(e.target)!).filter((t) => t.kind === 'method');
    expect(methods.map((t) => t.qualifiedName)).toEqual([expected]);
  });
});
