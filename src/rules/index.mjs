// Bug rules that live in their own files, one per kind (spec 21.3). Each takes the same arguments as bugFindings.
import { copiedOnce } from './copied-once.mjs';
import { staleAfterAwait } from './stale-after-await.mjs';
import { notReady } from './not-ready.mjs';

const RULES = [copiedOnce, staleAfterAwait, notReady];

/**
 * @param {string} file @param {any} parsed @param {any[]} machines @param {any} facts
 * @param {any} [usages] how the files that render a component of this file use it (spec 21.4)
 */
export function moreBugs(file, parsed, machines, facts, usages) {
  return RULES.flatMap(rule => rule(file, parsed, machines, facts, usages));
}
