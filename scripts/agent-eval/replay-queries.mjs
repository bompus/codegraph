#!/usr/bin/env node
// Replay saved agent queries against two builds and diff the answers.
//
//   node scripts/agent-eval/replay-queries.mjs <repo> --tasks <corpus.json> --base <build> --cand <build> --out <dir> [--ids globs] [--mode source|map]
//
// <repo> is an indexed checkout at the corpus's pinned commit (the corpus file
// names it). Each build answers every query through probe-explore.mjs in its
// own process. A query regresses when the candidate's answer loses its Source
// Code section, drops a source file the base rendered (worst when the query
// names that file), misses a mustMatch pattern the base found, or no longer
// places a definition the query names (named-definitions.mjs). With --mode map,
// what an agent gets by default, only a file the query names counts as lost: a
// shorter map may leave others out. Prints a Markdown table of changed queries,
// total characters and named definitions, and a summary line; exits 1 on any
// regression, 0 otherwise. Answers are saved
// under <out>/base and <out>/cand for reading the diff; keep <out> off /tmp.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { namedDefinitions, namesFile, shownDefinitions } from './named-definitions.mjs';

/** How one query's answer moved from base to candidate. `lostNames` are named definitions only the base placed. */
export function compareRow(base, cand, prompt = '', sameText = base.chars === cand.chars, lostNames = []) {
  // (A map cut before its file list does not say it is one.)
  const map = base.compact || cand.compact;
  const files = (row) => (map ? row.mapFiles ?? [] : row.files);
  const lostFiles = files(base).filter((f) => !files(cand).includes(f));
  const lostNamed = lostFiles.filter((f) => namesFile(prompt, f));
  const gainedFiles = files(cand).filter((f) => !files(base).includes(f));
  const lostSource = base.sourceAt >= 0 && cand.sourceAt < 0;
  const lostMatch = base.mustMatchAt.filter((at, i) => at >= 0 && (cand.mustMatchAt[i] ?? -1) < 0).length;
  const regressed = lostSource || (map ? lostNamed : lostFiles).length > 0 || lostMatch > 0 || lostNames.length > 0;
  const changed = regressed || gainedFiles.length > 0 || !sameText;
  return { id: base.id, regressed, changed, lostSource, lostFiles, lostNamed, lostNames, gainedFiles, lostMatch, baseChars: base.chars, candChars: cand.chars };
}

function probe(build, repo, tasks, ids, out, mode) {
  const script = fileURLToPath(new URL('./probe-explore.mjs', import.meta.url));
  const args = [script, repo, '--tasks', tasks, '--build', build, '--out', out, '--mode', mode];
  if (ids) args.push('--ids', ids);
  const res = spawnSync(process.execPath, args, { encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'inherit'] });
  if (res.status !== 0) throw new Error(`probe-explore with ${build} exited ${res.status}`);
  const rows = new Map();
  for (const line of res.stdout.split('\n')) {
    if (!line.startsWith('{')) continue;
    const row = JSON.parse(line);
    if (row.id !== 'memory') rows.set(row.id, row);
  }
  return rows;
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { tasks: { type: 'string' }, base: { type: 'string' }, cand: { type: 'string' }, out: { type: 'string' }, ids: { type: 'string' }, mode: { type: 'string', default: 'source' } },
  });
  const [repoArg] = positionals;
  if (!repoArg || !values.tasks || !values.base || !values.cand || !values.out) {
    console.error('usage: replay-queries.mjs <repo> --tasks <corpus.json> --base <build> --cand <build> --out <dir> [--ids globs] [--mode source|map]');
    return 2;
  }
  const repo = resolve(repoArg);
  const out = resolve(values.out);
  const corpus = JSON.parse(readFileSync(values.tasks, 'utf8'));
  if (corpus.commit) {
    const head = spawnSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
    if (!head.startsWith(corpus.commit)) {
      console.error(`${repo} is at ${head.slice(0, 12)}, the corpus is pinned to ${corpus.commit}; answers would not be comparable`);
      return 2;
    }
  }
  // Where the index is, as the build itself resolves it (CODEGRAPH_DIR, a Windows drive under WSL).
  const directory = await import(pathToFileURL(join(resolve(values.base), 'dist', 'directory.js')).href);
  const dbPath = join((directory.default ?? directory).getCodeGraphDir(repo), 'codegraph.db');
  const definitions = namedDefinitions(dbPath, corpus.tasks.map((t) => t.prompt));
  const named = new Map(corpus.tasks.map((t, i) => [t.id, definitions[i]]));
  const base = probe(resolve(values.base), repo, values.tasks, values.ids, join(out, 'base'), values.mode);
  const cand = probe(resolve(values.cand), repo, values.tasks, values.ids, join(out, 'cand'), values.mode);
  if (base.size === 0) {
    console.error('no queries selected; check --ids and the corpus');
    return 2;
  }
  const prompts = new Map(corpus.tasks.map((t) => [t.id, t.prompt]));
  const answer = (side, id) => readFileSync(join(out, side, `${id}.md`), 'utf8');
  const rows = [...base.values()].map((b) => {
    const c = cand.get(b.id);
    if (!c) throw new Error(`candidate has no answer for ${b.id}`);
    const [before, after] = ['base', 'cand'].map((side) => answer(side, b.id));
    const [baseShown, candShown] = [before, after].map((text) => shownDefinitions(text, named.get(b.id)));
    const lostNames = baseShown.filter((d) => !candShown.includes(d)).map((d) => `${d.name} ${d.file}:${d.line}`);
    return { ...compareRow(b, c, prompts.get(b.id), before === after, lostNames), named: named.get(b.id).length, baseShown: baseShown.length, candShown: candShown.length };
  });
  const changed = rows.filter((r) => r.changed);
  const regressed = rows.filter((r) => r.regressed);
  if (changed.length) {
    console.log('| Query | Result | Chars (base → cand) | Named definitions (base → cand) | Files lost | Files gained |');
    console.log('|---|---|---:|---:|---|---|');
    for (const r of changed) {
      const result = !r.regressed ? 'changed'
        : r.lostSource ? 'REGRESSED: no source'
        : r.lostNames.length ? `REGRESSED: ${r.lostNames.join(', ')} lost`
        : r.lostNamed.length ? 'REGRESSED: named file lost'
        : r.lostMatch ? 'REGRESSED: pattern missing'
        : 'REGRESSED: file lost';
      console.log(`| ${r.id} | ${result} | ${r.baseChars} → ${r.candChars} | ${r.baseShown} → ${r.candShown} of ${r.named} | ${r.lostFiles.join(', ') || '-'} | ${r.gainedFiles.join(', ') || '-'} |`);
    }
    console.log('');
  }
  const total = (key) => rows.reduce((sum, r) => sum + r[key], 0);
  console.log(`${values.mode} mode: ${total('baseChars')} → ${total('candChars')} characters; ${total('baseShown')} → ${total('candShown')} of ${total('named')} named definitions placed.`);
  console.log(`${rows.length} queries: ${rows.length - changed.length} identical, ${changed.length - regressed.length} changed without loss, ${regressed.length} regressed. Answers: ${out}`);
  return regressed.length ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exit(await main());
  } catch (error) {
    console.error(`[replay-queries] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
