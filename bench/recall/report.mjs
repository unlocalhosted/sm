// node bench/recall/report.mjs [dir]: the tables of README.md from every <repo>.fixes.json and <repo>.results.json in
// the folder (default: this one). Recall per rule and sample, state-bug classes and where the state lived (by-words
// sample only: the by-shape sample finds what sm is shaped for), and fixes per repository.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = process.argv[2] ?? dirname(fileURLToPath(import.meta.url));
import { RULES, ruleOf } from './rules.mjs';
const VERSION = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
const repos = readdirSync(dir).filter(f => f.endsWith('.fixes.json')).map(f => f.replace('.fixes.json', '')).sort();
const labels = repos.flatMap(r => JSON.parse(readFileSync(join(dir, `${r}.fixes.json`), 'utf8')).map(l => ({ ...l, repo: r })));
const results = repos.flatMap(r => existsSync(join(dir, `${r}.results.json`)) ? JSON.parse(readFileSync(join(dir, `${r}.results.json`), 'utf8')).results.map(x => ({ ...x, repo: r })) : []);
const pct = (a, b) => (b >= 10 ? `${Math.round((100 * a) / b)}%` : 'n < 10');

console.log(`## Recall per rule (file alone, sm ${VERSION})\n`);
console.log('A bug class is scored by the rule named after it, except missing-reset (`sm/copied-once`) and order-race (`sm/not-ready`).\n');
console.log('| Rule | Sample | Fixes | Checked | Flagged before | Recall | Clean after | Still flagged after | Another rule fired |');
console.log('| --- | --- | --- | --- | --- | --- | --- | --- | --- |');
for (const rule of RULES) for (const sample of ['shape', 'words']) {
  const list = results.filter(r => ruleOf(r.class) === rule && r.sample === sample);
  if (!list.length) { console.log(`| \`sm/${rule}\` | ${sample} | 0 | | | | | | |`); continue; }
  const ok = list.filter(r => r.checked), hit = ok.filter(r => r.flaggedBefore);
  console.log(`| \`sm/${rule}\` | ${sample} | ${list.length} | ${ok.length} | ${hit.length} | ${pct(hit.length, ok.length)} | ${hit.filter(r => !r.flaggedAfter).length} | ${hit.filter(r => r.flaggedAfter).length} | ${ok.filter(r => !r.flaggedBefore && r.otherBefore?.length).length} |`);
}

for (const sample of ['words', 'shape']) {
  const all = labels.filter(l => l.sample === sample);
  const bugs = all.filter(l => l.is === 'state-bug');
  console.log(`\n## State bugs by class, ${sample} sample (${bugs.length} state bugs of ${all.length} commits labelled)\n`);
  console.log('| Class | sm has a rule | Fixes | Share of state bugs |');
  console.log('| --- | --- | --- | --- |');
  const byClass = Map.groupBy(bugs, l => l.class);
  for (const [cls, list] of [...byClass].sort((a, b) => b[1].length - a[1].length)) console.log(`| ${cls} | ${ruleOf(cls) ? 'yes' : 'no'} | ${list.length} | ${pct(list.length, bugs.length)} |`);
  console.log(`\n## Where the state lived, ${sample} sample\n`);
  console.log('| Where | Fixes | Share | Classes |');
  console.log('| --- | --- | --- | --- |');
  const byWhere = Map.groupBy(bugs, l => l.where);
  for (const [w, list] of [...byWhere].sort((a, b) => b[1].length - a[1].length)) {
    const cls = [...Map.groupBy(list, l => l.class)].sort((a, b) => b[1].length - a[1].length).map(([c, l]) => `${c} ${l.length}`).join(', ');
    console.log(`| ${w} | ${list.length} | ${pct(list.length, bugs.length)} | ${cls} |`);
  }
}

console.log('\n## Repositories\n');
console.log('| Repository | Words: labelled / state bugs | Shape: labelled / state bugs |');
console.log('| --- | --- | --- |');
for (const r of repos) {
  const l = labels.filter(x => x.repo === r);
  const n = s => `${l.filter(x => x.sample === s).length} / ${l.filter(x => x.sample === s && x.is === 'state-bug').length}`;
  console.log(`| ${r} | ${n('words')} | ${n('shape')} |`);
}
