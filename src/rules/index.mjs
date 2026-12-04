// Bug rules that live in their own files, one per kind (spec 21.3). Each takes the same arguments as bugFindings.
import { copiedOnce } from './copied-once.mjs';
import { staleAfterAwait } from './stale-after-await.mjs';
import { notReady } from './not-ready.mjs';

const RULES = [copiedOnce, staleAfterAwait, notReady];

/** @param {string} file @param {any} parsed @param {any[]} machines @param {any} facts */
export function moreBugs(file, parsed, machines, facts) {
  return RULES.flatMap(rule => rule(file, parsed, machines, facts));
}
