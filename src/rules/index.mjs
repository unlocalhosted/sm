// Bug rules that live in their own files, one per kind (spec 21.3). Each takes the same arguments as bugFindings.
import { copiedOnce } from './copied-once.mjs';
import { staleAfterAwait } from './stale-after-await.mjs';
import { notReady } from './not-ready.mjs';
import { timerLeak } from './timer-leak.mjs';
import { noRollback } from './no-rollback.mjs';
import { noFailureAction } from './no-failure-action.mjs';
import { notObserved } from './not-observed.mjs';
import { impureUpdater } from './impure-updater.mjs';

const RULES = [copiedOnce, staleAfterAwait, notReady, timerLeak, notObserved, impureUpdater];
// Two store rules that are written and tested but not shipped (spec 21.6): on seven public apps `sm/no-rollback`
// reported nothing (the 6 optimistic mutations there all roll back) and `sm/no-failure-action` nothing real, and neither
// reports a mined fix. They run only when asked for, until an app that uses those libraries more can be read:
// SM_EXPERIMENTAL=stores.
const STORE_RULES = [noRollback, noFailureAction];

/**
 * @param {string} file @param {any} parsed @param {any[]} machines @param {any} facts
 * @param {any} [usages] how the files that render a component of this file use it (spec 21.4)
 */
export function moreBugs(file, parsed, machines, facts, usages) {
  const found = (STORES ? [...RULES, ...STORE_RULES] : RULES).flatMap(rule => rule(file, parsed, machines, facts, usages));
  // Findings on props read across files were right 0 times in 27 on seven public apps (spec 21.4), so they are off
  // unless asked for while that work goes on: SM_EXPERIMENTAL=props.
  return PROPS ? found : found.filter(f => !f._prop);
}

const PROPS = (process.env.SM_EXPERIMENTAL ?? '').split(',').includes('props');
const STORES = (process.env.SM_EXPERIMENTAL ?? '').split(',').includes('stores');
