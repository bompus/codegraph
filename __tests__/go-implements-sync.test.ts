/**
 * A Go struct stops satisfying an interface when one of its methods goes. With
 * the struct, the interface and each method in files of their own, removing one
 * method leaves both ends of the inferred `implements` edge in place, and a
 * sync has to drop that edge before the pass that links interface calls reads it.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodeGraph } from '../src';

const FILES: Record<string, string> = {
  'go.mod': 'module example.com/store\n\ngo 1.22\n',
  'store.go': 'package store\n\ntype Store interface {\n\tGet(key string) string\n\tPut(key string, value string)\n}\n\nfunc Load(s Store) string {\n\treturn s.Get("a")\n}\n',
  'disk.go': 'package store\n\ntype Disk struct {\n\troot string\n}\n',
  'disk_get.go': 'package store\n\nfunc (d *Disk) Get(key string) string {\n\treturn d.root + key\n}\n',
  'disk_put.go': 'package store\n\nfunc (d *Disk) Put(key string, value string) {\n\td.root = key + value\n}\n',
};

describe('Go interface links after a sync that removes a method', () => {
  let root: string;
  let cg: CodeGraph;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-go-implements-sync-'));
    for (const [file, content] of Object.entries(FILES)) fs.writeFileSync(path.join(root, file), content);
    cg = await CodeGraph.init(root, { index: true });
  });

  afterEach(() => {
    cg.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  const inferred = (graph: CodeGraph): string[] =>
    ['Disk', 'Get', 'Put'].flatMap((name) => graph.getNodesByName(name)).flatMap((node) =>
      graph.getOutgoingEdges(node.id)
        .filter((e) => e.provenance === 'heuristic')
        .map((e) => `${node.qualifiedName} ${e.kind} ${graph.getNode(e.target)?.qualifiedName}`)).sort();

  it('starts with the conformance and its call links', () => {
    expect(inferred(cg)).toEqual(['Disk implements Store', 'Store::Get calls Disk::Get', 'Store::Put calls Disk::Put']);
  });

  it.each([
    ['its file is emptied of it', () => fs.writeFileSync(path.join(root, 'disk_put.go'), 'package store\n')],
    ['its file is deleted', () => fs.rmSync(path.join(root, 'disk_put.go'))],
  ])('drops both when %s', async (_how, remove) => {
    remove();
    await cg.sync();
    expect(inferred(cg)).toEqual([]);
  });

  it('brings both back with the method', async () => {
    fs.rmSync(path.join(root, 'disk_put.go'));
    await cg.sync();
    fs.writeFileSync(path.join(root, 'disk_put.go'), FILES['disk_put.go']!);
    await cg.sync();
    expect(inferred(cg)).toEqual(['Disk implements Store', 'Store::Get calls Disk::Get', 'Store::Put calls Disk::Put']);
  });
});
