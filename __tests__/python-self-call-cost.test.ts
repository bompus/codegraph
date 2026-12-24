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
});
