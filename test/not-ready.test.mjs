// Spec 21.3.3: the real CLI on minimal versions of mined order-race bugs (bench/recall), each beside its fix, and on
// calls nobody waits for that are fine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { fixture, lineOf, remove, repo, sm } from './helpers.mjs';

const config = { schema: 1, include: ['*.ts'], exclude: [] };
const run = (/** @type {string} */ name) => {
  const root = repo({ [name]: fixture('not-ready', name) }, { config });
  try { return sm(root, ['check', '--advice', name, '--no-cache', '--no-log']).json.findings.filter((/** @type {any} */ f) => f.rule === 'sm/not-ready'); } finally { remove(root); }
};

test('not-ready: a step started and not waited for, then its result read; the mined shapes, a callback per item and an object store are each reported at the call', () => {
  const found = run('before.ts');
  assert.deepEqual(found.map((/** @type {any} */ f) => f.key).sort(), [
    'sm/not-ready|before.ts|Documents.publish|this.refetch:this.ordered|1',
    'sm/not-ready|before.ts|Library.importFrom|this.load:this.items|1',
    'sm/not-ready|before.ts|Session.boot|this.fetch:this.user|1',
    'sm/not-ready|before.ts|openFirst|loadChannel:cache.channels|1',
    'sm/not-ready|before.ts|open|this.load:this.lines|1',
    'sm/not-ready|before.ts|saveAll|drafts.forEach:saved|1',
  ]);
  assert.ok(found.every((/** @type {any} */ f) => f.level === 'advice'));
  assert.match(found.find((/** @type {any} */ f) => f.key.includes('saveAll')).message, /^`drafts\.forEach\(…\)` starts an async callback for each item and waits for none of them/);
  const boot = found.find((/** @type {any} */ f) => f.key.includes('Session.boot'));
  const file = fixture('not-ready', 'before.ts');
  assert.equal(boot.line, lineOf(file, 'void this.fetch();'));
  assert.match(boot.message, /^`this\.fetch\(…\)` is started here and not waited for\. It sets `this\.user` only after its own await/);
  assert.match(boot.message, new RegExp(`line ${lineOf(file, "redirect('/login')")} reads \`this\\.user\``));
  assert.match(boot.fix, /^`await this\.fetch\(…\)` before line \d+, or move the step that reads `this\.user` into its `\.then`\.$/);
});

test('not-ready: the fixes are clean', () => {
  assert.deepEqual(run('after.ts'), []);
});

test('not-ready: fire-and-forget, a voided analytics call, a flag set before the first await, a value the caller sets itself, a later callback, a voided call with its reason, a timer and a router push all stay clean', () => {
  assert.deepEqual(run('lookalikes.ts'), []);
});

// ── the step is another object's, in another file (spec 21.3.3, "Another object's step")
const far = (/** @type {string} */ name) => {
  const root = repo(Object.fromEntries(readdirSync(fixture('not-ready', 'far', name)).map(f => [f, fixture('not-ready', 'far', name, f)])), { config });
  try { return sm(root, ['check', '--advice', '--no-cache', '--no-log']).json.findings.filter((/** @type {any} */ f) => f.rule === 'sm/not-ready'); } finally { remove(root); }
};

test('not-ready: a step of another object in another file (a field made with new, a store reached through a typed root, a method from the class it extends, a typed parameter), then that object\'s field read', () => {
  const found = far('before');
  assert.deepEqual(found.map((/** @type {any} */ f) => f.key).sort(), [
    'sm/not-ready|App.ts|App.importFrom|this.library.load:this.library.items|1',
    'sm/not-ready|App.ts|Shelf.publish|this.refetch:this.ordered|1',
    'sm/not-ready|App.ts|Sidebar.open|this.root.library.load:this.root.library.items|1',
    'sm/not-ready|App.ts|firstItem|library.load:library.items|1',
  ]);
  const hit = found.find((/** @type {any} */ f) => f.key.includes('App.importFrom'));
  assert.equal(hit.line, lineOf(fixture('not-ready', 'far', 'before', 'App.ts'), 'this.library.load();'));
  assert.deepEqual(hit.evidence, [{ file: 'Library.ts', line: lineOf(fixture('not-ready', 'far', 'before', 'Library.ts'), 'async load()'), text: '`Library.load` sets `items` only after its first await' }]);
  assert.ok(found.every((/** @type {any} */ f) => f.level === 'advice'));
});

test('not-ready: another object\'s step waited for is clean', () => {
  assert.deepEqual(far('after'), []);
});

test('not-ready: another object\'s flag set before its first await, nothing read after, a different object\'s field, a read in a callback, a value the caller sets first, a voided call with its reason and an object nothing is known about all stay clean', () => {
  assert.deepEqual(far('lookalikes'), []);
});
