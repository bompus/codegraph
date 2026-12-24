/**
 * Which declaration types the receiver of a Pascal call on an expression,
 * where several of the name stand near it: the one whose scope holds the call.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

/** Each of the units declares its own TItems. */
const items = (unit: string, element: string) => `unit ${unit};
interface
uses Types;
type
  TItems = array of ${element};
implementation
end.
`;

const FILES: Record<string, string> = {
  'Types.pas': `unit Types;
interface
type
  TWriter = class
    procedure Add(const S: string);
  end;
  TNames = class
    procedure Add(const S: string);
  end;
  TTwo = class
    property Items[I: Integer]: TWriter read GetItem;
    property Values[I: Integer]: TNames read GetValue; default;
  end;
  TWrapped = class
    property Items[I: Integer]: TWriter
      read GetItem
      write SetItem; { the
      default one } default;
  end;
implementation
procedure TWriter.Add(const S: string);
begin
end;
procedure TNames.Add(const S: string);
begin
end;
end.
`,
  'ZThing.pas': `unit ZThing;
interface
uses Types;
type
  TThing = array of TNames;
  TWriterThing = TWriter;
implementation
end.
`,
  'AAlias.pas': items('AAlias', 'TNames'),
  'BAlias.pas': items('BAlias', 'TWriter'),
  'Main.dpr': `program Main;
uses Types;
procedure Before(Param: array of TNames);
begin
end;
begin
  Each(procedure(Two: TTwo)
    var
      Param: array of TWriter;
    begin
      Param[0].Add('program');
    end);
end.
`,
  'Jobs.pas': `unit Jobs;
interface
uses Types, BAlias, ZThing, Generics.Collections;
type
  TThing = class
    property Items[I: Integer]: TWriter read GetItem; default;
  end;
  TJob = class
    FItems: TItems;
    FOther: AAlias.TItems;
    FThing: TThing;
    Item: array of TWriter;
    First: array of TNames;
    Split: array of TNames;
    Param: array of TNames;
    Early: array of TNames;
    Late: array of TWriter;
    function Take(CB: function(Item: array of TNames): TWriter): TWriter;
    procedure Types(Param: array of TWriter);
    procedure Wrapped;
    procedure Flush(Param: array of TWriter);
    function Pick(CB: function(I: Integer): TNames): TArray<TWriter>;
    procedure Add(Two: TTwo; Wrapped: TWrapped);
    procedure Loop(Param: array of TWriter; List: TList<TNames>);
  end;
var
  Global: array of TWriter;
implementation
function TJob.Pick(CB: function(I: Integer): TNames): TArray<TWriter>;
begin
  Result[0].Add('result');
end;
procedure TJob.Add(Two: TTwo; Wrapped: TWrapped);
begin
  Two[0].Add('second default');
  Wrapped[0].Add('wrapped default');
  FItems[0].Add('visible alias');
  FOther[0].Add('qualified alias');
  Pick(nil)[0].Add('called');
end;
function TJob.Take(CB: function(Item: array of TNames): TWriter): TWriter;
begin
  Item[0].Add('callback parameter');
end;
procedure TJob.Types(Param: array of TWriter);
type
  THelp = class
    procedure DoIt;
    Param: array of TNames;
  end;
  TRec = record
    function Get: Integer;
    Param: array of TNames;
  end;
begin
  Param[0].Add('local types');
end;
procedure TJob.Wrapped;
var
  First,
  Second: array of TWriter;
  Split:
    array of TWriter;
begin
  First[0].Add('split names');
  Split[0].Add('type below');
  FThing[0].Add('own class');
  Each(procedure(
      Param: array of TWriter)
    begin
      Param[0].Add('method below');
    end);
  Param[0].Add('past it');
end;
procedure TJob.Flush(Param: array of TWriter);
var
  Early: array of TWriter;
procedure Inner;
var
  Late: array of TNames;
begin
  Param[0].Add('in a flush routine');
  Late[0].Add('its own');
end;
function Second: Integer;
begin
end;
begin
  Param[0].Add('after flush routines');
  Early[0].Add('declared above them');
  Late[0].Add('not theirs');
end;
procedure TJob.Loop(Param: array of TWriter; List: TList<TNames>);
  procedure Inner;
begin
    Param[0].Add('nested');
  end;
type
  TLocal = record
    Param: array of TNames;
  end;
var
  { an old one
  Param: array of TNames;
  }
  OnParam: procedure(Param: array of TNames);
  Global: array of TNames;
  Tail: array of TNames;
begin
  Tail[0].Add('after a crooked body');
  Param[0].Add('parameter');
  for var Param: array of TNames in List do
  begin
    Param[0].Add('in loop');
  end;
  Param[0].Add('after loop');
  Each(procedure(Param: array of TNames)
    begin
      Param[0].Add('in method');
    end);
  Param[0].Add('after method');
  Global[0].Add('local');
end;
initialization
  Global[0].Add('unit');
end.
`,
};

describe('the declaration that types a Pascal receiver', () => {
  let root = '';
  let cg: CodeGraph | undefined;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pascal-local-scopes-'));
    for (const [rel, content] of Object.entries(FILES)) fs.writeFileSync(path.join(root, rel), content);
    cg = await CodeGraph.init(root, { index: true });
  }, 60_000);

  afterAll(() => {
    cg?.close();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ['second default', 'TNames'],
    ['wrapped default', 'TWriter'],
    ['visible alias', 'TWriter'],
    ['qualified alias', 'TNames'],
    ['result', 'TWriter'],
    ['called', 'TWriter'],
    ['parameter', 'TWriter'],
    ['in loop', 'TNames'],
    ['after loop', 'TWriter'],
    ['in method', 'TNames'],
    ['after method', 'TWriter'],
    ['local', 'TNames'],
    ['unit', 'TWriter'],
    ['nested', 'TWriter'],
    ['after a crooked body', 'TNames'],
    ['program', 'TWriter'],
    ['callback parameter', 'TWriter'],
    ['local types', 'TWriter'],
    ['split names', 'TWriter'],
    ['type below', 'TWriter'],
    ['own class', 'TWriter'],
    ['method below', 'TWriter'],
    ['past it', 'TNames'],
    ['in a flush routine', 'TWriter'],
    ['its own', 'TNames'],
    ['after flush routines', 'TWriter'],
    ['declared above them', 'TWriter'],
    ['not theirs', 'TWriter'],
  ])('%s: %s', (marker, owner) => {
    const file = marker === 'program' ? 'Main.dpr' : 'Jobs.pas';
    const line = FILES[file]!.split('\n').findIndex((l) => l.includes(`.Add('${marker}')`)) + 1;
    const reached = cg!.getNodesInFile(file).flatMap((n) => cg!.getOutgoingEdges(n.id))
      .filter((e) => e.kind === 'calls' && e.line === line)
      .map((e) => cg!.getNode(e.target)!.qualifiedName)
      .filter((n) => n.endsWith('::Add'));
    expect(reached).toEqual([`${owner}::Add`]);
  });
});
