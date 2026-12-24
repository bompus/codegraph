/**
 * `codegraph status` on an out-of-date index says why, and in a terminal asks
 * whether to rebuild it. A run nobody can answer prints the hints and exits.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { canAskInTerminal, offerReindex } from '../src/bin/reindex-offer';

const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');

const REASONS = [{ warning: 'old engine', hint: 'run index' }, { warning: 'frameworks changed', hint: 'run index for them' }];

describe('the offer', () => {
  async function offer(reasons: typeof REASONS, answer: boolean | null) {
    const said: string[] = [];
    const wanted = await offerReindex(reasons, 1234, { warn: (l) => said.push(`! ${l}`), info: (l) => said.push(`i ${l}`), gap: () => said.push('') },
      answer === null ? null : async (question) => { said.push(`? ${question}`); return answer; });
    return { said, wanted };
  }

  it('asks once for every reason, and prints the hints on a no', async () => {
    const question = '? Rebuild the index now? Re-reads all 1,234 files. No answer in 30 seconds means no.';
    expect(await offer(REASONS, true)).toEqual({ said: ['! old engine', '! frameworks changed', question], wanted: true });
    expect(await offer(REASONS, false)).toEqual({ said: ['! old engine', '! frameworks changed', question, 'i run index', 'i run index for them', ''], wanted: false });
  });

  it('prints each reason with its hint when nobody can answer, and nothing for a current index', async () => {
    expect(await offer(REASONS, null)).toEqual({ said: ['! old engine', 'i run index', '', '! frameworks changed', 'i run index for them', ''], wanted: false });
    expect(await offer([], true)).toEqual({ said: [], wanted: false });
  });

  it('asks only with a terminal at both ends, never for --json or --strict', () => {
    const terminal = { stdin: true, stdout: true };
    expect(canAskInTerminal({}, terminal, { TERM: 'xterm' })).toBe(true);
    for (const [options, io] of [[{ json: true }, terminal], [{ strict: true }, terminal], [{}, { stdin: true }], [{}, { stdout: true }]] as const) {
      expect(canAskInTerminal(options, io, {})).toBe(false);
    }
    for (const env of [{ CI: '1' }, { CI: 'true' }, { TERM: 'dumb' }]) expect(canAskInTerminal({}, terminal, env)).toBe(false);
  });

  it('takes no answer within the limit as a no, and closes the question', async () => {
    for (const late of [false, true]) {
      const said: string[] = [];
      let closed = false;
      const wanted = await offerReindex(REASONS.slice(0, 1), 1, { warn: (l) => said.push(`! ${l}`), info: (l) => said.push(`i ${l}`), gap: () => said.push('') },
        // Never answers, or says yes only once its time is up.
        (_, signal) => new Promise((resolve) => signal.addEventListener('abort', () => { closed = true; if (late) resolve(true); })), 20);
      expect({ wanted, closed, said }).toEqual({ wanted: false, closed: true, said: ['! old engine', 'i run index', ''] });
    }
  });
});

describe('codegraph status through a pipe', () => {
  let dir: string;
  const cli = (...args: string[]) => {
    const run = spawnSync(process.execPath, [path.resolve(__dirname, '../dist/bin/codegraph.js'), ...args], {
      encoding: 'utf8', timeout: 60_000, env: { ...process.env, CODEGRAPH_TELEMETRY: '0', CODEGRAPH_NO_UPDATE_CHECK: '1', NO_COLOR: '1' },
    });
    return { status: run.status, output: run.stdout + run.stderr };
  };
  const builtBy = () => {
    const db = new DatabaseSync(path.join(dir, '.codegraph', 'codegraph.db'));
    try {
      return db.prepare("SELECT value FROM project_metadata WHERE key = 'indexed_with_extraction_version'").get() as { value: string };
    } finally {
      db.close();
    }
  };

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-status-offer-'));
    fs.writeFileSync(path.join(dir, 'a.ts'), 'export const a = 1;\n');
    expect(cli('init', '-y', dir).status).toBe(0);
  }, 60_000);
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('warns about an index from an older engine, does not call it up to date, and rebuilds nothing', () => {
    expect(cli('status', dir).output).toContain('Index is up to date');
    const db = new DatabaseSync(path.join(dir, '.codegraph', 'codegraph.db'));
    db.exec("UPDATE project_metadata SET value = '1' WHERE key = 'indexed_with_extraction_version'");
    db.close();
    const { status, output } = cli('status', dir);
    expect(status).toBe(0);
    expect(output).toContain('No files changed since the last sync');
    expect(output).not.toContain('Index is up to date');
    expect(output).toMatch(/Index was built by .*\n.*Run "codegraph index" for a full rebuild/);
    expect(output).not.toContain('Rebuild the index now?');
    expect(builtBy().value).toBe('1');
  }, 60_000);
});
