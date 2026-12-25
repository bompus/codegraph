/**
 * A pool worker drops what linking kept before its first synthesis pass. Its
 * kernel must come back on the snapshot it had, never on the live database,
 * and still give the same links.
 */
import { afterEach, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import type { ReferenceResolver } from '../src/resolution';
import type { UnresolvedReference } from '../src/types';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-release-'));
let graph: CodeGraph | null = null;

afterEach(() => {
  graph?.close();
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

it('reopens the kernel on the same snapshot and links as before', async () => {
  fs.writeFileSync(path.join(root, 'lib.ts'), 'export function helper() { return 1; }\n');
  fs.writeFileSync(path.join(root, 'app.ts'), "import { helper } from './lib';\nexport function run() { return helper(); }\n");
  graph = await CodeGraph.init(root, { index: true });
  const caller = graph.getNodesByKind('function').find((n) => n.name === 'run')!;
  graph.close();
  const live = path.join(root, '.codegraph', 'codegraph.db');
  const snapshot = path.join(root, '.codegraph', 'snapshot.db');
  fs.copyFileSync(live, snapshot);

  graph = await CodeGraph.open(root);
  const resolver = (graph as unknown as { resolver: ReferenceResolver }).resolver;
  const opened = vi.spyOn(resolver as unknown as { openKernelResolver: (db?: string, generation?: string) => unknown }, 'openKernelResolver');
  resolver.initKernelResolver(snapshot, 'test', true, true);
  const ref: UnresolvedReference = {
    fromNodeId: caller.id, referenceName: 'helper', referenceKind: 'calls', line: 2, column: 32, filePath: 'app.ts', language: 'typescript',
  };
  const link = () => resolver.resolveListForAdmission([{ ...ref }]).resolved.map((r) => [r.targetNodeId, r.confidence, r.resolvedBy]);
  const before = link();
  expect(before).toHaveLength(1);

  resolver.releaseLinkingCaches();

  expect(opened.mock.calls.map((args) => args[0])).toEqual([snapshot, snapshot]);
  expect(opened.mock.calls[1]).toEqual(opened.mock.calls[0]);
  expect(link()).toEqual(before);
  expect(opened).toHaveBeenCalledTimes(2);

  // A failed reopen keeps the snapshot's resolver; the live database stays closed.
  opened.mockImplementationOnce(() => { throw new Error('busy'); });
  expect(() => resolver.releaseLinkingCaches()).toThrow('busy');
  expect(link()).toEqual(before);
  expect(opened.mock.calls.map((args) => args[0])).toEqual([snapshot, snapshot, snapshot]);
  resolver.closeKernel();
});
