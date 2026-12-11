// Spec 21.3.4: the real CLI on minimal versions of mined timer leaks (bench/recall, class `timer-leak`), each beside
// its fix, and look-alikes that must stay clean.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, remove, repo, sm } from './helpers.mjs';

const config = { schema: 1, include: ['*.tsx'], exclude: [] };

test('timer-leak: an interval no cleanup clears, a timeout that starts itself again, a delayed spinner not cleared on every way out, a timer in a ref; fixes and look-alikes are clean', () => {
  const root = repo({ 'cases.tsx': fixture('timer-leak', 'cases.tsx') }, { config });
  try {
    const r = sm(root, ['check', '--advice', 'cases.tsx']);
    const leaks = r.json.findings.filter((/** @type {any} */ f) => f.rule === 'sm/timer-leak');
    assert.deepEqual(leaks.map((/** @type {any} */ f) => f.key.replace(/^sm\/timer-leak\|cases\.tsx\|/, '').replace(/\|1$/, '')), [
      'Clock|interval:dropped',
      'Poll|interval:id',
      'Live|again:fetchData',
      'Loop|again:tick',
      'SaveButton.click|spinner:setIsLoading',
      'useIdle|unmount:timeout',
    ]);
    const by = (/** @type {string} */ part) => leaks.find((/** @type {any} */ f) => f.key.includes(part));
    assert.match(by('Clock').message, /the effect has no cleanup/);
    assert.match(by('Poll').message, /cleanup does not clear `id`/);
    assert.match(by('Poll').fix, /clearInterval\(id\)/);
    assert.match(by('Live').message, /after the await on line \d+\. The effect's cleanup clears `timeoutId`, but while that wait is out/);
    assert.match(by('Live').fix, /active = false/);
    assert.match(by('Loop').message, /the effect has no cleanup/);
    assert.match(by('SaveButton').message, /`clearTimeout\(timer\)` is not on every way out/);
    assert.match(by('SaveButton').fix, /finally/);
    assert.match(by('useIdle').message, /kept in `timeout\.current`, and no effect's cleanup clears it/);
    for (const f of leaks) assert.equal(f.level, LEVELS[f.key.split('|')[3].split(':')[0]], f.key);
  } finally { remove(root); }
});

// the level of each shape, from what was read on seven public apps (spec 21.3.4)
const LEVELS = { interval: 'advice', again: 'advice', spinner: 'advice', unmount: 'advice' };
