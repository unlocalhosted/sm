// @ts-check
// The model checkers `sm prove` can run (docs/lld/provers-and-schemas.md). Every one takes the same model sm writes
// from the tables in .state/ and answers in one shape, so the verdicts, stories and reproductions do not depend on which
// ran. everystate is sm's own dependency and the default; the others are optional and only loaded when asked for. A
// checker that was asked for and is not installed is an error, never a quiet fallback to another one.
import { UsageError, PROVER_NAMES } from '../config.mjs';

/**
 * One step of a broken run, read the same way from every checker: each machine's state, and the step just taken.
 * @typedef {{ st: Record<string, string>, last: Record<string, string> }} Step
 * @typedef {{ status: 'ok' | 'invariant' | 'liveness' | 'error', distinct?: number | null, trace?: Step[], message?: string }} Outcome
 * @typedef {{ name: string, version: string, ext: string, run: (dir: string, mod: string, cfg: string) => Promise<Outcome>, runAll?: (dir: string, file: string) => Promise<{ reports: Map<string, any>, stderr: string }> }} Prover
 */

export const PROVERS = PROVER_NAMES;

/** @type {Map<string, Promise<Prover>>} */
const loaded = new Map();

/** The checker by name, loaded once. @param {string} name @param {string} root the project, where an optional checker may be installed */
export function loadProver(name, root) {
  if (!PROVERS.includes(name)) throw new UsageError('bad-prover', `unknown prover \`${name}\`: use one of ${PROVERS.map(p => `\`${p}\``).join(', ')}`);
  const key = `${name}\0${root}\0${name === 'spock' ? process.env.SM_SPOCK ?? '' : ''}`;
  if (!loaded.has(key)) {
    const p = name === 'tla-ts' ? import('./tla-ts.mjs').then(m => m.tlaTs(root))
      : name === 'spock' ? import('./spock.mjs').then(m => m.spock(root))
      : import('./everystate.mjs').then(m => m.everystate());
    // a checker that failed to load is asked for again next time (it may have been installed meanwhile)
    loaded.set(key, p.catch((e) => { loaded.delete(key); throw e; }));
  }
  return /** @type {Promise<Prover>} */ (loaded.get(key));
}

/** A printed TLA+ record (`[a |-> "x", b |-> 1]`) as an object of strings; both checkers print values this way. @param {unknown} s */
export const record = (s) => Object.fromEntries([...String(s ?? '').matchAll(/(\w+) \|-> "?([^",\]]*)"?/g)].map(x => [x[1], x[2]]));
