/**
 * A conditional whose branches each open a block for the code after it to
 * close (`{$IFDEF X86} case R of … else {$ELSE} if V = nil then begin
 * {$ENDIF} … end;`) opens one block more than the code closes when the
 * grammar reads its branches together. The routine around it never closed:
 * in mORMot2, `TInterfacedObjectFakeRaw.FakeCallGetParamsFromStack` ran on
 * for 3,000 lines, the 111 routines after it had no nodes, and their calls
 * were its own. The preParse already blanked a second `begin` when every
 * branch opened one, but not when one branch opened a `case` or a `try`
 * (mORMot's `{$IFDEF HASFASTTRYFINALLY} try {$ELSE} begin {$ENDIF}`), nor
 * when a branch held a conditional of its own, even one that opens no block
 * (DWScript's `InterlockedIncrement`, a Pascal body beside an assembler one).
 */
import { describe, it, expect, beforeAll } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { CodeGraph } from '../src';
import { extractFromSource } from '../src/extraction';
import { getParser, initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { preParsePascal } from '../src/extraction/languages/pascal-preparse';

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['pascal']);
});

/** Whether the unit parses whole: a `unit` node and no error anywhere. */
function parsesWhole(code: string): boolean {
  const tree = getParser('pascal')!.parse(preParsePascal(code))!;
  try {
    return !tree.rootNode.hasError && tree.rootNode.namedChildren.some((c) => c.type === 'unit');
  } finally {
    tree.delete();
  }
}

/** Every routine's calls as `Caller->Callee`, sorted, and each routine's lines as `Name:start-end`. */
function extract(code: string, file: string): { calls: string[]; routines: string[] } {
  const result = extractFromSource(file, code);
  const byId = new Map(result.nodes.map((n) => [n.id, n]));
  return {
    calls: result.unresolvedReferences
      .filter((r) => r.referenceKind === 'calls')
      .map((r) => `${byId.get(r.fromNodeId)?.name}->${r.referenceName}`)
      .sort(),
    routines: result.nodes
      .filter((n) => (n.kind === 'method' || n.kind === 'function') && n.startLine !== n.endLine)
      .sort((a, b) => a.startLine - b.startLine)
      .map((n) => `${n.name}:${n.startLine}-${n.endLine}`),
  };
}

// mORMot2's shape: on x86 a `case` whose `else` the shared code ends, elsewhere a `begin` that it ends, with
// conditionals of its own in that branch.
const CASE_OR_BEGIN = `unit Fakes;

interface

type
  TFake = class
    procedure GetParams(var Ctxt: TContext);
    function Find(const Name: string): Integer;
  end;

implementation

procedure TFake.GetParams(var Ctxt: TContext);
var
  V: Pointer;
  Arg: Integer;
begin
  for Arg := 1 to Ctxt.Count do
  begin
    V := nil;
    {$ifdef CPUX86}
    case Ctxt.Reg[Arg] of
      1:
        RaiseError(Ctxt);
      2:
        V := @Ctxt.EDX;
    else
    {$else}
    {$ifdef HAS_FPREG}
    if Ctxt.FPReg[Arg] > 0 then
      V := @Ctxt.FPRegs[Arg]
    else
    {$endif HAS_FPREG}
      if Ctxt.Reg[Arg] > 0 then
        V := @Ctxt.Regs[Arg];
    if V = nil then
    begin
    {$endif CPUX86}
      if Ctxt.OnStack[Arg] then
        V := @Ctxt.Stack[Arg]
      else
        V := @Ctxt.Vars[Arg];
    end;
    Ctxt.Value[Arg] := Deref(V);
  end;
  Finish(Ctxt);
end;

function TFake.Find(const Name: string): Integer;
begin
  Result := LockedFind(Name);
end;

end.
`;

// mORMot's lock idiom: a `try` where the compiler makes it cheap, else a plain block, the same `end` closing either.
const TRY_OR_BEGIN = `unit Queues;

interface

type
  TQueue = class
    function Pop(out Value: Integer): Boolean;
    procedure Push(Value: Integer);
  end;

implementation

function TQueue.Pop(out Value: Integer): Boolean;
begin
  Lock(fSafe);
  {$ifdef HASFASTTRYFINALLY}
  try
  {$else}
  begin
  {$endif HASFASTTRYFINALLY}
    Result := Take(Value);
  {$ifdef HASFASTTRYFINALLY}
  finally
  {$endif HASFASTTRYFINALLY}
    Unlock(fSafe);
  end;
end;

procedure TQueue.Push(Value: Integer);
begin
  Store(Value);
end;

end.
`;

const FIXTURES: Array<[string, string]> = [
  ['a case on one branch and a begin on the other', CASE_OR_BEGIN],
  ['a try on one branch and a begin on the other', TRY_OR_BEGIN],
];

describe('conditionals whose branches each open a block that the code after them closes', () => {
  it.each(FIXTURES)('parses a unit whole past %s', (_name, code) => {
    expect(parsesWhole(code)).toBe(true);
  });

  it('ends the routine at its own end, and gives the routine after it its node and calls', () => {
    const { calls, routines } = extract(CASE_OR_BEGIN, 'Fakes.pas');
    expect(routines).toEqual(['GetParams:13-47', 'Find:49-52']);
    expect(calls).toEqual(['Find->LockedFind', 'GetParams->Deref', 'GetParams->Finish', 'GetParams->RaiseError']);
  });

  it('reads a try kept where another branch opens a begin, finally and all', () => {
    const { calls, routines } = extract(TRY_OR_BEGIN, 'Queues.pas');
    expect(routines).toEqual(['Pop:13-27', 'Push:29-32']);
    expect(calls).toEqual(['Pop->Lock', 'Pop->Take', 'Pop->Unlock', 'Push->Store']);
  });

  it('reads a nested conditional left after the header past hints and locals', () => {
    const unit = (hint: string, branch: string) => `unit Hashes;
interface
function Tail(D: Pointer): Cardinal;${hint}
function After: Cardinal;
implementation
function Tail(D: Pointer): Cardinal;${hint}
{$IFDEF WIN32_ASM} asm
  mov eax, edx
{$ELSE} ${branch}
  Result := Mix(D);
{$ENDIF}
end;
function After: Cardinal;
begin
  Result := Finish(1);
end;
end.
`;
    const nested = '{$IFDEF WIN64_ASM} asm mov rax, rdx {$ELSE} begin {$ENDIF}';
    for (const code of [unit(' stdcall;', nested), unit('', `inline; ${nested}`), unit('', '{$IFDEF FPC} var Temp: Integer; {$ENDIF} begin')]) {
      expect(parsesWhole(code), code).toBe(true);
      expect(extract(code, 'Hashes.pas').routines, code).toEqual(['Tail:6-12', 'After:13-16']);
    }
  });

  it('links a call in the routine after the conditional to that routine', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pascal-conditional-blocks-'));
    try {
      fs.writeFileSync(path.join(dir, 'Lib.pas'), `unit Lib;

interface

function LockedFind(const Name: string): Integer;
function Deref(P: Pointer): Pointer;

implementation

function LockedFind(const Name: string): Integer; begin Result := 0; end;
function Deref(P: Pointer): Pointer; begin Result := P; end;

end.
`);
      fs.writeFileSync(path.join(dir, 'Fakes.pas'), CASE_OR_BEGIN.replace('implementation\n', 'implementation\n\nuses Lib;\n'));
      const cg = await CodeGraph.init(dir, { index: true });
      try {
        const callers = (name: string) => {
          const target = cg.getNodesByKind('function').find((n) => n.qualifiedName === name && n.filePath === 'Lib.pas');
          return target ? cg.getIncomingEdges(target.id).filter((e) => e.kind === 'calls').map((e) => cg.getNode(e.source)?.qualifiedName) : [];
        };
        expect(callers('LockedFind')).toEqual(['TFake::Find']);
        expect(callers('Deref')).toEqual(['TFake::GetParams']);
      } finally {
        cg.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
