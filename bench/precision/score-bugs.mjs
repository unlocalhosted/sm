// node score-bugs.mjs <check.json> <labels.json>: the bug checks (spec 21) and stale-read against hand labels:
// "bug" (a person can hit it), "not", "unsure" (it turns on whether a library call can fail; left out of the share)
import { readFileSync } from 'node:fs';
const [checkFile, labelFile] = process.argv.slice(2);
const RULES = /^sm\/(stuck-wait|late-answer|effect-race|timer-overlap|stale-read|double-submit)$/;
const found = JSON.parse(readFileSync(checkFile)).findings.filter(f => RULES.test(f.rule));
const labels = JSON.parse(readFileSync(labelFile));
const n = { bug: 0, not: 0, unsure: 0, unlabelled: 0 };
for (const f of found) n[labels[f.key] ?? 'unlabelled']++;
const lost = Object.entries(labels).filter(([k, v]) => v === 'bug' && !found.some(f => f.key === k)).map(([k]) => k);
console.log(`bugs ${n.bug}, not ${n.not}, unsure ${n.unsure}, unlabelled ${n.unlabelled}, precision ${(n.bug / Math.max(1, n.bug + n.not)).toFixed(2)}${lost.length ? `, LOST ${lost.length}` : ''}`);
for (const k of lost) console.log('  LOST', k);
for (const f of found) if (!(f.key in labels)) console.log('  NEW ', f.key);
