#!/usr/bin/env node
// Are the speed figures in README.md still about today's code? Compares the
// two commits they were measured at with the fork's and upstream's newest, and
// lists what came since that can move them: the fork's `perf` commits, and any
// upstream commit that touches the engine. Exits 1 when there is one, 2 when it
// cannot tell. Fetch both remotes first.
//
// usage: node scripts/check-benchmarks.mjs [--fork <ref>] [--upstream <ref>]
//          (default: origin/fork/consolidated and upstream/main)
//
// Not part of `npm test`: figures can only be measured after a change is in.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const flag = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i < 0 ? fallback : process.argv[i + 1];
};
const stop = (why) => {
  console.error(why);
  process.exit(2);
};
const git = (...args) => {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch (err) {
    return stop(`git ${args.join(' ')} failed: ${String(err.stderr || err.message).trim()}`);
  }
};

const measured = readFileSync(new URL('../README.md', import.meta.url), 'utf8')
  .match(/Current upstream `main` \(`([0-9a-f]+)`\) against the current fork \(`([0-9a-f]+)`\).*?measured (\d{4}-\d{2}-\d{2})/);
if (!measured) stop('README.md: the sentence "Current upstream `main` (`…`) against the current fork (`…`), … measured <date>" is gone.');
const [, upstream, fork, date] = measured;

const ENGINE = ['src', ':!src/installer', ':!src/upgrade', 'codegraph-kernel/src', 'codegraph-kernel/Cargo.toml'];
const since = (from, to, ...more) => git('log', '--no-merges', '--format=%h %s', `${from}..${to}`, ...more).split('\n').filter(Boolean);
const forkCommits = since(fork, flag('--fork', 'origin/fork/consolidated'), '--', ...ENGINE).filter((l) => /^\S+ perf\b/.test(l));
const upstreamCommits = since(upstream, flag('--upstream', 'upstream/main'), '--', ...ENGINE);

const list = (what, commits) => {
  if (commits.length === 0) return;
  console.log(`\n${commits.length} ${what}:`);
  for (const line of commits.slice(0, 15)) console.log(`  ${line}`);
  if (commits.length > 15) console.log(`  and ${commits.length - 15} more`);
};
console.log(`README speed figures: fork ${fork} against upstream ${upstream}, measured ${date}.`);
list('speed changes in the fork since', forkCommits);
list('upstream changes to the engine since', upstreamCommits);
if (forkCommits.length + upstreamCommits.length > 0) {
  console.log('\nOut of date: measure again (scripts/benchmarks/runtime/README.md), then update the README, its chart and docs/benchmarks together.');
  process.exit(1);
}
console.log('Up to date.');
