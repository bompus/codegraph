#!/usr/bin/env node
// Render the README chart and a Markdown summary from a Hyperfine campaign
// directory produced by hyperfine-index-sync.sh. The chart is written twice:
// for GitHub's dark theme at --svg, and for the light theme beside it as
// <name>-light.svg.
//
// usage: node hyperfine-chart.mjs <results-dir> --node <version> [--svg <path>] [--date YYYY-MM-DD]
//          [--upstream <sha>] [--fork <sha>] [--arms <base>,<candidate>]
//          [--base-label <label>] [--cand-label <label>]
//          [--corpora <csv>] [--allow-missing]
//          [--expect-index <n>] [--expect-sync <n>]
//
// Files are named <corpus>-<arm>-<ns>-<index|sync>.json by the runner; arm
// names default to upstream,fork and follow --arms. Corpus names are matched
// case-insensitively. Peak RSS is Hyperfine's memory_peak_resident. A
// comparison counts as a change only when the fork/base elapsed-time gap
// exceeds the larger arm's (max-min)/median spread, matching the benchmark
// record's rule. A directory must hold one campaign: the default sample counts
// are 2 index and 4 sync measurements per arm, and a mismatch is rejected.

import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const args = process.argv.slice(2);
const dir = args.shift();
if (!dir || dir.startsWith('--')) {
  console.error('usage: hyperfine-chart.mjs <results-dir> --node <version> [--svg <path>] [--date YYYY-MM-DD] [--upstream <sha>] [--fork <sha>]');
  process.exit(2);
}
const flag = (name) => {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const value = args[i + 1];
  if (value === undefined || value.startsWith('--')) {
    console.error(`${name} needs a value${value ? `, got the option ${value}` : ''}`);
    process.exit(2);
  }
  return value;
};
const has = (name) => args.includes(name);
const date = flag('--date') ?? new Date().toISOString().slice(0, 10);
const upstream = flag('--upstream') ?? 'upstream';
const fork = flag('--fork') ?? 'fork';
const baseLabel = flag('--base-label') ?? 'Upstream';
const candLabel = flag('--cand-label') ?? 'Fork';
const nodeVersion = flag('--node');
if (!nodeVersion) {
  console.error('--node <version> is required: the Node version both arms ran on');
  process.exit(2);
}
const svgPath = flag('--svg') ?? 'assets/fork-vs-upstream-performance.svg';
const arms = (flag('--arms') ?? 'upstream,fork').split(',').map((a) => a.trim()).filter(Boolean);
if (arms.length !== 2) {
  console.error('--arms needs exactly two names: <base>,<candidate>');
  process.exit(2);
}
const [baseArm, candArm] = arms;
const expectedIndex = Number(flag('--expect-index') ?? 2);
const expectedSync = Number(flag('--expect-sync') ?? 4);

const LABELS = {
  gin: 'gin (Go)',
  alamofire: 'Alamofire (Swift)',
  pretix: 'pretix (Python)',
  cpython: 'CPython (C/Py)',
  discourse: 'discourse (Ruby)',
  supabase: 'supabase (TS)',
  n8n: 'n8n (Vue/TS)',
};
const ORDER = ['gin', 'alamofire', 'pretix', 'cpython', 'discourse', 'supabase', 'n8n'];
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const FILE = new RegExp(`^(.*)-(${arms.map(escapeRe).join('|')})-\\d+-(index|sync)\\.json$`);

const samples = new Map(); // corpus -> arm -> kind -> { times, rss }
for (const file of readdirSync(dir)) {
  const m = FILE.exec(file);
  if (!m) continue;
  const corpus = m[1].toLowerCase();
  const arm = m[2];
  const kind = m[3];
  const data = JSON.parse(readFileSync(join(dir, file), 'utf8'));
  for (const result of data.results ?? []) {
    for (const run of result.measurements ?? []) {
      const key = `${corpus}\0${arm}\0${kind}`;
      const slot = samples.get(key) ?? { times: [], rss: [] };
      slot.times.push(run.time_wall_clock.value);
      slot.rss.push(run.memory_peak_resident.value / 2 ** 20);
      samples.set(key, slot);
    }
  }
}

function stats(corpus, arm, kind) {
  const s = samples.get(`${corpus}\0${arm}\0${kind}`);
  if (!s || s.times.length === 0) return null;
  const sorted = [...s.times].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const median = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return {
    median,
    min: sorted[0],
    max: sorted[sorted.length - 1],
    spread: sorted[sorted.length - 1] > 0 ? (sorted[sorted.length - 1] - sorted[0]) / median : 0,
    rss: Math.max(...s.rss),
    n: sorted.length,
  };
}

const expectedCorpora = (flag('--corpora') ?? ORDER.join(',')).split(',').map((c) => c.trim().toLowerCase()).filter(Boolean);
const present = ORDER.filter((c) => stats(c, baseArm, 'index') && stats(c, candArm, 'index'));
const missing = expectedCorpora.filter((c) => !present.includes(c));
if (missing.length > 0 && !has('--allow-missing')) {
  console.error(`missing results for: ${missing.join(', ')} (use --allow-missing for a partial corpus set)`);
  process.exit(1);
}
const corpora = expectedCorpora.filter((c) => present.includes(c));
if (corpora.length === 0) {
  console.error(`no ${basename(dir)} Hyperfine results found for arms ${baseArm},${candArm}`);
  process.exit(1);
}

for (const corpus of corpora) {
  for (const arm of [baseArm, candArm]) {
    for (const kind of ['index', 'sync']) {
      const expected = kind === 'index' ? expectedIndex : expectedSync;
      const s = stats(corpus, arm, kind);
      if (!s) {
        console.error(`missing ${kind} results for ${corpus}/${arm}`);
        process.exit(1);
      }
      if (s.n !== expected) {
        console.error(
          `expected ${expected} ${kind} measurements for ${corpus}/${arm}, found ${s.n}; ` +
            'use a fresh BENCH_OUT (or pass --expect-index/--expect-sync for a different protocol)',
        );
        process.exit(1);
      }
    }
  }
}

const fmt = (n, digits = 2) => n.toFixed(digits);
const pct = (n) => `${(Math.abs(n) * 100).toFixed(0)}%`;
// One rule for the table and the chart: the elapsed-time gap, candidate against base.
function verdict(a, b) {
  const elapsedRatio = b.median / a.median;
  const spread = Math.max(a.spread, b.spread);
  const gap = Math.abs(elapsedRatio - 1);
  if (gap <= spread) return 'no clear change';
  const faster = elapsedRatio < 1;
  return `${pct(gap)} ${faster ? 'faster' : 'slower'}`;
}

console.log('| Corpus | Index base | Index candidate | Candidate / base | Verdict | Sync base | Sync candidate | Base / candidate | Verdict |');
console.log('|---|---:|---:|---:|---|---:|---:|---:|---|');
for (const corpus of corpora) {
  const bi = stats(corpus, baseArm, 'index');
  const ci = stats(corpus, candArm, 'index');
  const bs = stats(corpus, baseArm, 'sync');
  const cs = stats(corpus, candArm, 'sync');
  const ir = ci.median / bi.median;
  const sr = bs.median / cs.median;
  console.log(
    `| ${corpus} | ${fmt(bi.median, 3)} s | ${fmt(ci.median, 3)} s | ${fmt(ir, 3)} | ${verdict(bi, ci)} | ` +
      `${fmt(bs.median, 3)} s | ${fmt(cs.median, 3)} s | ${fmt(sr, 3)} | ${verdict(bs, cs)} |`,
  );
}

// Both panels plot base time / candidate time on one axis, so right of 1x is
// always faster. A ratio off the axis would be drawn outside its panel, so it
// is refused.
const axis = { low: 0.5, high: 4, scale: 79 };
const PANELS = [
  { kind: 'index', name: 'Full index', x: 196 },
  { kind: 'sync', name: 'One-file sync', x: 594 },
];
const top = 196;
const rowHeight = 46;
const rowsEnd = top + corpora.length * rowHeight;
const height = rowsEnd + 98;
const at = (panel, ratio) => panel.x + (ratio - axis.low) * axis.scale;

const cells = PANELS.map(({ kind }) => corpora.map((corpus) => {
  const base = stats(corpus, baseArm, kind);
  const cand = stats(corpus, candArm, kind);
  const speed = base.median / cand.median;
  if (speed < axis.low || speed > axis.high) {
    console.error(`${corpus} ${kind} is ${fmt(speed)}x, outside the chart's ${axis.low}x-${axis.high}x axis; widen it`);
    process.exit(1);
  }
  const text = verdict(base, cand);
  if (text.endsWith('faster')) return { speed, cls: 'good', label: `${fmt(speed)}×` };
  if (text.endsWith('slower')) return { speed, cls: 'bad', label: text };
  return { speed, cls: 'tie', label: 'no clear change' };
}));
const headline = cells.map((row, i) => {
  const count = (cls) => row.filter((c) => c.cls === cls).length;
  const parts = [[count('good'), 'faster'], [count('bad'), 'slower'], [count('tie'), 'level']].filter(([n]) => n > 0);
  const kind = i === 0 ? 'Full index' : 'One-file sync';
  return `${kind}: ${parts.map(([n, word]) => `${word} on ${n === row.length ? `all ${n}` : n}`).join(', ')}.`;
}).reverse().join(' ');

const THEMES = [
  { path: svgPath, background: '#0d1117', text: '#e6edf3', secondary: '#9198a1', grid: '#30363d', good: '#3fb950', bad: '#f85149' },
  { path: svgPath.replace(/(\.svg)?$/, '-light.svg'), background: '#ffffff', text: '#1f2328', secondary: '#59636e', grid: '#d1d9e0', good: '#116329', bad: '#a40e26' },
];
for (const theme of THEMES) {
  const lines = [];
  lines.push(`<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="${height}" viewBox="0 0 1000 ${height}" role="img" aria-label="${candLabel} speed against ${baseLabel} on Node, ${date}. ${headline}">`);
  lines.push(`<title>${candLabel} speed against ${baseLabel} on Node, ${date}</title>`);
  lines.push(`<desc>${headline} Two bar panels show ${baseLabel} time divided by ${candLabel} time, so more than 1 is faster.</desc>`);
  lines.push(`<rect width="1000" height="${height}" fill="${theme.background}"/>`);
  lines.push(`<style>text{font-family:Inter,Segoe UI,system-ui,sans-serif;fill:${theme.text}}.title{font-size:27px;font-weight:700}.head{font-size:18px;font-weight:600}.sub{font-size:15px;fill:${theme.secondary}}.panel{font-size:18px;font-weight:700}.corpus{font-size:16px;font-weight:600}.val{font-size:16px;font-weight:700;stroke:${theme.background};stroke-width:5px;paint-order:stroke}.axis{font-size:13px;fill:${theme.secondary}}.good{fill:${theme.good}}.bad{fill:${theme.bad}}.tie{fill:${theme.secondary}}</style>`);
  lines.push(`<text x="30" y="48" class="title">${candLabel} speed against ${baseLabel} on Node, ${date}</text>`);
  lines.push(`<text x="30" y="78" class="head">${headline}</text>`);
  lines.push(`<text x="30" y="104" class="sub">Bars show ${baseLabel} time ÷ ${candLabel} time: right of 1× is faster.</text>`);
  PANELS.forEach((panel, i) => {
    lines.push(`<text x="${panel.x}" y="148" class="panel">${panel.name}</text>`);
    for (const v of [0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4]) {
      const x = at(panel, v).toFixed(1);
      lines.push(`<line x1="${x}" y1="${top - 14}" x2="${x}" y2="${rowsEnd - 8}" stroke="${v === 1 ? theme.secondary : theme.grid}" stroke-width="1"/>`);
      lines.push(`<text x="${x}" y="${top - 21}" class="axis" text-anchor="middle">${v}×</text>`);
    }
    cells[i].forEach(({ speed, cls, label }, row) => {
      const y = top + row * rowHeight;
      const [from, to] = [at(panel, Math.min(speed, 1)), at(panel, Math.max(speed, 1))];
      lines.push(`<rect x="${from.toFixed(1)}" y="${y}" width="${Math.max(to - from, 1).toFixed(1)}" height="20" class="${cls}"/>`);
      lines.push(`<text x="${(to + 8).toFixed(1)}" y="${y + 16}" class="val ${cls}">${label}</text>`);
    });
  });
  corpora.forEach((corpus, row) => lines.push(`<text x="30" y="${top + row * rowHeight + 16}" class="corpus">${LABELS[corpus] ?? corpus}</text>`));
  lines.push(`<text x="30" y="${rowsEnd + 24}" class="axis">No clear change: the gap is inside the larger run-to-run spread of the two builds.</text>`);
  lines.push(`<text x="30" y="${rowsEnd + 46}" class="axis">Medians of ${expectedIndex} index and ${expectedSync} sync runs per build · ${baseLabel} ${upstream} · ${candLabel} ${fork} · Node ${nodeVersion} · Hyperfine 2.0.0</text>`);
  lines.push(`<text x="30" y="${rowsEnd + 68}" class="axis">Method, spreads and graph sizes: docs/benchmarks/fork-vs-upstream-${date}.md</text>`);
  lines.push('</svg>');
  writeFileSync(theme.path, lines.join('\n') + '\n');
  console.log(`wrote ${theme.path}`);
}
