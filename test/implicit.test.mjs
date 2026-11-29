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
    const r = sm(root, ['check', 'upload.js']);
    assert.equal(r.code, 1);
    assert.deepEqual(r.json.findings.map(f => [f.rule, f.key]), [
      ['sm/implicit-machine', 'sm/implicit-machine|upload.js|Upload|phase:#status|1'],
      ['sm/implicit-machine', 'sm/implicit-machine|upload.js|Upload|latch:#busy|1'],
    ]);
    assert.match(r.json.findings[0].message, /`Upload.#status` is a machine without a table: it holds `done`, `idle`, `sending`/);
  } finally { remove(root); }
  const fixed = repo({ 'upload.js': F('after.js') });
  try {
    const r = sm(fixed, ['check', 'upload.js']);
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
    const r = sm(root, ['check', 'upload.js']);
    assert.equal(r.code, 1);
    assert.deepEqual(r.json.findings.map(f => f.rule), ['sm/stale-answer']);
    assert.equal(r.json.findings[0].message, 'A late answer can move `upload` from a state it does not belong to: starts in `idle`; `send` in `idle` → `sending`; `cancel` in `sending` → `idle`; `resume` in `idle` → `done`; the late send answer `sent` lands in `done`, which it does not belong to, and is taken there as if it were new.');
    const p = sm(root, ['prove', 'upload']);
    assert.equal(p.code, 1);
    assert.deepEqual(p.json.results[0].checks.map(c => [c.name, c.status]), [['noLateMove', 'broken']]);
    assert.equal(sm(root, ['check', 'upload.js', '--no-prove']).code, 0, '--no-prove skips the model');
  } finally { remove(root); }
});

test('queue: writes inside the owner queue and a counter bracket need no token; a timer write outside the queue does', () => {
  const root = repo({ 'store.ts': fixture('queue', 'store', 'store.ts'), '.state/machines/store.json': fixture('queue', 'store', 'store.json') });
  try {
    const r = sm(root, ['check', 'store.ts']);
    assert.equal(r.code, 1, r.stdout);
    assert.deepEqual(r.json.findings.map(f => [f.rule, f.key]), [['sm/flight-check', 'sm/flight-check|store.ts|Store.tick|count|1']]);
  } finally { remove(root); }
});
