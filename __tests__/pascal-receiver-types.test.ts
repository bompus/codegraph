/**
 * A Pascal call written on an expression, `FBoxes[0].Writers[1].Add(…)` or
 * `(Obj as TWriter).Add(…)`, goes to the routine of the type that expression
 * has, not to another class's routine of the name nearer the call.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

/** Each call's receiver, and the class whose `Add` it is, or null. */
const CALLS: Array<[string, string | null]> = [
  ['(Obj as TWriter)', 'TWriter'],
  ['TWriter(Obj)', 'TWriter'],
  ['FList.Items[0]', 'TWriter'],
  ['FItems[0]', 'TWriter'],
  ['FDyn[0]', 'TWriter'],
  ['FList[0]', 'TWriter'],
  ['FBoxes[1].List[0]', 'TWriter'],
  ['Local[0]', 'TWriter'],
  ['Param', 'TWriter'],
  ['P^', 'TWriter'],
  ['FBoxes[1].Writers[0]', 'TWriter'],
  ['FBoxes[1].Theirs[0]', 'TNames'],
  ['FUnknown[0]', null],
  // The element's type, not the list's own `Add`.
  ['TWriterList(Obj)[0]', 'TWriter'],
  ['TListAlias(Obj)[0]', 'TWriter'],
  ['Self[0]', null],
  // A type of a unit outside the project is not a project class of its name.
  ['(Obj as Vcl.Controls.TNames)', null],
  ['(Obj as System.Writers.TWriter)', 'TWriter'],
  ['(Obj as TBox.TInner)', 'TBox::TInner'],
  ['(Obj as Writers.TBox.TInner)', 'TBox::TInner'],
  ['TBox.TInner(Obj).Writers[0]', 'TWriter'],
  ['(Obj as Vcl.Controls.TBox.TInner)', null],
  // A cast, then members of what it gives.
  ['(Obj as TBox).Writers[0]', 'TWriter'],
  ['(Obj as TWriterList)[0]', 'TWriter'],
  ['((Obj as TWriterList).Items[0])', 'TWriter'],
];
const body = (header: string, lines = '', locals = '') => `procedure ${header};\n${locals}begin\n${lines}end;\n`;
const FILES: Record<string, string> = {
  'Writers.pas': `unit Writers;
interface
type
  TWriter = class
    procedure Add(const S: string);
  end;
  TWriterList = class
    procedure Add(const S: string);
    property Items[I: Integer]: TWriter read GetItem; default;
  end;
  TWriterDynArray = array of TWriter;
  TListAlias = TWriterList;
  TBox = class
  type
    TInner = class
      Writers: array of TWriter;
      procedure Add(const S: string);
    end;
  var
    Writers: array of TWriter;
    List: TWriterList;
    Theirs: array of Jobs.TNames;
  end;
implementation
${body('TWriter.Add(const S: string)')}end.
`,
  'Jobs.pas': `unit Jobs;
interface
uses Writers, Generics.Collections;
type
  TNames = class
    procedure Add(const S: string);
  end;
  TJob = class
    FItems: TObjectList<TWriter>;
    FDyn: TWriterDynArray;
    FList: TWriterList;
    FBoxes: array of TBox;
    FUnknown: TStringListArray;
    procedure Add(Obj: TObject; Param: TWriter);
  end;
implementation
${body('TNames.Add(const S: string)')}${body('TJob.Add(Obj: TObject; Param: TWriter)', CALLS.map(([receiver]) => `  ${receiver}.Add('x');\n`).join(''), 'var\n  Local: array of TWriter;\n  P: ^TWriter;\n')}end.
`,
};

describe('a Pascal call on an expression', () => {
  let root = '';
  let cg: CodeGraph | undefined;
  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pascal-receiver-types-'));
    for (const [rel, content] of Object.entries(FILES)) fs.writeFileSync(path.join(root, rel), content);
    cg = await CodeGraph.init(root, { index: true });
  }, 60_000);
  afterAll(() => {
    cg?.close();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });
  /** What the calls of `Add` on the line of Jobs.pas that holds `text` reach. */
  function reached(text: string): string[] {
    const line = FILES['Jobs.pas']!.split('\n').findIndex((l) => l.includes(text)) + 1;
    return cg!.getNodesInFile('Jobs.pas').flatMap((n) => cg!.getOutgoingEdges(n.id))
      .filter((e) => e.kind === 'calls' && e.line === line)
      .map((e) => cg!.getNode(e.target)!)
      .filter((n) => n.name === 'Add')
      .map((n) => n.qualifiedName);
  }

  it.each(CALLS)('%s.Add is %s', (receiver, owner) => {
    expect(reached(`  ${receiver}.Add(`)).toEqual(owner ? [`${owner}::Add`] : []);
  });
});
