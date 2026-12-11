// Several machines per owner and function-scoped owners (spec 14). Every test runs the real CLI on a temp root holding
// fixtures cut from plumb's engine (`Session`) and Vite host (`plumb()`), or constructed in-file owners.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, lineOf, remove, repo, sm } from './helpers.mjs';

const F = (/** @type {string[]} */ ...p) => fixture('owners', ...p);
const SIDECAR = (/** @type {string} */ id) => `.state/machines/${id}.json`;
const brief = (/** @type {any} */ f) => [f.rule, f.level, f.file, f.line, f.machine, f.key];

// ---------- 14.1 several machines per owner ----------

test('owners: Session split into two sidecars, the worker lifecycle and the transaction: both bind, one token advice for the owner, every write fits; a third sidecar on a bound field is field-shared and unbound', () => {
  const code = F('engine-split', 'engine.ts');
  const root = repo({ 'engine.ts': code, [SIDECAR('engine-worker')]: F('engine-split', 'engine-worker.json'), [SIDECAR('engine-transaction')]: F('engine-split', 'engine-transaction.json') });
  try {
    const r = sm(root, ['check', '--advice']);
    assert.equal(r.code, 0, r.stdout);
    assert.deepEqual(r.json.findings.map(brief), [
      ['sm/machine-token-missing', 'advice', SIDECAR('engine-transaction'), 4, 'engine-transaction', 'sm/machine-token-missing|.state/machines/engine-transaction.json|machine:engine-transaction||1'],
    ], 'the token is the owner\'s: said once, at the first of its machines, not once per sidecar');
    assert.equal(r.json.findings[0].message, '`Session` has async work but no flight token.');
    assert.deepEqual(r.json.summary, { advice: 1, error: 0 });
    const list = sm(root, ['list']).json;
    assert.deepEqual(list.machines.map(m => [m.id, m.owner, m.function, m.states]), [
      ['engine-transaction', 'Session', null, ['applying', 'idle']],
      ['engine-worker', 'Session', null, ['closed', 'lost', 'running', 'starting']],
    ], 'one owner, two machines, each listed');
    assert.deepEqual(list.invalid, []);
    assert.deepEqual(sm(root, ['gaps']).json.findings, [], 'both tables close: every state has a way home');
    assert.deepEqual(sm(root, ['on', 'engine-transaction', 'applying', 'apply']).json.to, 'applying', 'the overlap the engine allows is a row of the transaction table');
    assert.deepEqual(sm(root, ['paths', 'engine-worker', 'starting']).json.path, [{ event: 'exited', from: 'running', to: 'lost' }, { event: 'inputsChanged', from: 'lost', to: 'starting' }]);
    assert.equal(r.stdout, sm(root, ['check', '--advice', '--no-cache']).stdout, 'byte-identical without the cache');
    assert.equal(r.stdout, sm(root, ['check', '--advice']).stdout, 'byte-identical from the cache');
    // A third sidecar that binds `transaction` and `closed` again: the later machine (by file name) is refused, the first two keep their binding.
    copyFileSync(F('engine-split', 'transaction-dup.json'), join(root, SIDECAR('transaction-dup')));
    const dup = sm(root, ['check', '--advice']);
    assert.equal(dup.code, 1);
    assert.deepEqual(dup.json.findings.filter(f => f.rule === 'sm/machine-field-shared').map(f => [f.file, f.key, f.message]), [
      [SIDECAR('transaction-dup'), 'sm/machine-field-shared|.state/machines/transaction-dup.json|machine:transaction-dup|transaction|1', "`transaction` is bound by `engine-transaction` and `transaction-dup`; a field holds one machine's state."],
      [SIDECAR('transaction-dup'), 'sm/machine-field-shared|.state/machines/transaction-dup.json|machine:transaction-dup|closed|1', "`closed` is bound by `engine-worker` and `transaction-dup`; a field holds one machine's state."],
    ]);
    assert.equal(dup.json.findings.find(f => f.rule === 'sm/machine-field-shared').fix, 'Bind each machine to its own field: one phase (or one set of flags) per concern.');
    assert.equal(dup.json.findings.filter(f => f.machine === 'transaction-dup' && f.file === 'engine.ts').length, 0, 'the refused machine is not bound: no lint runs for it');
    assert.equal(dup.json.findings.filter(f => f.rule === 'sm/machine-owner-duplicate').length, 0, 'owner-duplicate is retired');
    assert.equal(sm(root, ['show', 'transaction-dup']).code, 0, 'a binding error leaves the table answerable');
  } finally { remove(root); }
});

test('owners: two in-file machines on one class, each with its own send: writes are attributed by field, events by send, and a flight-check finding names the machine whose field moved', () => {
  const code = F('two-in-file', 'before.js');
  const root = repo({ 'lamp.js': code });
  try {
    const r = sm(root, ['check', '--advice']);
    assert.equal(r.code, 1, r.stdout);
    assert.deepEqual(r.json.findings.map(brief), [
      ['sm/single-writer', 'error', 'lamp.js', lineOf(code, "if (next === 'dim') this.#phase = 'off';"), 'lamp', 'sm/single-writer|lamp.js|Lamp.#sendB|#phase|1'],
      ['sm/known-event', 'error', 'lamp.js', lineOf(code, "brighten() { return this.#sendA('brighten'); }"), 'lamp', 'sm/known-event|lamp.js|Lamp.brighten|brighten|1'],
      ['sm/flight-check', 'error', 'lamp.js', lineOf(code, "this.#glow = 'dim';"), 'lamp-b', 'sm/flight-check|lamp.js|Lamp.fade|#glow|1'],
      ['sm/single-writer', 'error', 'lamp.js', lineOf(code, "this.#glow = 'dim';"), 'lamp-b', 'sm/single-writer|lamp.js|Lamp.fade|#glow|1'],
    ]);
    const [writer, event, flight] = r.json.findings;
    assert.equal(writer.message, '`#phase` is written outside `#sendA`.', "lamp-b's send writing lamp's field is lamp's finding");
    assert.equal(event.message, "`#sendA('brighten')`: no state handles `brighten` (events: `close`, `toggle`).", "lamp-b's event sent through lamp's send is lamp's finding");
    assert.equal(flight.message, '`#glow` is written after an await with no check that this run is still current.');
    assert.equal(r.stdout, sm(root, ['check', '--advice', '--no-cache']).stdout);
    copyFileSync(F('two-in-file', 'after.js'), join(root, 'lamp.js'));
    const fixed = sm(root, ['check', '--advice']);
    assert.deepEqual([fixed.code, fixed.json.findings], [0, []]);
    assert.deepEqual(sm(root, ['list']).json.machines.map(m => [m.id, m.owner, m.field, m.send ?? null]), [['lamp', 'Lamp', '#phase', null], ['lamp-b', 'Lamp', '#glow', null]]);
    assert.deepEqual(sm(root, ['show', 'lamp-b']).json.machine.send, '#sendB');
  } finally { remove(root); }
});

// ---------- 14.2 function-scoped owners ----------

test("owners: the Vite hold as a sidecar on plumb()'s closure variable `held`: binds, lists with its function, answers paths; a copy with `held` hoisted out of the function has no field to bind", () => {
  const code = F('vite-hold', 'vite.ts');
  const root = repo({ 'vite.ts': code, [SIDECAR('vite-hold')]: F('vite-hold', 'vite-hold.json') });
  try {
    const r = sm(root, ['check', '--advice']);
    assert.equal(r.code, 0, r.stdout);
    assert.deepEqual(r.json.findings.map(brief), [
      ['sm/machine-token-missing', 'advice', SIDECAR('vite-hold'), 4, 'vite-hold', 'sm/machine-token-missing|.state/machines/vite-hold.json|machine:vite-hold||1'],
    ]);
    assert.equal(r.json.findings[0].message, '`plumb()` has async work but no flight token.', 'the owner is named as a function');
    const list = sm(root, ['list']).json;
    assert.deepEqual(list.machines.map(m => [m.id, m.owner, m.function, m.code, m.states]), [['vite-hold', 'module', 'plumb', 'vite.ts', ['holding', 'idle']]]);
    const show = sm(root, ['show', 'vite-hold']).json.machine;
    assert.deepEqual([show.function, show.flags, show.field, show.token], ['plumb', ['held'], null, null]);
    assert.deepEqual(sm(root, ['paths', 'vite-hold', 'holding']).json.path, [{ event: 'start', from: 'idle', to: 'holding' }]);
    assert.equal(sm(root, ['on', 'vite-hold', 'holding', 'start']).json.to, 'holding', 'a second start while holding releases the first: the table says so');
    assert.equal(sm(root, ['on', 'vite-hold', 'idle', 'end']).json.result, 'ignored');
    assert.deepEqual(sm(root, ['gaps']).json.findings, []);
    assert.equal(r.stdout, sm(root, ['check', '--advice', '--no-cache']).stdout);
    copyFileSync(F('vite-hold', 'vite-nolet.ts'), join(root, 'vite.ts'));
    const hoisted = sm(root, ['check', '--advice']);
    assert.equal(hoisted.code, 1);
    const missing = hoisted.json.findings.find(f => f.rule === 'sm/machine-field-missing');
    assert.deepEqual([missing.file, missing.message, missing.fix], [SIDECAR('vite-hold'), '`plumb()` has no field `held`.', 'Fix `binding.flags` in .state/machines/vite-hold.json: it names a field the owner declares.'],
      'a `let` outside the function is not the function\'s state');
    assert.equal(sm(root, ['show', 'vite-hold']).code, 0, 'the table still answers');
  } finally { remove(root); }
});

test('owners: the in-file form on a function owner: send is a nested function, a write outside it is single-writer with the function scope, every shadowing form is another variable, a send after an await is flight-check', () => {
  const code = F('function-in-file', 'before.js');
  const root = repo({ 'plumb.js': code });
  try {
    const r = sm(root, ['check', '--advice']);
    assert.equal(r.code, 1, r.stdout);
    assert.deepEqual(r.json.findings.map(brief), [
      ['sm/single-writer', 'error', 'plumb.js', lineOf(code, "const releaseHeld = () => { mode = 'idle'; };"), 'hold', 'sm/single-writer|plumb.js|plumb.releaseHeld|mode|1'],
      ['sm/flight-check', 'error', 'plumb.js', lineOf(code, "    send('end');"), 'hold', 'sm/flight-check|plumb.js|plumb.refresh|send|1'],
    ], 'the parameter, block let, catch param, inner function and the top-level let of the same name are not writes');
    assert.equal(r.json.findings[0].message, '`mode` is written outside `send`.');
    assert.equal(r.json.findings[0].fix, "Call `send('idle')` instead; add `idle` to the states that accept it if it is missing.");
    assert.equal(r.json.findings[1].message, '`send` (which writes `mode`) is called after an await with no check that this run is still current.');
    assert.deepEqual(sm(root, ['list']).json.machines.map(m => [m.id, m.owner, m.function, m.field]), [['hold', 'module', 'plumb', 'mode']]);
    assert.equal(r.stdout, sm(root, ['check', '--advice', '--no-cache']).stdout);
    copyFileSync(F('function-in-file', 'after.js'), join(root, 'plumb.js'));
    const fixed = sm(root, ['check', '--advice']);
    assert.deepEqual([fixed.code, fixed.json.findings], [0, []]);
    copyFileSync(F('function-in-file', 'class-owner.js'), join(root, 'plumb.js'));
    const cls = sm(root, ['check', '--advice']);
    assert.deepEqual(cls.json.findings.map(f => [f.rule, f.message, f.fix]), [['sm/machine-binding-shape', "`function` goes with `owner: 'module'`; `Lamp` is a class.", "Set `owner` to `'module'`, or bind the class without `function`."]]);
    assert.deepEqual([cls.code, sm(root, ['show', 'lamp']).json.error.code], [1, 'unknown-machine'], 'a table error: the machine is invalid');
  } finally { remove(root); }
});

test('owners: a function the file does not declare at its top level is owner-missing, named as a function', () => {
  const root = repo({ 'plumb.js': { text: "/** @machine */\nexport const HOLD = { id: 'hold', owner: 'module', function: 'mount', field: 'mode', initial: 'idle', states: { idle: { on: { start: 'idle' } } } };\nexport function plumb() { let mode = 'idle'; return mode; }\n" } });
  try {
    const r = sm(root, ['check', '--advice']);
    assert.deepEqual(r.json.findings.map(f => [f.rule, f.line, f.key, f.message, f.fix]), [
      ['sm/machine-owner-missing', 2, 'sm/machine-owner-missing|plumb.js|machine:hold|mount()|1', 'Owner `mount()` is not declared in this file.', "Put the machine in the function's file, or fix `function`."],
    ]);
  } finally { remove(root); }
});
