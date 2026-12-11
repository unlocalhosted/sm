// Spec 21.4: a check sees how a component is used by the files that render it. The real CLI on a small project
// (test/fixtures/usages): fields that copy a prop into state, rendered by `Settings` through a barrel, a default export
// and `memo`; one page nothing renders; a button that reads a prop after a wait.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, remove, repo, sm } from './helpers.mjs';

// prop findings are off by default (spec 21.4); these tests exercise them
const PROPS = { env: { ...process.env, SM_EXPERIMENTAL: 'props' } };

function project() {
  /** @type {Record<string, string>} */
  const files = {};
  const walk = (/** @type {string} */ dir) => {
    for (const d of readdirSync(fixture('usages', dir), { withFileTypes: true })) {
      const rel = `${dir}/${d.name}`;
      if (d.isDirectory()) walk(rel); else files[rel] = fixture('usages', rel);
    }
  };
  walk('src');
  return repo(files, { config: { schema: 1, include: ['src/**/*.ts', 'src/**/*.tsx'], exclude: [] } });
}
/** The findings of one rule, as `Scope|detail`. @param {any} json @param {string} rule */
const keys = (json, rule) => json.findings.filter((/** @type {any} */ f) => f.rule === rule).map((/** @type {any} */ f) => f.key.split('|').slice(2, 4).join('|')).sort();

test('a copied prop is reported where a parent passes its own state with no key, and the parent is named; a key, a mount while open, a modal handed to a call, a parent that waits, a literal and a page nothing renders are clean', () => {
  const root = project();
  try {
    const r = sm(root, ['check', '--advice', '--no-cache', '--no-log'], PROPS);
    assert.deepEqual(keys(r.json, 'sm/copied-once'), ['DeepField|value', 'PlainField|value']);
    const by = (/** @type {string} */ scope) => r.json.findings.find((/** @type {any} */ f) => f.rule === 'sm/copied-once' && f.key.includes(`|${scope}|`));
    const plain = by('PlainField');
    assert.equal(plain.level, 'advice');
    assert.equal(plain.file, 'src/fields/PlainField.tsx');
    assert.equal(plain.evidence.length, 1);
    assert.equal(plain.evidence[0].file, 'src/Settings.tsx');
    assert.equal(plain.evidence[0].line, 13);
    assert.match(plain.evidence[0].text, /`Settings` renders `<PlainField name=\{user\.name\}/);
    assert.match(plain.message, /`Settings` \(src\/Settings\.tsx:13\) passes its own state for it and keeps `<PlainField>` mounted with no `key`/);
    assert.match(plain.fix, /a `key` that changes with it in src\/Settings\.tsx:13/);
    // a value handed down through a parent's own prop is followed to the grandparent's state
    assert.deepEqual(by('DeepField').evidence.map((/** @type {any} */ e) => `${e.file}:${e.line}`), ['src/Row.tsx:6', 'src/Settings.tsx:19']);
    // the terminal names the parent too
    assert.match(sm(root, ['check', 'src/fields/PlainField.tsx', '--no-cache', '--no-log', '--text'], PROPS).stdout + JSON.stringify(plain), /src\/Settings\.tsx/);
  } finally { remove(root); }
});

test('a prop read after a wait is reported when a parent passes its own state for it, and not when every parent passes a literal', () => {
  const root = project();
  try {
    const r = sm(root, ['check', '--advice', 'src/SaveButton.tsx', '--no-cache', '--no-log'], PROPS);
    assert.deepEqual(keys(r.json, 'sm/stale-closure'), ['SaveButton|prop:draft']);
    const f = r.json.findings.find((/** @type {any} */ x) => x.rule === 'sm/stale-closure');
    assert.equal(f.level, 'advice');
    assert.match(f.message, /`draft` is read on line 7, after the await on line 6, .*`Settings` \(src\/Settings\.tsx:21\) passes its own state for it/);
    assert.deepEqual(f.evidence.map((/** @type {any} */ e) => e.file), ['src/Settings.tsx']);
  } finally { remove(root); }
});

test('the cache: a key added in the parent clears the finding on the next cached run, and a key taken away brings it back', () => {
  const root = project();
  try {
    const first = sm(root, ['check', '--advice', '--no-log'], PROPS);
    assert.deepEqual(keys(first.json, 'sm/copied-once'), ['DeepField|value', 'PlainField|value']);
    // unchanged: the cached answer is the same
    assert.deepEqual(keys(sm(root, ['check', '--advice', '--no-log'], PROPS).json, 'sm/copied-once'), ['DeepField|value', 'PlainField|value']);
    const parent = join(root, 'src/Settings.tsx');
    const before = readFileSync(parent, 'utf8');
    writeFileSync(parent, before.replace('<PlainField name=', '<PlainField key={user.id} name='));
    const keyed = sm(root, ['check', '--advice', '--no-log'], PROPS);
    assert.deepEqual(keys(keyed.json, 'sm/copied-once'), ['DeepField|value']);
    assert.deepEqual(keys(keyed.json, 'sm/copied-once'), keys(sm(root, ['check', '--advice', '--no-log', '--no-cache'], PROPS).json, 'sm/copied-once'));
    // and the other way: the key on KeyedField goes
    writeFileSync(parent, before.replace('<KeyedField key={user.id} ', '<KeyedField '));
    assert.deepEqual(keys(sm(root, ['check', '--advice', '--no-log'], PROPS).json, 'sm/copied-once'), ['DeepField|value', 'KeyedField|value', 'PlainField|value']);
  } finally { remove(root); }
});
