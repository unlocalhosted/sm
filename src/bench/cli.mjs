// @ts-check
// Spawns the CLI the way the hook and an agent do, N times per command, and prints min / median / max wall time in ms (spec 7.5).
// Not run by the test suite. `node src/bench/cli.mjs [--runs 20] [--root <corpus>]`.
// The corpus is never written to: its `.state/config.json` and every included file are mirrored into a temp root first, so the
// cache, the index and the log land there. Commands: Node start-up alone; `sm on` and `sm check` on the fix-panel fixture; on the
// corpus, `sm list`, `sm check` on its biggest file, and the whole repo cold (cache removed before every run), warm, and `--no-cache`.
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const bin = join(here, '..', 'bin.mjs');
const own = join(here, '..', '..');
const argv = process.argv.slice(2);
const flag = (/** @type {string} */ name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const runs = Number(flag('--runs') ?? 20);
const corpus = flag('--root') ?? null;

/** @param {string} label @param {string[]} args @param {string} cwd @param {() => void} [prepare] */
function bench(label, args, cwd, prepare) {
  const times = [];
  for (let i = 0; i < runs + 2; i++) {
    prepare?.();
    const t0 = performance.now();
    const r = spawnSync(process.execPath, args, { cwd, encoding: 'utf8' });
    const ms = performance.now() - t0;
    if (i >= 2) times.push(ms); // two warm-up runs
    if (i === 2 && r.status !== 0 && r.status !== 1) console.error(`${label}: exit ${r.status}\n${r.stdout}${r.stderr}`);
  }
  times.sort((a, b) => a - b);
  const median = times[Math.floor(times.length / 2)];
  console.log(`${label.padEnd(52)} min ${times[0].toFixed(1).padStart(7)}  median ${median.toFixed(1).padStart(7)}  max ${times[times.length - 1].toFixed(1).padStart(7)}  (${runs} runs)`);
  return median;
}

/** A temp root holding the fix-panel fixture. */
function fixtureRoot() {
  const temp = mkdtempSync(join(tmpdir(), 'sm-bench-'));
  mkdirSync(join(temp, '.state'));
  writeFileSync(join(temp, '.state', 'config.json'), JSON.stringify({ schema: 1, include: ['*.js'], exclude: [] }));
  copyFileSync(join(own, 'test', 'fixtures', 'cli', 'fixpanel.js'), join(temp, 'fixpanel.js'));
  return temp;
}

/** A temp root mirroring the corpus's config and included files, listed through `sm check` itself. @param {string} from */
function mirror(from) {
  const temp = mkdtempSync(join(tmpdir(), 'sm-corpus-'));
  mkdirSync(join(temp, '.state'));
  copyFileSync(join(from, '.state', 'config.json'), join(temp, '.state', 'config.json'));
  const listed = spawnSync(process.execPath, [bin, 'check', '--no-cache', '--no-log', '--root', from], { cwd: from, encoding: 'utf8' });
  const files = JSON.parse(listed.stdout).files;
  let biggest = { file: '', size: 0 };
  let lines = 0;
  for (const file of files) {
    mkdirSync(join(temp, dirname(file)), { recursive: true });
    copyFileSync(join(from, file), join(temp, file));
    const size = statSync(join(from, file)).size;
    if (size > biggest.size) biggest = { file, size };
    lines += readFileSync(join(from, file), 'utf8').split('\n').length;
  }
  return { temp, files: files.length, lines, biggest: biggest.file };
}

const fixture = fixtureRoot();
const corpusRoot = corpus ? mirror(corpus) : null;
try {
  console.log(`node ${process.version}, ${runs} runs each after 2 warm-ups, times in ms\n`);
  bench('node -e 0 (start-up floor)', ['-e', '0'], fixture);
  bench('sm on fix-panel holding escape (fixture root)', [bin, 'on', 'fix-panel', 'holding', 'escape', '--no-log'], fixture);
  bench('sm check fixpanel.js (fixture root)', [bin, 'check', 'fixpanel.js', '--no-log'], fixture);
  if (corpusRoot) {
    const { temp, files, lines, biggest } = corpusRoot;
    console.log(`\ncorpus: ${corpus} mirrored to a temp root (${files} files, ${lines} lines)\n`);
    const cold = () => rmSync(join(temp, '.state', 'cache'), { recursive: true, force: true });
    bench('sm list (corpus, warm cache)', [bin, 'list', '--no-log'], temp);
    bench(`sm check ${biggest} (biggest file, warm)`, [bin, 'check', biggest, '--no-log'], temp);
    bench(`sm check ${biggest} (biggest file, --no-cache)`, [bin, 'check', biggest, '--no-cache', '--no-log'], temp);
    bench('sm check (whole repo, cold cache)', [bin, 'check', '--no-log'], temp, cold);
    bench('sm check (whole repo, warm cache)', [bin, 'check', '--no-log'], temp);
    bench('sm check (whole repo, --no-cache)', [bin, 'check', '--no-cache', '--no-log'], temp);
  }
} finally {
  rmSync(fixture, { recursive: true, force: true });
  if (corpusRoot) rmSync(corpusRoot.temp, { recursive: true, force: true });
}
