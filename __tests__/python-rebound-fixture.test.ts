/**
 * A parameter hides the function its file imports under that name. A pytest
 * fixture elsewhere of the same name is not what it holds either, unless the
 * file imports that fixture. What a local, a loop or a comprehension binds is
 * never the fixture.
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

const FILES: Record<string, string> = {
  'pkg/__init__.py': '',
  'pkg/termui.py': 'def prompt(text):\n    return input(text)\n',
  'pkg/core.py': 'from .termui import prompt\n\n\ndef handler(prompt):\n    return register(prompt)\n',
  'kit/plugin.py': 'import pytest\n\n\n@pytest.fixture\ndef prompt():\n    return "Name"\n',
  'tests/a/conftest.py': 'import pytest\n\n\n@pytest.fixture\ndef ask():\n    return "Name"\n',
  'pkg/ask.py': 'def ask(text):\n    return input(text)\n',
  'tests/b/test_ask.py': 'from pkg.ask import ask\n\n\ndef test_ask():\n    return [register(ask) for ask in names()]\n',
  'other/fixtures.py': 'import pytest\n\n\n@pytest.fixture\ndef reply():\n    return "Yes"\n',
  'other/test_reply.py': 'from .fixtures import reply\n\n\ndef test_reply(reply):\n    return register(reply)\n\n\ndef test_local():\n    reply = make()\n    return register(reply)\n\n\ndef test_loop():\n    for reply in make():\n        register(reply)\n\n\ndef test_comp():\n    return [register(reply) for reply in make()]\n\n\ndef test_free():\n    return register(reply)\n',
};

describe('a Python parameter named like a fixture', () => {
  let root = '';
  let cg: CodeGraph;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-py-rebound-fixture-'));
    for (const [rel, content] of Object.entries(FILES)) {
      fs.mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), content);
    }
    cg = await CodeGraph.init(root, { index: true });
  }, 60_000);

  afterAll(() => {
    cg?.close();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ['pkg/core.py', 'handler', []],
    ['tests/b/test_ask.py', 'test_ask', []],
    ['other/test_reply.py', 'test_reply', ['reply@other/fixtures.py']],
    ['other/test_reply.py', 'test_local', []],
    ['other/test_reply.py', 'test_loop', []],
    ['other/test_reply.py', 'test_comp', []],
    ['other/test_reply.py', 'test_free', ['reply@other/fixtures.py']],
  ])('%s: %s refers to %j', (file, name, expected) => {
    const from = cg.getNodesInFile(file).find((n) => n.name === name)!;
    const found = cg.getOutgoingEdges(from.id).filter((e) => e.kind === 'references').map((e) => cg.getNode(e.target)!);
    expect(found.map((n) => `${n.name}@${n.filePath}`)).toEqual(expected);
  });
});
