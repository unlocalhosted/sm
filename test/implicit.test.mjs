// Spec 3.10 and 15: state without a table blocks (sm/implicit-machine); a declared machine is model-checked by everystate,
// and a late answer that can move a state it does not belong to blocks (sm/stale-answer). The real CLI on one upload class,
// before a table, with one, and with one whose cancel forgets to change the token.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, remove, repo, sm } from './helpers.mjs';

const F = (/** @type {string} */ name) => fixture('implicit', 'upload', name);

test('implicit-machine: a string phase and a boolean held across an await, each a finding; declared, clean', () => {
  const root = repo({ 'upload.js': F('before.js') });
  try {
    const r = sm(root, ['check', '--advice', 'upload.js']);
    assert.equal(r.code, 1);
    assert.deepEqual(r.json.findings.map(f => [f.rule, f.key]), [
      ['sm/implicit-machine', 'sm/implicit-machine|upload.js|Upload|phase:#status|1'],
      ['sm/implicit-machine', 'sm/implicit-machine|upload.js|Upload|latch:#busy|1'],
      // spec 21.1: a failed fetch leaves both set; the table (after.js) does not change that, its finally-less send does
      ['sm/stuck-wait', 'sm/stuck-wait|upload.js|Upload.send|#status|1'],
      ['sm/stuck-wait', 'sm/stuck-wait|upload.js|Upload.send|#busy|1'],
      // spec 25: the drafted table reaches the model, which finds that \`cancel\` while the upload is out is undone by its answer
      ['sm/stale-answer', 'sm/stale-answer|.state/machines/upload-status.json|machine:upload-status|upload-status|1'],
    ]);
    assert.match(r.json.findings[0].message, /`Upload.#status` is a machine without a table: it holds `done`, `idle`, `sending`/);
  } finally { remove(root); }
  const fixed = repo({ 'upload.js': F('after.js') });
  try {
    const r = sm(fixed, ['check', '--advice', 'upload.js']);
    assert.equal(r.code, 0, r.stdout);
    assert.deepEqual(r.json.findings, []);
    const p = sm(fixed, ['prove']);
    assert.equal(p.code, 0, p.stdout);
    assert.deepEqual(p.json.results.map(x => [x.id, x.status, x.answers, x.bumps]), [['upload', 'kept', ['sent'], ['cancel', 'send', 'sent']]]);
  } finally { remove(fixed); }
});

test('stale-answer: cancel keeps the token, so the late answer lands in done; check and prove both say how', () => {
  const root = repo({ 'upload.js': F('racy.js') });
  try {
    const r = sm(root, ['check', '--advice', 'upload.js']);
    assert.equal(r.code, 1);
    assert.deepEqual(r.json.findings.map(f => f.rule), ['sm/stale-answer']);
    assert.equal(r.json.findings[0].message, 'A late answer can move `upload` from a state it does not belong to: starts in `idle`; `send` in `idle` → `sending`; `cancel` in `sending` → `idle`; `resume` in `idle` → `done`; the late send answer `sent` lands in `done`, which it does not belong to, and is taken there as if it were new.');
    const p = sm(root, ['prove', 'upload']);
    assert.equal(p.code, 1);
    assert.deepEqual(p.json.results[0].checks.map(c => [c.name, c.status]), [['noLateMove', 'broken']]);
    assert.equal(sm(root, ['check', '--advice', 'upload.js', '--no-prove']).code, 0, '--no-prove skips the model');
  } finally { remove(root); }
});

test('queue: writes inside the owner queue and a counter bracket need no token; a timer write outside the queue does', () => {
  const root = repo({ 'store.ts': fixture('queue', 'store', 'store.ts'), '.state/machines/store.json': fixture('queue', 'store', 'store.json') });
  try {
    const r = sm(root, ['check', '--advice', 'store.ts']);
    assert.equal(r.code, 1, r.stdout);
    assert.deepEqual(r.json.findings.map(f => [f.rule, f.key]), [['sm/flight-check', 'sm/flight-check|store.ts|Store.tick|count|1']]);
  } finally { remove(root); }
});

test('implicit-machine: a numbered phase is a machine; a counter is not', () => {
  const src = `export class Tour {
  #step = 0;
  #seen = 0;
  next() { if (this.#step === 0) this.#step = 1; else if (this.#step === 1) this.#step = 2; this.#seen++; }
  back() { this.#step = 0; }
  done() { return this.#seen > 3; }
}
`;
  const root = repo({ 'tour.js': { text: src } });
  try {
    const r = sm(root, ['check', '--advice', 'tour.js']);
    assert.deepEqual(r.json.findings.map(f => [f.rule, f.key]), [['sm/implicit-machine', 'sm/implicit-machine|tour.js|Tour|phase:#step|1']]);
    assert.equal(r.json.findings[0].message, '`Tour.#step` is a numbered machine without a table: it holds `0`, `1`, `2`, is written from 3 places and steered on by comparing it with `0`, `1`.');
  } finally { remove(root); }
});

test('implicit-machine: flags kept in an object (directly or through an alias) are a machine; one method toggling one is not', () => {
  const src = `export class Step {
  #rn = null;
  #el = null;
  plan() { this.#rn = { plan: 1, open: false, busy: false }; }
  open() { this.#rn.open = true; }
  close() { const rn = this.#rn; rn.open = false; }
  async go() { const rn = this.#rn; if (!rn || rn.busy) return; rn.busy = true; await fetch('/'); rn.busy = false; }
  html() { return this.#rn?.open ? 'open' : 'closed'; }
  flash() { this.#el.hidden = false; this.#el.hidden = true; if (this.#el.hidden) return; }
}
`;
  const root = repo({ 'step.js': { text: src } });
  try {
    const r = sm(root, ['check', '--advice', 'step.js']);
    assert.deepEqual(r.json.findings.map(f => f.key), ['sm/implicit-machine|step.js|Step|nested:#rn:open|1']);
    assert.match(r.json.findings[0].message, /^`Step\.#rn` keeps a machine in its object: `\.open` is set from 2 methods and steered on\.$/);
  } finally { remove(root); }
});

test('owner-unused: a machine whose class nothing creates, in a file the repo uses, is advice; created once, it is not', () => {
  const lamp = `/** @machine */
export const LAMP = { id: 'lamp', owner: 'Lamp', field: '#phase', initial: 'off', states: { off: { on: { flip: 'on' } }, on: { on: { flip: 'off' } } } };
export class Lamp {
  #phase = LAMP.initial;
  #send(event) { const next = LAMP.states[this.#phase]?.on?.[event]; if (next) this.#phase = next; return !!next; }
  flip() { this.#send('flip'); }
}
`;
  // lamp.js is used (its LAMP table is imported), the Lamp class never is
  const root = repo({ 'lamp.js': { text: lamp }, 'app.js': { text: "import { LAMP } from './lamp.js';\nexport const first = LAMP.initial;\n" } });
  try {
    const r = sm(root, ['check', '--advice']);
    assert.equal(r.code, 0, 'advice never blocks');
    assert.deepEqual(r.json.findings.map(f => [f.rule, f.level, f.message]), [['sm/owner-unused', 'advice', 'Nothing in the code creates `Lamp` (no `new Lamp`), so machine `lamp` describes code that never runs.']]);
  } finally { remove(root); }
  const used = repo({ 'lamp.js': { text: lamp }, 'app.js': { text: "import { Lamp } from './lamp.js';\nexport const lamp = new Lamp();\n" } });
  try { assert.deepEqual(sm(used, ['check', '--advice']).json.findings, []); } finally { remove(used); }
});
