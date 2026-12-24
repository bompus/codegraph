/**
 * Reading an Erlang path again in one process, as a sync or a server does with
 * an edited file, gives what a first read of that text gives. The module's
 * exports and its last function were remembered by path alone and outlived the
 * extraction: the second read took the first one's exports, and a one-function
 * module lost its function.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';

const read = (file: string, ...lines: string[]) => {
  const { nodes, unresolvedReferences } = extractFromSource(file, `${lines.join('\n')}\n`, 'erlang');
  const name = (id: string) => nodes.find((n) => n.id === id)?.qualifiedName ?? 'no node';
  return [
    ...nodes.filter((n) => n.kind === 'function').map((n) => `${n.qualifiedName} ${n.isExported ? 'exported' : 'private'} ${n.startLine}-${n.endLine}`),
    ...unresolvedReferences.filter((r) => r.referenceKind === 'calls').map((r) => `${r.referenceName} from ${name(r.fromNodeId)}`),
  ];
};

describe('an Erlang path read again', () => {
  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['erlang']);
  });

  it('keeps the function of a one-function module, a header read between or not', () => {
    const module = ['-module(one).', '-export([f/1]).', 'f(A) ->', '    g(A).'];
    const whole = ['one::f/1 exported 3-4', 'g/1 from one::f/1'];
    expect(read('one.erl', ...module)).toEqual(whole);
    expect(read('one.erl', ...module)).toEqual(whole);
    expect(read('one.hrl', '-define(X, 1).')).toEqual([]);
    expect(read('one.erl', ...module)).toEqual(whole);
  });

  it('takes the exports of the text it reads', () => {
    expect(read('ex.erl', '-module(ex).', '-export([f/1]).', 'f(A) -> A.', 'h() -> ok.')).toEqual(['ex::f/1 exported 3-3', 'ex::h/0 private 4-4']);
    expect(read('ex.erl', '-module(ex).', '-export([h/0]).', 'f(A) -> A.', 'h() -> ok.')).toEqual(['ex::f/1 private 3-3', 'ex::h/0 exported 4-4']);
    expect(read('ex.erl', '-module(ex).', '-compile(export_all).', 'f(A) -> A.', 'h() -> ok.')).toEqual(['ex::f/1 exported 3-3', 'ex::h/0 exported 4-4']);
    expect(read('ex.erl', '-module(ex).', 'f(A) -> A.', 'h() -> ok.')).toEqual(['ex::f/1 private 2-2', 'ex::h/0 private 3-3']);
  });

  it('starts a function named as the last one of the read before', () => {
    read('last.erl', '-module(last).', 'g() -> ok.', 'f(X) ->', '    a(X).');
    expect(read('last.erl', '-module(last).', 'f(X) ->', '    b(X).', 'g() -> ok.')).toEqual(['last::f/1 private 2-3', 'last::g/0 private 4-4', 'b/1 from last::f/1']);
  });

  it('keeps an edited module whole through two syncs', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-erlang-reread-'));
    const write = (...lines: string[]) => fs.writeFileSync(path.join(dir, 'one.erl'), `${lines.join('\n')}\n`);
    write('-module(one).', '-export([f/1]).', 'f(A) -> A.');
    const cg = await CodeGraph.init(dir, { index: true });
    const functions = () => cg.getNodesInFile('one.erl').filter((n) => n.kind === 'function').map((n) => `${n.qualifiedName} ${n.isExported ? 'exported' : 'private'} ${n.startLine}-${n.endLine}`);
    try {
      expect(functions()).toEqual(['one::f/1 exported 3-3']);
      write('-module(one).', '-export([]).', 'f(A) ->', '    A.');
      await cg.sync();
      expect(functions()).toEqual(['one::f/1 private 3-4']);
      write('-module(one).', '-export([f/1]).', '', 'f(A) ->', '    A.');
      await cg.sync();
      expect(functions()).toEqual(['one::f/1 exported 4-5']);
    } finally {
      cg.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
