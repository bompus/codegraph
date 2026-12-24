/**
 * A Python function that declares `global handler` assigns the module's name,
 * so its call of `handler` is a call of the module's, not of a local. The
 * statement speaks for its own function alone. An import inside a function
 * binds the name there too, whether or not the project has the module.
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

  /** What each named function of `m.py` calls, as `file:qualified name`. */
  async function calleesIn(files: Record<string, string>): Promise<(name: string) => string[]> {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-python-global-'));
    for (const [rel, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), text);
    }
    const graph = (cg = await CodeGraph.init(root, { index: true }));
    return (name) => graph.getOutgoingEdges(graph.getNodesInFile('m.py').find((n) => n.kind === 'function' && n.name === name)!.id)
      .filter((e) => e.kind === 'calls').map((e) => graph.getNode(e.target)!).map((n) => `${n.filePath}:${n.qualifiedName}`);
  }

  it('reads the statement of the function that has it, not of one inside or around it', async () => {
    const callees = await calleesIn({
      'm.py': [
        'def handler():',
        '    return 1',
        '',
        '',
        'def outer_local(make):',
        '    handler = make()',
        '    def sibling():',
        '        global handler',
        '        handler = make()',
        '    return handler()',
        '',
        '',
        'def outer_param(handler):',
        '    def inner_global():',
        '        global\thandler',
        '        return handler()',
        '    return inner_global',
        '',
        '',
        'def outer_global(make):',
        '    global handler',
        '    def inner_local():',
        '        handler = make()',
        '        return handler()',
        '    return inner_local',
        '',
      ].join('\n'),
    });
    expect(callees('outer_local')).toEqual([]);
    expect(callees('inner_global')).toEqual(['m.py:handler']);
    expect(callees('inner_local')).toEqual([]);
  });

  it("takes a function's own import for the name, from outside the project or in it", async () => {
    const callees = await calleesIn({
      'pkg/__init__.py': '',
      'pkg/tools.py': 'def handler():\n    return 2\n',
      'm.py': [
        'def handler():',
        '    return 1',
        '',
        '',
        'def outside():',
        '    from external_pkg import handler',
        '    return handler()',
        '',
        '',
        'def inside():',
        '    from pkg.tools import handler',
        '    return handler()',
        '',
        '',
        'def renamed():',
        '    from pkg.tools import handler as run',
        '    run()',
        '    return handler()',
        '',
      ].join('\n'),
    });
    expect(callees('outside')).toEqual([]);
    expect(callees('inside')).toEqual(['pkg/tools.py:handler']);
    expect(callees('renamed').sort()).toEqual(['m.py:handler', 'pkg/tools.py:handler']);
  });

  it("reads a class body's global statement for the class body alone", async () => {
    const callees = await calleesIn({
      'm.py': [
        'def handler():',
        '    return 1',
        '',
        '',
        'def outer(make):',
        '    handler = make()',
        '',
        '    class C:',
        '        global handler',
        '',
        '        def method(self):',
        '            return handler()',
        '',
        '    return C',
        '',
      ].join('\n'),
    });
    expect(callees('outer')).toEqual([]);
    const method = cg!.getNodesInFile('m.py').find((n) => n.name === 'method')!;
    expect(cg!.getOutgoingEdges(method.id).filter((e) => e.kind === 'calls')).toEqual([]);
  });
});
