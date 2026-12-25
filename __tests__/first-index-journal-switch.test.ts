/**
 * The first index of a project leaves WAL for an in-memory journal, for speed.
 * SQLite refuses that, without the busy wait, while another connection has the
 * file open, and `codegraph status` or a server looking at the project is one.
 * The build must then run in WAL, its store worker included.
 *
 * Runs the compiled engine in a child process: only that has the store worker.
 */
import { afterEach, beforeEach, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// Vite can't resolve node:sqlite as an import.
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');

const DIST = path.resolve(__dirname, '../dist');
const FILES = 12;

/** `argv`: dist, project, and what another connection does as the build leaves WAL. */
const script = `
const { DatabaseSync } = require('node:sqlite');
const [dist, dir, other] = process.argv.slice(-3);
const { default: CodeGraph } = require(require('path').join(dist, 'index.js'));
const cg = CodeGraph.initSync(dir);
const db = cg.db.getDb();
const report = { failed: null, modes: [] };
const pragma = db.pragma.bind(db);
let look = null;
db.pragma = (text, options) => {
  if (text !== 'journal_mode = MEMORY') return pragma(text, options);
  if (other.endsWith('looks')) {
    look = new DatabaseSync(cg.db.getPath(), { readOnly: true });
    look.prepare('SELECT count(*) FROM sqlite_master').get();
  }
  try {
    return pragma(text, options);
  } finally {
    if (other === 'looks') { look.close(); look = null; }
    if (other === 'returns it to WAL') {
      const writer = new DatabaseSync(cg.db.getPath());
      writer.exec('PRAGMA journal_mode = WAL');
      writer.close();
    }
  }
};
cg.indexAll({ onProgress: () => { report.modes.push(cg.db.getJournalMode()); } }).then(
  (result) => { report.success = result.success; },
  (err) => { report.failed = err.message; },
).finally(() => {
  report.synchronous = pragma('synchronous', { simple: true });
  look?.close();
  cg.close();
  process.stdout.write(JSON.stringify(report));
});
`;

let root: string;
beforeEach(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-first-index-'))); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });

it.each([
  ['nothing', 'memory'],
  ['looks', 'wal'],
  ['still looks', 'wal'],
  ['returns it to WAL', null],
])('builds the whole first index when another connection does this as it starts: %s', (other, mode) => {
  for (let i = 0; i < FILES; i++) {
    const next = (i + 1) % FILES;
    fs.writeFileSync(path.join(root, `f${i}.ts`),
      `import { g${next} } from './f${next}';\nexport function f${i}() { return g${next}(); }\nexport function g${i}() { return ${i}; }\n`);
  }
  const child = spawnSync(process.execPath, ['-e', script, DIST, root, other], {
    encoding: 'utf8', timeout: 60_000, env: { ...process.env, CODEGRAPH_TELEMETRY: '0' },
  });
  expect(child.stdout, child.stderr).toMatch(/^\{/);
  const report = JSON.parse(child.stdout);
  // Soft: a build that fails is one fault, the graph it leaves another.
  expect.soft(report).toMatchObject({ failed: null, success: true, synchronous: 1 });
  if (mode) expect.soft([...new Set(report.modes)]).toEqual([mode]);

  const db = new DatabaseSync(path.join(root, '.codegraph', 'codegraph.db'), { readOnly: true });
  try {
    const one = (sql: string) => Object.values(db.prepare(sql).get() ?? {})[0];
    expect.soft(one("SELECT count(*) FROM edges WHERE kind = 'calls'")).toBe(FILES);
    expect.soft(one("SELECT value FROM project_metadata WHERE key = 'index_state'")).toBe('complete');
    expect.soft(one('PRAGMA journal_mode')).toBe('wal');
    expect.soft(one('PRAGMA integrity_check')).toBe('ok');
  } finally {
    db.close();
  }
}, 90_000);
