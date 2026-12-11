// Spec 21.3.1: the real CLI on components that copy a prop or a hook's answer into their own state once. The bugs are
// small versions of cal.com's ProfileView (52959fe) and a config value copied before it loads; each fix beside them
// is clean, and so are the look-alikes (a prop copied by a field, which is most often mounted fresh; a starting value
// handed over on purpose; a constant, a ref, a copy nobody edits).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, remove, repo, sm } from './helpers.mjs';

const config = { schema: 1, include: ['*.tsx'], exclude: [] };

test('copied-once: a form and a state that take their value at mount and never again; the fixes and the look-alikes are clean', () => {
  const root = repo({ 'cases.tsx': fixture('copied-once', 'cases.tsx') }, { config });
  try {
    const r = sm(root, ['check', '--advice', 'cases.tsx']);
    const mine = r.json.findings.filter((/** @type {any} */ f) => f.rule === 'sm/copied-once');
    assert.deepEqual(mine.map((/** @type {any} */ f) => f.key).sort(), [
      'sm/copied-once|cases.tsx|ProfileView|form:formMethods|1',
      'sm/copied-once|cases.tsx|UnitPicker|unit|1',
    ]);
    assert.deepEqual(mine.map((/** @type {any} */ f) => `${f.key.split('|')[2]} ${f.level}`).sort(), ['ProfileView advice', 'UnitPicker advice']);
    const by = (/** @type {string} */ scope) => mine.find((/** @type {any} */ f) => f.key.includes(`|${scope}|`));
    assert.match(by('ProfileView').message, /copies `user` \(from `useQuery\(\)`\) into the form's default values once, when it mounts/);
    assert.match(by('ProfileView').message, /unless its parent remounts it with a `key`/);
    assert.match(by('ProfileView').fix, /reset\(…\), \[user\]/);
    assert.match(by('UnitPicker').fix, /give `<UnitPicker>` a `key`/);
  } finally { remove(root); }
});
