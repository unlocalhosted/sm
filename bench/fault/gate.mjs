// The exit gate of `sm fault` phase 1 (docs/lld/fault-injection.md 14): for each mined fix, the component as it was
// before the fix and after it is built with no backend and `sm fault` runs on each three times.
//   node bench/fault/gate.mjs [fix…]      SM_REPOS: where the repos' commits are fetched (default ~/projects/sm-fault/repos)
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repos = process.env.SM_REPOS ?? join(homedir(), 'projects', 'sm-fault', 'repos');
const BIN = join(here, '..', '..', 'src', 'bin.mjs');
const fixes = process.argv.slice(2).length ? process.argv.slice(2) : readdirSync(join(here, 'fixes')).sort();
const results = [];

for (const fix of fixes) {
  const spec = JSON.parse(readFileSync(join(here, 'fixes', fix, 'fix.json'), 'utf8'));
  const git = (/** @type {string[]} */ ...args) => execFileSync('git', ['-C', join(repos, spec.repo), ...args], { encoding: 'utf8', maxBuffer: 1 << 26 });
  const row = { fix, repo: spec.repo, sha: spec.sha, file: spec.target, before: /** @type {any[]} */ ([]), after: /** @type {any[]} */ ([]), mount: /** @type {Record<string, string>} */ ({}) };
  for (const side of /** @type {const} */ (['before', 'after'])) {
    const rev = side === 'before' ? `${spec.sha}^` : spec.sha;
    const src = join(here, 'work', fix, side, 'src');
    rmSync(join(here, 'work', fix, side), { recursive: true, force: true });
    for (const entry of spec.files) {
      const list = entry.endsWith('/') ? git('ls-tree', '-r', '--name-only', rev, entry).trim().split('\n') : [entry];
      for (const file of list) {
        mkdirSync(dirname(join(src, file)), { recursive: true });
        writeFileSync(join(src, file), git('show', `${rev}:${file}`));
      }
    }
    const build = spawnSync('npx', ['vite', 'build', '--config', join(here, 'vite.config.mjs')], { cwd: here, encoding: 'utf8', env: { ...process.env, SM_FIX: fix, SM_SIDE: side } });
    if (build.status !== 0) { row.mount[side] = `build failed: ${(build.stderr || build.stdout).trim().split('\n').slice(0, 6).join(' | ')}`; continue; }
    row.mount[side] = 'built';
    for (let i = 0; i < 3; i++) {
      const t = Date.now();
      const r = spawnSync(process.execPath, [BIN, 'fault', 'run', '--plan', join('fixes', fix, 'plan.json'), '--dir', join('work', fix, side, 'dist'), '--out', join('work', fix, side, `run-${i + 1}`)], { cwd: here, encoding: 'utf8' });
      let answer;
      try { answer = JSON.parse(r.stdout); } catch { answer = { error: (r.stdout + r.stderr).slice(0, 400) }; }
      row[side].push({ exit: r.status, wallMs: Date.now() - t, ms: answer.ms, findings: (answer.findings ?? []).map((/** @type {any} */ f) => ({ rule: f.rule, level: f.level, message: f.message })),
        probes: answer.probes, unmatched: answer.unmatched, flakySuppressed: answer.flakySuppressed, error: answer.error });
    }
  }
  const n = (/** @type {any[]} */ runs) => runs.filter(r => r.findings.some((/** @type {any} */ f) => f.level === 'error')).length;
  row.verdict = row.mount.before !== 'built' || row.mount.after !== 'built' ? 'unmountable' : n(row.before) === 3 && n(row.after) === 0 ? 'reproduced' : n(row.after) > 0 ? 'still-flagged' : n(row.before) === 0 ? 'missed' : 'flaky';
  console.log(`${fix}: ${row.verdict}  before ${n(row.before)}/3  after ${n(row.after)}/3  (${row.before.map(r => r.wallMs).join(', ')} ms)`);
  for (const f of row.before[0]?.findings ?? []) console.log(`  before: ${f.rule} [${f.level}] ${f.message}`);
  for (const f of row.after[0]?.findings ?? []) console.log(`  after:  ${f.rule} [${f.level}] ${f.message}`);
  for (const side of ['before', 'after']) if (row.mount[side] !== 'built') console.log(`  ${side}: ${row.mount[side]}`);
  for (const p of [...(row.before[0]?.probes ?? []), ...(row.after[0]?.probes ?? [])]) if (p.note) console.log(`  note: ${p.note}`);
  if (row.before[0]?.unmatched?.length) console.log(`  unmatched: ${row.before[0].unmatched.join(', ')}`);
  if (row.before[0]?.error) console.log(`  error: ${JSON.stringify(row.before[0].error)}`);
  results.push(row);
}
writeFileSync(join(here, 'results.json'), JSON.stringify(results, null, 2) + '\n');
