// The bug rules the recall bench scores, and the bug classes whose rule has another name. Shared by score.mjs and
// report.mjs so the two can't drift apart.
export const RULE_OF = { 'missing-reset': 'copied-once', 'order-race': 'not-ready' };
export const RULES = ['stuck-wait', 'effect-race', 'double-submit', 'late-answer', 'stale-answer', 'timer-overlap', 'stale-read', 'stale-closure', 'copied-once', 'not-ready', 'timer-leak', 'not-observed'];
/** The rule that scores a bug class, or null when sm has none. @param {string} cls */
export const ruleOf = cls => { const r = RULE_OF[cls] ?? cls; return RULES.includes(r) ? r : null; };
