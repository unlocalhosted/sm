// @ts-check
// `sm fault run|replay` (spec 23): runs a page in Chromium with every request answered here, breaks requests one way
// at a time, and reports what the page does then that it does not do on a normal run. No backend, no database, no login.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { UsageError } from '../config.mjs';
import { KINDS, loadPlaywright, readPlan, runPlan } from './driver.mjs';
import { findingsOf } from './report.mjs';

export const PLAN = '.state/fault/plan.json';

/**
 * @param {string[]} args @param {Record<string, string | boolean>} flags @param {string} cwd
 * @returns {Promise<{ code: number, answer: Record<string, any> }>}
 */
export async function fault(args, flags, cwd) {
  const [sub, target] = args;
  if (sub !== 'run' && sub !== 'replay') throw new UsageError('unknown-command', 'Unknown fault command. Commands: fault run [--plan <file>], fault replay <finding.replay.json>.');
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
  return {
    code: errors ? 1 : 0,
    answer: { command: `fault ${sub}`, findings, flakySuppressed: result.flakySuppressed, ms: result.ms, probes: result.probes, unmatched: result.unmatched, schema: 1 },
  };
}
