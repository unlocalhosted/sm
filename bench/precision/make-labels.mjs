// one-off: turn hand labels (file part, detail part, label) into a key → label map from a check run
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
const [checkFile, out, ...pairs] = process.argv.slice(2);
const findings = JSON.parse(readFileSync(checkFile)).findings;
const labels = existsSync(out) ? JSON.parse(readFileSync(out)) : {};
for (const p of pairs) {
  const parts = p.split('|');
  const label = parts.pop(), filePart = parts.shift();
  const hit = findings.filter(f => f.file.includes(filePart) && parts.every(d => f.key.includes(`|${d}`)));
  if (hit.length !== 1) { console.error(`no single match for ${p}: ${hit.length}`); continue; }
  labels[hit[0].key] = label;
}
writeFileSync(out, JSON.stringify(Object.fromEntries(Object.entries(labels).sort()), null, 1) + '\n');
console.log(Object.keys(labels).length, 'labels in', out);
