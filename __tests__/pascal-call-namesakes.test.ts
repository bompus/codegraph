/**
 * A bare Pascal call goes to what its scope declares, not to a method of
 * another class in the calling file that shares the name.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

const FILES: Record<string, string> = {
  'Used.pas': `unit Used;
interface
function Max(A, B: Integer): Integer;
function Min(A, B: Integer): Integer;
implementation
function Max(A, B: Integer): Integer;
begin
  Result := A;
end;
function Min(A, B: Integer): Integer;
begin
  Result := B;
end;
end.
`,
  'Main.pas': `unit Main;
interface
uses Used;
type
  TPick = function(A, B: Integer): Integer of object;
  TOther = class
    function Max(A, B: Integer): Integer;
  end;
  TMain = class
    Min: TPick;
    procedure Run;
    procedure Field;
  end;
implementation
function TOther.Max(A, B: Integer): Integer;
begin
  Result := B;
end;
procedure TMain.Run;
begin
  Max(1, 2);
end;
procedure TMain.Field;
begin
  Min(1, 2);
end;
end.
`,
};

describe('a bare Pascal call and its namesakes', () => {
  let root = '';
  let cg: CodeGraph | undefined;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pascal-call-namesakes-'));
    for (const [rel, content] of Object.entries(FILES)) fs.writeFileSync(path.join(root, rel), content);
    cg = await CodeGraph.init(root, { index: true });
  }, 60_000);

  afterAll(() => {
    cg?.close();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ['TMain::Run', ['Max@Used.pas']],
    // (The class's own field, which holds a routine, hides the unit's function.)
    ['TMain::Field', ['TMain::Min@Main.pas']],
  ])('%s reaches %j', (caller, expected) => {
    const from = cg!.getNodesByKind('method').find((n) => n.qualifiedName === caller)!;
    const calls = cg!.getOutgoingEdges(from.id).filter((e) => e.kind === 'calls').map((e) => cg!.getNode(e.target)!);
    expect(calls.map((n) => `${n.qualifiedName}@${n.filePath}`)).toEqual(expected);
  });
});
