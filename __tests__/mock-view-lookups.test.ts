/**
 * What `__mocks__/` declares is there for a test's reference and not for
 * production code's, whichever of the two asks first: a lookup kept for the
 * one must not answer the other.
 */
import { afterEach, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

let dir: string;
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** A bare call in a kind of `Widget`: whether it reaches `probe` is up to what `Widget` conforms to. */
const CALL = (name: string): string => `class ${name}Widget: Widget {\n  func ${name}() {\n    probe()\n  }\n}\n`;

it.each([
  ['the test first', 'a/__tests__/UseTests.swift', 'z/Use.swift'],
  ['production first', 'z/__tests__/UseTests.swift', 'a/Use.swift'],
])('a Swift conformance a mock adds, %s', async (_, test, production) => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-mock-view-'));
  const files: Record<string, string> = {
    'lib/Widget.swift': 'class Widget {}\n',
    'lib/Probing.swift': 'protocol Probing {}\nextension Probing {\n  func probe() {}\n}\n',
    'lib/Other.swift': 'class Other {\n  func probe() {}\n}\n',
    'lib/__mocks__/Widget.swift': 'extension Widget: Probing {}\n',
    [test]: CALL('inTest'),
    [production]: CALL('inProduction'),
  };
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  const cg = await CodeGraph.init(dir, { index: true });
  try {
    const probes = (file: string, name: string): string[] => {
      const caller = cg.getNodesInFile(file).find((n) => n.name === name)!;
      return cg.getOutgoingEdges(caller.id).filter((e) => e.kind === 'calls').map((e) => cg.getNode(e.target)!.qualifiedName);
    };
    expect(probes(test, 'inTest')).toEqual(['Probing::probe']);
    expect(probes(production, 'inProduction')).toEqual([]);
  } finally {
    cg.close();
  }
});
