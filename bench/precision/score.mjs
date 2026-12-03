// node score.mjs <check.json> <labels.json>…: precision and recall of sm/implicit-machine against hand labels
import { readFileSync } from 'node:fs';
const [checkFile, ...labelFiles] = process.argv.slice(2);
const found = new Set(JSON.parse(readFileSync(checkFile)).findings.filter(f => f.rule === 'sm/implicit-machine').map(f => f.key));
const labels = Object.assign({}, ...labelFiles.map(f => JSON.parse(readFileSync(f))));
let tp = 0, fp = 0, fn = 0, tn = 0; const lost = [], kept = [];
for (const [k, v] of Object.entries(labels)) {
  if (v === 'machine') found.has(k) ? tp++ : (fn++, lost.push(k));
  else found.has(k) ? (fp++, kept.push(k)) : tn++;
}
const unlabelled = [...found].filter(k => !(k in labels) && !k.includes('|latch:'));
console.log(`machines kept ${tp}/${tp + fn}, false ones still reported ${fp}/${fp + tn}, precision on labelled ${(tp / Math.max(1, tp + fp)).toFixed(2)}, new unlabelled ${unlabelled.length}`);
for (const k of lost) console.log('  LOST  ', k);
for (const k of kept) console.log('  STILL ', k);
if (process.env.SHOW) for (const k of unlabelled) console.log('  NEW   ', k);
