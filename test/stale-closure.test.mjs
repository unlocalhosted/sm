// Spec 21.3.2: the real CLI on minimal versions of mined stale-closure bugs (bench/recall), each beside its fix, and
// two look-alikes that must stay clean.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, remove, repo, sm } from './helpers.mjs';

const config = { schema: 1, include: ['*.tsx'], exclude: [] };

test('stale-closure: a state read after a wait, a setter worked out from the old value, an updater run on it; fixes and look-alikes are clean', () => {
  const root = repo({ 'cases.tsx': fixture('stale-closure', 'cases.tsx') }, { config });
  try {
    const r = sm(root, ['check', '--advice', 'cases.tsx']);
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

test('stale-closure, the set shape wider: one step away, a toggle, a copied Set, a listener added once, a class, a Zustand action; fixes and look-alikes are clean', () => {
  const root = repo({ 'wider.tsx': fixture('stale-closure', 'wider.tsx') }, { config });
  try {
    const r = sm(root, ['check', '--advice', 'wider.tsx']);
    const stale = r.json.findings.filter((/** @type {any} */ f) => f.rule === 'sm/stale-closure');
    assert.deepEqual(stale.map((/** @type {any} */ f) => f.key.replace(/^sm\/stale-closure\|wider\.tsx\|/, '').replace(/\|1$/, '')).sort(), [
      'Feed.onMessage|set:messages',
      'Gallery.addTaken|set:items',
      'Gallery.add|class:items',
      'Hop.add|set:files',
      'Menu|set:open',
      'Picked.pick|set:picked',
      'Toggle.flip|set:open',
      'useCart.add|set:items',
    ]);
    // a class that reads `this.state` after the wait has the state of that moment: advice; everything else is an error
    assert.deepEqual(stale.filter((/** @type {any} */ f) => f.level !== 'error').map((/** @type {any} */ f) => f.key.split('|')[2]), ['Gallery.add']);
    const by = (/** @type {string} */ part) => stale.find((/** @type {any} */ f) => f.key.includes(part));
    assert.match(by('Feed.onMessage').message, /after the `on` that keeps this function/);
    assert.match(by('Gallery.add|').message, /^`this\.setState\(…\)` on line \d+ runs after the await on line \d+ .* from `this\.state\.items`/);
    assert.match(by('Gallery.addTaken|').message, /taken from `this\.state` before the wait/);
    assert.match(by('Gallery.addTaken|').fix, /this\.setState\(state =>/);
    assert.match(by('useCart.add').message, /`get\(\)` gave before the wait/);
    assert.match(by('useCart.add').fix, /set\(state =>/);
  } finally { remove(root); }
});
