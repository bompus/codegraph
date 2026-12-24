/**
 * Python calls stay cheap in a large file. What a class binds to its
 * attributes is read once, not for each `self.x()`, and what a call's name is
 * bound to around it once, not for each definition of that name.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

let root = '';
let cg: CodeGraph | undefined;

afterEach(() => {
  cg?.close();
  cg = undefined;
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

describe('Python call cost', () => {
  it('reads a class of 2,000 methods once for its 4,000 self calls', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-python-self-cost-'));
    const methods = Array.from({ length: 2000 }, (_, i) =>
      `    def test_${i}(self):\n        self.value_${i} = ${i}\n        self.assert_same(${i}, 1)\n        self.assert_same(self.value_${i}, 2)\n`);
    fs.writeFileSync(path.join(root, 'big.py'), `from helpers import Mixin\n\n\nclass TestBig(Mixin):\n${methods.join('\n')}`);
    fs.writeFileSync(path.join(root, 'other.py'), 'class Unrelated:\n    def assert_same(self, a, b):\n        return a == b\n');
    const started = performance.now();
    cg = await CodeGraph.init(root, { index: true });
    expect(performance.now() - started).toBeLessThan(6_000);
    const target = cg.getNodesByKind('method').find((n) => n.name === 'assert_same')!;
    expect(cg.getCallers(target.id)).toHaveLength(2000);
  }, 120_000);

  it('links each of 600 nested functions of one name to its own caller', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-python-nested-cost-'));
    const tests = Array.from({ length: 600 }, (_, i) => `def test_${i}():\n    def go():\n        return ${i}\n    value = go()\n    other = ${i}\n    return go() + value\n`);
    fs.writeFileSync(path.join(root, 'nested.py'), tests.join('\n\n'));
    const started = performance.now();
    cg = await CodeGraph.init(root, { index: true });
    expect(performance.now() - started).toBeLessThan(6_000);
    for (const go of cg.getNodesByKind('function').filter((n) => n.name === 'go')) {
      expect(cg.getCallers(go.id).map(({ node }) => `${node.name}::go`)).toEqual([go.qualifiedName]);
    }
  }, 120_000);

  it('reads what a local is once for the 6,000 calls on it in one function', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-python-local-cost-'));
    fs.writeFileSync(path.join(root, 'clients.py'), 'class Client:\n    def fetch(self):\n        return 1\n');
    fs.writeFileSync(path.join(root, 'other.py'), 'class Other:\n    def fetch(self):\n        return 2\n');
    const calls = Array.from({ length: 6000 }, (_, i) => `    c.fetch()  # ${i}`);
    const locals = Array.from({ length: 1500 }, (_, i) => `    c${i} = clients.Client()\n    c${i}.fetch()`);
    fs.writeFileSync(path.join(root, 'use.py'), `import clients\n\n\ndef one():\n    c = clients.Client()\n${calls.join('\n')}\n\n\ndef many():\n${locals.join('\n')}\n`);
    const started = performance.now();
    cg = await CodeGraph.init(root, { index: true });
    expect(performance.now() - started).toBeLessThan(6_000);
    const fetches = cg.getNodesByKind('method').filter((n) => n.name === 'fetch');
    const callers = (file: string) => cg!.getCallers(fetches.find((n) => n.filePath === file)!.id).map(({ node }) => node.name);
    expect([...new Set(callers('clients.py'))].sort()).toEqual(['many', 'one']);
    expect(callers('other.py')).toEqual([]);
  }, 120_000);

  it('reads the local a call is made on once for all the locals its results are bound to', async () => {
    const timed = async (rows: number) => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-python-result-cost-'));
      fs.writeFileSync(path.join(root, 'db.py'), 'class Row:\n    def get(self): pass\nclass Session:\n    def fetch(self) -> Row:\n        return Row()\ndef connect() -> Session:\n    return Session()\n');
      const lines = Array.from({ length: rows }, (_, i) => `    r${i} = s.fetch()\n    r${i}.get()`);
      fs.writeFileSync(path.join(root, 'use.py'), `import db\n\ndef run():\n    s = db.connect()\n${lines.join('\n')}\n`);
      // (CPU, not wall time: a busy machine slows one run and not the other.)
      const started = process.cpuUsage();
      cg = await CodeGraph.init(root, { index: true });
      const { user, system } = process.cpuUsage(started);
      const get = cg.getNodesByKind('method').find((n) => n.name === 'get')!;
      expect(cg.getIncomingEdges(get.id).filter((e) => e.kind === 'calls')).toHaveLength(rows);
      cg.close();
      cg = undefined;
      fs.rmSync(root, { recursive: true, force: true });
      return (user + system) / 1000;
    };
    await timed(10);
    // Four times the rows: about 4 times the work, and 16 when each row reads them all.
    const once = await timed(1000);
    expect(await timed(4000)).toBeLessThan(once * 9 + 1000);
  }, 120_000);
});
