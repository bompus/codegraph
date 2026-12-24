/**
 * A large file in a language the generic extractor reads is extracted in the
 * time its size asks for.
 *
 * A declaration's decorators were looked for after finding where it stands
 * among its parent's children, a node's nth child by counting them from the
 * first, and the symbol a member is in by going through every symbol so far.
 * At 0.3 MB, Solidity, ArkTS and CFML files ran out the 180 seconds a file is
 * allowed and were left with no symbols, and VB.NET took 53 seconds.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

/** What a case may take on a loaded machine. Each takes one to three seconds. */
const ALLOWED_MS = 60_000;

describe('a large file read by the generic extractor', () => {
  let dir: string | undefined;
  let cg: CodeGraph | undefined;
  afterEach(() => {
    cg?.close();
    cg = undefined;
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  const COUNT = 6000;
  const members = (unit: (i: number, before: number) => string): string => Array.from({ length: COUNT }, (_, i) => unit(i, Math.max(0, i - 1))).join('');
  it.each([
    ['Solidity', 'src/Big.sol', `pragma solidity ^0.8.0;\ncontract Big {\n${members((i, p) => `  function thing${i}(uint x) public returns (uint) {\n    return thing${p}(x);\n  }\n\n`)}}\n`],
    ['ArkTS', 'src/big.ets', `${members((i, p) => `@Builder\nfunction thing${i}(name: string) {\n  return thing${p}(name);\n}\n\n`)}`],
    ['CFML script', 'src/Big.cfc', `component {\n${members((i, p) => `  public string function thing${i}(required string name) {\n    return thing${p}(name);\n  }\n\n`)}}\n`],
    ['VB.NET', 'src/Big.vb', `Public Class Big\n${members((i, p) => `  Function thing${i}(name As String) As String\n    Return thing${p}(name)\n  End Function\n\n`)}End Class\n`],
  ])('%s', async (_language, file, text) => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-large-generic-'));
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, file), text);
    const started = Date.now();
    cg = await CodeGraph.init(dir, { index: true });
    expect(Date.now() - started).toBeLessThan(ALLOWED_MS);
    const things = cg.getNodesInFile(file).filter((n) => /^thing\d+$/.test(n.name));
    expect(things).toHaveLength(COUNT);
    const last = things.find((n) => n.name === `thing${COUNT - 2}`)!;
    expect(cg.getCallers(last.id).map((c) => c.node.name)).toEqual([`thing${COUNT - 1}`]);
    // Each decorator is the declaration's under it.
    if (file.endsWith('.ets')) for (const n of [things[0]!, last]) expect(n.decorators).toEqual(['Builder']);
  }, 300_000);
});
