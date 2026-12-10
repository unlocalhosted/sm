// @ts-check
// everystate, sm's own dependency and the default checker: a TLA+ model checker in JavaScript, run as a child process
// per check so a slow or stuck model never holds sm's own process.
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { record } from './index.mjs';

const require = createRequire(import.meta.url);
/** The launcher in sm's own dependencies. */
const launcher = () => join(dirname(require.resolve('everystate')), '..', 'bin', 'everystate.mjs');

/** @returns {import('./index.mjs').Prover} */
export function everystate() {
  let version = '?';
  try { version = JSON.parse(readFileSync(join(dirname(require.resolve('everystate')), '..', 'package.json'), 'utf8')).version; } catch { /* unknown */ }
  return { name: 'everystate', version, ext: '.tla', run: async (dir, mod, cfg) => runEverystate(dir, mod, cfg) };
}

/** One model and one configuration; the JSON answer, its trace read into steps. @param {string} dir @param {string} mod @param {string} [cfg] */
export function runEverystate(dir, mod, cfg) {
  const r = spawnSync(process.execPath, [launcher(), '-json', ...(cfg ? ['-config', cfg] : []), `${mod}.tla`], { cwd: dir, encoding: 'utf8' });
  const line = (r.stdout ?? '').trim().split('\n').filter(l => l.startsWith('{')).pop();
  if (!line) return { status: 'error', message: (r.stderr || r.stdout || '').trim().split('\n').slice(-3).join(' ') };
  const out = JSON.parse(line);
  const status = out.status === 'ok' || out.status === 'invariant' || out.status === 'liveness' ? out.status : 'error';
  return { status, distinct: out.distinct ?? null, ...(out.trace ? { trace: out.trace.map((/** @type {any} */ s) => ({ st: record(s.state?.st), last: record(s.state?.last) })) } : {}),
    ...(status === 'error' ? { message: String(out.message ?? out.status ?? 'no result') } : {}) };
}
