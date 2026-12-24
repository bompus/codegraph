/**
 * `codegraph_explore` and `codegraph_node` answer for a member of an object
 * literal that has no node, from the list its owner keeps (upstream #3408).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodeGraph } from '../src';
import { ToolHandler } from '../src/mcp/tools';

// (A file of a few hundred lines is shown whole, whatever is asked of it.)
const FILES = {
  'settings.ts': `export const SETTINGS = {
${Array.from({ length: 2000 }, (_, i) => `  padding${i}: ${i},`).join('\n')}
  sessionIdleMinutes: 30,
  billing: {
    invoiceGraceDays: 14,
  },
};
`,
  '__tests__/session.test.ts': `export const MOCK = { mockOnlyKey: 1, text: '${'x'.repeat(100)}' };\n`,
  '__tests__/a.test.ts': Array.from({ length: 30 }, (_, i) => `export const T${i} = { sharedKey: 1, text: '${'x'.repeat(100)}' };\n`).join(''),
  'many.ts': Array.from({ length: 25 }, (_, i) => `export const M${i} = { sharedKey: 1, text: '${'x'.repeat(100)}' };\n`).join(''),
  'mixed.ts': `export const D = {\n  /** Documented. */\n  mixedKey: 1 };\n${[4, 5].map((i) => `export const X${i} = { mixedKey: 1, takenName: 1, text: '${'x'.repeat(100)}' };\n`).join('')}export function takenName() {}\n`,
  'session.ts': `import { SETTINGS } from './settings';
export function resetIdleTimer(now: number) { return now + SETTINGS.sessionIdleMinutes; }
`,
};

describe('a member of an object literal with no node', () => {
  let dir: string;
  let cg: CodeGraph;
  const call = async (tool: string, args: Record<string, unknown>) => (await new ToolHandler(cg).execute(tool, args)).content[0]!.text;
  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-explore-members-'));
    fs.mkdirSync(path.join(dir, '__tests__'));
    for (const [file, text] of Object.entries(FILES)) fs.writeFileSync(path.join(dir, file), text);
    cg = await CodeGraph.init(dir, { index: true });
  });
  afterAll(() => { cg.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  it('is explore\'s answer to its name, with what uses the object that holds it', async () => {
    const map = await call('codegraph_explore', { query: 'where is sessionIdleMinutes defined', mode: 'map' });
    expect(map).toContain('- `sessionIdleMinutes` (field) :2002\n2002\t  sessionIdleMinutes: 30,');
    expect(map).toContain('**`SETTINGS` (settings.ts:1), which holds it, is used by 1 symbol in 1 file**\n- `session.ts`: top level :1 (import)');
  });

  it('stands beside the other names of a query, and is not called unknown', async () => {
    const map = await call('codegraph_explore', { query: 'invoiceGraceDays resetIdleTimer', mode: 'map' });
    expect(map).toMatch(/`invoiceGraceDays` \(field\) :2004/);
    expect(map).toContain('resetIdleTimer');
    expect(map).not.toContain('Not in the index');
    // A plain word that is a member's name somewhere is not taken for it, nor is a test's key.
    for (const query of ['billing resetIdleTimer', 'mockOnlyKey resetIdleTimer']) expect(await call('codegraph_explore', { query, mode: 'map' }), query).not.toContain('(field)');
    expect(await call('codegraph_explore', { query: 'invoiceGraceWeeks resetIdleTimer', mode: 'map' })).toContain('invoiceGraceWeeks');
  });

  it('is shown in its lines by source mode, not the whole object, and found by a word when nothing else is', async () => {
    for (const query of ['sessionIdleMinutes', 'grace']) {
      const source = await call('codegraph_explore', { query, mode: 'source' });
      expect(source, query).toMatch(query === 'grace' ? /\n2004\t {4}invoiceGraceDays: 14,/ : /\n2002\t {2}sessionIdleMinutes: 30,/);
      expect(source.match(/^\d+\t/gm)!.length, query).toBeLessThan(60);
    }
  });

  it('is found with its owner too', async () => {
    const source = await call('codegraph_explore', { query: 'SETTINGS.billing.invoiceGraceDays', mode: 'source' });
    expect(source).toMatch(/\n2004\t {4}invoiceGraceDays: 14,/);
    expect(source).not.toContain('Not in the index');
    expect(await call('codegraph_explore', { query: 'SETTINGS.sessionIdleMinutes resetIdleTimer', mode: 'map' })).toMatch(/`sessionIdleMinutes` \(field\) :2002/);
  });

  it('is looked for once a name, and for a question\'s names, not a pasted log\'s', async () => {
    const asked = vi.spyOn(cg, 'getMembersNamed');
    await call('codegraph_explore', { query: 'invoiceGraceDays resetIdleTimer', mode: 'map' });
    expect(asked.mock.calls.filter(([name]) => name === 'invoiceGraceDays')).toHaveLength(1);
    asked.mockClear();
    await call('codegraph_explore', { query: Array.from({ length: 300 }, (_, i) => `unknownName${i}`).join(' '), mode: 'map' });
    expect(asked.mock.calls.length).toBeLessThanOrEqual(16);
    asked.mockRestore();
  });

  it('is given in every object that has it, past those in tests', async () => {
    const text = await call('codegraph_node', { symbol: 'sharedKey' });
    expect(text).toContain('25 definitions');
    expect(await call('codegraph_node', { symbol: 'sharedKey', file: 'many.ts', line: 25 })).toContain('many.ts:25');
  });

  it('stands beside a documented member of its name, not beside a function of its name', async () => {
    expect(await call('codegraph_node', { symbol: 'mixedKey' })).toContain('3 definitions');
    const map = await call('codegraph_explore', { query: 'mixedKey', mode: 'map' });
    for (const line of [3, 4, 5]) expect(map).toContain(`- \`mixedKey\` (field) :${line}`);
    expect(await call('codegraph_node', { symbol: 'takenName' })).toContain('**takenName** (function)');
    expect(await call('codegraph_explore', { query: 'takenName', mode: 'map' })).not.toContain('(field)');
    // With its owner, the member is meant.
    const owned = await call('codegraph_explore', { query: 'X5.takenName', mode: 'map' });
    expect(owned).toContain('- `takenName` (field) :5');
    expect(owned).not.toContain('(function)');
    expect(await call('codegraph_node', { symbol: 'X5.takenName' })).toContain('mixed.ts:5');
  });

  it('is codegraph_node\'s answer, by its name or with its owner', async () => {
    for (const symbol of ['invoiceGraceDays', 'SETTINGS.billing.invoiceGraceDays']) {
      const text = await call('codegraph_node', { symbol, includeCode: true });
      expect(text, symbol).toContain('settings.ts:2004');
      expect(text, symbol).toContain('invoiceGraceDays: 14,');
    }
    expect(await call('codegraph_node', { symbol: 'Other.invoiceGraceDays' })).toContain('not found');
  });
});
