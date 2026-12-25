/**
 * An object literal's members are listed by name on the declaration that holds
 * it, and a search reads the list (upstream #3408): a node for each would grow
 * the index of a project of settings many times over.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodeGraph } from '../src';
import { DatabaseConnection } from '../src/db';
import { getCurrentVersion, CURRENT_SCHEMA_VERSION } from '../src/db/migrations';
import { ToolHandler } from '../src/mcp/tools';
import { findListedMembers, memberNameWords } from '../src/search/object-member-names';
import { toSchema26 } from './helpers/schema-26';

describe('a list of member names', () => {
  const names = 'apiBaseUrl retries db { host pool { max min } } #flags { beta } max_idle HTTPProxyURL';
  const lines = '2 1 1+9 1 1+3 1 1 7+2 1 2 1';
  const find = (term: string, limit = 10) => findListedMembers(names, lines, memberNameWords(term), limit)
    .map((m) => `${[...m.path, m.name].join('.')}:${m.startLine}${m.endLine > m.startLine ? `-${m.endLine}` : ''}/${m.match}${m.hasNode ? '#' : ''}`);

  it('finds a member by its whole name in any spelling, by its first words and by words inside it', () => {
    for (const term of ['apiBaseUrl', 'api_base_url', 'api base url']) expect(find(term), term).toEqual(['apiBaseUrl:2/3']);
    expect(find('max')).toEqual(['db.pool.max:7/3', 'max_idle:18/2']);
    expect([...find('pool'), ...find('flags')]).toEqual(['db.pool:6-9/3', 'flags:15-17/3#']);
    expect(find('HTTPProxyURL')).toEqual(['HTTPProxyURL:19/3']);
    expect(find('baseU')).toEqual(['apiBaseUrl:2/1']);
    expect(find('url', 1)).toEqual(['apiBaseUrl:2/1']);
  });

  it('finds none by a part that begins no word, or words not in a row', () => {
    for (const term of ['ase', 'apiUrl', 'urlBase', 'poolMax', 'apBase', '深', '']) expect(find(term), term).toEqual([]);
  });

  it('gives nothing from two strings that disagree', () => {
    expect(findListedMembers('a b c', '1', ['c'], 5)).toEqual([]);
  });
});

describe('a search for a member with no comment', () => {
  let dir = '';
  let cg: CodeGraph | undefined;
  afterEach(() => { cg?.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const SETTINGS = `export const SETTINGS = {
${Array.from({ length: 30 }, (_, i) => `  padding${i}: ${i},`).join('\n')}
  billing: {
    invoiceGraceDays: 14,
  },
  /** documented */
  retryLimit: 3,
};
export const SHORT = { shortOne: 1 };
export function graceful() { return SETTINGS; }
`;
  const index = async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-member-names-'));
    fs.writeFileSync(path.join(dir, 'settings.ts'), SETTINGS);
    fs.writeFileSync(path.join(dir, 'common.ts'), Array.from({ length: 9 }, (_, i) => `export function timeout${i}() {}\nexport const C${i} = { timeout: 1, text: '${'x'.repeat(100)}' };\n`).join(''));
    const script = `const INNER = { text: '${'x'.repeat(100)}',\n  inComponent: 1 };\n`;
    for (const file of ['a.vue', 'b.svelte']) fs.writeFileSync(path.join(dir, file), `<!-- one -->\n<p>two</p>\n<script>\n${script}</script>\n`);
    fs.writeFileSync(path.join(dir, 'c.astro'), `---\n// two\n// three\n${script}---\n<p>x</p>\n`);
    fs.writeFileSync(path.join(dir, 'z.tsx'), `export const Z = { timeout: '${'😀'.repeat(45)}', afterPairs: 1 };\n`);
    return cg = await CodeGraph.init(dir, { index: true });
  };
  const search = (g: CodeGraph, query: string, options = {}) => g.searchNodes(query, { listedMembers: true, ...options }).map((r) => `${r.node.kind} ${r.node.qualifiedName}:${r.node.startLine}-${r.node.endLine}`);

  it('answers with the field, its path and its lines, and only when asked for', async () => {
    const g = await index();
    expect(search(g, 'invoiceGraceDays')).toEqual(['field SETTINGS::billing::invoiceGraceDays:33-33']);
    expect(search(g, 'billing')).toEqual(['field SETTINGS::billing:32-34']);
    expect(search(g, 'invoice days')).toEqual([]);
    expect(search(g, 'invoiceGraceDays', { listedMembers: false })).toEqual([]);
    expect(search(g, 'invoiceGraceDays', { kinds: ['function'] })).toEqual([]);
    for (const filter of ['path:other', 'lang:javascript']) expect(search(g, `invoiceGraceDays ${filter}`)).toEqual([]);
    // A filter comes before the cut, and the signature's length is counted as it is cut.
    expect(search(g, 'timeout lang:tsx', { limit: 4 })).toEqual(['constant Z:1-1', 'field Z::timeout:1-1']);
    expect(search(g, 'afterPairs')).toEqual(['field Z::afterPairs:1-1']);
    expect(search(g, 'padding name:29', { limit: 4 }).filter((n) => n.startsWith('field'))).toEqual(['field SETTINGS::padding29:31-31']);
    // A component's lines are the file's, not its script's.
    for (const file of ['a.vue', 'b.svelte', 'c.astro']) expect(search(g, `inComponent path:${file}`), file).toEqual(['field INNER::inComponent:5-5']);
    expect(search(g, 'retryLimit')).toEqual(['field SETTINGS::retryLimit:36-36']);
    // Fields of a common name leave the nodes three quarters of the room.
    const common = search(g, 'timeout', { limit: 8 }).map((n) => n.split(' ')[0]);
    expect([common.filter((kind) => kind === 'function').length, common.filter((kind) => kind === 'field').length]).toEqual([6, 2]);
    // Beside a match, only a member the query names whole; what the signature shows is not listed.
    for (const query of ['grace', 'shortOne']) expect(search(g, query).filter((n) => n.startsWith('field')), query).toEqual([]);
    const text = (await new ToolHandler(g).execute('codegraph_search', { query: 'invoiceGraceDays' })).content[0]!.text;
    expect(text).toContain('settings.ts:33');
  });

  it('is found wherever an object of settings is written', async () => {
    const g = await index();
    const files: Record<string, string> = {
      'en.ts': 'export default {\n  cartEmpty: \'x\',\n  /** doc */\n  cartFull: \'y\',\n} satisfies object;\n',
      'vite.config.ts': 'export default defineConfig({\n  server: { strictPort: true },\n});\n',
      'old.js': 'module.exports = {\n  oldSetting: 1,\n};\nwindow.App = { other: 1 };\n',
      'both.js': 'exports.late = 1;\nmodule.exports = { lateSetting: 1 };\nApp.config = {\n  pathSetting: 1 };\n',
      'cart.ts': `class Cart { static defaults = { classSetting: 1 }; }\nexport const useCart = defineStore('cart', {\n  storeSetting: '${'x'.repeat(100)}',\n});\n`,
      'api.js': `const api = { load() {},\n  apiSetting: '${'x'.repeat(100)}' };\nexport default { run() {},\n  runSetting: '${'x'.repeat(100)}' };\n`,
      'wrapped.ts': `class S { static config = new Store({ wrappedNew: 1 }) as const; }\nexport const c = (make({\n  wrappedCall: '${'x'.repeat(100)}' })) as const;\nexport default defineConfig({\n  wrappedDefault: 1 }) satisfies T;\n`,
      'View.vue': '<script>\nexport default { componentSetting: 1 };\n</script>\n',
      'local.ts': `export function f() { return { localSetting: '${'x'.repeat(100)}' }; }\n`,
    };
    for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), text);
    await g.sync();
    const places = Object.fromEntries(['cartEmpty', 'cartFull', 'strictPort', 'oldSetting', 'lateSetting', 'pathSetting', 'classSetting', 'storeSetting', 'apiSetting', 'runSetting', 'wrappedNew', 'wrappedCall', 'wrappedDefault', 'componentSetting', 'localSetting']
      .map((name) => [name, g.searchNodes(name, { listedMembers: true }).filter((r) => r.node.kind === 'field').map((r) => `${r.node.filePath}:${r.node.startLine}`).join()]));
    expect(places).toEqual({
      cartEmpty: 'en.ts:2', cartFull: 'en.ts:4', strictPort: 'vite.config.ts:2', oldSetting: 'old.js:2', lateSetting: 'both.js:2', pathSetting: 'both.js:4',
      classSetting: 'cart.ts:1', storeSetting: 'cart.ts:3', apiSetting: 'api.js:2', runSetting: 'api.js:4', wrappedNew: 'wrapped.ts:1', wrappedCall: 'wrapped.ts:3', wrappedDefault: 'wrapped.ts:5', componentSetting: '', localSetting: '',
    });
  });

  it('follows an edit, and an index made before the lists gets them file by file', async () => {
    (await index()).close();
    const file = path.join(dir, '.codegraph', 'codegraph.db');
    const db = DatabaseConnection.open(file);
    toSchema26(db.getDb());
    db.getDb().exec(`DROP TABLE object_members; DELETE FROM schema_versions WHERE version >= 25; INSERT OR IGNORE INTO schema_versions(version, applied_at, description) VALUES (24, 0, 'older');`);
    db.close();
    cg = await CodeGraph.open(dir);
    expect(search(cg, 'invoiceGraceDays')).toEqual([]);
    fs.writeFileSync(path.join(dir, 'settings.ts'), `\n${SETTINGS.replace('invoiceGraceDays', 'invoiceLateDays')}`);
    await cg.sync();
    expect(search(cg, 'invoiceLateDays')).toEqual(['field SETTINGS::billing::invoiceLateDays:34-34']);
    expect(search(cg, 'invoiceGraceDays')).toEqual([]);
    cg.close();
    const after = DatabaseConnection.open(file);
    expect(getCurrentVersion(after.getDb())).toBe(CURRENT_SCHEMA_VERSION);
    after.close();
    cg = undefined;
  });
});
