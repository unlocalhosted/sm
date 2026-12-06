// node bench/recall/score.mjs <repo> <fixes.json> [--out results.json]
// Recall of sm's bug rules on labelled fix commits (LLD 5, docs/lld/next-five.md 6.2). For each label marked
// `state-bug`, the labelled file is written out alone at `sha^` (before the fix) and at `sha` (after) into a scratch
// folder with a minimal `.state/config.json`, and `sm check <file>` runs on each. A fix counts as found when sm reports
// the label's rule in the labelled function before the fix, and as clean when it no longer does after it.
// File alone: imports are not there, so anything sm learns from other files is missing (see README).
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** A bug class whose rule has another name. */
export const RULE_OF = { 'missing-reset': 'copied-once', 'order-race': 'not-ready', 'optimistic-no-rollback': 'no-rollback' };
export const RULES = ['stuck-wait', 'effect-race', 'double-submit', 'late-answer', 'stale-answer', 'timer-overlap', 'stale-read', 'stale-closure', 'copied-once', 'not-ready', 'timer-leak', 'no-rollback', 'no-failure-action', 'not-observed'];
const BIN = fileURLToPath(new URL('../../src/bin.mjs', import.meta.url));
const CONFIG = { schema: 1, mode: 'both', include: ['**/*.ts', '**/*.tsx', '**/*.js', '**/*.jsx', '**/*.mjs'], exclude: ['**/*.d.ts'] };

const args = process.argv.slice(2);
const repo = resolve(args[0]);
const labels = JSON.parse(readFileSync(args[1], 'utf8'));
const outFile = args.includes('--out') ? args[args.indexOf('--out') + 1] : null;

const show = (rev, file) => {
  try { return execFileSync('git', ['-C', repo, 'show', `${rev}:${file}`], { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] }); }
  catch { return null; }
};

/** The function part of a finding key: `sm/stuck-wait|file|Save.onSave|saving|1` → `Save.onSave`. */
const keyFn = key => key.split('|')[2] ?? '';

/** The label's function and the finding's are the same place: equal, one inside the other, or the same last name. */
export function sameFn(found, label) {
  if (!label) return true;
  if (found === label) return true;
  if (found.startsWith(label + '.') || label.startsWith(found + '.')) return true;
  const last = s => s.split('.').pop();
  return last(found) === last(label);
}

/** The bug findings sm reports on one file version, or null when it could not read it. */
function check(file, text) {
  const root = mkdtempSync(join(tmpdir(), 'sm-recall-'));
  try {
    mkdirSync(join(root, '.state'));
    writeFileSync(join(root, '.state', 'config.json'), JSON.stringify(CONFIG));
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
    const r = spawnSync(process.execPath, [BIN, 'check', file, '--no-baseline', '--no-log', '--no-cache'], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28, timeout: 120_000 });
    let json;
    try { json = JSON.parse(r.stdout); } catch { return null; }
    if (!json.findings) return null;
    if (json.findings.some(f => f.rule === 'sm/parse')) return null;
    return json.findings.filter(f => RULES.includes(f.rule.replace(/^sm\//, '')));
  } finally { rmSync(root, { recursive: true, force: true }); }
}

const results = [];
for (const label of labels) {
  if (label.is !== 'state-bug') continue;
  const base = { sha: label.sha, file: label.file, fn: label.fn, class: label.class, where: label.where, sample: label.sample };
  if (!label.file) { results.push({ ...base, checked: false, why: 'not pinned to a file' }); continue; }
  const beforeText = show(`${label.sha}^`, label.file), afterText = show(label.sha, label.file);
  if (beforeText == null || afterText == null) { results.push({ ...base, checked: false, why: 'file missing at sha^ or sha' }); continue; }
  const before = check(label.file, beforeText), after = check(label.file, afterText);
  if (!before || !after) { results.push({ ...base, checked: false, why: 'sm could not read the file' }); continue; }
  const inFn = list => list.filter(f => sameFn(keyFn(f.key), label.fn));
  const rule = `sm/${RULE_OF[label.class] ?? label.class}`;
  const ruleBefore = inFn(before).filter(f => f.rule === rule), ruleAfter = inFn(after).filter(f => f.rule === rule);
  results.push({
    ...base, checked: true,
    flaggedBefore: ruleBefore.length > 0,
    flaggedAfter: ruleAfter.length > 0,
    // a finding of some other bug rule in the same function: sm saw something there, under another name
    otherBefore: inFn(before).filter(f => f.rule !== rule).map(f => f.rule),
    keysBefore: ruleBefore.map(f => f.key),
  });
}

/** Rows per sample and class: fixes, checked, flagged before, share, clean after, still flagged after. */
export function table(rows) {
  const out = [];
  for (const sample of ['shape', 'words']) {
    const mine = rows.filter(r => r.sample === sample);
    for (const cls of [...new Set(mine.map(r => r.class))].sort()) {
      const list = mine.filter(r => r.class === cls);
      const ok = list.filter(r => r.checked);
      const found = ok.filter(r => r.flaggedBefore);
      out.push({
        sample, class: cls, rule: RULES.includes(RULE_OF[cls] ?? cls), fixes: list.length, checked: ok.length,
        flaggedBefore: found.length, share: RULES.includes(RULE_OF[cls] ?? cls) && ok.length >= 10 ? +(found.length / ok.length).toFixed(2) : null,
        cleanAfter: found.filter(r => !r.flaggedAfter).length, stillAfter: found.filter(r => r.flaggedAfter).length,
        otherRuleBefore: ok.filter(r => !r.flaggedBefore && r.otherBefore.length).length,
      });
    }
  }
  return out;
}

const rows = table(results);
if (outFile) writeFileSync(outFile, JSON.stringify({ repo: args[0], labels: args[1], results, table: rows }, null, 1) + '\n');
console.log('sample  class                    fixes checked flagged share clean-after still-after other-rule');
for (const r of rows) {
  console.log(`${r.sample.padEnd(7)} ${r.class.padEnd(24)} ${String(r.fixes).padStart(5)} ${String(r.checked).padStart(7)} ${String(r.flaggedBefore).padStart(7)} ${(r.share == null ? '-' : r.share.toFixed(2)).padStart(5)} ${String(r.cleanAfter).padStart(11)} ${String(r.stillAfter).padStart(11)} ${String(r.otherRuleBefore).padStart(10)}`);
}
