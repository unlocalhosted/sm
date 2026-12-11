// Spec 24: the first run shows bugs. A check before `sm init` runs on defaults and writes nothing; the JSON an agent reads
// lists errors and counts advice; a project sets a rule's level, and dismisses one finding with its reason. The real CLI
// on one component whose updater has a side effect (an error) beside writes with no guard (advice).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, remove, repo, sm } from './helpers.mjs';

const config = { schema: 1, mode: 'both', include: ['*.tsx'], exclude: [] };
const feed = { 'feed.tsx': fixture('updater', 'feed.tsx') };
const rules = (/** @type {any} */ r) => r.json.findings.map((/** @type {any} */ f) => f.rule);

test('check before init: the bugs, on defaults, and nothing written', () => {
  const root = repo(feed, { config: null });
  try {
    const r = sm(root, ['check']);
    assert.equal(r.code, 1, r.stdout + r.stderr);
    assert.equal(r.json.setup, false);
    assert.ok(rules(r).includes('sm/impure-updater'), r.stdout);
    assert.equal(existsSync(join(root, '.state')), false);
    assert.match(sm(root, ['check', '--text']).stdout, /no \.state\/ here/);
  } finally { remove(root); }
});

test('check JSON: errors listed, advice counted, all of it with --advice', () => {
  const root = repo(feed, { config });
  try {
    const r = sm(root, ['check', '--no-cache']);
    assert.ok(r.json.findings.every((/** @type {any} */ f) => f.level === 'error'), r.stdout);
    assert.ok(r.json.summary.advice > 0 && r.json.adviceHidden === r.json.summary.advice, r.stdout);
    const all = sm(root, ['check', '--no-cache', '--advice']);
    assert.equal(all.json.findings.length, r.json.findings.length + r.json.summary.advice);
  } finally { remove(root); }
});

test('rules and ignore: a rule turned down or off, one finding dismissed with its reason and taken back', () => {
  const root = repo(feed, { config: { ...config, rules: { 'sm/impure-updater': 'off' } } });
  try {
    assert.ok(!rules(sm(root, ['check', '--no-cache', '--advice'])).includes('sm/impure-updater'));
  } finally { remove(root); }
  const loose = repo(feed, { config });
  try {
    const before = sm(loose, ['check', '--no-cache']);
    const key = before.json.findings.find((/** @type {any} */ f) => f.rule === 'sm/impure-updater').key;
    assert.equal(sm(loose, ['ignore', key]).code, 2);                            // no reason: refused
    assert.equal(sm(loose, ['ignore', 'sm/nope|a|b|c|1', '--why', 'x']).json.error.code, 'unknown-finding');
    assert.equal(sm(loose, ['ignore', key, '--why', 'plays once in production']).code, 0);
    assert.equal(JSON.parse(readFileSync(join(loose, '.state/ignored.json'), 'utf8')).ignored[0].why, 'plays once in production');
    const after = sm(loose, ['check', '--no-cache']);
    assert.equal(after.json.ignored, 1);
    assert.ok(!after.json.findings.some((/** @type {any} */ f) => f.key === key));
    assert.equal(sm(loose, ['ignore', '--remove', key]).code, 0);
    assert.ok(sm(loose, ['check', '--no-cache']).json.findings.some((/** @type {any} */ f) => f.key === key));
  } finally { remove(loose); }
});

test('init: the errors it found are listed before they are filed as known', () => {
  const root = repo(feed, { config: null });
  try {
    const r = sm(root, ['init']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.ok(r.json.found.some((/** @type {any} */ f) => f.rule === 'sm/impure-updater'), r.stdout);
    assert.match(r.json.next[0], /sm ignore/);
  } finally { remove(root); }
});
