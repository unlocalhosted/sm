// Spec 21 and 18.3: the real CLI on components that each carry one order-of-events bug, beside the same component
// done right; and the values that look like machines but have no history. The shapes come from Twenty, cal.com and
// two of the owner's apps (bench/precision), written fresh here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, remove, repo, sm } from './helpers.mjs';

const config = { schema: 1, include: ['*.tsx'], exclude: [] };

test('bugs with no table: a wait that a failure leaves set, a cancel undone by a late answer, an effect whose old answer lands last, a timer cut short; each fixed twin is clean', () => {
  const root = repo({ 'cases.tsx': fixture('bugs', 'cases.tsx') }, { config });
  try {
    const r = sm(root, ['check', 'cases.tsx']);
    assert.equal(r.code, 1);
    const found = r.json.findings.map((/** @type {any} */ f) => f.key.replace(/^(sm\/[a-z-]+)\|cases\.tsx\|/, '$1 ').replace(/\|1$/, ''));
    assert.deepEqual(found.sort(), [
      'sm/effect-race Profile|user',
      'sm/effect-race Profile3.run|user',
      'sm/implicit-machine Loader|phase:status',
      'sm/implicit-machine Loader2|phase:status',
      'sm/implicit-machine Steps|phase:stage',
      'sm/late-answer Loader.go|status',
      'sm/stuck-wait Loader2.go|status',
      'sm/stuck-wait Save.onClick|saving',
      'sm/stuck-wait Save4.onClick|saving',
      'sm/timer-overlap Copy.copy|copied',
      'sm/double-submit module.Pay|onClick:pay(…)',
      'sm/double-submit module.Order|onClick:place(…)',
    ].sort());
    const by = (/** @type {string} */ rule) => r.json.findings.find((/** @type {any} */ f) => f.rule === rule);
    assert.match(by('sm/stuck-wait').message, /if `save\(…\)` fails, `saving` stays `true`/);
    assert.match(by('sm/late-answer').message, /^If `cancel` moves `status` to `'idle'` while the await on line \d+ is out, the answer still lands and moves it to `'done'`/);
    assert.match(by('sm/effect-race').message, /^When `id` changes while this effect's request is out/);
    assert.match(by('sm/timer-overlap').message, /within 1500 ms/);
    assert.match(by('sm/double-submit').message, /^Pressing `<button>` again before `pay\(…\)` answers sends it again/);
  } finally { remove(root); }
});

test('a class flag held across a request: stuck when the request fails or an early return skips the release; clean with a finally', () => {
  const root = repo({ 'server.ts': fixture('bugs', 'server.ts') }, { config: { schema: 1, include: ['*.ts'], exclude: [] } });
  try {
    const r = sm(root, ['check', 'server.ts']);
    const stuck = r.json.findings.filter((/** @type {any} */ f) => f.rule === 'sm/stuck-wait');
    assert.deepEqual(stuck.map((/** @type {any} */ f) => f.key), ['sm/stuck-wait|server.ts|Poller.tick|running|1', 'sm/stuck-wait|server.ts|Finder.search|searching|1']);
    assert.match(stuck[0].message, /if `this\.client\.send\(…\)` fails, `running` stays `true` for the life of the object/);
    assert.match(stuck[1].message, /the `return` on line \d+ leaves before it is put back/);
  } finally { remove(root); }
});

