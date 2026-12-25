/**
 * Which ancestor's method a Pascal `inherited` call runs, in the shapes the
 * first tests (pascal-inherited-calls.test.ts) leave out: a header without its
 * parameters, helpers of outside types, an overload set overridden in part, an
 * ancestor behind an alias, and parameters with attributes.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

const FILES: Record<string, string> = {
  'Core.pas': `unit Core;
interface
type
  TBaseImpl = class
    procedure Run(N: Integer); virtual;
    procedure Put(const S: string); overload; virtual;
    procedure Put(N: Integer); overload; virtual;
    procedure Only(const S: string); overload; virtual;
    procedure Ask([Param('q', '')] const Q: string); overload; virtual;
    procedure Ask(const Q: string; N: Integer); overload; virtual;
  end;
implementation
procedure TBaseImpl.Run(N: Integer);
begin
end;
procedure TBaseImpl.Put(const S: string);
begin
end;
procedure TBaseImpl.Put(N: Integer);
begin
end;
procedure TBaseImpl.Only(const S: string);
begin
end;
procedure TBaseImpl.Ask(const Q: string);
begin
end;
procedure TBaseImpl.Ask(const Q: string; N: Integer);
begin
end;
end.
`,
  // The base class goes by an alias, in a unit that alone uses the class's own.
  'Compat.pas': `unit Compat;
interface
uses Core;
type
  TBase = TBaseImpl;
  TMid = class(TBaseImpl)
    procedure Put(const S: string); overload; override;
  end;
implementation
procedure TMid.Put(const S: string);
begin
end;
end.
`,
  'Child.pas': `unit Child;
interface
uses Compat;
type
  TAliased = class(TBase)
    procedure Run(N: Integer); override;
    procedure Ask([Param('q')] const Q: string); override;
  end;
  TChild = class(TMid)
    procedure Run(N: Integer); override;
    procedure Put(N: Integer); override;
    procedure Only(N: Integer); overload;
  end;
implementation
procedure TAliased.Run(N: Integer);
begin
  inherited;
end;
procedure TAliased.Ask(const Q: string);
begin
  inherited;
end;
procedure TChild.Run;
begin
  inherited;
end;
procedure TChild.Put(N: Integer);
begin
  inherited;
end;
procedure TChild.Only(N: Integer);
begin
  inherited;
end;
end.
`,
  'Helpers.pas': `unit Helpers;
interface
uses Classes;
type
  TBaseHelper = class helper for TStrings
    procedure Extra;
  end;
  TChildHelper = class helper(TBaseHelper) for TStrings
    procedure Extra;
  end;
implementation
procedure TBaseHelper.Extra;
begin
end;
procedure TChildHelper.Extra;
begin
  inherited Extra;
end;
end.
`,
};

describe('the ancestor a Pascal inherited call reaches', () => {
  let root = '';
  let cg: CodeGraph | undefined;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pascal-inherited-lookup-'));
    for (const [rel, content] of Object.entries(FILES)) fs.writeFileSync(path.join(root, rel), content);
    cg = await CodeGraph.init(root, { index: true });
  }, 60_000);

  afterAll(() => {
    cg?.close();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ['TChild::Run', ['TBaseImpl::Run(N: Integer)']],
    ['TChildHelper::Extra', ['TBaseHelper::Extra']],
    ['TChild::Put', ['TBaseImpl::Put(N: Integer)']],
    // (None has its types: the nearest its argument count fits.)
    ['TChild::Only', ['TBaseImpl::Only(const S: string)']],
    ['TAliased::Run', ['TBaseImpl::Run(N: Integer)']],
    ['TAliased::Ask', ["TBaseImpl::Ask([Param('q', '')] const Q: string)"]],
  ])('%s reaches %j', (caller, expected) => {
    const from = cg!.getNodesByKind('method').find((n) => n.qualifiedName === caller)!;
    const calls = cg!.getOutgoingEdges(from.id).filter((e) => e.kind === 'calls').map((e) => cg!.getNode(e.target)!);
    expect(calls.map((n) => `${n.qualifiedName}${n.signature ?? ''}`)).toEqual(expected);
  });
});
