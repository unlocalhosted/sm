// `sm fault` (spec 23) on four small pages, each in the form before its fix and after it, in a real Chromium: the real
// command, every request answered from the plan, no server. Skipped where Playwright is not installed.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { BIN, fixture } from './helpers.mjs';

let skip = /** @type {string | false} */ (false);
try { createRequire(import.meta.url).resolve('playwright'); } catch { skip = 'Playwright is not installed here; `sm fault` runs in Chromium (the browser tests run on the server).'; }

const ROUTES = [
  { match: 'POST /api/project', json: { ok: true } },
  { match: 'POST /api/invites', json: { id: 41 } },
  { match: 'GET /api/search', query: { q: 'pa' }, json: { items: [{ name: 'Paris' }, { name: 'Palermo' }] } },
  { match: 'GET /api/search', query: { q: 'par' }, json: { items: [{ name: 'Paris' }, { name: 'Parma' }] } },
  { match: 'GET /api/report', json: { rows: [{ amount: 40 }, { amount: 2 }] } },
];
const PROBES = {
  stuck: { kind: 'fail-once', name: 'save fails', trigger: [{ click: '#save' }] },
  double: { kind: 'double-trigger', name: 'invite twice', trigger: [{ click: '#invite' }] },
  race: { kind: 'reverse-order', name: 'two searches', trigger: [{ fill: '#q', value: 'pa' }, { type: '#q', value: 'r' }] },
  slow: { kind: 'slow', name: 'total before load', delayMs: 600, trigger: [{ click: '#load' }, { click: '#total' }] },
};

/** Runs the real command on one page. @param {keyof typeof PROBES} page @param {boolean} fixed @param {string[]} [more] */
function run(page, fixed, more = []) {
  const cwd = mkdtempSync(join(tmpdir(), 'sm-fault-'));
  writeFileSync(join(cwd, 'plan.json'), JSON.stringify({ dir: fixture('fault'), url: `http://sm-fault.localhost/${page}.html${fixed ? '?fixed' : ''}`, file: `src/${page}.js`, line: 7, busyHoldMs: 400, routes: ROUTES, probes: [PROBES[page]] }));
  const r = spawnSync(process.execPath, [BIN, 'fault', 'run', '--plan', 'plan.json', ...more], { cwd, encoding: 'utf8' });
  return { cwd, status: r.status, stdout: r.stdout, stderr: r.stderr };
}
/** @param {ReturnType<typeof run>} r */
const json = r => { try { return JSON.parse(r.stdout); } catch { throw new Error(`not JSON (exit ${r.status}): ${r.stdout}${r.stderr}`); } };

for (const [page, rule, says] of /** @type {const} */ ([
  ['stuck', 'sm/runtime-stuck-busy', /stayed disabled/],
  ['double', 'sm/runtime-duplicate-mutation', /2 requests, where one press sends 1/],
  ['race', 'sm/runtime-stale-view', /went back to "Palermo"/],
  ['slow', 'sm/runtime-crash', /threw an error nothing caught/],
])) {
  test(`fault: ${page} is reported before its fix and not after`, { skip }, () => {
    const before = run(page, false), after = run(page, true);
    try {
      const b = json(before), a = json(after);
      assert.equal(before.status, 1);
      assert.deepEqual(b.findings.map((/** @type {any} */ f) => f.rule), [rule]);
      assert.match(b.findings[0].message, says);
      assert.equal(b.findings[0].file, `src/${page}.js`);
      assert.equal(b.findings[0].runtime.reproCount, '2/2');
      assert.equal(b.unmatched.length, 0);
      assert.equal(after.status, 0, after.stdout);
      assert.deepEqual(a.findings, []);
      assert.equal(a.probes.length, 1);
    } finally { rmSync(before.cwd, { recursive: true, force: true }); rmSync(after.cwd, { recursive: true, force: true }); }
  });
}

test('fault: a finding is written as text, GitHub annotations and SARIF, and its replay file shows it again', { skip }, () => {
  const dirs = [];
  try {
    const text = run('stuck', false, ['--format', 'text']);
    dirs.push(text.cwd);
    assert.match(text.stdout, /^sm fault: 1 finding from 1 probe:\n\nsrc\/stuck\.js:7 {2}runtime-stuck-busy\n/);
    const replay = /Replay: sm fault replay (\S+)/.exec(text.stdout)?.[1];
    assert.ok(replay, text.stdout);
    const again = spawnSync(process.execPath, [BIN, 'fault', 'replay', replay], { cwd: text.cwd, encoding: 'utf8' });
    assert.equal(again.status, 1, again.stdout);
    assert.equal(JSON.parse(again.stdout).findings[0].rule, 'sm/runtime-stuck-busy');
    assert.ok(JSON.parse(readFileSync(join(text.cwd, replay), 'utf8')).probes.length === 1);

    const gh = run('stuck', false, ['--format', 'github']);
    dirs.push(gh.cwd);
    assert.match(gh.stdout, /^::error file=src\/stuck\.js,line=7,endLine=7,col=1,endColumn=1,title=sm\/runtime-stuck-busy::/);

    const sarif = run('stuck', false, ['--format', 'sarif']);
    dirs.push(sarif.cwd);
    const log = JSON.parse(sarif.stdout);
    assert.equal(log.runs[0].results[0].ruleId, 'sm/runtime-stuck-busy');
    assert.equal(log.runs[0].results[0].locations[0].physicalLocation.region.startLine, 7);
  } finally { for (const d of dirs) rmSync(d, { recursive: true, force: true }); }
});

test('fault: a plan with a typo is a usage error, before any browser starts', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'sm-fault-'));
  try {
    writeFileSync(join(cwd, 'plan.json'), JSON.stringify({ dir: '.', probes: [{ kind: 'fail-twice', trigger: [{ click: '#x' }] }] }));
    const r = spawnSync(process.execPath, [BIN, 'fault', 'run', '--plan', 'plan.json'], { cwd, encoding: 'utf8' });
    assert.equal(r.status, 2);
    assert.equal(JSON.parse(r.stdout).error.code, 'bad-plan');
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
