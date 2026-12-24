/**
 * What types the receiver of a Pascal call, `log.Log()`: what the calling
 * routine declares, else the class's field or the unit's variable, never a
 * local or a parameter of another routine.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

const FORM = `unit Form;
interface
type
  TFoo = class
    procedure Log;
  end;
  TBar = class
    procedure Log;
  end;
  TForm = class
    log: TFoo;
    FAny: TObject;
    function Made: TFoo;
    procedure Local;
    procedure Param(log: TBar);
    procedure Cased(LOG: TBar);
    procedure Lines(const S: string;
      log: TBar);
    procedure Hooked(OnEvent: procedure(Sender: TObject); log: TBar);
    procedure Spread(Flags: Integer = (1 + 2); { a ) here }
      const S: string = ')';
      log: TBar);
    procedure Field;
    procedure Called;
    procedure CalledFree;
    procedure Fill;
    procedure Filled;
    procedure Flush(log: TBar);
    procedure FlushLocal;
    procedure FlushField;
    function Split: Integer;
    procedure AfterSplit;
  end;
procedure Free(log: TBar);
implementation
procedure TFoo.Log;
begin
end;
procedure TBar.Log;
begin
end;
function TForm.Made: TFoo;
begin
end;
procedure TForm.Local;
var
  log: TBar;
begin
  log.Log();
end;
procedure TForm.Param(log: TBar);
begin
  log.Log();
end;
procedure TForm.Cased(LOG: TBar);
begin
  Log.Log();
end;
procedure TForm.Lines(const S: string;
  log: TBar);
begin
  log.Log();
end;
procedure Free(log: TBar);
begin
  log.Log();
end;
procedure TForm.Field;
begin
  log.Log();
end;
procedure TForm.Called;
begin
  Made.Log();
end;
function Spare: TFoo;
begin
end;
procedure TForm.CalledFree;
begin
  Spare.Log();
end;
procedure TForm.Fill;
begin
  FAny := TFoo.Create;
  Assert(FAny, 'made');
end;
procedure TForm.Filled;
begin
  FAny.Log();
end;
procedure TForm.Flush(log: TBar);
procedure Inner(log: TFoo);
begin
end;
begin
  log.Log();
end;
procedure TForm.FlushLocal;
var
  log: TBar;
procedure InnerLocal;
var
  log: TFoo;
begin
end;
begin
  log.Log();
end;
procedure TForm.FlushField;
procedure InnerField(log: TBar);
begin
end;
begin
  log.Log();
end;
function TForm.Split
  : Integer;
var
  log: TBar;
begin
  log.Log();
end;
procedure TForm.AfterSplit;
begin
  log.Log();
end;
end.
`;

describe('the receiver of a Pascal call', () => {
  let root = '';
  let cg: CodeGraph | undefined;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pascal-receiver-scope-'));
    fs.writeFileSync(path.join(root, 'Form.pas'), FORM);
    cg = await CodeGraph.init(root, { index: true });
  }, 60_000);

  afterAll(() => {
    cg?.close();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ['Local', 'TBar'],
    ['Param', 'TBar'],
    ['Lines', 'TBar'],
    ['Cased', 'TBar'],
    ['Free', 'TBar'],
    ['Field', 'TFoo'],
    ['Called', 'TFoo'],
    ['CalledFree', 'TFoo'],
    ['Filled', 'TFoo'],
    // (After a nested routine written at the margin.)
    ['Flush', 'TBar'],
    ['FlushLocal', 'TBar'],
    ['FlushField', 'TFoo'],
    // (A header that goes on on the next line.)
    ['Split', 'TBar'],
    ['AfterSplit', 'TFoo'],
  ])('in %s is a %s', (routine, owner) => {
    const from = cg!.getNodesInFile('Form.pas').find((n) => n.name === routine)!;
    const logs = cg!.getOutgoingEdges(from.id).filter((e) => e.kind === 'calls').map((e) => cg!.getNode(e.target)!.qualifiedName).filter((n) => n.endsWith('::Log'));
    expect(logs).toEqual([`${owner}::Log`]);
  });
});
