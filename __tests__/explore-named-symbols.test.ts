/**
 * A compact map is cut at a fixed length. A definition the query names must not
 * fall below the cut: it gets a row at the top when the rest does not place it.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { asksOnlyForNamed, cutKeepingNamed, namedSymbols, sizeToNamed } from '../src/mcp/explore-named';
import { ToolHandler } from '../src/mcp/tools';
import type { Node } from '../src/types';

const node = (name: string, filePath: string, startLine: number, over: Partial<Node> = {}) =>
  ({ id: `${filePath}:${startLine}`, kind: 'function', name, qualifiedName: name, filePath, startLine, endLine: startLine, language: 'typescript', ...over }) as Node;
const INDEX = [
  node('getNodeById', 'src/db.ts', 4), node('getNodeById', '__tests__/db.test.ts', 9), node('makeMock', '__tests__/db.test.ts', 2),
  node('timeout', 'src/wait.ts', 1), node('open', 'src/s.ts', 2, { qualifiedName: 'Store::open' }), node('open', 'src/t.ts', 3), node('col16', 'src/text.ts', 7), node('v2', 'src/v.ts', 1), node('exact', 'src/match.ts', 1), node('Node', 'src/types.ts', 1),
  node('openStore', 'src/a.ts', 1, { qualifiedName: 'FileStore::openStore', kind: 'method' }), node('openStore', 'src/b.ts', 2), node('openStore', 'src/c.ts', 3, { kind: 'import' }),
];
const named = (query: string) => namedSymbols(query, (name) => INDEX.filter((n) => n.name === name)).map((s) => `${s.name}: ${s.definitions.map((d) => `${d.filePath}:${d.startLine}`).join(' ')}`);

describe('the symbols a query names', () => {
  it('are its code names, looked up as written, a test\'s definition only when there is no other', () => {
    expect(named('how does getNodeById use makeMock or getNodeByID?')).toEqual(['getNodeById: src/db.ts:4', 'makeMock: __tests__/db.test.ts:2']);
  });

  it('are never plain words that happen to be symbols, nor paths', () => {
    expect(named('exact timeout of a Node in v2')).toEqual([]);
    expect(named('col16')).toEqual(['col16: src/text.ts:7']);
    expect(named('src/openStore/makeMock.ts makeMock.ts')).toEqual([]);
  });

  it('list code before members and values, vendored code last, and no document heading', () => {
    const found = [node('runAll', '.repos/x/a.ts', 1), node('runAll', 'a.ts', 2, { kind: 'property' }), node('runAll', 'README.md', 3, { kind: 'module', language: 'markdown' }), node('runAll', 'z.ts', 4)];
    expect(namedSymbols('runAll', () => found)[0]!.definitions.map((d) => d.filePath)).toEqual(['z.ts', 'a.ts', '.repos/x/a.ts']);
  });

  it('are the owner\'s own when the query gives one', () => {
    expect(named('openStore')).toEqual(['openStore: src/a.ts:1 src/b.ts:2']);
    expect(named('FileStore.openStore')).toEqual(['openStore: src/a.ts:1']);
    expect(named('FileStore::openStore')).toEqual(['openStore: src/a.ts:1']);
    // An owner makes a plain word a name, when the word is a member of it.
    expect(named('Store.open')).toEqual(['open: src/s.ts:2']);
    expect(named('Other.open, open')).toEqual([]);
    // Each owner adds its own; a module's name is in the path.
    const found = [node('open', 'a.ts', 1, { qualifiedName: 'Store::open', kind: 'method' }), node('open', 'b.ts', 2, { qualifiedName: 'Door::open', kind: 'method' }), node('open', 'open/c.ts', 3, { qualifiedName: 'Gate::open', kind: 'method' }),
      node('open', 'lib/helpers.py', 4, { language: 'python' })];
    const places = (query: string) => namedSymbols(query, (name) => found.filter((n) => n.name === name)).flatMap((s) => s.definitions.map((d) => d.startLine));
    expect(places('Store.open Door.open')).toEqual([1, 2]);
    expect(places('helpers.open')).toEqual([4]);
    expect(places('helpers.open Door::open')).toEqual([4, 2]);
  });
});

describe('the cut', () => {
  const symbols = (query: string) => namedSymbols(query, (name) => INDEX.filter((n) => n.name === name));
  const cut = (text: string) => text.split('\n').slice(0, 8).join('\n');

  it('leaves a map alone that places every name', () => {
    const body = '**Exploration: q**\n\n- `getNodeById` (src/db.ts:4) — 1 caller\n**`src/a.ts`** — x\n- `openStore` (method) :1\n- `openStore` (src/b.ts:2)\ntail\ntail\ntail';
    expect(cutKeepingNamed(body, symbols('getNodeById openStore'), cut)).toBe(cut(body));
  });

  it('gives the lost ones a row, and those the rows push out', () => {
    // openStore stands below the cut; the section its row needs pushes getNodeById out too.
    const body = '**Exploration: q**\n\na\nb\nc\nd\ne\n- `getNodeById` (src/db.ts:4)\n- `openStore` (src/a.ts:1)';
    expect(cutKeepingNamed(body, symbols('getNodeById openStore'), cut).split('\n').slice(0, 6)).toEqual([
      '**Exploration: q**', '', '**Named in the query**', '- `getNodeById` (function) src/db.ts:4', '- `openStore` src/a.ts:1 (method), src/b.ts:2 (function)', '',
    ]);
  });

  it('puts the rows above a section that comes before the headline, not inside it', () => {
    const body = '**Dynamic boundaries**\n\n- a site\n\n**Exploration: q**\n\nFound 1 symbol';
    expect(cutKeepingNamed(body, symbols('getNodeById'), (t) => t)).toBe(`**Named in the query**\n- \`getNodeById\` (function) src/db.ts:4\n\n${body}`);
  });

  it('does not take another file whose path ends the same for the definition\'s', () => {
    const both = namedSymbols('runAll', () => [node('runAll', 'a.ts', 2), node('runAll', 'data.ts', 2)]);
    expect(cutKeepingNamed('head\n\n- `runAll` (data.ts:2) — 1 caller', both, (t) => t)).toContain('- `runAll` (function) a.ts:2, data.ts:2');
  });

  it('shortens the rows when they are too long for the cut themselves', () => {
    const short = (text: string) => (text.length <= 4000 ? text : text.slice(0, text.lastIndexOf('\n', 3840)));
    const many = Array.from({ length: 60 }, (_, i) => `handleRequest${i}`);
    const found = namedSymbols(many.join(' '), (name) => [node(name, 'src/server.ts', 100 + Number(name.slice(13)), { signature: `(${'argument: string, '.repeat(6)})` })]);
    const text = cutKeepingNamed(`**Exploration: q**\n\n${'filler line\n'.repeat(400)}`, found, short);
    expect(text.length).toBeLessThanOrEqual(4000);
    many.forEach((name, i) => expect(text).toContain(`\`${name}\` (function) src/server.ts:${100 + i}`));
  });

  it('puts the rows after a body of one line', () => {
    expect(cutKeepingNamed('**Exploration: q**', symbols('getNodeById'), (t) => t)).toBe('**Exploration: q**\n\n**Named in the query**\n- `getNodeById` (function) src/db.ts:4');
  });

  it('lists five places for a name and counts the rest', () => {
    const many = Array.from({ length: 7 }, (_, i) => node('runAll', `src/f${i}.ts`, 3));
    expect(cutKeepingNamed('head\n\nbody', namedSymbols('runAll', () => many), (t) => t)).toContain('- `runAll` (function) src/f0.ts:3, src/f1.ts:3, src/f2.ts:3, src/f3.ts:3, src/f4.ts:3 (+2 more)');
  });
});

describe('an answer sized to the names', () => {
  const symbols = (query: string) => namedSymbols(query, (name) => INDEX.filter((n) => n.name === name));
  const only = (query: string) => asksOnlyForNamed(query, symbols(query));

  it('is for a query of names and nothing else', () => {
    for (const query of ['getNodeById', 'getNodeById openStore', 'who calls getNodeById and openStore?', 'src/db.ts getNodeById FileStore.openStore']) expect(only(query), query).toBe(true);
    // A topic beside the names; a plain word that is a symbol; a name the index does not have.
    for (const query of ['getNodeById openStore retries', 'getNodeById openStore timeout', 'getNodeById openStore missingName', 'getNodeById openStore 重试逻辑', 'getNodeById openStore кэш']) expect(only(query), query).toBe(false);
  });

  const TEXT = `**Exploration: q**

Found 9 symbols across 4 files.

**Blast radius — what depends on these**
- \`getNodeById\` (src/db.ts:4) — 3 callers in \`src/a.ts\`
- \`other\` (src/db.ts:9) — 1 caller
**Relationships**
**calls:**
- loadAll → getNodeById
- other → another
- ... and 40 more
**extends:**
- Other → Base
**Source Code**
**\`src/db.ts\`** — other(calls), getNodeById(function)
- \`other\` (function) :9
- \`getNodeById\` (function) :4 — (id: string): Node
- (+5 more symbols in this file)

\`\`\`typescript
4\texport function getNodeById(id: string) {
5\t  return db.get(id);
6\t}
9\tfunction other() {}
\`\`\`

**\`src/x.ts\`** — unrelated(function)
- \`unrelated\` (function) :1
**Not shown above — explore these names for their source**
- src/y.ts: far:3`;
  const HEAD = ['**Exploration: q**', '', 'Found 9 symbols across 4 files.', '', '**Blast radius — what depends on these**', '- `getNodeById` (src/db.ts:4) — 3 callers in `src/a.ts`',
    '**Relationships**', '**calls:**', '- loadAll → getNodeById', '**Source Code**', '**`src/db.ts`**', '- `getNodeById` (function) :4 — (id: string): Node'];
  const TAIL = ['', '> Only what you named is shown. The search also found 7 other symbols and 2 other files; add a name or a topic to the query to see more.'];
  const NONE = new Set<string>();
  const byId = (endLine: number) => [{ name: 'getNodeById', definitions: [node('getNodeById', 'src/db.ts', 4, { endLine })] }];

  it('keeps their callers, links and rows, and counts what it leaves out', () => {
    expect(sizeToNamed(TEXT, byId(6), NONE, false).split('\n')).toEqual([...HEAD, ...TAIL]);
  });

  it('shows a short body the answer holds whole', () => {
    expect(sizeToNamed(TEXT, byId(6), NONE, true).split('\n')).toEqual([...HEAD, '4\texport function getNodeById(id: string) {', '5\t  return db.get(id);', '6\t}', ...TAIL]);
    // Line 7 is not in the answer; the other is too long.
    for (const end of [7, 14]) expect(sizeToNamed(TEXT, byId(end), NONE, true).split('\n')).toEqual([...HEAD, ...TAIL]);
  });

  it('keeps what a file the query names holds, when none of the names are in it', () => {
    expect(sizeToNamed(TEXT, byId(6), new Set(['src/x.ts']), false)).toContain('**`src/x.ts`**\n- `unrelated` (function) :1\n');
  });

  it('keeps a line the query gave, and a guessed link to a name', () => {
    const text = TEXT.replace('- (+5 more', '- line :10\n- (+5 more').replace('- other → another', '- other → getNodeById [name match, unverified]');
    const sized = sizeToNamed(text, byId(6), NONE, false);
    expect(sized).toContain('**`src/db.ts`**\n- `other` (function) :9\n- `getNodeById` (function) :4 — (id: string): Node\n- line :10\n- (+5 more symbols in this file)\n');
    expect(sized).toContain('- other → getNodeById [name match, unverified]');
  });
});

describe('codegraph_explore', () => {
  let dir: string;
  let cg: CodeGraph;
  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-explore-named-'));
    // One busy file holds every name's words; `flushAuditTrail` stands last in it, beside a plain `timeout`.
    const busy = Array.from({ length: 60 }, (_, i) => `export function auditTrailStep${i}(entry: string, options: Record<string, unknown>): string { return entry + ${i}; }`);
    fs.writeFileSync(path.join(dir, 'audit.ts'), `${busy.join('\n')}\nexport function flushAuditTrail(): void { ${Array.from({ length: 60 }, (_, i) => `auditTrailStep${i}('', {});`).join(' ')} }\n`);
    fs.writeFileSync(path.join(dir, 'wait.ts'), 'export function timeout(): void {}\n');
    fs.writeFileSync(path.join(dir, 'moved.ts'), 'export function movedFirst(): number {\n  return 1;\n}\nexport function movedSecond(): number {\n  return 2;\n}\n');
    fs.mkdirSync(path.join(dir, 'binding'));
    for (const [file, text] of [['store.ts', 'export class Store { open() { return 1; } }\n'], ['door.ts', '\nexport class Door { open() { return 2; } }\n'],
      ['helpers.py', 'def slugify(s):\n    return s\n'], ['binding/all.go', 'package binding\n\nfunc Default() int { return 1 }\n']] as const) fs.writeFileSync(path.join(dir, file), text);
    cg = await CodeGraph.init(dir, { index: true });
  });
  afterAll(() => { cg.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const explore = async (query: string, mode: string) =>
    (await new ToolHandler(cg).execute('codegraph_explore', { query, mode })).content.map((c) => c.text).join('\n');

  it('places every symbol the query names in the map, and leaves source mode as it is', async () => {
    const names = Array.from({ length: 12 }, (_, i) => `auditTrailStep${i * 5}`);
    const map = await explore(`${names.join(' ')} flushAuditTrail timeout`, 'map');
    names.forEach((name, i) => expect(map, name).toMatch(new RegExp(`\\b${name}\\b[^\\n]*:${i * 5 + 1}\\b`)));
    expect(map).toMatch(/flushAuditTrail[^\n]*:61\b/);
    // The plain word is not what the rows on top are for.
    const top = map.slice(map.indexOf('**Named in the query**'), map.indexOf('Found '));
    expect(top).not.toContain('timeout');
    expect(await explore(names.join(' '), 'source')).not.toContain('**Named in the query**');
  });

  it('answers a query of two names with those two', async () => {
    const map = await explore('auditTrailStep3 auditTrailStep7', 'map');
    expect(map).toMatch(/`auditTrailStep3` \(function\) :4\b[^\n]*\n4\texport function auditTrailStep3\(/);
    expect(map).toContain('- `auditTrailStep7` (audit.ts:8) — 1 caller');
    expect(map).not.toMatch(/^- `auditTrailStep4`/m);
    expect(map).toMatch(/> Only what you named is shown\. The search also found \d+ other symbols/);
    expect(await explore('wait.ts auditTrailStep3 auditTrailStep7', 'map')).toContain('**`wait.ts`**\n- `timeout` (function) :1');
    expect(map.length).toBeLessThan((await explore('auditTrailStep3 auditTrailStep7 entries', 'map')).length);
  });

  it('places each owner the query names, a module among them', async () => {
    const map = await explore('Store.open Door.open movedFirst', 'map');
    expect(map).toMatch(/\*\*`store\.ts`[^]*- `open` \(method\) :1\b/);
    expect(map).toMatch(/\*\*`door\.ts`[^]*- `open` \(method\) :2\b/);
    expect(await explore('helpers.slugify movedFirst', 'map')).toMatch(/\*\*`helpers\.py`[^]*- `slugify` \(function\) :1\b/);
    expect(await explore('binding.Default movedFirst', 'map')).toMatch(/\*\*`binding\/all\.go`[^]*- `Default` \(function\) :3\b/);
  });

  it('keeps a line the query gives, with the symbol there', async () => {
    const map = await explore('audit.ts:31 movedFirst movedSecond', 'map');
    expect(map).toMatch(/- `auditTrailStep30` \(function\) :31\b/);
    expect(map).toContain('- line :31');
    // Sized to the names: a full map shows no body.
    expect(map).toContain('1\texport function movedFirst(): number {');
  });

  it('keeps the full map when the topic is in another script', async () => {
    expect(await explore('auditTrailStep3 auditTrailStep7 重试缓存', 'map')).not.toContain('Only what you named');
  });

  it('keeps the full map when a file it shows changed since it was indexed', async () => {
    const file = path.join(dir, 'moved.ts');
    fs.writeFileSync(file, `// a line more\n${fs.readFileSync(file, 'utf8')}`);
    const map = await explore('movedFirst movedSecond', 'map');
    expect(map).toContain('⚠');
    expect(map).not.toMatch(/^\d+\t/m);
    expect(map).not.toContain('Only what you named');
  });

  it('does not call source shown that a map leaves out', async () => {
    expect(await explore('auditTrailStep3 flushAuditTrail entries', 'map')).not.toMatch(/included above|source above is/);
  });
});
