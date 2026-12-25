/**
 * The program `scripts/build-aot.mjs` compiles, run as a deployment runs it:
 * the refresh launcher starts it, it starts its own daemon and watchdog, and it
 * indexes and answers like the JavaScript build. Needs Bun 1.5 on PATH and a
 * built `dist/`; skipped without that Bun.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import { rmTempDir } from './rm-temp';
import { cliArguments } from '../src/compiled';

const ROOT = path.resolve(__dirname, '..');
const REVISION = 'c'.repeat(40);

const bunVersion = spawnSync('bun', ['--version'], { encoding: 'utf8' }).stdout?.trim() ?? '';
const [major = 0, minor = 0] = bunVersion.split('.').map(Number);
const hasAot = major > 1 || (major === 1 && minor >= 5);

const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};
async function until<T>(read: () => T | undefined | false, what: string, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = read();
    if (value !== undefined && value !== false) return value;
    await new Promise((done) => setTimeout(done, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
}

it('starts the CLI again without its script or runtime flags only when compiled', () => {
  expect(cliArguments('/x/codegraph.js', true)).toEqual([]);
  expect(cliArguments('/x/codegraph.js', false)).toEqual([...process.execArgv, '/x/codegraph.js']);
});

describe.runIf(hasAot)('compiled program', () => {
  let deployment: string;
  let project: string;
  let program: string;
  const env = { ...process.env, CODEGRAPH_TELEMETRY: '0', CODEGRAPH_NO_UPDATE_CHECK: '1', CODEGRAPH_KERNEL_PATH: '', CI: '1' };
  const run = (command: string, args: string[]) => spawnSync(command, args, { cwd: project, encoding: 'utf8', env });

  beforeAll(() => {
    deployment = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-compiled-')));
    fs.cpSync(path.join(ROOT, 'dist'), path.join(deployment, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(deployment, 'dist', 'build-revision.json'), JSON.stringify({ revision: REVISION }));
    fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(deployment, 'package.json'));
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(deployment, 'node_modules'), 'junction');
    fs.mkdirSync(path.join(deployment, 'kernel'));
    fs.copyFileSync(
      path.join(ROOT, 'codegraph-kernel', 'prebuilds', `${process.platform}-${process.arch}`, 'codegraph-kernel.node'),
      path.join(deployment, 'kernel', 'codegraph-kernel.node'),
    );
    fs.mkdirSync(path.join(deployment, 'scripts'));
    fs.copyFileSync(path.join(ROOT, 'scripts', 'build-aot.mjs'), path.join(deployment, 'scripts', 'build-aot.mjs'));
    const built = spawnSync('bun', [path.join(deployment, 'scripts', 'build-aot.mjs')], { encoding: 'utf8' });
    expect(built.stderr).toBe('');
    expect(built.status).toBe(0);
    program = path.join(deployment, 'dist', 'compiled', process.platform === 'win32' ? 'codegraph.exe' : 'codegraph');

    project = path.join(deployment, 'project');
    fs.mkdirSync(project);
    fs.writeFileSync(path.join(project, 'proof.ts'), 'export function compiledProof() { return helper(); }\nfunction helper() { return 42; }\n');
  }, 120_000);

  afterAll(async () => { await rmTempDir(deployment); });

  it('leaves no build folder behind and reports the deployment revision', () => {
    expect(fs.readdirSync(deployment).filter((name) => name.startsWith('.aot-build-'))).toEqual([]);
    expect(run(program, ['--version']).stdout.trim()).toMatch(new RegExp(`\\+${REVISION}$`));
  });

  it('finds its install when started through a link', () => {
    const link = path.join(deployment, 'linked-codegraph');
    try {
      fs.symlinkSync(program, link);
    } catch {
      return; // Windows without the right to make links
    }
    expect(run(link, ['callers', 'nothing']).stderr).not.toContain('native engine');
  });

  it('removes a program that does not start', () => {
    const broken = path.join(deployment, 'broken');
    fs.mkdirSync(path.join(broken, 'scripts'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'scripts', 'build-aot.mjs'), path.join(broken, 'scripts', 'build-aot.mjs'));
    fs.mkdirSync(path.join(broken, 'dist', 'bin'), { recursive: true });
    fs.mkdirSync(path.join(broken, 'dist', 'db'));
    fs.mkdirSync(path.join(broken, 'node_modules'));
    fs.writeFileSync(path.join(broken, 'package.json'), '{}');
    fs.writeFileSync(path.join(broken, 'dist', 'db', 'schema.sql'), '');
    fs.writeFileSync(path.join(broken, 'dist', 'build-revision.json'), JSON.stringify({ revision: REVISION }));
    fs.writeFileSync(path.join(broken, 'dist', 'bin', 'compiled.js'), 'process.exit(3);');
    const built = spawnSync('bun', [path.join(broken, 'scripts', 'build-aot.mjs')], { encoding: 'utf8' });
    expect(built.status).not.toBe(0);
    expect(built.stderr).toContain('the program does not start');
    expect(fs.existsSync(path.join(broken, 'dist', 'compiled'))).toBe(false);
  }, 60_000);

  it('indexes and answers like the JavaScript build', () => {
    const init = run(program, ['init', '--yes', '--verbose', project]);
    expect(init.status, init.stderr).toBe(0);
    // Without its worker files the program would index on one thread, with the same answers.
    expect(init.stdout + init.stderr).toMatch(/Parse worker pool: up to/);
    expect(init.stdout + init.stderr).toContain('Store writer thread active');
    const script = path.join(deployment, 'dist', 'bin', 'codegraph.js');
    const answer = run(program, ['callers', 'helper']);
    expect(answer.stdout).toContain('compiledProof');
    expect(answer.stdout).toBe(run('bun', [script, 'callers', 'helper']).stdout);
  }, 60_000);

  // Stopping a process, as the wedge below does, needs POSIX signals.
  it.runIf(process.platform !== 'win32')('serves through the launcher from its own daemon, which its watchdog kills when it hangs', async () => {
    const launcher = spawn('bun', [path.join(deployment, 'dist', 'mcp', 'refresh-launcher.js'), deployment], {
      cwd: project,
      env: { ...env, CODEGRAPH_WATCHDOG_TIMEOUT_MS: '1000', CODEGRAPH_NO_DAEMON: '', CODEGRAPH_NO_WATCHDOG: '' },
    });
    const pidFile = path.join(project, '.codegraph', 'daemon.pid');
    const daemonPid = (): number | undefined => {
      try { return Number(/"pid"\s*:\s*(\d+)/.exec(fs.readFileSync(pidFile, 'utf8'))?.[1]) || undefined; } catch { return undefined; }
    };
    let pid: number | undefined;
    try {
      const replies: Array<{ id?: number; result?: { serverInfo?: { version: string }; content?: Array<{ text: string }> } }> = [];
      createInterface({ input: launcher.stdout }).on('line', (line) => replies.push(JSON.parse(line)));
      const send = (message: object) => launcher.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
      const reply = (id: number) => until(() => replies.find((message) => message.id === id), `reply ${id}`);
      send({ id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
      expect((await reply(1)).result?.serverInfo?.version).toContain(REVISION);
      send({ method: 'notifications/initialized' });
      send({ id: 2, method: 'tools/call', params: { name: 'codegraph_explore', arguments: { query: 'compiledProof helper' } } });
      expect((await reply(2)).result?.content?.[0]?.text).toContain('compiledProof');

      pid = await until(daemonPid, 'the daemon');
      const daemon = pid;
      const command = spawnSync('ps', ['-ww', '-o', 'args=', '-p', String(daemon)], { encoding: 'utf8' }).stdout;
      expect(command).toContain(program);
      await until(() => spawnSync('ps', ['-ww', '-A', '-o', 'args='], { encoding: 'utf8' }).stdout.includes(`liveness-watchdog-child ${daemon} `), 'the watchdog');
      process.kill(daemon, 'SIGSTOP');
      await until(() => !alive(daemon), 'the watchdog to kill the daemon');
    } finally {
      launcher.stdin.end();
      if (pid !== undefined && alive(pid)) process.kill(pid, 'SIGKILL');
      await until(() => launcher.exitCode !== null || launcher.signalCode !== null, 'the launcher to exit').catch(() => launcher.kill('SIGKILL'));
    }
  }, 60_000);
});
