// sm/impure-updater: an updater that does something which is not the same when React runs it twice. The real CLI on one
// small component; the levels and lines are output other tools read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, remove, repo, sm } from './helpers.mjs';

test('impure-updater: an append inside an updater is an error, a report is advice, and a sound or what gives the same result twice is not reported', () => {
  const root = repo({ 'feed.tsx': fixture('updater', 'feed.tsx') }, { config: { schema: 1, include: ['*.tsx'], exclude: [] } });
  try {
    const c = sm(root, ['check', '--no-cache', '--advice']);
    const found = c.json.findings.filter((/** @type {any} */ f) => f.rule === 'sm/impure-updater').map((/** @type {any} */ f) => [f.line, f.level]);
    assert.deepEqual(found, [[9, 'error'], [11, 'advice']], c.stdout);
  } finally { remove(root); }
});
