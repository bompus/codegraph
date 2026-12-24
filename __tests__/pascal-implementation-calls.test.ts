/**
 * What a Pascal call reaches once a routine is located at its
 * implementation (#3453), where the name strategies, which weigh candidates
 * by where they are, find it nearer:
 *  - the overload its argument count fits: HeidiSQL's `SetRedraw(False)`
 *    reached `SetRedraw(AHandle: HWND; const Value: Boolean)`, implemented
 *    nearer the call;
 *  - through a receiver, a method other than the calling routine: SynEdit's
 *    `Attribute[i].Assign(…)` in `TSynCustomHighlighter.Assign` reached the
 *    routine itself, an answer the resolver drops.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

const FILLER = Array.from({ length: 30 }, (_, i) => `procedure Filler${i};\nbegin\nend;`).join('\n');

const FILES: Record<string, string> = {
  'Win.pas': `unit Win;
interface
type
  TWin = class
    procedure SetRedraw(const Value: Boolean); overload;
    procedure SetRedraw(Handle: Integer; const Value: Boolean); overload;
    procedure Log(const Text: string); overload;
    procedure Log(const Text, Detail: string); overload;
    procedure Show(const Caption: string; Flags: Integer = 0); overload;
    procedure Show(Left, Top, Width: Integer); overload;
    procedure Paint;
    procedure Trace;
  end;
  TText = class
    function Append(const S: string): TText; overload;
    function Append(const S: string; Count: Integer): TText; overload;
    procedure Fill;
    procedure Spaced;
  end;
implementation
procedure TWin.SetRedraw(const Value: Boolean);
begin
end;
procedure TWin.Log(const Text: string);
begin
end;
procedure TWin.Show(const Caption: string; Flags: Integer = 0);
begin
end;
${FILLER}
procedure TWin.SetRedraw(Handle: Integer; const Value: Boolean);
begin
end;
procedure TWin.Log(const Text, Detail: string);
begin
end;
procedure TWin.Show(Left, Top, Width: Integer);
begin
end;
procedure TWin.Paint;
begin
  SetRedraw(False);
  SetRedraw(0, True);
  Log(Format('%d, %d', [1, 2]));
  Log('a, b', { a comment, with a comma }
    'c');
  Show('title');
  Show('title', 1);
  Show(1, 2, 3);
end;
procedure TWin.Trace;
var
  log: TWin;
begin
  log := Self;
  log.Log('a', 'b');
end;
function TText.Append(const S: string): TText;
begin
end;
function TText.Append(const S: string; Count: Integer): TText;
begin
end;
procedure TText.Fill;
var
  Text: TText;
begin
  Text.Append('a').Append('b', 2);
  Text.Append('a', 2).Append('b');
  Append('a').Append('b', 2);
end;
procedure TText.Spaced;
begin
  Append { a comment } ('a');
end;
end.
`,
};

describe('a Pascal call reaches the overload its arguments fit', () => {
  let root = '';
  let cg: CodeGraph | undefined;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pascal-overload-fit-'));
    for (const [rel, content] of Object.entries(FILES)) fs.writeFileSync(path.join(root, rel), content);
    cg = await CodeGraph.init(root, { index: true });
  }, 60_000);

  afterAll(() => {
    cg?.close();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  /** For each call the method `from` makes to `name`, by line: the signature of the overload it reaches. */
  function reached(name: string, from = 'Paint'): string[] {
    const caller = cg!.getNodesInFile('Win.pas').find((n) => n.name === from && n.kind === 'method');
    expect(caller).toBeDefined();
    return cg!
      .getOutgoingEdges(caller!.id)
      .filter((e) => e.kind === 'calls')
      .map((e) => ({ line: e.line ?? 0, target: cg!.getNode(e.target)! }))
      .filter((c) => c.target.name === name)
      .sort((a, b) => a.line - b.line)
      .map((c) => c.target.signature ?? '');
  }

  it('reaches the one-parameter overload for one argument, though the other is implemented nearer', () => {
    expect(reached('SetRedraw')).toEqual(['(const Value: Boolean)', '(Handle: Integer; const Value: Boolean)']);
  });

  it('counts arguments past commas in strings, brackets, nested calls, comments and line breaks', () => {
    expect(reached('Log')).toEqual(['(const Text: string)', '(const Text, Detail: string)']);
  });

  it('counts the arguments of the call, not of a receiver named like it', () => {
    expect(reached('Log', 'Trace')).toEqual(['(const Text, Detail: string)']);
  });

  it('counts the arguments of each call of a chain that repeats a name', () => {
    const [one, two] = ['(const S: string): TText', '(const S: string; Count: Integer): TText'];
    const byLine = reached('Append', 'Fill').reduce((all, s, i) => ((all[i >> 1] ??= []).push(s), all), [] as string[][]);
    expect(byLine.map((s) => s.sort())).toEqual([[two, one], [two, one], [two, one]].map((s) => s.sort()));
  });

  it('counts arguments that a comment stands before', () => {
    expect(reached('Append', 'Spaced')).toEqual(['(const S: string): TText']);
  });

  it('counts a parameter with a default as one an argument may leave out', () => {
    expect(reached('Show')).toEqual([
      '(const Caption: string; Flags: Integer = 0)',
      '(const Caption: string; Flags: Integer = 0)',
      '(Left, Top, Width: Integer)',
    ]);
  });
});

describe('a Pascal call through a receiver is not the routine making it', () => {
  let root = '';
  let cg: CodeGraph | undefined;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pascal-receiver-call-'));
    fs.writeFileSync(path.join(root, 'Highlighter.pas'), `unit Highlighter;
interface
type
  TAttr = class
    procedure Assign(Source: TAttr);
  end;
  THighlighter = class
  private
    function GetAttribute(Index: Integer): TAttr;
  public
    procedure Assign(Source: THighlighter);
    property Attribute[Index: Integer]: TAttr read GetAttribute;
  end;
implementation
procedure TAttr.Assign(Source: TAttr);
begin
end;
function THighlighter.GetAttribute(Index: Integer): TAttr;
begin
  Result := nil;
end;
procedure THighlighter.Assign(Source: THighlighter);
var
  i: Integer;
begin
  for i := 0 to 3 do
    Attribute[i].Assign(Source.Attribute[i]);
end;
end.
`);
    cg = await CodeGraph.init(root, { index: true });
  }, 60_000);

  afterAll(() => {
    cg?.close();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it("reaches the receiver's method of the name, not the calling routine", () => {
    const caller = cg!.getNodesInFile('Highlighter.pas').find((n) => n.qualifiedName === 'THighlighter::Assign');
    expect(caller).toBeDefined();
    const called = cg!
      .getOutgoingEdges(caller!.id)
      .filter((e) => e.kind === 'calls')
      .map((e) => cg!.getNode(e.target)!.qualifiedName);
    expect(called).toEqual(['TAttr::Assign']);
  });

  it('and links nothing when several other classes have a method of the name', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pascal-receiver-several-'));
    fs.writeFileSync(path.join(dir, 'Hash.pas'), `unit Hash;
interface
type
  TMd5 = class
    procedure Final;
  end;
  TSha = class
    procedure Final;
  end;
  THasher = class
    procedure Final;
  end;
implementation
procedure TMd5.Final;
begin
end;
procedure TSha.Final;
begin
end;
procedure THasher.Final;
begin
  Parts[0].Final();
end;
end.
`);
    const graph = await CodeGraph.init(dir, { index: true });
    const caller = graph.getNodesInFile('Hash.pas').find((n) => n.qualifiedName === 'THasher::Final')!;
    expect(graph.getOutgoingEdges(caller.id).filter((e) => e.kind === 'calls')).toEqual([]);
    graph.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** The routines `caller` in a one-unit project calls, as `Class::Name(signature)`. */
  async function callsIn(source: string, caller: string): Promise<string[]> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pascal-receiver-one-'));
    fs.writeFileSync(path.join(dir, 'Unit1.pas'), source);
    const graph = await CodeGraph.init(dir, { index: true });
    try {
      const from = graph.getNodesInFile('Unit1.pas').find((n) => n.qualifiedName === caller)!;
      return graph.getOutgoingEdges(from.id).filter((e) => e.kind === 'calls').map((e) => graph.getNode(e.target)!).map((n) => `${n.qualifiedName}${n.signature ?? ''}`).sort();
    } finally {
      graph.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it('nor the nearest of several others from the end of a long routine', async () => {
    const routine = (cls: string, body = '') => `procedure ${cls}.Final;\nbegin\n${body}end;\n`;
    const declared = ['TMd5', 'TSha', 'THasher'].map((c) => `  ${c} = class\n    procedure Final;\n  end;\n`).join('');
    const source = `unit Unit1;\ninterface\ntype\n${declared}implementation\n${routine('TMd5')}${routine('THasher', '  Inc(Count);\n'.repeat(300) + '  Parts[0].Final();\n')}${routine('TSha')}end.\n`;
    expect(await callsIn(source, 'THasher::Final')).toEqual([]);
  });

  it("counts the called name's arguments past its name in the receiver", async () => {
    const source = `unit Unit1;
interface
type
  TWorker = class
    procedure Process; overload;
    procedure Process(A: Integer); overload;
    procedure Process(A, B: Integer); overload;
  end;
  TPool = class
    function Workers(const Name: string): TWorker;
    property Named[const Name: string]: TWorker read Workers;
    procedure Run(Process: Integer);
  end;
implementation
procedure TWorker.Process;
begin
end;
procedure TWorker.Process(A: Integer);
begin
end;
procedure TWorker.Process(A, B: Integer);
begin
end;
function TPool.Workers(const Name: string): TWorker;
begin
end;
procedure TPool.Run(Process: Integer);
begin
  Workers('Process').Process(1, 2);
  Workers(Process).Process(1);
  Named['Process'].Process(3, 4);
  Named[Process].Process(3);
end;
end.
`;
    expect((await callsIn(source, 'TPool::Run')).filter((c) => c.includes('Process'))).toEqual([
      'TWorker::Process(A, B: Integer)', 'TWorker::Process(A, B: Integer)', 'TWorker::Process(A: Integer)', 'TWorker::Process(A: Integer)',
    ]);
  });

  it("types an indexed member by its declaration, and links that type's routine", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pascal-indexed-member-'));
    const one = (name: string, body: string) => `procedure TNode.${name};\nbegin\n  ${body}\nend;\n`;
    fs.writeFileSync(path.join(dir, 'Tree.pas'), `unit Tree;
interface
type
  TBase = class
  protected
    property Below[I: Integer]: TOther read GetBelow;
  end;
  TNode = class(TBase)
  private
    FItems: array of TNode;
    FList: TNodeList;
  public
    procedure Visit;
    procedure Array_;
    procedure Leaf;
    procedure Inherited_;
    procedure List;
    property Child[I: Integer]: TNode read GetChild; default;
    property Leaves[I: Integer]: TLeaf read GetLeaf;
  end;
  TLeaf = class(TNode)
  end;
  TOther = class
    procedure Visit;
    procedure Array_;
    procedure Leaf;
    procedure Inherited_;
    procedure List;
  end;
implementation
${one('Visit', 'Child[0].Visit();')}${one('Array_', 'FItems[0].Array_();')}${one('Leaf', 'Self.Leaves[Count(1)].Leaf();')}${one('Inherited_', 'Below[0].Inherited_();')}${one('List', 'FList[0].List();')}${['Visit', 'Array_', 'Leaf', 'Inherited_', 'List'].map((name) => `procedure TOther.${name};\nbegin\nend;\n`).join('')}end.
`);
    const graph = await CodeGraph.init(dir, { index: true });
    const called = (name: string) => {
      const from = graph.getNodesInFile('Tree.pas').find((n) => n.qualifiedName === `TNode::${name}`)!;
      return graph.getOutgoingEdges(from.id).filter((e) => e.kind === 'calls').map((e) => graph.getNode(e.target)!.qualifiedName);
    };
    try {
      expect(called('Visit')).toEqual(['TNode::Visit']);
      expect(called('Array_')).toEqual(['TNode::Array_']);
      // TLeaf inherits it from the calling class.
      expect(called('Leaf')).toEqual(['TNode::Leaf']);
      expect(called('Inherited_')).toEqual(['TOther::Inherited_']);
      // What a TNodeList holds is not known here.
      expect(called('List')).toEqual([]);
    } finally {
      graph.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("finds the member's type as the declaring unit sees it, wherever it is written", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pascal-indexed-types-'));
    const attr = (unit: string) => `unit ${unit};\ninterface\ntype\n  TAttr = class\n    procedure Visit;\n    procedure Text;\n    procedure Wrapped;\n    procedure Nested;\n    procedure Included;\n    procedure InUnit;\n    procedure Paired;\n    procedure Lower;\n  end;\nimplementation\n${['Visit', 'Text', 'Wrapped', 'Nested', 'Included', 'InUnit', 'Paired', 'Lower'].map((name) => `procedure TAttr.${name};\nbegin\nend;\n`).join('')}end.\n`;
    fs.writeFileSync(path.join(dir, 'AttrA.pas'), attr('AttrA'));
    fs.writeFileSync(path.join(dir, 'AttrB.pas'), attr('AttrB'));
    fs.writeFileSync(path.join(dir, 'Tree.pas'), `unit Tree;
interface
uses AttrA, AttrB;
type
  TNode = class
  public
    procedure Visit;
    procedure Text;
    procedure Wrapped;
    procedure Outer;
    procedure Nested;
    procedure Included;
    procedure InUnit;
    procedure Paired;
    procedure Lower;
    property Attribute[I: Integer]: tattr read GetAttribute;
    property Theirs[I: Integer]: AttrA.TAttr read GetAttribute;
    property Pairs[const Name: string;
      Index: Integer]: TNode read GetPair;
    property Below
      [I: Integer]: TNode read GetBelow;
    property Values[I: Integer]: TNode read GetNode;
    property Values[S: string]: TAttr read GetAttr;
    property Child[I: Integer]:
      TNode read GetChild;
  end;
implementation
{$I tree.inc}
procedure TNode.Visit;
begin
  Attribute[0].Visit();
end;
procedure TNode.Text;
begin
  Values['k'].Text();
end;
procedure TNode.Wrapped;
begin
  Child[0].Wrapped();
end;
procedure TNode.InUnit;
begin
  Theirs[0].InUnit();
end;
procedure TNode.Paired;
begin
  Pairs['k', 0].Paired();
end;
procedure TNode.Lower;
begin
  Below[0].Lower();
end;
procedure TNode.Nested;
begin
end;
procedure TNode.Outer;
  procedure Nested;
  begin
    Child[0].Nested();
  end;
begin
  Nested;
end;
end.
`);
    fs.writeFileSync(path.join(dir, 'tree.inc'), 'procedure TNode.Included;\nbegin\n  Child[0].Included();\nend;\n');
    const graph = await CodeGraph.init(dir, { index: true });
    const called = (name: string) => {
      const from = [...graph.getNodesInFile('Tree.pas'), ...graph.getNodesInFile('tree.inc')].filter((n) => n.qualifiedName.endsWith(name));
      return from.flatMap((n) => graph.getOutgoingEdges(n.id)).filter((e) => e.kind === 'calls').map((e) => graph.getNode(e.target)!).map((n) => `${n.filePath} ${n.qualifiedName}`);
    };
    try {
      expect(called('TNode::Visit')).toEqual(['AttrB.pas TAttr::Visit']);
      expect(called('TNode::InUnit')).toEqual(['AttrA.pas TAttr::InUnit']);
      expect(called('TNode::Paired')).toEqual(['Tree.pas TNode::Paired']);
      expect(called('TNode::Lower')).toEqual(['Tree.pas TNode::Lower']);
      // Which of the two an index means is not read.
      expect(called('TNode::Text')).toEqual([]);
      expect(called('TNode::Wrapped')).toEqual(['Tree.pas TNode::Wrapped']);
      expect(called('Outer::Nested')).toEqual(['Tree.pas TNode::Nested']);
      // The include file holds the call: its routine has no declaration there.
      expect(called('tree.inc').map((c) => c.split(' ')[1])).toEqual(['TNode::Included']);
    } finally {
      graph.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
