/**
 * What a bare Pascal call sees through include files: the units a list in a
 * `uses` clause names, however they are written, and nothing certain in an
 * include file that no unit includes, itself or through another one.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

const unit = (name: string, routine: string): string => `unit ${name};
interface
function ${routine}(A: Integer): Integer;
implementation
function ${routine}(A: Integer): Integer;
begin
  Result := A;
end;
end.
`;
const program = (name: string, uses: string, routine: string): string => `program ${name};
uses
  ${uses}
var
  W: Integer;
begin
  W := ${routine}(1);
end.
`;

const FILES: Record<string, string> = {
  'Editor.pas': unit('Editor', 'EditOne'),
  'Printer.pas': unit('Printer', 'PrintOne'),
  'Hidden.pas': unit('Hidden', 'HideOne'),
  // The list ends the clause itself.
  'closed.inc': 'Printer, // first\nEditor;\n',
  'Closed.dpr': program('Closed', '{$I closed.inc}', 'EditOne'),
  // The list says where each unit is.
  'paths.inc': "Printer in 'Printer.pas',\nEditor in 'Editor.pas'\n",
  'Paths.dpr': program('Paths', '{$I paths.inc};', 'EditOne'),
  'PathsFirst.dpr': program('PathsFirst', '{$I paths.inc};', 'PrintOne'),
  'Unlisted.dpr': program('Unlisted', '{$I paths.inc};', 'HideOne'),
  // Include files only a script pulls in, one through the other.
  'setup/Utils.inc': 'function ReadNodeText(const Path: string): string;\nbegin\n  Result := Path;\nend;\n',
  'setup/Common.inc': '{$I Project.inc}\n',
  'setup/Project.inc': 'function LoadProject(const Name: string): string;\nbegin\n  Result := ReadNodeText(Name);\nend;\n',
};

describe('a bare Pascal call and include files', () => {
  let root = '';
  let cg: CodeGraph | undefined;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pascal-scope-includes-'));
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

  it.each([
    ['Closed.dpr', ['EditOne']],
    ['Paths.dpr', ['EditOne']],
    ['PathsFirst.dpr', ['PrintOne']],
    ['Unlisted.dpr', []],
    ['setup/Project.inc', ['ReadNodeText']],
  ])('%s calls %j', (file, expected) => {
    const calls = cg!.getNodesInFile(file).flatMap((n) => cg!.getOutgoingEdges(n.id)).filter((e) => e.kind === 'calls');
    expect(calls.map((e) => cg!.getNode(e.target)!.name)).toEqual(expected);
  });
});
