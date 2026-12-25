/**
 * What a Python `with` hands to its target, for managers other than a plain
 * `@contextmanager` generator: a function that returns one, a generator that is
 * also a static or class method, `contextmanager` imported under another name,
 * and a body on the header's own line.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

const FILES: Record<string, string> = {
  'pool.py': `from contextlib import contextmanager
from contextlib import contextmanager as cm
import contextlib as ctx
from own import contextmanager as mine


class Capture:
    def start(self):
        pass


class Other:
    def start(self):
        pass

    def fetch(self):
        pass


class Pool:
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        pass

    def fetch(self):
        pass


class Temp:
    @classmethod
    @contextmanager
    def make(cls):
        yield Capture()

    @staticmethod
    @contextmanager
    def fixed():
        yield Capture()


def make_pool() -> Pool:
    return Pool()


@cm
def aliased():
    yield Capture()


@ctx.contextmanager
def through_module():
    yield Capture()


@mine
def project_owned():
    yield Capture()


@contextmanager
def paired():
    yield Capture(), 1


@contextmanager
def bare_return() -> Capture:
    yield Capture()


@contextmanager
def manager_return() -> AbstractContextManager[Capture]:
    yield Capture()


@contextmanager
def any_return() -> Iterator[Any]:
    yield Capture()


def said_wrong():
    with bare_return() as a:
        a.start()
    with manager_return() as b:
        b.start()
    with any_return() as c:
        c.start()


def factory():
    with make_pool() as conn:
        conn.fetch()


def class_method():
    with Temp.make() as c:
        c.start()


def static_method():
    with Temp.fixed() as c:
        c.start()


def other_name():
    with aliased() as c:
        c.start()


def module_name():
    with through_module() as c:
        c.start()


def own_name():
    with project_owned() as c:
        c.start()


class Own:
    def contextmanager(f):
        return f

    @contextmanager
    def made():
        yield Capture()


def own_in_class():
    with Own.made() as c:
        c.start()


def one_line():
    with aliased() as c: c.start()


def one_line_pair():
    with paired() as (cap, count): cap.start()
`,
  'own.py': 'def contextmanager(f):\n    return f\n',
};

describe('what a with statement hands to its target', () => {
  let root = '';
  let cg: CodeGraph | undefined;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-python-with-managers-'));
    for (const [rel, content] of Object.entries(FILES)) fs.writeFileSync(path.join(root, rel), content);
    cg = await CodeGraph.init(root, { index: true });
  }, 60_000);

  afterAll(() => {
    cg?.close();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ['factory', ['Pool::fetch']],
    // (An annotation that doesn't say what is yielded leaves it to the yield.)
    ['said_wrong', ['Capture::start', 'Capture::start', 'Capture::start']],
    ['class_method', ['Capture::start']],
    ['static_method', ['Capture::start']],
    ['other_name', ['Capture::start']],
    ['module_name', ['Capture::start']],
    ['own_name', []],
    ['own_in_class', []],
    ['one_line', ['Capture::start']],
    ['one_line_pair', ['Capture::start']],
  ])('%s calls %j', (caller, expected) => {
    const from = cg!.getNodesByKind('function').find((n) => n.name === caller)!;
    const calls = cg!.getOutgoingEdges(from.id).filter((e) => e.kind === 'calls').map((e) => cg!.getNode(e.target)!);
    expect(calls.filter((n) => ['start', 'fetch'].includes(n.name)).map((n) => n.qualifiedName)).toEqual(expected);
  });
});
