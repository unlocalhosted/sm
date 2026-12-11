// @ts-check
import { createHash } from 'node:crypto';
// `sm fault run|replay` (spec 23): runs a page in Chromium with every request answered here, breaks requests one way
// at a time, and reports what the page does then that it does not do on a normal run. No backend, no database, no login.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { UsageError } from '../config.mjs';
import { KINDS, loadPlaywright, readPlan, runPlan } from './driver.mjs';
import { findingsOf } from './report.mjs';
import { leaksIn, receiptText, scrubPlan } from './scrub.mjs';

export const PLAN = '.state/fault/plan.json';

/**
 * @param {string[]} args @param {Record<string, string | boolean>} flags @param {string} cwd
 * @returns {Promise<{ code: number, answer: Record<string, any> }>}
 */
export async function fault(args, flags, cwd) {
  const [sub, target] = args;
  if (sub === 'scrub') return scrub(target, flags, cwd);
  if (sub !== 'run' && sub !== 'replay') throw new UsageError('unknown-command', 'Unknown fault command. Commands: fault run [--plan <file>], fault replay <finding.replay.json>, fault scrub [<plan>] [--check].');
  const planPath = resolve(cwd, sub === 'replay' ? target ?? '' : typeof flags.plan === 'string' ? flags.plan : PLAN);
  if (sub === 'replay' && !target) throw new UsageError('bad-args', '`fault replay` needs the replay file a finding names: sm fault replay <finding.replay.json>.');
  if (!existsSync(planPath)) throw new UsageError('no-plan', `No fault plan at ${relative(cwd, planPath) || planPath}. A plan lists the routes to answer and the probes to run (spec 23.1).`);
  let raw;
  try { raw = JSON.parse(readFileSync(planPath, 'utf8')); } catch (error) { throw new UsageError('bad-plan', `${relative(cwd, planPath)} is not valid JSON: ${/** @type {Error} */ (error).message}`); }
  if (typeof flags.dir === 'string') raw.dir = flags.dir;
  if (typeof flags.url === 'string') raw.url = flags.url;
  const plan = readPlan(raw, cwd);
  const only = typeof flags.only === 'string' ? flags.only.split(',') : null;
  for (const k of only ?? []) if (!KINDS.includes(k)) throw new UsageError('bad-flag', `--only takes ${KINDS.join(', ')}, not \`${k}\`.`);

  const out = resolve(cwd, typeof flags.out === 'string' ? flags.out : join('.state', 'fault', 'runs', new Date().toISOString().replace(/[:.]/g, '-')));
  await loadPlaywright(cwd);   // before anything is written: with no Playwright this is a usage error and leaves no folder
  const wantTrace = sub === 'run' || !!flags.trace;
  if (wantTrace) mkdirSync(out, { recursive: true });
  const result = await runPlan(plan, { cwd, only, headed: !!flags.headed, traceDir: wantTrace ? out : null });
  const rel = (/** @type {string} */ p) => relative(cwd, p).split('\\').join('/');
  const findings = findingsOf(result.confirmed, plan, i => ({ replay: sub === 'replay' ? rel(planPath) : rel(join(out, `finding-${i + 1}.replay.json`)), trace: result.confirmed[i].trace ? rel(/** @type {string} */ (result.confirmed[i].trace)) : null }));
  if (sub === 'run') {
    // One replay file per finding: the plan cut down to the probe that showed it, with `dir` as it was written.
    result.confirmed.forEach(({ probe }, i) => writeFileSync(join(out, `finding-${i + 1}.replay.json`), JSON.stringify({ ...raw, dir: plan.dir, probes: [probe] }, null, 2) + '\n'));
    if (!result.confirmed.length) rmSync(out, { recursive: true, force: true });
  }
  const errors = findings.filter(f => f.level === 'error').length;
  // A probe that did not run was not checked. That is exit 2, whatever the others found: a run with one is not a pass.
  const notRun = result.probes.filter(p => p.status === 'not-run').length;
  // what the last run of the default plan came to, for \`sm onboard\` (this machine's, ignored by git)
  if (sub === 'run' && resolve(planPath) === resolve(cwd, PLAN)) try {
    writeFileSync(resolve(cwd, '.state/fault/last.json'), JSON.stringify({ at: new Date().toISOString(), plan: planId(readFileSync(planPath, 'utf8')), probes: result.probes.length, notRun, findings: findings.map(f => f.key) }, null, 2) + '\n');
  } catch { /* the folder is the plan's, so it is there */ }
  return {
    code: notRun ? 2 : errors ? 1 : 0,
    answer: { command: `fault ${sub}`, findings, flakySuppressed: result.flakySuppressed, ms: result.ms, notRun, probes: result.probes, unmatched: result.unmatched, schema: 1 },
  };
}

/**
 * `sm fault scrub [<plan>] [--check]` (spec 23.8): takes what a recording must not keep out of a plan, in place. With
 * `--check` nothing is written, and the exit is 1 when the plan still holds something secret-like.
 * @param {string | undefined} target @param {Record<string, string | boolean>} flags @param {string} cwd
 * @returns {{ code: number, answer: Record<string, any> }}
 */
/**
 * Which plan a run was of: its content once scrubbed, so scrubbing it (or reformatting it) is the same plan.
 * @param {string} text
 */
export function planId(text) {
  return createHash('sha256').update(JSON.stringify(scrubPlan(JSON.parse(text)).plan)).digest('hex').slice(0, 16);
}

export function scrub(target, flags, cwd) {
  const planPath = resolve(cwd, target ?? PLAN);
  if (!existsSync(planPath)) throw new UsageError('no-plan', `No fault plan at ${relative(cwd, planPath) || planPath}.`);
  let raw;
  try { raw = JSON.parse(readFileSync(planPath, 'utf8')); } catch (error) { throw new UsageError('bad-plan', `${relative(cwd, planPath)} is not valid JSON: ${/** @type {Error} */ (error).message}`); }
  const before = leaksIn(raw);
  const { plan, receipt } = scrubPlan(raw);
  const leaks = flags.check ? before : leaksIn(plan);
  // what the scrub takes out or replaces: 0 on a plan that was scrubbed before, so a second pass and `--check` agree it is safe
  const changes = receipt.headersDropped + receipt.fieldsRedacted + receipt.queryDropped + Object.values(receipt.valuesRedacted).reduce((a, b) => a + b, 0);
  if (!flags.check) writeFileSync(planPath, JSON.stringify(plan, null, 2) + '\n');
  return { code: leaks.length || (flags.check && changes) ? 1 : 0, answer: { command: 'fault scrub', changes, findings: [], leaks, plan: relative(cwd, planPath).split('\\').join('/'), receipt, said: receiptText(receipt), written: !flags.check, schema: 1 } };
}
