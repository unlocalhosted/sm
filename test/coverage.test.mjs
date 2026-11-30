// Spec 19: the tables put to work on the test suite and on the agent's edit. The real CLI on the upload class: which
// edges recorded runs took and which tests to run for a change; the contract an agent reads before an edit and the
// behaviour an edit changed after it; a broken promise as calls on the code.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, remove, repo, sm } from './helpers.mjs';

const F = (/** @type {string} */ name) => fixture('implicit', 'upload', name);
const step = (/** @type {object} */ s) => JSON.stringify({ inst: 1, tick: 1, t: 0, ...s });
// two tests: one sends and the answer lands; one sends and cancels. Neither resumes.
const RUNS = [
  step({ run: 'a', seq: 0, m: 'upload', from: 'idle', ev: 'send', to: 'sending', test: 'e2e/send.test.mjs' }),
  step({ run: 'a', seq: 1, m: 'upload', from: 'sending', ev: 'sent', to: 'done', test: 'e2e/send.test.mjs' }),
  step({ run: 'b', seq: 0, m: 'upload', from: 'idle', ev: 'send', to: 'sending', test: 'e2e/cancel.test.mjs' }),
  step({ run: 'b', seq: 1, m: 'upload', from: 'sending', ev: 'cancel', to: 'idle', test: 'e2e/cancel.test.mjs' }),
  JSON.stringify({ file: 'upload.js', test: 'e2e/send.test.mjs' }),
  JSON.stringify({ file: 'shared.js', test: 'e2e/cancel.test.mjs' }),
].join('\n') + '\n';

/** @param {string} root @param {string[]} args */
const git = (root, args) => spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: root, encoding: 'utf8' });

test('coverage: the edges the runs took, by which tests, and the ones none took', () => {
  const root = repo({ 'upload.js': F('after.js'), 'runs.jsonl': { text: RUNS } });
  try {
    const r = sm(root, ['coverage', 'runs.jsonl']);
    assert.equal(r.code, 0, r.stdout);
    const up = r.json.machines.find((/** @type {any} */ m) => m.id === 'upload');
    assert.equal(up.recorded, true);
    assert.deepEqual([up.edges, up.taken], [6, 3]);
    assert.deepEqual(up.untaken, [
      { event: 'send', from: 'done', to: 'sending' },
      { event: 'sent', from: 'done', to: 'done' },
      { event: 'resume', from: 'idle', to: 'done' },
    ]);
    assert.deepEqual(up.took.find((/** @type {any} */ e) => e.event === 'send').tests, ['e2e/cancel.test.mjs', 'e2e/send.test.mjs']);
    assert.deepEqual(r.json.tests.map((/** @type {any} */ t) => [t.test, t.onlyHere.map((/** @type {any} */ e) => e.event)]), [
      ['e2e/cancel.test.mjs', ['cancel']],
      ['e2e/send.test.mjs', ['sent']],
    ]);
    assert.equal(r.json.summary.unreadable, 0);
  } finally { remove(root); }
});

test('affected: a changed machine picks the tests that drove it, a changed module the tests that loaded it, other code all of them', () => {
  const root = repo({ 'upload.js': F('after.js'), 'shared.js': { text: 'export const x = 1;\n' }, 'notes.md': { text: 'a\n' }, 'runs.jsonl': { text: RUNS } });
  try {
    git(root, ['init', '-q']); git(root, ['add', '-A']); git(root, ['commit', '-qm', 'base']);
    writeFileSync(join(root, 'upload.js'), readFileSync(join(root, 'upload.js'), 'utf8').replace("resume: 'done'", "resume: 'sending'"));
    writeFileSync(join(root, 'notes.md'), 'b\n');
    const a = sm(root, ['affected', 'HEAD', 'runs.jsonl']);
    assert.equal(a.code, 0, a.stdout);
    assert.deepEqual([a.json.machines, a.json.tests, a.json.all, a.json.ignored], [['upload'], ['e2e/cancel.test.mjs', 'e2e/send.test.mjs'], false, ['notes.md']]);
    git(root, ['checkout', '-q', '--', 'upload.js']);
    writeFileSync(join(root, 'shared.js'), 'export const x = 2;\n');
    const b = sm(root, ['affected', 'HEAD', 'runs.jsonl']);
    assert.deepEqual([b.json.machines, b.json.tests, b.json.all], [[], ['e2e/cancel.test.mjs'], false]);
    writeFileSync(join(root, 'other.js'), 'export const y = 1;\n');
    git(root, ['add', 'other.js']);
    const c = sm(root, ['affected', 'HEAD', 'runs.jsonl']);
    assert.deepEqual([c.json.all, c.json.unknown], [true, ['other.js']]);
    assert.deepEqual(c.json.covered, ['e2e/cancel.test.mjs', 'e2e/send.test.mjs']);
    // a machine's file no recorded test loaded: some path the recorder did not see may reach it, so every test runs
    git(root, ['reset', '-q', '--hard']);
    writeFileSync(join(root, 'steps-only.jsonl'), RUNS.split('\n').filter(l => !l.includes('"file"')).join('\n'));
    writeFileSync(join(root, 'upload.js'), readFileSync(join(root, 'upload.js'), 'utf8').replace("resume: 'done'", "resume: 'sending'"));
    const d = sm(root, ['affected', 'HEAD', 'steps-only.jsonl']);
    assert.deepEqual([d.json.machines, d.json.all, d.json.unknown], [['upload'], true, ['upload.js']]);
  } finally { remove(root); }
});

test('contract: what a file\'s machine may do, as a command and as the hook after a Read; silence for a file with none', () => {
  const root = repo({ 'upload.js': F('after.js'), 'plain.js': { text: 'export const x = 1;\n' } });
  try {
    const c = sm(root, ['contract', 'upload.js']);
    assert.equal(c.code, 0, c.stdout);
    assert.deepEqual(c.json.machines.map((/** @type {any} */ m) => m.id), ['upload']);
    assert.match(c.json.text, /Machine `upload` \(Upload, #status, written only through #send, token #run\), from idle:\n  done: send → sending, sent → done; ignores cancel/);
    const h = sm(root, ['contract', '--hook'], { input: JSON.stringify({ tool_input: { file_path: join(root, 'upload.js') } }) });
    assert.equal(JSON.parse(h.stdout).hookSpecificOutput.hookEventName, 'PostToolUse');
    const quiet = sm(root, ['contract', '--hook'], { input: JSON.stringify({ tool_input: { file_path: join(root, 'plain.js') } }) });
    assert.deepEqual([quiet.code, quiet.stdout], [0, '']);
  } finally { remove(root); }
});

test('edit hook: a table edit is said in states and events against HEAD, as context when clean', () => {
  const root = repo({ 'upload.js': F('after.js') });
  try {
    git(root, ['init', '-q']); git(root, ['add', '-A']); git(root, ['commit', '-qm', 'base']);
    writeFileSync(join(root, 'upload.js'), readFileSync(join(root, 'upload.js'), 'utf8').replace("on: { sent: 'done', cancel: 'idle' }", "on: { sent: 'done', cancel: 'idle', retry: 'idle' }"));
    const h = sm(root, ['check', '--hook'], { input: JSON.stringify({ tool_input: { file_path: join(root, 'upload.js') } }) });
    assert.equal(h.code, 0, h.stderr);
    assert.equal(JSON.parse(h.stdout).hookSpecificOutput.additionalContext, 'sm: what this edit changed in behaviour, against HEAD:\nThis edit now lets `retry` take `sending` to `idle` in `upload`.');
  } finally { remove(root); }
});

test('prove: a broken promise comes with its reproduction, the calls on the code in the checker\'s order', () => {
  const root = repo({ 'upload.js': F('racy.js') });
  try {
    const p = sm(root, ['prove', 'upload']);
    assert.equal(p.code, 1);
    const broken = p.json.results[0].checks.find((/** @type {any} */ c) => c.status === 'broken');
    assert.deepEqual(broken.reproduce.calls.map((/** @type {any} */ c) => [c.kind, c.event, c.method]), [
      ['push', 'send', 'send'], ['push', 'cancel', 'cancel'], ['push', 'resume', 'resume'], ['stale', 'sent', null],
    ]);
    assert.match(broken.reproduce.script, /const upload = new Upload\(\/\* as the app makes it \*\/\);\nupload\.send\(\);/);
  } finally { remove(root); }
});
