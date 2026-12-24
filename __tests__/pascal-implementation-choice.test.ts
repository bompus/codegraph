/**
 * Which declaration a Pascal implementation belongs to when several could be
 * it, and what a second implementation of one declaration does.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['pascal']);
});

/** The routines of a unit as `name start-end`, and its calls as `caller@line of the caller -> callee`. */
function read(source: string): { routines: string[]; calls: string[] } {
  const { nodes, unresolvedReferences } = extractFromSource('Demo.pas', source, 'pascal');
  const by = new Map(nodes.map((n) => [n.id, n]));
  return {
    routines: nodes.filter((n) => n.kind === 'method' || n.kind === 'function').map((n) => `${n.name} ${n.startLine}-${n.endLine}`),
    calls: unresolvedReferences.filter((r) => r.referenceKind === 'calls').map((r) => `${by.get(r.fromNodeId)!.name}@${by.get(r.fromNodeId)!.startLine} -> ${r.referenceName}`),
  };
}

describe('a Pascal implementation with more than one possible declaration', () => {
  it('is the first of two that {$IFDEF} branches write alike', () => {
    const { routines, calls } = read(`unit Demo;
interface
{$IFDEF WINDOWS}
procedure Run(Value: Integer); stdcall;
{$ELSE}
procedure Run(Value: Integer); cdecl;
{$ENDIF}
implementation
procedure Run(Value: Integer);
begin
  Work(Value);
end;
end.`);
    expect(routines).toEqual(['Run 9-12', 'Run 6-6']);
    expect(calls).toEqual(['Run@9 -> Work']);
  });

  it('is the operator with its result type', () => {
    const { routines, calls } = read(`unit Demo;
interface
type
  TRec = record
    class operator Implicit(X: TRec): Integer;
    class operator Implicit(X: TRec): string;
  end;
implementation
class operator TRec.Implicit(X: TRec): string;
begin
  Result := AsText(X);
end;
class operator TRec.Implicit(X: TRec): Integer;
begin
  Result := AsNumber(X);
end;
end.`);
    expect(routines).toEqual(['Implicit 13-16', 'Implicit 9-12']);
    expect(calls).toEqual(['Implicit@9 -> AsText', 'Implicit@13 -> AsNumber']);
  });

  it('leaves the range of the first when {$IFDEF} branches implement one twice, and keeps both sets of calls', () => {
    const { routines, calls } = read(`unit Demo;
interface
procedure Run;
implementation
{$IFDEF WINDOWS}
procedure Run;
begin
  OnWindows();
end;
procedure Other;
begin
end;
{$ELSE}
procedure Run;
begin
  Elsewhere();
end;
{$ENDIF}
end.`);
    expect(routines).toEqual(['Run 6-9', 'Other 10-12']);
    expect(calls).toEqual(['Run@6 -> OnWindows', 'Run@6 -> Elsewhere']);
  });
});
