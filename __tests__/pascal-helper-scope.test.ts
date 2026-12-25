/**
 * Which helper is in scope for a Pascal type: the nearest one only, for the
 * type its head names with its unit, in whatever file of its unit it stands.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

const FILES: Record<string, string> = {
  'Records.pas': 'unit Records;\ninterface\ntype\n  TRecord = class\n    procedure Own;\n  end;\nimplementation\nprocedure TRecord.Own;\nbegin\nend;\nend.\n',
  'Far.pas': 'unit Far;\ninterface\nuses Records;\ntype\n  TFarHelper = class helper for TRecord\n    function Archive: Integer;\n  end;\nimplementation\nfunction TFarHelper.Archive: Integer;\nbegin\n  Result := 1;\nend;\nend.\n',
  'Near.pas': 'unit Near;\ninterface\nuses Records;\ntype\n  TNearHelper = class helper for TRecord\n    function Count: Integer;\n  end;\nimplementation\nfunction TNearHelper.Count: Integer;\nbegin\n  Result := 1;\nend;\nend.\n',
  'Hidden.pas': 'unit Hidden;\ninterface\nuses Records, Far, Near;\ntype\n  THidden = class\n    procedure Run(R: TRecord);\n  end;\nimplementation\nprocedure THidden.Run(R: TRecord);\nbegin\n  R.Archive();\nend;\nend.\n',
  'Reached.pas': 'unit Reached;\ninterface\nuses Records, Near, Far;\ntype\n  TReached = class\n    procedure Run(R: TRecord);\n  end;\nimplementation\nprocedure TReached.Run(R: TRecord);\nbegin\n  R.Archive();\nend;\nend.\n',
  'JsonLib.pas': 'unit JsonLib;\ninterface\ntype\n  TJsonObject = class\n    procedure Clear;\n  end;\nimplementation\nprocedure TJsonObject.Clear;\nbegin\nend;\nend.\n',
  'JsonHelpers.pas': 'unit JsonHelpers;\ninterface\nuses System.JSON, JsonLib;\ntype\n  TJsonHelper = class helper for System.JSON.TJsonObject\n    procedure Reset;\n  end;\n  TOwnHelper = class helper for JsonLib.TJsonObject\n    procedure Wipe;\n  end;\nimplementation\nprocedure TJsonHelper.Reset;\nbegin\n  Clear();\nend;\nprocedure TOwnHelper.Wipe;\nbegin\n  Clear();\nend;\nend.\n',
  'JsonUser.pas': 'unit JsonUser;\ninterface\nuses JsonLib, JsonHelpers;\ntype\n  TJsonUser = class\n    procedure Run(R: TJsonObject);\n  end;\nimplementation\nprocedure TJsonUser.Run(R: TJsonObject);\nbegin\n  R.Reset();\nend;\nend.\n',
  'Derived.pas': 'unit Derived;\ninterface\nuses System.JSON;\ntype\n  TDerived = class(TJSONValue)\n  end;\nimplementation\nend.\n',
  'DerivedUser.pas': 'unit DerivedUser;\ninterface\nuses Derived, JsonHelpers;\ntype\n  TDerivedUser = class\n    procedure Run(R: TDerived);\n  end;\nimplementation\nprocedure TDerivedUser.Run(R: TDerived);\nbegin\n  R.Reset();\nend;\nend.\n',
  'AnyHelpers.pas': 'unit AnyHelpers;\ninterface\ntype\n  TAnyHelper = class helper for TObject\n    procedure Describe;\n  end;\nimplementation\nprocedure TAnyHelper.Describe;\nbegin\nend;\nend.\n',
  'AnyUser.pas': 'unit AnyUser;\ninterface\nuses Records, AnyHelpers;\ntype\n  TAnyUser = class\n    procedure Run(R: TRecord);\n  end;\nimplementation\nprocedure TAnyUser.Run(R: TRecord);\nbegin\n  R.Describe();\nend;\nend.\n',
  'Split.pas': 'unit Split;\ninterface\nuses Records;\n{$I SplitHelper.inc}\nimplementation\nfunction TSplitHelper.Total: Integer;\nbegin\n  Result := 1;\nend;\nend.\n',
  'SplitHelper.inc': 'type\n  TSplitHelper = class helper for TRecord\n    function Total: Integer;\n  end;\n',
  'SplitUser.pas': 'unit SplitUser;\ninterface\nuses Records, Split;\ntype\n  TSplitUser = class\n    procedure Run(R: TRecord);\n  end;\nimplementation\nprocedure TSplitUser.Run(R: TRecord);\nbegin\n  R.Total();\nend;\nend.\n',
};

describe('the helper in scope for a type', () => {
  let root = '';
  let cg: CodeGraph | undefined;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pascal-helper-scope-'));
    for (const [rel, content] of Object.entries(FILES)) fs.writeFileSync(path.join(root, rel), content);
    cg = await CodeGraph.init(root, { index: true });
  }, 60_000);

  afterAll(() => {
    cg?.close();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it.each([
    // (Near is used last and lacks it: Delphi applies one helper only.)
    ['THidden::Run', []],
    ['TReached::Run', ['TFarHelper::Archive']],
    // (The helped type is the RTL's, not JsonLib's.)
    ['TJsonHelper::Reset', []],
    ['TJsonUser::Run', []],
    ['TOwnHelper::Wipe', ['TJsonObject::Clear']],
    // (A class with an outside ancestor may be of the helped type, and every class is a TObject.)
    ['TDerivedUser::Run', ['TJsonHelper::Reset']],
    ['TAnyUser::Run', ['TAnyHelper::Describe']],
    ['TSplitUser::Run', ['TSplitHelper::Total']],
  ])('%s reaches %j', (caller, expected) => {
    const from = cg!.getNodesByKind('method').find((n) => n.qualifiedName === caller)!;
    const calls = cg!.getOutgoingEdges(from.id).filter((e) => e.kind === 'calls').map((e) => cg!.getNode(e.target)!);
    expect(calls.map((n) => n.qualifiedName)).toEqual(expected);
  });
});
