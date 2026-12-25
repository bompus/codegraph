/**
 * A method called on a decorated Python def is typed by its decorator only
 * where both names have one binding: not a def written in two branches, nor a
 * decorator that a parameter or another def hides, and whatever a lambda or a
 * comprehension calls the same earlier in the file.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

const FILES: Record<string, string> = {
  'cmd.py': `class Command:
    def invoke(self):
        pass


class Group:
    def invoke(self):
        pass


class Runner:
    def invoke(self):
        pass


def command(f) -> Command:
    return Command()


def group(f) -> Group:
    return Group()


@command
def shared():
    pass
`,
  'app.py': `import sys
from cmd import Command, Group, command, group, shared


def in_lambda():
    return lambda shared: shared.invoke()


def in_comprehension(items):
    return [shared.invoke() for shared in items]


def plain():
    shared.invoke()


def branches():
    if sys.argv:
        @command
        def cli():
            pass
    else:
        @group
        def cli():
            pass
    cli.invoke()


def nested_decorator():
    def command(f) -> Group:
        return Group()

    @command
    def cli():
        pass

    cli.invoke()


def decorator_parameter(command):
    @command
    def cli():
        pass

    cli.invoke()


def own_parameter():
    @command
    def cli(command):
        pass

    cli.invoke()
`,
  // Imports from a package that hide the file's own defs of those names.
  'own.py': `from cmd import Command


def command(f) -> Command:
    return Command()


@command
def tool():
    pass


def hidden_decorator():
    from ext_lib import command

    @command
    def cli():
        pass

    cli.invoke()


def hidden_receiver():
    from ext_lib import tool

    tool.invoke()


def visible():
    tool.invoke()
`,
};

describe('a decorated def and the bindings of its names', () => {
  let root = '';
  let cg: CodeGraph | undefined;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-python-decorated-bindings-'));
    for (const [rel, content] of Object.entries(FILES)) fs.writeFileSync(path.join(root, rel), content);
    cg = await CodeGraph.init(root, { index: true });
  }, 60_000);

  afterAll(() => {
    cg?.close();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ['in_lambda', []],
    ['in_comprehension', []],
    ['plain', ['Command::invoke']],
    ['branches', []],
    ['nested_decorator', ['Group::invoke']],
    ['decorator_parameter', []],
    ['own_parameter', ['Command::invoke']],
    // (A package's import hides the file's own def of the name.)
    ['hidden_decorator', []],
    ['hidden_receiver', []],
    ['visible', ['Command::invoke']],
  ])('%s calls %j', (caller, expected) => {
    const from = ['app.py', 'own.py'].flatMap((file) => cg!.getNodesInFile(file)).find((n) => n.name === caller)!;
    const calls = cg!.getOutgoingEdges(from.id).filter((e) => e.kind === 'calls').map((e) => cg!.getNode(e.target)!);
    expect(calls.filter((n) => n.name === 'invoke').map((n) => n.qualifiedName)).toEqual(expected);
  });
});
