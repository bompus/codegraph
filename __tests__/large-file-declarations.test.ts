/**
 * A large file of declarations is extracted in the time its size asks for.
 *
 * A declaration's decorators were looked for after finding where it stands
 * among its parent's children, counted from the first, and a Ruby method's
 * visibility by walking back over every sibling before it. At 0.3 MB a Ruby
 * file of methods took 15 seconds and at 0.9 MB more than two minutes.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import type { Node } from '../src/types';

vi.setConfig({ testTimeout: 240_000, hookTimeout: 60_000 });

/** What a case may take on a loaded machine. Each takes about a second, and took from half a minute to minutes. */
const ALLOWED_MS = 60_000;

const MB = 1024 * 1024;

/** `unit(i)` repeated until the text is `bytes` long, between a head and a tail. */
function fill(bytes: number, unit: (i: number) => string, head = '', tail = ''): { text: string; count: number } {
  const parts = [head];
  let length = head.length + tail.length;
  let count = 0;
  for (; length < bytes; count++) {
    const part = unit(count);
    parts.push(part);
    length += part.length;
  }
  parts.push(tail);
  return { text: parts.join(''), count };
}

describe('a large file indexes in the time its size asks for', () => {
  let dir: string;
  let cg: CodeGraph | null = null;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-large-file-'));
  });

  afterEach(() => {
    cg?.close();
    cg = null;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Writes the files, indexes them, and returns how long indexing took. */
  async function index(files: Record<string, string>): Promise<number> {
    for (const [file, content] of Object.entries(files)) {
      const full = path.join(dir, file);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
    cg = await CodeGraph.init(dir);
    const started = Date.now();
    await cg.indexAll();
    return Date.now() - started;
  }

  const inFile = (file: string, kind?: Node['kind']): Node[] =>
    cg!.getNodesInFile(file).filter((n) => n.kind !== 'file' && (!kind || n.kind === kind));
  const named = (file: string, name: string): Node => {
    const found = cg!.getNodesInFile(file).filter((n) => n.name === name);
    expect(found.map((n) => n.kind), `${name} in ${file}`).toHaveLength(1);
    return found[0]!;
  };
  const callersOf = (node: Node): string[] => cg!.getCallers(node.id).map((c) => c.node.name).sort();

  it('a Python file of decorated functions: each decorator on the function under it', async () => {
    const { text, count } = fill(0.9 * MB, (i) => `@cached\ndef thing${i}(name):\n    return name + "${i}"\n\n`, 'def cached(f):\n    return f\n\n');
    expect(await index({ 'src/big.py': text })).toBeLessThan(ALLOWED_MS);
    expect(inFile('src/big.py', 'function')).toHaveLength(count + 1);
    const decorated = cg!.getIncomingEdges(named('src/big.py', 'cached').id).filter((e) => e.kind === 'decorates');
    expect(decorated).toHaveLength(count);
    // The one under the last decorator, and no other.
    const last = named('src/big.py', `thing${count - 1}`);
    expect(cg!.getOutgoingEdges(last.id).filter((e) => e.kind === 'decorates')).toHaveLength(1);
  });

  it('a Ruby class of methods: each as visible as the last visibility call above it says', async () => {
    const methods = (from: number, bytes: number) => fill(bytes, (i) => `  def thing${from + i}(name)\n    name.to_s + "${i}"\n  end\n\n`);
    const open = methods(0, 0.3 * MB);
    const hidden = methods(open.count, 0.3 * MB);
    const guarded = methods(open.count + hidden.count, 0.3 * MB);
    // Read from a call with arguments; the bare word alone is not one, and never was.
    const text = `class Big\n${open.text}  private :thing0\n\n${hidden.text}  protected :thing0\n\n${guarded.text}  public :thing0\n\n  def last(name)\n    name\n  end\nend\n`;
    expect(await index({ 'src/big.rb': text })).toBeLessThan(ALLOWED_MS);
    const total = open.count + hidden.count + guarded.count;
    expect(inFile('src/big.rb', 'method')).toHaveLength(total + 1);
    const visibility = (i: number) => named('src/big.rb', `thing${i}`).visibility;
    expect([visibility(0), visibility(open.count - 1)]).toEqual(['public', 'public']);
    expect([visibility(open.count), visibility(open.count + hidden.count - 1)]).toEqual(['private', 'private']);
    expect([visibility(open.count + hidden.count), visibility(total - 1)]).toEqual(['protected', 'protected']);
    expect(named('src/big.rb', 'last').visibility).toBe('public');
  });

  it('a TypeScript file of decorated classes: each decorator on the class under it', async () => {
    const { text, count } = fill(0.9 * MB, (i) => `@sealed\nexport class Thing${i} {\n  run(name: string) { return name + ${i}; }\n}\n\n`, 'function sealed(c: unknown) { return c as never; }\n\n');
    expect(await index({ 'src/big.ts': text })).toBeLessThan(ALLOWED_MS);
    expect(inFile('src/big.ts', 'class')).toHaveLength(count);
    const decorated = cg!.getIncomingEdges(named('src/big.ts', 'sealed').id).filter((e) => e.kind === 'decorates');
    expect(new Set(decorated.map((e) => e.source)).size).toBe(count);
  });

  it('a file that is mostly comment lines', async () => {
    const comments = fill(0.9 * MB, (i) => `# a line of commentary, number ${i}\n`).text;
    const text = `class Big\n  def run(name)\n    helper(name)\n  end\n\n  def helper(name)\n    name\n  end\nend\n${comments}`;
    expect(await index({ 'src/big.rb': text })).toBeLessThan(ALLOWED_MS);
    expect(callersOf(named('src/big.rb', 'helper'))).toEqual(['run']);
  });
});
