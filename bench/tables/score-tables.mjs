// node score-tables.mjs [--bin <sm bin.mjs>] [--show] <root> <labels.edges.json>…
// Edge precision and recall of the tables sm writes against hand-read ones. The labelled files are copied to a temporary
// root, and the real CLI makes their tables there: the ones `sm sync` generates (what `sm init` gives a team), and for a
// labelled value `check` does not report, the one `sm draft` prints. The `from → to` pairs are compared with the
// labelled ones; event names are ignored. `<root>` is the folder the labels' file paths start from.
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
let bin = fileURLToPath(new URL('../../src/bin.mjs', import.meta.url));
let show = false;
const rest = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--bin') bin = args[++i];
  else if (args[i] === '--show') show = true;
  else rest.push(args[i]);
}
const [root, ...labelFiles] = rest;
if (!root || !labelFiles.length) { console.error('usage: node score-tables.mjs [--bin <bin.mjs>] [--show] <root> <labels.edges.json>…'); process.exit(2); }

const tables = labelFiles.flatMap(f => JSON.parse(readFileSync(f, 'utf8')).tables);
const files = [...new Set(tables.map(t => t.file))];
const tmp = mkdtempSync(join(tmpdir(), 'sm-tables-'));
let drafts = [];
try {
  mkdirSync(join(tmp, '.state'));
  writeFileSync(join(tmp, '.state', 'config.json'), JSON.stringify({ schema: 1, mode: 'both', include: ['**/*.ts', '**/*.tsx', '**/*.js', '**/*.jsx'], exclude: [] }));
  for (const f of files) { mkdirSync(dirname(join(tmp, f)), { recursive: true }); copyFileSync(join(root, f), join(tmp, f)); }
  const run = (/** @type {string[]} */ a) => spawnSync(process.execPath, [bin, ...a], { cwd: tmp, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] });
  const printed = JSON.parse(run(['draft', ...files]).stdout).drafts;
  run(['sync']);
  const dir = join(tmp, '.state', 'machines');
  const generated = existsSync(dir) ? readdirSync(dir).filter(f => f.endsWith('.json')).map(f => ({ table: JSON.parse(readFileSync(join(dir, f), 'utf8')) })) : [];
  drafts = [...generated, ...printed];
} finally { rmSync(tmp, { recursive: true, force: true }); }

const same = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
const pairs = (table) => new Set(Object.entries(table.states).flatMap(([s, v]) => Object.values(v.on ?? {}).filter(to => to !== s).map(to => `${s} → ${to}`)));
let hit = 0, drafted = 0, labelled = 0, exact = 0, missing = 0;
for (const t of tables) {
  const d = drafts.find(x => x.table.binding.file === t.file && (x.table.binding.function ?? x.table.binding.owner) === t.owner
    && (t.field ? x.table.binding.field === t.field : same(x.table.binding.flags ?? [], t.flags)));
  const want = new Set(t.edges.map(([a, b]) => `${a} → ${b}`));
  const name = `${t.file} ${t.owner}.${t.field ?? t.flags.join(',')}`;
  labelled += want.size;
  if (!d) { missing++; console.log(`  NO DRAFT  ${name}`); continue; }
  const got = pairs(d.table);
  const both = [...got].filter(e => want.has(e));
  hit += both.length; drafted += got.size;
  const extra = [...got].filter(e => !want.has(e)), lost = [...want].filter(e => !got.has(e));
  if (!extra.length && !lost.length) exact++;
  if (show || extra.length || lost.length) console.log(`  ${both.length}/${got.size} drafted are real, ${both.length}/${want.size} real are drafted  ${name}`);
  if (show) { for (const e of extra) console.log(`      FALSE  ${e}`); for (const e of lost) console.log(`      LOST   ${e}`); }
}
const share = (a, b) => (b ? (a / b).toFixed(2) : 'n/a');
console.log(`tables ${tables.length} (exact ${exact}, not drafted ${missing}); edges drafted ${drafted}, real among them ${hit}, labelled ${labelled}; precision ${share(hit, drafted)}, recall ${share(hit, labelled)}`);
