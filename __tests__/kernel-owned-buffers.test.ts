/**
 * The kernel hands its tables to JavaScript in buffers V8 owns. Memory lent by
 * Rust is freed through a callback that can reach a worker's environment while
 * it is torn down, which ends the process on Windows (exit 0xC0000409). That
 * moment can't be forced, but Node refuses to transfer lent memory
 * (`isMarkedAsUntransferable` does not report it).
 */
import { describe, expect, it } from 'vitest';
import * as path from 'path';
import { getKernel } from '../src/extraction/kernel';

const SOURCE = `import { join } from 'path';
export class Greeter { greet(name: string): string { return join('hello', name); } }
export function main(): void { new Greeter().greet('world'); }
`;

describe('kernel buffers', () => {
  const kernel = getKernel()!;
  const transfers = (buffer: Buffer) => {
    const memory = buffer.buffer as ArrayBuffer;
    try {
      structuredClone(memory, { transfer: [memory] });
      return true;
    } catch {
      return false;
    }
  };

  it.each([
    ['extractFile', () => kernel.extractFile('src/greeter.ts', SOURCE, 'typescript'), 6],
    ['bindingsFile', () => kernel.bindingsFile!('src/greeter.ts', SOURCE, 'typescript'), 3],
    ['parseTree', () => kernel.parseTree!(SOURCE, 'typescript'), 3],
    ['treeNames', () => kernel.treeNames!('typescript')!, 1],
    ['ContainedSourceReader', () => new kernel.ContainedSourceReader!(__dirname).read(path.basename(__filename), 1e6, 1e6), 1],
  ])('%s lends no memory', (_name, read, atLeast) => {
    const tables = Object.entries(read()).filter(([, value]) => Buffer.isBuffer(value) && value.length > 0);
    expect(tables.length).toBeGreaterThanOrEqual(atLeast);
    expect(tables.filter(([, value]) => !transfers(value as Buffer)).map(([name]) => name)).toEqual([]);
  });
});
