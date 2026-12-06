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

/** Runs the real command on a plan. @param {Record<string, any>} plan @param {string[]} [more] */
function runPlan(plan, more = []) {
  const cwd = mkdtempSync(join(tmpdir(), 'sm-fault-'));
  writeFileSync(join(cwd, 'plan.json'), JSON.stringify({ dir: fixture('fault'), routes: ROUTES, ...plan }));
  const r = spawnSync(process.execPath, [BIN, 'fault', 'run', '--plan', 'plan.json', ...more], { cwd, encoding: 'utf8' });
  rmSync(cwd, { recursive: true, force: true });
  return { cwd, status: r.status, stdout: r.stdout, stderr: r.stderr };
}

test('fault: a page that is drawn 5 s after it loads is probed once it is ready, with `ready` and without it', { skip }, () => {
  // the button is on the page at once and does nothing until the first answer is back, 5 s later: a press before that sends no request
  const routes = [...ROUTES, { match: 'GET /api/boot', json: { ok: true }, delayMs: 5000 }];
  const plan = { url: 'http://sm-fault.localhost/late.html', file: 'src/late.js', line: 4, busyHoldMs: 400, routes, probes: [PROBES.stuck] };
  for (const [how, r] of /** @type {const} */ ([['ready', runPlan({ ...plan, probes: [{ ...PROBES.stuck, ready: 'text=Ready' }] })], ['quiet', runPlan(plan)]])) {
    const answer = json(r);
    assert.equal(r.status, 1, `${how}: ${r.stdout}`);
    assert.equal(answer.probes[0].status, 'ran', how);
    assert.deepEqual(answer.probes[0].faulted, ['POST /api/project'], how);
    assert.deepEqual(answer.findings.map((/** @type {any} */ f) => f.rule), ['sm/runtime-stuck-busy'], how);
  }
});

test('fault: each probe starts on its own page, and its finding is at its own file and line under its label', { skip }, () => {
  const r = runPlan({ url: 'http://sm-fault.localhost/stuck.html', file: 'src/stuck.js', line: 7, busyHoldMs: 400, probes: [
    PROBES.stuck,
    { ...PROBES.double, url: '/double.html', ready: 'text=Invite a teammate', label: 'Send invite', file: 'src/Invite.tsx', line: 31 },
    { ...PROBES.stuck, name: 'save fails, by its full address', url: 'http://sm-fault.localhost/stuck.html?again', label: 'Save', file: 'src/Rename.tsx' },
  ] });
  const answer = json(r);
  assert.equal(r.status, 1, r.stdout);
  assert.deepEqual(answer.probes.map((/** @type {any} */ p) => p.status), ['ran', 'ran', 'ran']);
  const at = answer.findings.map((/** @type {any} */ f) => `${f.file}:${f.line} ${f.rule}`);
  // sorted by file: the probe's own file and line where it has them (a file with no line is line 1), the plan's where it has none
  assert.deepEqual(at, ['src/Invite.tsx:31 sm/runtime-duplicate-mutation', 'src/Rename.tsx:1 sm/runtime-stuck-busy', 'src/stuck.js:7 sm/runtime-stuck-busy']);
  assert.match(answer.findings[0].message, /^"Send invite": A second press /);
  assert.match(answer.findings[1].message, /^"Save": After `POST \/api\/project` failed, the button "Saving\.\.\." \(button#save\) stayed disabled/);
  assert.doesNotMatch(answer.findings[2].message, /^"/);
});

test('fault: a failed request the page sends again and gets answered is handled, not stuck', { skip }, () => {
  // one 500, then the page's own retry is answered: 1 s later (inside the quiet wait) and 3 s later (inside the watch on a busy control)
  for (const gap of [1000, 3000]) {
    const r = runPlan({ url: `http://sm-fault.localhost/retry.html?gap=${gap}`, file: 'src/retry.js', line: 9, probes: [PROBES.stuck] });
    const answer = json(r);
    assert.equal(r.status, 0, `${gap}: ${r.stdout}`);
    assert.deepEqual(answer.findings, [], String(gap));
    assert.equal(answer.probes[0].requests, 2, String(gap));
    assert.deepEqual(answer.probes[0].faulted, ['POST /api/project'], String(gap));
  }
});

test('fault: `times` fails the endpoint that many times in a row, so a page whose retries run out is seen', { skip }, () => {
  // the page tries three times. Failed twice, the third try is answered; failed three times, it gives up with its button disabled
  const plan = (/** @type {number} */ times, fixed = false) => ({ url: `http://sm-fault.localhost/retry.html?gap=300${fixed ? '&fixed' : ''}`, file: 'src/retry.js', line: 9, busyHoldMs: 400, probes: [{ ...PROBES.stuck, times }] });
  const twice = runPlan(plan(2)), thrice = runPlan(plan(3)), fixed = runPlan(plan(3, true));
  assert.equal(twice.status, 0, twice.stdout);
  assert.equal(json(twice).probes[0].requests, 3);
  assert.equal(thrice.status, 1, thrice.stdout);
  assert.deepEqual(json(thrice).findings.map((/** @type {any} */ f) => f.rule), ['sm/runtime-stuck-busy']);
  assert.match(json(thrice).findings[0].message, /failed 3 times in a row, the button "Saving\.\.\." \(button#save\) stayed disabled/);
  assert.equal(json(thrice).probes[0].requests, 3);
  assert.equal(fixed.status, 0, fixed.stdout);
  assert.deepEqual(json(fixed).findings, []);
});

// A page like a real app's: an event stream that no route answers and that the page opens again for ever, a poll, and a long poll that stays out
const STREAM_ROUTES = [
  { match: 'GET /api/tasks', json: { tasks: [{ title: 'Call Priya' }] } },
  { match: 'POST /api/tasks', json: { title: 'Untitled' } },
  { match: 'GET /api/health', json: { ok: true } },
  { match: 'GET /api/inbox', json: { items: [] }, delayMs: 60000 },
];
const NEW_TASK = { kind: 'fail-once', name: 'create fails', endpoint: 'POST /api/tasks', ready: 'role=button[name="Create new Task"]', label: 'Create new Task', trigger: [{ click: 'role=button[name="Create new Task"]' }] };
/** @param {string} query @param {Record<string, any>} [probe] @param {any[]} [routes] @param {string[]} [more] */
const stream = (query, probe = {}, routes = STREAM_ROUTES, more = []) => {
  const cwd = mkdtempSync(join(tmpdir(), 'sm-fault-'));
  writeFileSync(join(cwd, 'plan.json'), JSON.stringify({ dir: fixture('fault'), url: `http://sm-fault.localhost/stream.html${query}`, file: 'src/tasks.js', line: 12, busyHoldMs: 400, routes, probes: [{ ...NEW_TASK, ...probe }] }));
  const r = spawnSync(process.execPath, [BIN, 'fault', 'run', '--plan', 'plan.json', ...more], { cwd, encoding: 'utf8' });
  rmSync(cwd, { recursive: true, force: true });
  return { cwd, status: r.status, stdout: r.stdout, stderr: r.stderr };
};

test('fault: a page that never goes quiet (a stream no route answers, a poll, a long poll, a toast that counts down) is still judged stuck when its retries run out', { skip }, () => {
  const stuck = stream('', { times: 2 }), fixed = stream('?fixed', { times: 2 }), once = stream('');
  const s = json(stuck);
  assert.equal(stuck.status, 1, stuck.stdout);
  const busy = s.findings.filter((/** @type {any} */ f) => f.rule === 'sm/runtime-stuck-busy');
  assert.equal(busy.length, 1, stuck.stdout);
  assert.equal(busy[0].level, 'error');
  assert.match(busy[0].message, /^"Create new Task": After `POST \/api\/tasks` failed 2 times in a row, the button "New Task\.\.\." \(button#new\) stayed disabled/);
  assert.equal(s.probes[0].status, 'ran');
  assert.equal(s.probes[0].settled, true);
  // the stream has no route: it is named, and neither it nor the toast's countdown holds the verdict back
  assert.deepEqual(s.unmatched, ['POST /api/events']);
  // the same page after its fix, and the page as it is when the one failure is followed by an answer: nothing
  assert.equal(fixed.status, 0, fixed.stdout);
  assert.deepEqual(json(fixed).findings, []);
  assert.equal(once.status, 0, once.stdout);
  assert.deepEqual(json(once).findings, []);
});

test('fault: a probe whose fault met no request, or whose page broke while it drew, is not-run and the run exits 2', { skip }, () => {
  // the plan has no answer for the list, so the page shows "Failed to fetch" and the press sends nothing: the fault met nothing
  const routes = STREAM_ROUTES.filter(r => r.match !== 'GET /api/tasks');
  const blind = stream('', { times: 2 }, routes), text = stream('', { times: 2 }, routes, ['--format', 'text']), broke = stream('?throw', { times: 2 });
  const b = json(blind);
  assert.equal(blind.status, 2, blind.stdout);
  assert.equal(b.notRun, 1);
  assert.deepEqual(b.findings, []);
  assert.equal(b.probes[0].status, 'not-run');
  assert.match(b.probes[0].reason, /^no request met the fault: the steps sent no `POST \/api\/tasks`\. The page may not be drawn as it was when the probe was recorded: \d+ requests had no route\.$/);
  assert.ok(b.unmatched.includes('GET /api/tasks'), blind.stdout);
  assert.equal(text.status, 2);
  assert.match(text.stdout, /^sm fault: 1 of 1 probe did not run, so it was not checked:\n {2}not-run {2}create fails: no request met the fault/);
  assert.doesNotMatch(text.stdout, /no findings/);
  const k = json(broke);
  assert.equal(broke.status, 2, broke.stdout);
  assert.equal(k.probes[0].status, 'not-run');
  assert.match(k.probes[0].reason, /the page threw an error before the first step, so it was not drawn as the probe expects: ".*tasks is not iterable"/);
});

test('fault: a probe field of the wrong kind is a usage error', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'sm-fault-'));
  try {
    const ok = { kind: 'fail-once', trigger: [{ click: '#x' }] };
    for (const plan of [{ probes: [{ ...ok, times: 0 }] }, { probes: [{ ...ok, kind: 'slow', times: 2 }] }, { probes: [{ ...ok, url: 7 }] }, { probes: [{ ...ok, label: '' }] }, { stepTimeoutMs: '15s', probes: [ok] }, { url: '/tasks', probes: [ok] }]) {
      writeFileSync(join(cwd, 'plan.json'), JSON.stringify({ dir: '.', ...plan }));
      const r = spawnSync(process.execPath, [BIN, 'fault', 'run', '--plan', 'plan.json'], { cwd, encoding: 'utf8' });
      assert.equal(r.status, 2, JSON.stringify(plan));
      assert.equal(JSON.parse(r.stdout).error.code, 'bad-plan', JSON.stringify(plan));
    }
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

// One `/graphql` endpoint, three operations (spec 23.9): the queries `Viewer` and `Tasks`, the mutation `CreateOneTask`.
// The plan answers each by name; `Tasks` twice in order (before and after the new task) and twice more by its variables.
const GQL_ROUTES = [
  { match: 'POST /graphql', op: 'Viewer', json: { data: { viewer: { name: 'Priya' } } } },
  { match: 'POST /graphql', op: 'Tasks', vars: { q: 'pa' }, json: { data: { tasks: [{ id: 5, title: 'Paris' }, { id: 6, title: 'Palermo' }] } } },
  { match: 'POST /graphql', op: 'Tasks', vars: { q: 'par' }, json: { data: { tasks: [{ id: 5, title: 'Paris' }, { id: 7, title: 'Parma' }] } } },
  { match: 'POST /graphql', op: 'Tasks', json: { data: { tasks: [{ id: 1, title: 'Water the plants' }] } } },
  { match: 'POST /graphql', op: 'Tasks', json: { data: { tasks: [{ id: 1, title: 'Water the plants' }, { id: 2, title: 'Call the bank' }] } } },
  { match: 'POST /graphql CreateOneTask', json: { data: { createOneTask: { id: 2, title: 'Call the bank' } } } },
];
const GQL_PROBES = [
  { kind: 'fail-once', name: 'the mutation fails', endpoint: 'POST /graphql CreateOneTask', trigger: [{ click: '#add' }] },
  { kind: 'double-trigger', name: 'refresh twice', trigger: [{ click: '#refresh' }] },
  { kind: 'double-trigger', name: 'add twice', trigger: [{ click: '#add' }] },
  { kind: 'reverse-order', name: 'two searches', endpoint: 'POST /graphql Tasks', trigger: [{ fill: '#q', value: 'pa' }, { type: '#q', value: 'r' }] },
];
/** @param {boolean} fixed @param {any[]} probes @param {any[]} [routes] */
function gql(fixed, probes, routes = GQL_ROUTES) {
  const cwd = mkdtempSync(join(tmpdir(), 'sm-fault-'));
  // `ready` is the list drawn from the first `Tasks` answer under the name from `Viewer`: with one answer for the whole path neither is there
  writeFileSync(join(cwd, 'plan.json'), JSON.stringify({ dir: fixture('fault'), url: `http://sm-fault.localhost/gql.html${fixed ? '?fixed' : ''}`, ready: 'body:has(h1:text-is("Hello, Priya")) li:text-is("Water the plants")',
    file: 'src/tasks.js', line: 3, busyHoldMs: 400, routes, probes }));
  const r = spawnSync(process.execPath, [BIN, 'fault', 'run', '--plan', 'plan.json'], { cwd, encoding: 'utf8' });
  return { cwd, status: r.status, stdout: r.stdout, stderr: r.stderr };
}

test('fault: a GraphQL page is drawn from routes named by operation, and each fault meets only the operation it is for', { skip }, () => {
  const before = gql(false, GQL_PROBES), after = gql(true, GQL_PROBES);
  try {
    const b = json(before), a = json(after);
    assert.equal(before.status, 1, before.stdout);
    assert.deepEqual(b.unmatched, []);
    assert.deepEqual(b.probes.map((/** @type {any} */ p) => p.status), ['ran', 'ran', 'ran', 'ran']);
    /** @param {string} name */
    const of = name => b.findings.filter((/** @type {any} */ f) => f.key.split('|')[2] === name).map((/** @type {any} */ f) => [f.rule, f.runtime.endpoint]);
    const [fail, refresh, add, search] = b.probes;
    // the failure aimed at the mutation met the mutation alone: the `Viewer` query sent with it was answered
    assert.deepEqual(fail.faulted, ['POST /graphql CreateOneTask']);
    assert.deepEqual(of('the mutation fails'), [['sm/runtime-stuck-busy', 'POST /graphql CreateOneTask']]);
    // a query is not a mutation: pressing Refresh twice holds nothing and reports nothing
    assert.equal(refresh.status, 'ran');
    assert.deepEqual(refresh.faulted, []);
    assert.match(refresh.note, /no request met the fault/);
    assert.deepEqual(of('refresh twice'), []);
    // the mutation pressed twice is sent twice
    assert.deepEqual(add.faulted, ['POST /graphql CreateOneTask']);
    assert.deepEqual(of('add twice'), [['sm/runtime-duplicate-mutation', 'POST /graphql CreateOneTask']]);
    // the two `Tasks` searches are a pair, though a `Viewer` request to the same path went out after each
    assert.deepEqual(search.faulted, ['POST /graphql Tasks']);
    assert.deepEqual(of('two searches'), [['sm/runtime-stale-view', 'POST /graphql Tasks']]);
    assert.match(b.findings.find((/** @type {any} */ f) => f.rule === 'sm/runtime-stale-view').message, /went back to "Palermo"/);
    assert.equal(b.findings.length, 3);
    // after the fixes the same four probes run and say nothing
    assert.equal(after.status, 0, after.stdout);
    assert.deepEqual(a.findings, []);
    assert.deepEqual(a.probes.map((/** @type {any} */ p) => p.status), ['ran', 'ran', 'ran', 'ran']);
    assert.deepEqual(a.unmatched, []);
  } finally { rmSync(before.cwd, { recursive: true, force: true }); rmSync(after.cwd, { recursive: true, force: true }); }
});

test('fault: an endpoint with no operation is every operation on the path, and one answer for the whole path does not draw the page', { skip }, () => {
  const wide = gql(false, [{ ...GQL_PROBES[0], name: 'everything fails', endpoint: 'POST /graphql' }]);
  const one = gql(false, [GQL_PROBES[0]], [{ match: 'POST /graphql', json: { data: { viewer: { name: 'Priya' } } } }]);
  const none = gql(false, [GQL_PROBES[0]], GQL_ROUTES.filter(r => r.op !== 'Viewer'));
  try {
    const w = json(wide);
    assert.deepEqual(w.probes[0].faulted.sort(), ['POST /graphql CreateOneTask', 'POST /graphql Viewer']);
    assert.ok(w.findings.some((/** @type {any} */ f) => f.rule === 'sm/runtime-unhandled-failure'), wide.stdout);
    // what a plan recorded before 23.9 does: `Tasks` is given the `Viewer` answer, the list is never drawn, and the probe says so
    const o = json(one);
    assert.equal(one.status, 2, one.stdout);
    assert.equal(o.probes[0].status, 'not-run');
    assert.deepEqual(o.findings, []);
    // an operation with no route is named in `unmatched`
    assert.deepEqual(json(none).unmatched, ['POST /graphql Viewer']);
  } finally { for (const r of [wide, one, none]) rmSync(r.cwd, { recursive: true, force: true }); }
});

test('fault: a probe whose steps do not run is not-run with the reason, and the run exits 2', { skip }, () => {
  const cwd = mkdtempSync(join(tmpdir(), 'sm-fault-'));
  try {
    const probes = [{ kind: 'fail-once', name: 'a button that is not there', trigger: [{ click: '#nope', timeout: 300 }] }, PROBES.stuck];
    writeFileSync(join(cwd, 'plan.json'), JSON.stringify({ dir: fixture('fault'), url: 'http://sm-fault.localhost/stuck.html', file: 'src/stuck.js', line: 7, busyHoldMs: 400, routes: ROUTES, probes }));
    const r = spawnSync(process.execPath, [BIN, 'fault', 'run', '--plan', 'plan.json'], { cwd, encoding: 'utf8' });
    const answer = JSON.parse(r.stdout);
    // exit 2 though the other probe ran and found its bug: a run with a probe that was not checked is not a pass and not just "1 finding"
    assert.equal(r.status, 2, r.stdout);
    assert.equal(answer.notRun, 1);
    assert.equal(answer.probes[0].status, 'not-run');
    assert.match(answer.probes[0].reason, /^the steps did not run with no fault: locator\.click: Timeout 300ms exceeded/);
    assert.equal(answer.probes[1].status, 'ran');
    assert.deepEqual(answer.findings.map((/** @type {any} */ f) => f.rule), ['sm/runtime-stuck-busy']);
    const text = spawnSync(process.execPath, [BIN, 'fault', 'run', '--plan', 'plan.json', '--format', 'text'], { cwd, encoding: 'utf8' });
    assert.equal(text.status, 2);
    assert.match(text.stdout, /^sm fault: 1 of 2 probes did not run, so it was not checked:\n {2}not-run {2}a button that is not there: the steps did not run with no fault: locator\.click: Timeout/);
    assert.match(text.stdout, /sm fault: 1 finding from 2 probes:/);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('fault: a route with an op or vars that is not a name or an object is a usage error', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'sm-fault-'));
  try {
    for (const route of [{ match: 'POST /graphql', op: 7 }, { match: 'POST /graphql', vars: 'q' }]) {
      writeFileSync(join(cwd, 'plan.json'), JSON.stringify({ dir: '.', routes: [route], probes: [{ kind: 'fail-once', trigger: [{ click: '#x' }] }] }));
      const r = spawnSync(process.execPath, [BIN, 'fault', 'run', '--plan', 'plan.json'], { cwd, encoding: 'utf8' });
      assert.equal(r.status, 2);
      assert.equal(JSON.parse(r.stdout).error.code, 'bad-plan');
    }
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
