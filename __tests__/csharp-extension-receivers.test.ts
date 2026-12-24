/**
 * A C# call of a method the receiver's type doesn't declare is a call of the
 * extension method whose `this` parameter takes that type (#2906). A literal
 * receiver — `"hi".Shout()` — was never typed, so the call went unlinked; a
 * typed one reached an extension by its name alone, whichever type its
 * `this` took: `s.Shout()` on a `string` and `_mailer.Shout()` on a `Mailer`
 * could each land on the other's `Shout`, or on nothing when both existed.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

const FILES: Record<string, string> = {
  'App.csproj':
    '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework><Nullable>enable</Nullable></PropertyGroup></Project>\n',
  'Ext.cs': `using System.Collections.Generic;

namespace App;

public interface IMailer { }

public class Mailer : IMailer { }

public class Queue { }

public static class TextExtensions
{
    public static string Shout(this string text) => text;
    public static int Twice(this int n) => n * 2;
}

public static class MailerExtensions
{
    public static void Shout(this Mailer mailer) { }
    public static void Drain(this Queue queue) { }
    public static void Drain(this Mailer mailer, int n) { }
    public static void Ping(this IMailer mailer) { }
    public static void Tag<T>(this T item, string tag) { }
}
`,
  'Other/Hidden.cs': `namespace Other;

public static class HiddenExtensions
{
    public static void Ping(this App.Mailer mailer, int times) { }
}
`,
  'Consumer.cs': `namespace App;

public class Consumer
{
    private readonly Mailer _mailer = new Mailer();

    public string Literal() => "hi".Shout();
    public int Number() => 21.Twice();
    public string Local() { string s = "x"; return s.Shout(); }
    public void OnMailer() { _mailer.Shout(); }
    public void DrainQueue(Queue q) { q.Drain(); }
    public void DrainMailer() { _mailer.Drain(3); }
    public void Interface() { _mailer.Ping(); }
    public void Generic() { _mailer.Tag("x"); }
    public string Trim(string s) => s.Trim();
    private readonly App.Mailer _qualified = new App.Mailer();
    public void Qualified() { _qualified.Shout(); }
    public void Rooted(global::App.Mailer rooted) { rooted.Shout(); }
}
`,
};

describe('C# extension methods match the receiver by the `this` type', () => {
  let root = '';
  let cg: CodeGraph | undefined;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cs-ext-'));
    for (const [rel, content] of Object.entries(FILES)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), content);
    }
    cg = await CodeGraph.init(root, { index: true });
  }, 60_000);

  afterAll(() => {
    cg?.close();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  /** `<line> <owner>::<method>` for every call the Consumer method `name` makes. */
  function calls(name: string): string[] {
    const fn = cg!.getNodesInFile('Consumer.cs').find((n) => n.name === name && n.kind === 'method');
    expect(fn, name).toBeDefined();
    return cg!
      .getOutgoingEdges(fn!.id)
      .filter((e) => e.kind === 'calls')
      .map((e) => {
        const t = cg!.getNode(e.target)!;
        return `${t.startLine} ${t.qualifiedName}`;
      })
      .sort();
  }

  it('links a call on a literal to the extension that takes its type', () => {
    expect(calls('Literal')).toEqual(['13 App::TextExtensions::Shout']);
    expect(calls('Number')).toEqual(['14 App::TextExtensions::Twice']);
  });

  it("picks the extension by the receiver's declared type, not by its name alone", () => {
    expect(calls('Local')).toEqual(['13 App::TextExtensions::Shout']);
    expect(calls('OnMailer')).toEqual(['19 App::MailerExtensions::Shout']);
    expect(calls('DrainQueue')).toEqual(['20 App::MailerExtensions::Drain']);
    expect(calls('DrainMailer')).toEqual(['21 App::MailerExtensions::Drain']);
  });

  it('reads the type written with its namespace', () => {
    expect(calls('Qualified')).toEqual(['19 App::MailerExtensions::Shout']);
    expect(calls('Rooted')).toEqual(['19 App::MailerExtensions::Shout']);
  });

  it("reaches one that takes an interface the type implements, or any type, but not one in a namespace the file doesn't use", () => {
    expect(calls('Interface')).toEqual(['22 App::MailerExtensions::Ping']);
    expect(calls('Generic')).toEqual(['23 App::MailerExtensions::Tag']);
  });

  it("links nothing for a string's own method", () => {
    expect(calls('Trim')).toEqual([]);
  });
});

/** One extension class copied into two projects, as .NET Aspire's ServiceDefaults template leaves it. */
const SERVICE_DEFAULTS = `namespace Microsoft.Extensions.Hosting;

public static class Extensions
{
    public static TBuilder AddServiceDefaults<TBuilder>(this TBuilder builder) where TBuilder : IHostApplicationBuilder
    {
        builder.ConfigureTelemetry();
        return builder;
    }

    public static TBuilder ConfigureTelemetry<TBuilder>(this TBuilder builder) where TBuilder : IHostApplicationBuilder => builder;
}
`;

const COPIES: Record<string, string> = {
  'A/A.ServiceDefaults/Extensions.cs': SERVICE_DEFAULTS,
  'B/B.ServiceDefaults/Extensions.cs': SERVICE_DEFAULTS,
  'B/B.Web/Program.cs': `using Microsoft.Extensions.Hosting;

namespace B.Web;

public class Builder { }

public static class Program
{
    public static void Main(Builder builder)
    {
        builder.AddServiceDefaults();
    }
}
`,
};

describe('C# extension methods copied into several projects (#2906)', () => {
  let root = '';
  let cg: CodeGraph | undefined;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cs-ext-copies-'));
    for (const [rel, content] of Object.entries(COPIES)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), content);
    }
    cg = await CodeGraph.init(root, { index: true });
  }, 60_000);

  afterAll(() => {
    cg?.close();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  /** `<target file>::<name>` for every call the method `name` in `file` makes. */
  function callsIn(file: string, name: string): string[] {
    const fn = cg!.getNodesInFile(file).find((n) => n.name === name && n.kind === 'method');
    expect(fn, `${file} ${name}`).toBeDefined();
    return cg!
      .getOutgoingEdges(fn!.id)
      .filter((e) => e.kind === 'calls')
      .map((e) => `${cg!.getNode(e.target)!.filePath}::${cg!.getNode(e.target)!.name}`)
      .sort();
  }

  it("links each call to its own project's copy", () => {
    expect(callsIn('A/A.ServiceDefaults/Extensions.cs', 'AddServiceDefaults')).toEqual(['A/A.ServiceDefaults/Extensions.cs::ConfigureTelemetry']);
    expect(callsIn('B/B.ServiceDefaults/Extensions.cs', 'AddServiceDefaults')).toEqual(['B/B.ServiceDefaults/Extensions.cs::ConfigureTelemetry']);
    expect(callsIn('B/B.Web/Program.cs', 'Main')).toEqual(['B/B.ServiceDefaults/Extensions.cs::AddServiceDefaults']);
  });
});

/** One extension per way its namespace can be in reach, or not, of a caller that has no `using` for it. */
const project = (items = '') => `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup>${items}</Project>\n`;
const extension = (namespace: string, name: string) =>
  `namespace ${namespace};\npublic static class ${name}Extensions\n{\n    public static void ${name}(this Core.Mailer mailer) { }\n}\n`;
const REACH: Record<string, string> = {
  'Web/Web.csproj': project('<ItemGroup><Using Include="Lib.FromProject" /></ItemGroup>'),
  'Web/GlobalUsings.cs': 'global using Lib.FromGlobal;\n',
  'Web/Web.cs': `namespace Web;
public class Page
{
    public void Global(Core.Mailer mailer) { mailer.ByGlobal(); }
    public void Project(Core.Mailer mailer) { mailer.ByProject(); }
}
`,
  'Lib/Lib.csproj': project(),
  'Lib/Mailer.cs': 'namespace Core;\npublic class Mailer { }\n',
  'Lib/ByGlobal.cs': extension('Lib.FromGlobal', 'ByGlobal'),
  'Lib/ByProject.cs': extension('Lib.FromProject', 'ByProject'),
  'Lib/Dotted.cs': extension('Outer.Inner', 'Dotted'),
  'Lib/Around.cs': extension('Outer', 'Around'),
  'Lib/Unrelated.cs': extension('Inner', 'Unrelated'),
  'Lib/Nested.cs': `namespace Outer
{
    namespace Inner
    {
        public class Caller
        {
            public void Dotted(Core.Mailer mailer) { mailer.Dotted(); }
            public void Around(Core.Mailer mailer) { mailer.Around(); }
            public void Unrelated(Core.Mailer mailer) { mailer.Unrelated(); }
            public void Global(Core.Mailer mailer) { mailer.ByGlobal(); }
        }
    }
}
`,
};

describe('a C# extension method is in reach of a call', () => {
  let root = '';
  let cg: CodeGraph | undefined;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cs-ext-reach-'));
    for (const [rel, content] of Object.entries(REACH)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), content);
    }
    cg = await CodeGraph.init(root, { index: true });
  }, 60_000);

  afterAll(() => {
    cg?.close();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ['through a global using in another file', 'Web/Web.cs', 'Global', ['ByGlobal']],
    ['through a Using item of the project file', 'Web/Web.cs', 'Project', ['ByProject']],
    ['from nested namespace blocks that spell its namespace', 'Lib/Nested.cs', 'Dotted', ['Dotted']],
    ['from a namespace inside its own', 'Lib/Nested.cs', 'Around', ['Around']],
    ['but not from a block that shares its last name only', 'Lib/Nested.cs', 'Unrelated', []],
    ["but not through another project's global using", 'Lib/Nested.cs', 'Global', []],
  ])('%s', (_, file, name, expected) => {
    const fn = cg!.getNodesInFile(file).find((n) => n.name === name && n.kind === 'method')!;
    expect(cg!.getOutgoingEdges(fn.id).filter((e) => e.kind === 'calls').map((e) => cg!.getNode(e.target)!.name)).toEqual(expected);
  });
});

describe('a C# extension method of a long class header, or of one of two classes of a name', () => {
  let root = '';
  let cg: CodeGraph | undefined;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cs-ext-names-'));
    const parameters = Array.from({ length: 14 }, (_, i) => `    int part${i}`).join(',\n');
    fs.writeFileSync(path.join(root, 'Long.cs'), `namespace Core;

public interface IMailer { }

public class Mailer(
${parameters}
) : IMailer
{
}

public static class MailerExtensions { public static void Ping(this IMailer mailer) { } }

public class LongHeader { public void Go(Mailer mailer) { mailer.Ping(); } }
`);
    fs.writeFileSync(path.join(root, 'A.cs'), 'namespace A;\n\npublic static class Extensions { public static void Shout(this object o) { } }\n');
    fs.writeFileSync(path.join(root, 'B.cs'), 'namespace B;\n\npublic static class Extensions { public static void Shout(this string s) { } }\n');
    fs.writeFileSync(path.join(root, 'Use.cs'), 'using static A.Extensions;\n\nnamespace C;\n\npublic class Use { public void Go(string s) { s.Shout(); } }\n');
    cg = await CodeGraph.init(root, { index: true });
  }, 60_000);

  afterAll(() => {
    cg?.close();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ['LongHeader', ['Core::MailerExtensions::Ping']],
    ['Use', ['A::Extensions::Shout']],
  ])('%s links %j', (name, expected) => {
    const go = cg!.getNodesByKind('method').find((n) => n.qualifiedName.endsWith(`::${name}::Go`))!;
    expect(cg!.getOutgoingEdges(go.id).filter((e) => e.kind === 'calls').map((e) => cg!.getNode(e.target)!.qualifiedName)).toEqual(expected);
  });
});
