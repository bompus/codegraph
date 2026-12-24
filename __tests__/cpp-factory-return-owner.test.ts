/**
 * `auto x = Cls::getInstance()` takes the type `Cls::getInstance` returns, not
 * that of a free function called `getInstance` in an unrelated file.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

const FILES: Record<string, string> = {
  // Before the class's own file, in name order and so in the table.
  'inspector.cpp': 'class Inspector {};\nstatic Inspector *getInstance() { return new Inspector(); }\nvoid Other::clear() {}\n',
  'reporter.h': '#pragma once\n#include <memory>\nnamespace app {\nclass Reporter {\n public:\n  static std::shared_ptr<Reporter> &getInstance();\n  void clear();\n};\n}\n',
  'reporter.cpp': '#include "reporter.h"\nnamespace app {\nstd::shared_ptr<Reporter> &Reporter::getInstance() { static auto i = std::make_shared<Reporter>(); return i; }\nvoid Reporter::clear() {}\n}\n',
  'use.cpp': '#include "reporter.h"\nusing namespace app;\nvoid run() {\n  auto reporter = Reporter::getInstance();\n  reporter->clear();\n}\n',
};

describe('the type a C++ static factory returns', () => {
  let root = '';
  let cg: CodeGraph | undefined;
  afterEach(() => {
    cg?.close();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it("is its own class's, whatever free function shares the name", async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cpp-factory-'));
    for (const [file, text] of Object.entries(FILES)) fs.writeFileSync(path.join(root, file), text);
    cg = await CodeGraph.init(root, { index: true });
    const run = cg.getNodesInFile('use.cpp').find((n) => n.name === 'run')!;
    const called = cg.getOutgoingEdges(run.id).filter((e) => e.kind === 'calls').map((e) => cg!.getNode(e.target)!.qualifiedName).sort();
    expect(called).toEqual(['app::Reporter::clear', 'app::Reporter::getInstance']);
  });
});
