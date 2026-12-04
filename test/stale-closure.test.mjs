// Spec 21.3.2: the real CLI on minimal versions of mined stale-closure bugs (bench/recall), each beside its fix, and
// two look-alikes that must stay clean.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, remove, repo, sm } from './helpers.mjs';

const config = { schema: 1, include: ['*.tsx'], exclude: [] };

test('stale-closure: a state read after a wait, a setter worked out from the old value, an updater run on it; fixes and look-alikes are clean', () => {
  const root = repo({ 'cases.tsx': fixture('stale-closure', 'cases.tsx') }, { config });
  try {
    const r = sm(root, ['check', 'cases.tsx']);
    const stale = r.json.findings.filter((/** @type {any} */ f) => f.rule === 'sm/stale-closure');
    assert.deepEqual(stale.map((/** @type {any} */ f) => f.key.replace(/^sm\/stale-closure\|cases\.tsx\|/, '').replace(/\|1$/, '')).sort(), [
      'Editor.run|read:snippetId',
      'Ticker|set:count',
      'Uploads.add|set:files',
      'usePersisted|updater:stored',
    ]);
    const by = (/** @type {string} */ part) => stale.find((/** @type {any} */ f) => f.key.includes(part));
    assert.match(by('read:snippetId').message, /^`snippetId` is read on line \d+, after the await on line \d+, .* if `setSnippetId` \(line \d+\) changes it while the wait is out/);
    assert.match(by('read:snippetId').fix, /ref .* or take it before the wait/);
    assert.match(by('set:files').message, /after the await on line \d+ .* is overwritten/);
    assert.match(by('set:files').fix, /`setFiles\(prev => …\)`/);
    assert.match(by('set:count').message, /after the `setInterval`/);
    assert.match(by('updater:stored').message, /^`value\(stored\)` works out the next value/);
  } finally { remove(root); }
});
