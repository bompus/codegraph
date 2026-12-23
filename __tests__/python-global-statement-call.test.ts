/**
 * A Python function that declares `global handler` assigns the module's name,
 * so its call of `handler` is a call of the module's, not of a local.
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
  root = '';
});

describe('a Python call of a name its function declares global', () => {
  it('links the module function, and a plain local of the name does not', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-python-global-'));
    fs.writeFileSync(path.join(root, 'm.py'), [
      'def handler():',
      '    return 1',
      '',
      '',
      'def swap(make):',
      '    global handler',
      '    handler = make()',
      '    return handler()',
      '',
      '',
      'def local(make):',
      '    handler = make()',
      '    return handler()',
      '',
    ].join('\n'));
    cg = await CodeGraph.init(root, { index: true });
    const callees = (name: string) => cg!.getOutgoingEdges(cg!.getNodesByKind('function').find((n) => n.name === name)!.id)
      .filter((e) => e.kind === 'calls').map((e) => cg!.getNode(e.target)!.name);
    expect(callees('swap')).toEqual(['handler']);
    expect(callees('local')).toEqual([]);
  });
});
