/**
 * Of several declarations a bare Pascal call could mean, the one Delphi takes:
 * a parameter before any routine, then the nearest unit's overload the
 * arguments fit, never a routine a used unit keeps to itself or a method of a
 * helper out of scope. The callers have no namesake of their own but where it
 * says so.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

const FILES: Record<string, string> = {
  'Log.pas': 'unit Log;\ninterface\nprocedure Log(const S: string);\nimplementation\nprocedure Log(const S: string);\nbegin\nend;\nend.\n',
  'ParamUsed.pas': 'unit ParamUsed;\ninterface\nuses Log;\ntype\n  TParamUsed = class\n    procedure Run(Log: TProc<string>);\n  end;\nimplementation\nprocedure TParamUsed.Run(Log: TProc<string>);\nbegin\n  Log(\'x\');\nend;\nend.\n',
  'ParamOwn.pas': 'unit ParamOwn;\ninterface\nprocedure Note(const S: string);\ntype\n  TParamOwn = class\n    procedure Run(Note: TProc<string>);\n  end;\nimplementation\nprocedure Note(const S: string);\nbegin\nend;\nprocedure TParamOwn.Run(Note: TProc<string>);\nbegin\n  Note(\'x\');\nend;\nend.\n',
  'ASay.pas': 'unit ASay;\ninterface\nprocedure Say(const Fmt: string; const Args: array of const);\nimplementation\nprocedure Say(const Fmt: string; const Args: array of const);\nbegin\nend;\nend.\n',
  'BSay.pas': 'unit BSay;\ninterface\nprocedure Say(const S: string);\nimplementation\nprocedure Say(const S: string);\nbegin\nend;\nend.\n',
  'ArityUsed.pas': 'unit ArityUsed;\ninterface\nuses BSay, ASay;\ntype\n  TArityUsed = class\n    procedure Run;\n  end;\nimplementation\nprocedure TArityUsed.Run;\nbegin\n  Say(\'x\');\nend;\nend.\n',
  'CSay.pas': 'unit CSay;\ninterface\nprocedure Say; overload;\nprocedure Say(const S: string); overload;\nimplementation\nprocedure Say;\nbegin\nend;\nprocedure Say(const S: string);\nbegin\nend;\nend.\n',
  'NearerUsed.pas': 'unit NearerUsed;\ninterface\nuses BSay, CSay;\ntype\n  TNoise = class\n    procedure Say(const S: string);\n  end;\n  TNearerUsed = class\n    procedure Run;\n  end;\nimplementation\nprocedure TNoise.Say(const S: string);\nbegin\nend;\nprocedure TNearerUsed.Run;\nbegin\n  Say(\'x\');\nend;\nend.\n',
  'NearerOwn.pas': 'unit NearerOwn;\ninterface\nuses BSay;\nprocedure Say(const S: string);\ntype\n  TNoise = class\n    procedure Say(const S: string);\n  end;\n  TNearerOwn = class\n    procedure Run;\n  end;\nimplementation\nprocedure TNoise.Say(const S: string);\nbegin\nend;\nprocedure Say(const S: string);\nbegin\nend;\nprocedure TNearerOwn.Run;\nbegin\n  Say(\'x\');\nend;\nend.\n',
  'FieldNamed.pas': 'unit FieldNamed;\ninterface\nuses BSay, ASay;\ntype\n  TNoise = class\n    Say: Integer;\n  end;\n  TFieldNamed = class\n    procedure Run;\n  end;\nimplementation\nprocedure TFieldNamed.Run;\nbegin\n  Say(\'x\');\nend;\nend.\n',
  'DSay.pas': 'unit DSay;\ninterface\nprocedure Say(const S: string);\nimplementation\nprocedure Say(const S: string);\nbegin\nend;\nend.\n',
  'LastUsed.pas': 'unit LastUsed;\ninterface\nuses BSay, DSay;\ntype\n  TLastUsed = class\n    procedure Run;\n  end;\nimplementation\nprocedure TLastUsed.Run;\nbegin\n  Say(\'x\');\nend;\nend.\n',
  'Vault.pas': 'unit Vault;\ninterface\ntype\n  TConn = class\n    procedure Secret(N: Integer);\n  end;\nprocedure Open(N: Integer);\nimplementation\nprocedure TConn.Secret(N: Integer);\nbegin\nend;\nprocedure Secret(N: Integer);\nbegin\nend;\nprocedure Open(N: Integer);\nbegin\nend;\nend.\n',
  'Private.pas': 'unit Private;\ninterface\nuses Vault;\ntype\n  TPrivate = class\n    procedure Run;\n  end;\nimplementation\nprocedure TPrivate.Run;\nbegin\n  Secret(1);\nend;\nend.\n',
  'Public.pas': 'unit Public;\ninterface\nuses Vault;\ntype\n  TPublic = class\n    procedure Run;\n  end;\nimplementation\nprocedure TPublic.Run;\nbegin\n  Open(1);\nend;\nend.\n',
  'lib/MathUnit.pas': 'unit MathUnit;\ninterface\nprocedure FillRect(N: Integer);\nimplementation\nprocedure FillRect(N: Integer);\nbegin\nend;\nend.\n',
  'src/AHelper.pas': 'unit AHelper;\ninterface\ntype\n  TDummy = class\n  end;\n  TDummyHelper = class helper for TDummy\n    procedure FillRect(N: Integer);\n  end;\nimplementation\nprocedure TDummyHelper.FillRect(N: Integer);\nbegin\nend;\nend.\n',
  'src/Painter.pas': 'unit Painter;\ninterface\nuses MathUnit;\ntype\n  TPainter = class\n    procedure Run;\n  end;\nimplementation\nprocedure TPainter.Run;\nbegin\n  FillRect(1);\nend;\nend.\n',
};

describe('which declaration a bare Pascal call means', () => {
  let root = '';
  let cg: CodeGraph | undefined;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pascal-scope-precedence-'));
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
    // (A parameter hides the routine, a used unit's or the unit's own.)
    ['TParamUsed::Run', []],
    ['TParamOwn::Run', []],
    // (The unit used last has only an overload the arguments don't fit.)
    ['TArityUsed::Run', ['Say@BSay.pas']],
    // (Of two that fit, the nearer unit's.)
    ['TNearerUsed::Run', ['Say@CSay.pas']],
    ['TNearerOwn::Run', ['Say@NearerOwn.pas']],
    // (A field of another class called that changes nothing.)
    ['TFieldNamed::Run', ['Say@BSay.pas']],
    // (The same with no namesake in the caller, whichever was found first.)
    ['TLastUsed::Run', ['Say@DSay.pas']],
    // (A method of the name in the interface exports no routine.)
    ['TPrivate::Run', []],
    ['TPublic::Run', ['Open@Vault.pas']],
    // (A helper nobody here uses, in a nearer folder.)
    ['TPainter::Run', ['FillRect@lib/MathUnit.pas']],
  ])('%s reaches %j', (caller, expected) => {
    const from = cg!.getNodesByKind('method').find((n) => n.qualifiedName === caller)!;
    const calls = cg!.getOutgoingEdges(from.id).filter((e) => e.kind === 'calls').map((e) => cg!.getNode(e.target)!);
    expect(calls.map((n) => `${n.qualifiedName}@${n.filePath}`)).toEqual(expected);
  });
});
