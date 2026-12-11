// Spec 24: the first run shows bugs. A check before `sm init` runs on defaults and writes nothing; the JSON an agent reads
// lists errors and counts advice; a project sets a rule's level, and dismisses one finding with its reason. The real CLI
// on one component whose updater has a side effect (an error) beside writes with no guard (advice).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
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

test('ignore follows the line it was about: a new finding of the same kind above it still shows, a rename keeps it, an edit brings it back', () => {
  /** @param {number[]} n */
  const feedOf = (n) => ["import { useState } from 'react';", 'export function Feed() {', '  const [count, setCount] = useState(0);', '  const [tweets, setTweets] = useState<number[]>([]);',
    ...n.map(i => `  const post${i} = () => setCount((c) => { setTweets((t) => [c + ${i}, ...t]); return c + 1; });`), '  return <div>{tweets.length}</div>;', '}', ''].join('\n');
  const root = repo({}, { config });
  writeFileSync(join(root, 'feed.tsx'), feedOf([1, 2]));
  const lines = () => { const r = sm(root, ['check', '--no-cache']); return [r.json.findings.map((/** @type {any} */ f) => f.line), r.json.ignored]; };
  try {
    const second = sm(root, ['check', '--no-cache']).json.findings[1].key;
    assert.equal(sm(root, ['ignore', second, '--why', 'post2 is a test page']).code, 0);
    assert.deepEqual(lines(), [[5], 1]);
    // a new one of the same kind above it takes its key's number: it shows, and the dismissed one stays dismissed
    writeFileSync(join(root, 'feed.tsx'), feedOf([0, 1, 2]));
    assert.deepEqual(lines(), [[5, 6], 1]);
    renameSync(join(root, 'feed.tsx'), join(root, 'feed2.tsx'));
    assert.deepEqual(lines(), [[5, 6], 1]);
    // the line it was about changed: it is a finding again, never another one hidden in its place
    writeFileSync(join(root, 'feed2.tsx'), feedOf([0, 1, 22]));
    assert.deepEqual(lines(), [[5, 6, 7], 0]);
  } finally { remove(root); }
});

test('rules: a misspelt rule is refused with the near ones', () => {
  const root = repo(feed, { config: { ...config, rules: { 'sm/impure-updatr': 'off' } } });
  try {
    const r = sm(root, ['check']);
    assert.equal(r.code, 2);
    assert.equal(r.json.error.code, 'bad-config');
    assert.match(r.json.error.message, /sm\/impure-updater/);
  } finally { remove(root); }
});

// Spec 25: tables drafted in memory. A value with no saved table is checked by the model all the same, `init` saves
// none, and a store's late answer is found (MobX through the model, Zustand directly); guarded twins are quiet.
const stores = (/** @type {string} */ n) => fixture('stores-late', n);
test('tables in memory: init saves none; the model finds the late answers in a class store, a Zustand store and a loader; guarded twins are quiet', () => {
  const root = repo({
    'loader.tsx': fixture('draft', 'loader.tsx'), 'mobx.ts': stores('mobx.ts'), 'zustand.ts': stores('zustand.ts'),
    'zustand-guarded.ts': stores('zustand-guarded.ts'), 'zustand-alone.ts': stores('zustand-alone.ts'),
  }, { config: null });
  try {
    const init = sm(root, ['init', '--root', root]);
    assert.equal(init.code, 0, init.stdout + init.stderr);
    assert.ok(!existsSync(join(root, '.state', 'machines')), 'no table is saved');
    const r = sm(root, ['check', '--no-baseline']);
    assert.equal(r.code, 1, r.stdout + r.stderr);
    const got = r.json.findings.filter((/** @type {any} */ f) => /stale-answer|late-answer/.test(f.rule)).map((/** @type {any} */ f) => `${f.rule} ${f.file}`).sort();
    assert.deepEqual(got, ['sm/late-answer zustand.ts', 'sm/stale-answer loader.tsx', 'sm/stale-answer mobx.ts']);
    assert.ok(!rules(r).includes('sm/implicit-machine'), 'a value with no saved table is not a finding by default');
    assert.ok(!existsSync(join(root, '.state', 'machines')), 'still none after a check');
  } finally { remove(root); }
});
