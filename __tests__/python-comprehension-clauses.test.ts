/**
 * A Python comprehension's later clause can iterate what an earlier one's
 * variable returns (`for sess in groups for row in sess.rows()`), and only an
 * earlier one's: a clause's own variable is not bound yet in its iterable.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

const FILES: Record<string, string> = {
  'db.py': `class Cell:
    def save(self):
        pass


class Row:
    def save(self):
        pass

    def cells(self) -> list[Cell]:
        return []


class Session:
    def rows(self) -> list[Row]:
        return []


def two_clauses(groups: list[Session]):
    return [row.save() for sess in groups for row in sess.rows()]


def three_clauses(groups: list[Session]):
    return [cell.save() for sess in groups for row in sess.rows() for cell in row.cells()]


def nested(groups: list[Session]):
    return [[row.save() for row in sess.rows()] for sess in groups]


def loops(groups: list[Session]):
    for sess in groups:
        for row in sess.rows():
            row.save()


def own_clause(groups: list[Session]):
    return [row.save() for sess in groups for row in row.cells()]


def later_clause(groups: list[Session]):
    return [row.save() for sess in groups for row in cell.cells() for cell in row.cells()]


def lambda_parameter(groups: list[Session]):
    return [(lambda sess: [row.save() for row in sess.rows()]) for sess in groups]
`,
};

describe('the clauses of a Python comprehension', () => {
  let root = '';
  let cg: CodeGraph | undefined;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-python-clauses-'));
    for (const [rel, content] of Object.entries(FILES)) fs.writeFileSync(path.join(root, rel), content);
    cg = await CodeGraph.init(root, { index: true });
  }, 60_000);

  afterAll(() => {
    cg?.close();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ['two_clauses', ['Row::save']],
    ['three_clauses', ['Cell::save']],
    ['nested', ['Row::save']],
    ['loops', ['Row::save']],
    ['own_clause', []],
    ['later_clause', []],
    ['lambda_parameter', []],
  ])('%s calls %j', (caller, expected) => {
    const from = cg!.getNodesByKind('function').find((n) => n.name === caller)!;
    const calls = cg!.getOutgoingEdges(from.id).filter((e) => e.kind === 'calls').map((e) => cg!.getNode(e.target)!);
    expect(calls.filter((n) => n.name === 'save').map((n) => n.qualifiedName)).toEqual(expected);
  });
});
