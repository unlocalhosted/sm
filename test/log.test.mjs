// The log (spec 6): `.state/log.jsonl` with `open.json`, drift → aligned by the stable key, `machine-changed` from the index, rotation at 5 MB.
// Every test runs the real CLI; the log is read back as data.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync, copyFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, remove, repo, sm } from './helpers.mjs';

/** @param {string} root */
function lines(root) {
  const out = [];
  for (const name of ['log.1.jsonl', 'log.jsonl']) {
    const path = join(root, '.state', name);
    if (existsSync(path)) for (const l of readFileSync(path, 'utf8').split('\n')) if (l) out.push(JSON.parse(l));
  }
  return out;
}

/** @param {string} root */
function open(root) {
  return JSON.parse(readFileSync(join(root, '.state', 'open.json'), 'utf8'));
}

test('log: a check opens a drift per new error key, and the fix closes it with the drift seq in resolves', () => {
  const before = fixture('single-writer', 'cleanup-stop', 'before.js');
  const root = repo({ 'cleanup.js': before });
  try {
    const first = sm(root, ['check', 'cleanup.js']);
    assert.equal(first.code, 1);
    const keys = first.json.findings.map(f => f.key);
    assert.equal(keys.length, 2);
    let log = lines(root);
    assert.deepEqual(log.map(l => [l.seq, l.kind, l.key]), keys.map((k, i) => [i + 1, 'drift', k]));
    assert.deepEqual(Object.keys(log[0]).sort(), ['at', 'detail', 'file', 'key', 'kind', 'line', 'machine', 'rule', 'seq']);
    assert.equal(log[0].rule, 'sm/single-writer');
    assert.equal(log[0].file, 'cleanup.js');
    assert.equal(log[0].machine, 'cleanup');
    assert.equal(log[0].line, first.json.findings[0].line);
    assert.equal(log[0].detail, first.json.findings[0].message);
    assert.match(log[0].at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.deepEqual(open(root), { nextSeq: 3, open: { [keys[0]]: 1, [keys[1]]: 2 } });

    assert.equal(sm(root, ['check', 'cleanup.js']).code, 1);
    assert.equal(lines(root).length, 2, 'an open key is not logged again');

    // an edit above the method moves every line; the keys hold, so nothing new opens
    writeFileSync(join(root, 'cleanup.js'), '// a comment\n// another\n' + readFileSync(before, 'utf8'));
    const shifted = sm(root, ['check', 'cleanup.js']);
    assert.notEqual(shifted.json.findings[0].line, first.json.findings[0].line);
    assert.equal(lines(root).length, 2);

    copyFileSync(fixture('single-writer', 'cleanup-stop', 'after.js'), join(root, 'cleanup.js'));
    assert.equal(sm(root, ['check', 'cleanup.js']).code, 0);
    log = lines(root);
    assert.deepEqual(log.slice(2).map(l => [l.seq, l.kind, l.key, l.resolves, l.rule, l.file]), [[3, 'aligned', keys[0], 1, 'sm/single-writer', 'cleanup.js'], [4, 'aligned', keys[1], 2, 'sm/single-writer', 'cleanup.js']]);
    assert.deepEqual(open(root), { nextSeq: 5, open: {} });
  } finally { remove(root); }
});

test('log: a check that does not cover the file leaves its keys open; one of two same-detail findings fixed logs n=2 as aligned', () => {
  const root = repo({ 'cleanup.js': fixture('single-writer', 'cleanup-stop', 'before.js'), 'read.js': fixture('flight-check', 'cleanup-read', 'before.js') });
  try {
    sm(root, ['check', 'read.js']);
    const readKeys = Object.keys(open(root).open);
    assert.ok(readKeys.includes('sm/flight-check|read.js|Cleanup.#read|#send|1') && readKeys.includes('sm/flight-check|read.js|Cleanup.#read|#send|2'));
    sm(root, ['check', 'cleanup.js']);
    assert.ok(readKeys.every(k => k in open(root).open), 'read.js was not covered, its keys stay open');
    // fix the first #send only: the survivor takes n = 1, n = 2 is logged as aligned
    const text = readFileSync(join(root, 'read.js'), 'utf8').replace("this.#send(this.#p ? 'ready' : 'nothing');", 'if (run !== this.#run) return;');
    writeFileSync(join(root, 'read.js'), text.replace('const said = await post', 'const run = ++this.#run;\n    const said = await post'));
    const after = sm(root, ['check', 'read.js']);
    const sends = after.json.findings.filter(f => f.key.includes('|#send|')).map(f => f.key);
    assert.deepEqual(sends, ['sm/flight-check|read.js|Cleanup.#read|#send|1']);
    const aligned = lines(root).filter(l => l.kind === 'aligned').map(l => l.key);
    assert.ok(aligned.includes('sm/flight-check|read.js|Cleanup.#read|#send|2'), aligned.join('\n'));
    assert.ok(!aligned.includes('sm/flight-check|read.js|Cleanup.#read|#send|1'));
  } finally { remove(root); }
});

test('log: queries log asked with the argv and the machine named; --no-log writes nothing; nothing reaches stdout', () => {
  const root = repo({ 'fixpanel.js': fixture('cli', 'fixpanel.js') });
  try {
    const quiet = sm(root, ['list', '--no-log']);
    assert.equal(quiet.code, 0);
    assert.ok(!existsSync(join(root, '.state', 'log.jsonl')));
    assert.ok(!existsSync(join(root, '.state', 'open.json')));
    sm(root, ['on', 'fix-panel', 'holding', 'escape']);
    sm(root, ['paths', 'fix-panel', 'keeping']);
    sm(root, ['gaps']);
    sm(root, ['list']);
    const log = lines(root);
    assert.deepEqual(log.map(l => [l.seq, l.kind, l.machine, l.detail]), [
      [1, 'asked', 'fix-panel', 'on fix-panel holding escape'], [2, 'asked', 'fix-panel', 'paths fix-panel keeping'], [3, 'asked', null, 'gaps'], [4, 'asked', null, 'list'],
    ]);
    assert.ok(log.every(l => l.rule === null && l.file === null && l.key === null));
    const out = sm(root, ['on', 'fix-panel', 'holding', 'escape']);
    assert.doesNotMatch(out.stdout, /\d{4}-\d{2}-\d{2}T|seq/);
  } finally { remove(root); }
});

test('log: editing a table logs machine-changed with the states and transitions that moved', () => {
  const root = repo({ 'fixpanel.js': fixture('cli', 'fixpanel.js') });
  try {
    assert.equal(sm(root, ['check']).code, 0);
    const text = readFileSync(join(root, 'fixpanel.js'), 'utf8');
    writeFileSync(join(root, 'fixpanel.js'), text
      .replace("resting: { on: { hold: 'holding', undo: 'undoing', close: 'closed', escape: 'closed', unmount: 'closed' } },",
        "resting: { on: { hold: 'holding', close: 'closed', escape: 'closed', unmount: 'closed', park: 'parked' } },\n    parked: { on: { close: 'closed', escape: 'resting', unmount: 'closed' } },"));
    assert.equal(sm(root, ['check']).code, 0);
    const changed = lines(root).filter(l => l.kind === 'machine-changed');
    assert.equal(changed.length, 1, lines(root).map(l => JSON.stringify(l)).join('\n'));
    assert.equal(changed[0].machine, 'fix-panel');
    assert.equal(changed[0].file, 'fixpanel.js');
    assert.equal(changed[0].line, 3);
    assert.equal(changed[0].detail, '+state parked; +transition parked.close → closed; +transition parked.escape → resting; +transition parked.unmount → closed; +transition resting.park → parked; -transition resting.undo → undoing');
    assert.equal(sm(root, ['list']).code, 0);
    assert.equal(lines(root).filter(l => l.kind === 'machine-changed').length, 1, 'the index now holds the new hash');
    sm(root, ['check', '--no-cache']);
    assert.equal(lines(root).filter(l => l.kind === 'machine-changed').length, 1, 'without the cache there is no index to compare');
  } finally { remove(root); }
});

test('log: past 5 MB the file rotates to log.1.jsonl, seq keeps counting, and a resolves can point into the rotated file', () => {
  const root = repo({ 'cleanup.js': fixture('single-writer', 'cleanup-stop', 'before.js') });
  try {
    sm(root, ['check', 'cleanup.js']);
    const path = join(root, '.state', 'log.jsonl');
    const filler = JSON.stringify({ seq: 0, at: '2026-01-01T00:00:00.000Z', kind: 'asked', rule: null, file: null, line: null, machine: null, key: null, detail: 'x'.repeat(1000) }) + '\n';
    writeFileSync(path, readFileSync(path, 'utf8') + filler.repeat(Math.ceil((5 * 1024 * 1024) / filler.length)));
    assert.ok(statSync(path).size > 5 * 1024 * 1024);
    copyFileSync(fixture('single-writer', 'cleanup-stop', 'after.js'), join(root, 'cleanup.js'));
    sm(root, ['check', 'cleanup.js']);
    assert.ok(!existsSync(path), 'the full file was renamed; the next write starts a new one');
    const rotated = readFileSync(join(root, '.state', 'log.1.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    const last = rotated[rotated.length - 1];
    assert.equal(last.kind, 'aligned');
    assert.equal(last.resolves, 2);
    assert.equal(rotated[1].seq, 2);
    sm(root, ['list']);
    const fresh = lines(root);
    assert.equal(fresh[fresh.length - 1].kind, 'asked');
    assert.equal(fresh[fresh.length - 1].seq, last.seq + 1, 'seq lives in open.json, not in the file');
    assert.ok(existsSync(path));
  } finally { remove(root); }
});
