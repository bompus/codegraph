/**
 * A bare call in a helper's method reaches the helper's own methods, whether
 * the type it helps is a class of the project or one it has no node for.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

const FILES: Record<string, string> = {
  'Helpers.pas': `unit Helpers;
interface
type
  TRecord = class
    function Size: Integer;
  end;
  TRecordHelper = class helper for TRecord
    function Count: Integer;
    function Double(N: Integer): Integer;
  end;
  TTextHelper = record helper for string
    function Words: Integer;
    function Triple(N: Integer): Integer;
  end;
implementation
function TRecord.Size: Integer;
begin
  Result := 1;
end;
function TRecordHelper.Count: Integer;
begin
  Result := Double(2);
end;
function TRecordHelper.Double(N: Integer): Integer;
begin
  Result := N * 2;
end;
function TTextHelper.Words: Integer;
begin
  Result := Triple(3);
end;
function TTextHelper.Triple(N: Integer): Integer;
begin
  Result := N * 3;
end;
end.
`,
};

describe('a bare call between two methods of a Pascal helper', () => {
  let root = '';
  let cg: CodeGraph | undefined;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pascal-helper-siblings-'));
    for (const [rel, content] of Object.entries(FILES)) fs.writeFileSync(path.join(root, rel), content);
    cg = await CodeGraph.init(root, { index: true });
  }, 60_000);

  afterAll(() => {
    cg?.close();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ['TRecordHelper::Count', ['TRecordHelper::Double@Helpers.pas']],
    ['TTextHelper::Words', ['TTextHelper::Triple@Helpers.pas']],
  ])('%s reaches %j', (caller, expected) => {
    const from = cg!.getNodesByKind('method').find((n) => n.qualifiedName === caller)!;
    const calls = cg!.getOutgoingEdges(from.id).filter((e) => e.kind === 'calls').map((e) => cg!.getNode(e.target)!);
    expect(calls.map((n) => `${n.qualifiedName}@${n.filePath}`)).toEqual(expected);
  });
});
