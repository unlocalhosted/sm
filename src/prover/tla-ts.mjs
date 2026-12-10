// @ts-check
// tla-ts (npm `tla`, by Aiden Bai): a TLA+ model checker written in TypeScript, run in sm's own process. Optional: sm
// loads it only for `sm prove --prover tla-ts`, from sm's dependencies or the project's. It checks the same module and
// configuration everystate does; on React Plumber's 61 checks both give the same verdict and the same number of states.
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { UsageError } from '../config.mjs';
import { record } from './index.mjs';

/** @param {string} root @returns {Promise<import('./index.mjs').Prover>} */
export async function tlaTs(root) {
  for (const from of [import.meta.url, pathToFileURL(join(root, 'package.json')).href]) {
    let path;
    try { path = createRequire(from).resolve('tla'); } catch { continue; }
    const tla = await import(pathToFileURL(path).href);
    if (typeof tla.check !== 'function' || typeof tla.parseConfig !== 'function' || typeof tla.formatValue !== 'function')
      throw new UsageError('bad-tla-ts', 'the installed `tla` package does not have check, parseConfig and formatValue: install tla-ts 0.0.20 or later (npm i -D tla).');
    let version = '?';
    for (let d = dirname(path); d !== dirname(d); d = dirname(d)) {
      const pj = join(d, 'package.json');
      if (existsSync(pj)) { try { const j = JSON.parse(readFileSync(pj, 'utf8')); if (j.name === 'tla') { version = j.version; break; } } catch { /* keep looking */ } }
    }
    return { name: 'tla-ts', version, ext: '.tla', run: (dir, mod, cfg) => runTlaTs(tla, dir, mod, cfg) };
  }
  throw new UsageError('no-tla-ts', '`--prover tla-ts` needs tla-ts, which is not installed. Add it: npm i -D tla');
}

/** @param {any} tla @param {string} dir @param {string} mod @param {string} cfg */
async function runTlaTs(tla, dir, mod, cfg) {
  // modules the model extends (a promise's own module extends the machine's) come from the same folder; the standard
  // ones (Naturals, FiniteSets, …) are tla-ts's own
  const loadModule = (/** @type {string} */ name) => { const p = join(dir, `${name}.tla`); return existsSync(p) ? readFileSync(p, 'utf8') : undefined; };
  let r;
  try {
    r = await tla.check({ source: readFileSync(join(dir, `${mod}.tla`), 'utf8'), config: tla.parseConfig(readFileSync(join(dir, cfg), 'utf8')), loadModule, workers: 1 });
  } catch (e) {
    return { status: /** @type {const} */ ('error'), message: String(/** @type {any} */ (e)?.message ?? e).replace(/\s+/g, ' ').trim() };
  }
  const status = r.status === 'success' ? 'ok' : r.status === 'invariant-violation' ? 'invariant' : r.status === 'liveness-violation' ? 'liveness' : 'error';
  const trace = r.violation?.trace?.map((/** @type {any} */ s) => ({ st: record(tla.formatValue(s.state.st)), last: record(tla.formatValue(s.state.last)) }));
  return { status: /** @type {any} */ (status), distinct: r.distinctStates ?? null, ...(trace ? { trace } : {}),
    ...(status === 'error' ? { message: `tla-ts: ${r.status}${r.failure?.message ? `: ${r.failure.message}` : ''}` } : {}) };
}
