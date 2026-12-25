/**
 * A sync that adds nothing but a call of a C++ function template links what an
 * index of the same files links.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { hasSynthesisPattern } from '../src/resolution/callback-synthesizer';

const roots: string[] = [];
const open: CodeGraph[] = [];
afterEach(() => {
  for (const cg of open.splice(0)) cg.close();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function write(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
}

async function indexed(files: Record<string, string>): Promise<{ cg: CodeGraph; root: string }> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-cpp-call-sync-'));
  roots.push(root);
  write(root, files);
  const cg = await CodeGraph.init(root, { index: true });
  open.push(cg);
  return { cg, root };
}

/** What functions reach through a template's parameter, as `caller: target`. */
const reached = (cg: CodeGraph): string[] =>
  (['function', 'method'] as const).flatMap((kind) => cg.getNodesByKind(kind)).flatMap((n) =>
    cg.getOutgoingEdges(n.id).filter((e) => e.metadata?.synthesizedBy === 'cpp-template-argument').map((e) => `${n.name}: ${cg.getNode(e.target)!.qualifiedName}`)).sort();

describe('a sync of a file with nothing but a call', () => {
  it('gives the template the class of its argument', async () => {
    const call = 'void Use(Foo &foo) { Build(foo); }\n';
    const { cg, root } = await indexed({
      'foo.h': 'class Foo { public: static void Make() {} };\n',
      'build.h': '#include "foo.h"\ntemplate <typename T> void Build(T &t) { T::Make(); }\n',
      'bare.hpp': 'int nothing;\n',
      'unit.cc': '#include "build.h"\n#include "bare.hpp"\n',
    });
    expect(reached(cg)).toEqual([]);
    write(root, { 'bare.hpp': call });
    await cg.sync();
    expect(reached(cg)).toEqual(['Build: Foo::Make']);
    expect(hasSynthesisPattern('bare.hpp', 'Build(foo);')).toBe(true);
    expect(hasSynthesisPattern('bare.hpp', 'int nothing;')).toBe(false);
  });
});
