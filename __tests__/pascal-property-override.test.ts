/**
 * A property that repeats an inherited one's index list without a type
 * overrides it. The grammar has no such form: it broke there, and the members
 * after it could be lost.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { preParsePascal } from '../src/extraction/languages/pascal-preparse';
import { parseSourceTreeSync } from '../src/extraction/parse-tree';

const unit = (property: string) => `unit U;
interface
type
  TList = class(TBase)
  public
    procedure Before;
    ${property}
    procedure After;
    property Tail: Integer read FTail;
  end;
  TNext = class
    procedure Later;
  end;
implementation
end.
`;

function members(code: string): string[] {
  expect(parseSourceTreeSync(preParsePascal(code), 'pascal')!.rootNode.hasError, code).toBe(false);
  return extractFromSource('U.pas', code).nodes.filter((n) => ['class', 'method', 'property'].includes(n.kind)).map((n) => n.qualifiedName);
}

describe('a Pascal property with an index list', () => {
  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['pascal']);
  });

  it.each([
    'property Items[Index: Integer]; override;',
    'property Items[Index: Integer]; default;',
    'property Items[const Name: string; Index: Integer] read GetItem; default;',
    'property Items[Index: Integer { of ] }]\n      write SetItem;',
  ])('is an override without a type: %s', (property) => {
    expect(members(unit(property))).toEqual(['TList', 'TList::Before', 'TList::After', 'TList::Tail', 'TNext', 'TNext::Later']);
  });

  it.each([
    'property Items[Index: Integer]: TObject read GetItem write SetItem; default;',
    'property Items[const Name: string; Index: Integer { of ] }] : TObject read GetItem;',
  ])('is a declaration with one: %s', (property) => {
    expect(members(unit(property))).toEqual(['TList', 'TList::Before', 'TList::Items', 'TList::After', 'TList::Tail', 'TNext', 'TNext::Later']);
  });
});
