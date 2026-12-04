// node bench/recall/show.mjs <repo> <candidates.json> <shape|words> [--from i] [--to j] [--lines n] [--subjects]
// Prints candidates for a labeller: the commit's subject and body, and the diff of its source files, cut to `--lines`
// lines per commit (default 60). `--subjects` prints one line per commit and no diff, for a first pass.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const args = process.argv.slice(2);
const repo = resolve(args[0]);
const data = JSON.parse(readFileSync(args[1], 'utf8'));
const kind = args[2];
const opt = (n, d) => { const i = args.indexOf(`--${n}`); return i === -1 ? d : args[i + 1]; };
const from = Number(opt('from', 0)), to = Number(opt('to', 1e9)), maxLines = Number(opt('lines', 60));
const only = opt('only', '').split(',').filter(Boolean).map(Number);
const git = (...a) => { try { return execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', maxBuffer: 1 << 28 }); } catch { return ''; } };

const list = kind === 'shape' ? data.shape.candidates : data.words.commits;
list.forEach((c, i) => {
  if (i < from || i >= to || (only.length && !only.includes(i))) return;
  const files = kind === 'shape' ? [c.file] : c.files;
  if (args.includes('--subjects')) { console.log(`${i} ${c.sha.slice(0, 9)} ${c.subject} [${files.length} files: ${files.slice(0, 3).map(f => f.split('/').pop()).join(', ')}]`); return; }
  const body = git('show', '-s', '--format=%b', c.sha).trim().split('\n').filter(l => l.trim() && !/^(co-authored|signed-off|\* |- \[)/i.test(l)).slice(0, 4).join(' / ');
  console.log(`\n=== ${i} ${c.sha.slice(0, 10)} ${c.subject}${body ? `\n    ${body.slice(0, 300)}` : ''}`);
  if (kind === 'shape') console.log(`    shape: ${c.rule} in ${c.fn}: ${c.construct}`);
  const diff = git('show', '--format=', '-U2', '--no-color', c.sha, '--', ...files).split('\n')
    .filter(l => !/^(index |diff --git|--- a|new file|deleted file)/.test(l) && !/^[+-]\s*(import |\/\/|\*|\/\*)/.test(l) && l.trim() !== '+' && l.trim() !== '-');
  // for a shape, the hunks that hold the construct first
  if (kind === 'shape') {
    const needle = c.construct.replace(/^[a-z.]+:/, '').slice(0, 18);
    const hunks = []; let cur = [];
    for (const l of diff) { if (l.startsWith('@@') && cur.length) { hunks.push(cur); cur = []; } cur.push(l); }
    hunks.push(cur);
    const head = hunks.filter(h => h.some(l => l.startsWith('+++')));
    const hit = hunks.filter(h => h.some(l => l.includes(needle)));
    const rest = hunks.filter(h => !hit.includes(h) && !head.includes(h));
    diff.splice(0, diff.length, ...hit.flat(), ...rest.flat());
  }
  console.log(diff.slice(0, maxLines).map(l => l.length > 150 ? l.slice(0, 150) + '…' : l).join('\n'));
  if (diff.length > maxLines) console.log(`    … ${diff.length - maxLines} more lines`);
});
