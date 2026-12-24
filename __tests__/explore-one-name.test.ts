import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodeGraph } from '../src';
import { ToolHandler } from '../src/mcp/tools';

const FILES: Record<string, string> = {
  'src/store.ts': `export class FileStore {
  size = 0;
  openStore(name: string) { return name; }
}
export function readStore(id: string) {
  return id.trim();
}
export function get(id: string) { return id; }
export function neverUsed() { return 1; }
export function getUser(id: string) { return get(id); }
`,
  'src/app.ts': `import { FileStore, readStore } from './store';
export function start() {
  readStore('a');
  return readStore('b');
}
export const main = () => new FileStore();
`,
  'src/twice.ts': `import { readStore } from './store';
export function again() { return readStore('c'); }
`,
  'src/send.ts': `export function send(body: string) {
  return body.trim();
}
`,
  '__tests__/store.test.ts': `import { readStore } from '../src/store';
export function checksReadStore() { return readStore('t'); }
const res = { send: function (body: string) { return body; } };
res.send('x');
`,
  'src/moved.ts': 'export function movedHelper() {\n  return 1;\n}\n',
  // sixty files with three users each, more than one map holds
  'src/busy.ts': 'export function busyHelper(n: number) {\n  return n;\n}\n',
  ...Object.fromEntries(Array.from({ length: 60 }, (_, i) => [
    `src/users/with-a-long-directory-name/user-number-${i}.ts`,
    `import { busyHelper } from '../../busy';\n${[1, 2, 3].map((k) => `export function userOfTheHelper${i}x${k}() { return busyHelper(${k}); }`).join('\n')}\n`,
  ])),
};

describe('codegraph_explore for one name', () => {
  let dir: string;
  let cg: CodeGraph;
  let explore: (query: string, mode?: string) => Promise<string>;
  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-one-name-'));
    for (const [file, text] of Object.entries(FILES)) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), text);
    }
    cg = await CodeGraph.init(dir, { index: true });
    const handler = new ToolHandler(cg);
    explore = async (query, mode = 'map') => (await handler.execute('codegraph_explore', { query, mode })).content[0]!.text;
  });
  afterAll(() => {
    cg?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('gives the definition, its short body and every use with its lines, tests last', async () => {
    for (const query of ['readStore', 'who calls readStore?', 'readStore callers']) {
      expect(await explore(query)).toContain([
        '**`src/store.ts`**',
        '- `readStore` (function) :5-7',
        '5\texport function readStore(id: string) {',
        "6\t  return id.trim();",
        '7\t}',
        '',
        '**Used by 2 symbols in 2 files**',
        '- `src/app.ts`: `start` :3, 4',
        '- `src/twice.ts`: `again` :2',
        '',
        '**Tests: 1 file**',
        '- `__tests__/store.test.ts`: `checksReadStore` :2',
      ].join('\n'));
    }
  });

  it('lists what a class holds, methods first, and says how it is used', async () => {
    const text = await explore('FileStore');
    expect(text).toContain('`openStore` :3, `size` :2');
    expect(text).toMatch(/- `src\/app\.ts`: `main` :6 \(instantiation\)/);
    expect(text).toContain('No test uses it directly');
  });

  it('names what a function calls and does not bring in functions that share a word', async () => {
    const text = await explore('getUser');
    expect(text.includes('Calls: `get` :8') && !text.includes('readStore'), text).toBe(true);
  });

  it('says when nothing uses it', async () => {
    expect(await explore('neverUsed')).toContain('**Nothing in the index uses it**');
  });

  it('stays inside the map\'s length and counts what it groups', async () => {
    const text = await explore('busyHelper');
    expect(text.length).toBeLessThan(4300);
    expect(text).toContain('**Used by 180 symbols in 60 files**');
    expect(text).toMatch(/user-number-0\.ts`: 3 symbols/);
    expect(text).toMatch(/\(\+\d+ more files\)/);
  });

  it('leaves other queries, other modes and a mock\'s name to the general answer', async () => {
    for (const [query, mode] of [['how is readStore cached', 'map'], ['readStore src/app.ts', 'map'], ['readStore missingName', 'map'], ['readStore', 'source'], ['readStore', 'snippets'], ['res.send', 'map']] as const) {
      expect(await explore(query, mode), `${query} ${mode}`).toContain('Found ');
    }
  });

  it('leaves a file that changed since it was indexed to the general answer', async () => {
    const file = path.join(dir, 'src/moved.ts');
    fs.writeFileSync(file, `// a line more\n${FILES['src/moved.ts']}`);
    expect(await explore('movedHelper')).toContain('Found ');
  });
});
