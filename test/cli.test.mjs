// The CLI (spec 5): queries against the fix-panel fixture, exit codes with the documented error shapes, and determinism.
// `diff`, `cache clear` and the index fast path (layer 4) are at the end.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, remove, repo, sm, sorted } from './helpers.mjs';
import { validateSarif } from './schema.mjs';
import { sarif } from '../src/format.mjs';

const EVENTS = ['close', 'closeKeep', 'escape', 'hold', 'keep', 'keepIt', 'landed', 'landedNext', 'landedNone', 'open', 'openUndoing', 'openWriting', 'release', 'take', 'undo', 'unmount'];

function fixpanelRoot() {
  return repo({ 'fixpanel.js': fixture('cli', 'fixpanel.js'), 'walkthrough.js': fixture('graph', 'walkthrough-steps', 'before.js') });
}

test('cli: list names every machine in include, sorted by id, with its summary', () => {
  const root = fixpanelRoot();
  try {
    const result = sm(root, ['list']);
    assert.equal(result.code, 0, result.stdout);
    assert.equal(result.json.command, 'list');
    assert.equal(result.json.schema, 1);
    assert.deepEqual(result.json.invalid, []);
    assert.deepEqual(result.json.machines.map(m => m.id), ['fix-panel', 'walkthrough']);
    assert.deepEqual(result.json.machines[0], {
      cancel: ['close', 'escape', 'unmount'], code: 'fixpanel.js', events: EVENTS, field: '#phase', file: 'fixpanel.js', final: [], flights: ['undo', 'write'], form: 'file',
      function: null, id: 'fix-panel', initial: 'closed', line: 3, owner: 'FixPanel', promises: [], states: ['closed', 'holding', 'keeping', 'resting', 'undoing', 'writing'],
    });
    assert.equal(result.stdout, sorted(result.json), 'keys sorted at every level, 2-space indent, trailing newline');
  } finally { remove(root); }
});

test('cli: show prints the canonical table with defaults filled in and every list sorted', () => {
  const root = fixpanelRoot();
  try {
    const result = sm(root, ['show', 'fix-panel']);
    assert.equal(result.code, 0, result.stdout);
    const m = result.json.machine;
    assert.equal(m.file, 'fixpanel.js');
    assert.equal(m.line, 3);
    assert.equal(m.send, '#send', 'the default send is filled in');
    assert.equal(m.token, '#flight');
    assert.deepEqual(m.flights, [{ checksPhase: false, ifLeft: 'drop', name: 'undo', timeout: null }, { checksPhase: false, ifLeft: 'handOff', name: 'write', timeout: null }]);
    assert.deepEqual(m.promises, []);
    assert.deepEqual(m.states.map(s => s.name), ['closed', 'holding', 'keeping', 'resting', 'undoing', 'writing']);
    assert.deepEqual(m.states[0], {
      final: false, flight: null, ignores: ['close', 'escape', 'unmount'], is: null, name: 'closed',
      on: [{ event: 'open', to: 'resting' }, { event: 'openUndoing', to: 'undoing' }, { event: 'openWriting', to: 'writing' }],
    });
    assert.equal(m.states[5].flight, 'write');
    assert.equal(result.stdout, sorted(result.json));
  } finally { remove(root); }
});

test('cli: on answers to, ignored and unhandled', () => {
  const root = fixpanelRoot();
  try {
    const to = sm(root, ['on', 'fix-panel', 'holding', 'escape']);
    assert.equal(to.code, 0, to.stdout);
    assert.deepEqual(to.json, { command: 'on', event: 'escape', machine: 'fix-panel', result: 'to', schema: 1, state: 'holding', to: 'resting' });
    const ignored = sm(root, ['on', 'fix-panel', 'writing', 'escape']);
    assert.equal(ignored.code, 0);
    assert.deepEqual(ignored.json, { command: 'on', event: 'escape', machine: 'fix-panel', result: 'ignored', schema: 1, state: 'writing', to: null });
    const unhandled = sm(root, ['on', 'fix-panel', 'closed', 'hold']);
    assert.equal(unhandled.code, 0);
    assert.deepEqual(unhandled.json, { command: 'on', event: 'hold', machine: 'fix-panel', result: 'unhandled', schema: 1, state: 'closed', to: null });
    const unknownEvent = sm(root, ['on', 'fix-panel', 'closed', 'noSuchEvent']);
    assert.equal(unknownEvent.code, 0, 'an unknown event is a legal question');
    assert.equal(unknownEvent.json.result, 'unhandled');
  } finally { remove(root); }
});

test('cli: paths gives the shortest event path from initial, and null when unreachable', () => {
  const root = fixpanelRoot();
  try {
    const keeping = sm(root, ['paths', 'fix-panel', 'keeping']);
    assert.equal(keeping.code, 0, keeping.stdout);
    assert.deepEqual(keeping.json, {
      command: 'paths', machine: 'fix-panel', reachable: true, schema: 1, state: 'keeping',
      path: [{ event: 'open', from: 'closed', to: 'resting' }, { event: 'hold', from: 'resting', to: 'holding' }, { event: 'keep', from: 'holding', to: 'keeping' }],
    });
    const initial = sm(root, ['paths', 'fix-panel', 'closed']);
    assert.deepEqual(initial.json.path, [], 'the initial state is reached by no event');
    assert.equal(initial.json.reachable, true);
    const unreachable = sm(root, ['paths', 'walkthrough', 'done']);
    assert.equal(unreachable.code, 0);
    assert.deepEqual(unreachable.json, { command: 'paths', machine: 'walkthrough', path: null, reachable: false, schema: 1, state: 'done' });
  } finally { remove(root); }
});

test('cli: exit codes 1 and 2 with the documented error shapes', () => {
  const root = fixpanelRoot();
  try {
    const clean = sm(root, ['gaps', 'fix-panel']);
    assert.equal(clean.code, 0);
    assert.deepEqual(clean.json.findings, []);
    const gaps = sm(root, ['gaps']);
    assert.equal(gaps.code, 1, 'exit 1 when the answer holds error-level findings');
    assert.deepEqual(gaps.json.findings.map(f => f.rule), ['sm/graph-unreachable']);
    for (const [args, code, pattern] of [
      [['frobnicate'], 'unknown-command', /Commands: list, show, on, paths, gaps, check/],
      [['show', 'nope'], 'unknown-machine', /fix-panel, walkthrough/],
      [['on', 'nope', 'closed', 'open'], 'unknown-machine', /fix-panel, walkthrough/],
      [['paths', 'fix-panel', 'nope'], 'unknown-state', /closed, holding, keeping, resting, undoing, writing/],
      [['on', 'fix-panel', 'nope', 'open'], 'unknown-state', /States:/],
      [['list', '--bogus'], 'bad-flag', /--bogus/],
      [['list', '--root'], 'bad-flag', /needs a value/],
      [['check', '--changed-since', 'no-such-ref-anywhere'], 'bad-ref', /git diff/],
    ]) {
      const result = sm(root, args);
      assert.equal(result.code, 2, `${args.join(' ')}: ${result.stdout}`);
      assert.equal(result.json.error.code, code, result.stdout);
      assert.match(result.json.error.message, pattern);
      assert.equal(result.json.schema, 1);
      assert.deepEqual(Object.keys(result.json).sort(), ['error', 'schema']);
      assert.equal(result.stderr, '', 'nothing on stderr');
    }
    // for a person at a prompt: no command, `--help` or `help` prints what sm does in plain text; `--version` its version
    for (const args of [[], ['--help'], ['help']]) {
      const help = sm(root, args);
      assert.equal(help.code, 0, args.join(' '));
      assert.match(help.stdout, /sm check \[files…\]/);
    }
    const version = sm(root, ['--version']);
    assert.equal(version.code, 0);
    assert.match(version.stdout, /^\d+\.\d+\.\d+\n$/);
    const skipped = sm(root, ['check', 'not-included.md']);
    assert.equal(skipped.code, 0);
    assert.deepEqual(skipped.json.skipped, ['not-included.md']);
    assert.deepEqual(skipped.json.files, []);
  } finally { remove(root); }
  const bare = repo({}, { config: null });
  try {
    const result = sm(bare, ['list']);
    assert.equal(result.code, 2);
    assert.equal(result.json.error.code, 'no-config');
    const pointed = sm(bare, ['list', '--root', 'nowhere']);
    assert.equal(pointed.json.error.code, 'no-config');
  } finally { remove(bare); }
});

test('cli: exit 3 when the tool itself fails, with the error shape', { skip: process.getuid?.() === 0 ? 'root reads everything' : false }, () => {
  const root = repo({ 'secret.js': { text: '/** @machine */\nexport const X = {};\n' } });
  try {
    chmodSync(join(root, 'secret.js'), 0o000);
    const result = sm(root, ['list']);
    assert.equal(result.code, 3, result.stdout);
    assert.equal(result.json.error.code, 'internal');
    assert.match(result.json.error.message, /EACCES|permission denied/i);
    assert.equal(result.json.schema, 1);
  } finally { chmodSync(join(root, 'secret.js'), 0o644); remove(root); }
});

test('cli: --root finds the repo from elsewhere, and paths stay repo-relative', () => {
  const root = fixpanelRoot();
  try {
    const result = sm(root, ['list', '--root', root], { cwd: '/' });
    assert.equal(result.code, 0, result.stdout);
    assert.equal(result.json.machines[0].file, 'fixpanel.js');
    const fromChild = sm(root, ['list', '--root', '.']);
    assert.equal(fromChild.stdout, result.stdout);
  } finally { remove(root); }
});

test('cli: determinism: every command is byte-identical across runs and with --no-cache / --no-log', () => {
  const root = fixpanelRoot();
  try {
    for (const args of [['list'], ['show', 'fix-panel'], ['on', 'fix-panel', 'holding', 'escape'], ['paths', 'fix-panel', 'keeping'], ['gaps'], ['check'], ['check', 'fixpanel.js']]) {
      const first = sm(root, args);
      assert.equal(first.stdout, sm(root, args).stdout, args.join(' '));
      assert.equal(first.stdout, sm(root, [...args, '--no-cache']).stdout, `${args.join(' ')} --no-cache`);
      assert.equal(first.stdout, sm(root, [...args, '--no-log', '--no-cache']).stdout, `${args.join(' ')} --no-log`);
      assert.equal(first.stdout, sorted(first.json), `${args.join(' ')}: sorted keys`);
      assert.ok(first.stdout.endsWith('}\n'), 'trailing newline');
      assert.doesNotMatch(first.stdout, /\d{4}-\d{2}-\d{2}T/, 'no timestamps');
      assert.ok(!first.stdout.includes(root), 'no absolute paths');
    }
  } finally { remove(root); }
});

// ---------- layer 4: diff, cache, index ----------

import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, readdirSync, unlinkSync, writeFileSync, renameSync } from 'node:fs';

const GIT_ENV = { ...process.env, LC_ALL: 'C', GIT_AUTHOR_NAME: 'sm', GIT_AUTHOR_EMAIL: 'sm@test', GIT_COMMITTER_NAME: 'sm', GIT_COMMITTER_EMAIL: 'sm@test', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
/** @param {string} root @param {string[]} args */
const git = (root, args) => execFileSync('git', args, { cwd: root, env: GIT_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

test('cli: diff reports machines added, removed and changed against a ref, by id, with empty detail for whole machines', () => {
  const root = repo({ 'fixpanel.js': fixture('cli', 'fixpanel.js'), 'walk.js': fixture('graph', 'walkthrough-steps', 'before.js'), 'lamp.js': fixture('format', 'id-duplicate', 'before', 'lamp.js') });
  try {
    git(root, ['init', '-q', '-b', 'main']);
    git(root, ['add', '-A']);
    git(root, ['commit', '-q', '-m', 'v1']);
    const same = sm(root, ['diff', 'main']);
    assert.equal(same.code, 0, same.stdout);
    assert.deepEqual(same.json, { command: 'diff', machines: [], ref: 'main', schema: 1 });
    // a state added with its transitions, a transition removed, an ignores moved to on, a flight's decision flipped, a cancel dropped
    const text = readFileSync(join(root, 'fixpanel.js'), 'utf8')
      .replace("cancel: ['escape', 'close', 'unmount'],", "cancel: ['escape', 'close'],")
      .replace("resting: { on: { hold: 'holding', undo: 'undoing', close: 'closed', escape: 'closed', unmount: 'closed' } },",
        "resting: { on: { hold: 'holding', close: 'closed', escape: 'closed', unmount: 'closed', park: 'parked' } },\n    parked: { on: { escape: 'resting', close: 'closed', unmount: 'closed' } },")
      .replace("writing: { flight: 'write', on: { landedNext: 'holding', landedNone: 'resting', close: 'closed', unmount: 'closed' }, ignores: ['escape'] },",
        "writing: { flight: 'write', on: { landedNext: 'holding', landedNone: 'resting', close: 'closed', unmount: 'closed', escape: 'closed' } },")
      .replace("undo: { ifLeft: 'drop' },", "undo: { ifLeft: 'handOff' },");
    writeFileSync(join(root, 'fixpanel.js'), text);
    unlinkSync(join(root, 'walk.js'));
    copyFileSync(fixture('format', 'id-duplicate', 'before', 'torch.js'), join(root, 'torch.js'));
    writeFileSync(join(root, 'torch.js'), readFileSync(join(root, 'torch.js'), 'utf8').replace("id: 'lamp'", "id: 'torch'"));
    const result = sm(root, ['diff', 'main']);
    assert.equal(result.code, 0, result.stdout);
    assert.equal(result.json.ref, 'main');
    assert.deepEqual(result.json.machines.map(m => [m.id, m.change]), [['fix-panel', 'changed'], ['torch', 'added'], ['walkthrough', 'removed']]);
    const fp = result.json.machines[0];
    assert.deepEqual(fp.states, { added: ['parked'], removed: [] });
    assert.deepEqual(fp.transitions, {
      added: [
        { event: 'close', from: 'parked', to: 'closed' }, { event: 'escape', from: 'parked', to: 'resting' }, { event: 'unmount', from: 'parked', to: 'closed' },
        { event: 'park', from: 'resting', to: 'parked' }, { event: 'escape', from: 'writing', to: 'closed' },
      ],
      removed: [{ event: 'undo', from: 'resting', to: 'undoing' }],
    });
    assert.deepEqual(fp.ignores, { added: [], removed: [{ event: 'escape', state: 'writing' }] });
    assert.deepEqual(fp.cancel, { added: [], removed: ['unmount'] });
    assert.deepEqual(fp.flights, { added: [], changed: [{ from: 'drop', name: 'undo', to: 'handOff' }], removed: [] });
    const empty = { cancel: { added: [], removed: [] }, flights: { added: [], changed: [], removed: [] }, ignores: { added: [], removed: [] }, states: { added: [], removed: [] }, transitions: { added: [], removed: [] } };
    assert.deepEqual(result.json.machines[1], { change: 'added', id: 'torch', ...empty });
    assert.deepEqual(result.json.machines[2], { change: 'removed', id: 'walkthrough', ...empty });
    assert.equal(result.stdout, sorted(result.json));
    assert.equal(result.stdout, sm(root, ['diff', 'main']).stdout, 'byte-identical');
    assert.equal(result.stdout, sm(root, ['diff', 'main', '--no-cache', '--no-log']).stdout);
    // named files narrow both sides
    const only = sm(root, ['diff', 'main', 'fixpanel.js']);
    assert.deepEqual(only.json.machines.map(m => m.id), ['fix-panel']);
    // a bad ref is a usage error
    const bad = sm(root, ['diff', 'no-such-ref']);
    assert.equal(bad.code, 2);
    assert.equal(bad.json.error.code, 'bad-ref');
    const none = sm(root, ['diff']);
    assert.equal(none.code, 2);
    assert.equal(none.json.error.code, 'bad-ref');
  } finally { remove(root); }
});

test('cli: the cache serves repeated runs byte for byte, the index answers one-file queries, and cache clear removes it all', () => {
  const root = fixpanelRoot();
  try {
    const cold = sm(root, ['check']);
    const cacheDir = join(root, '.state', 'cache');
    assert.ok(existsSync(join(cacheDir, 'index.json')), 'the index is written by a whole-repo check');
    const index = JSON.parse(readFileSync(join(cacheDir, 'index.json'), 'utf8'));
    assert.deepEqual(Object.keys(index), ['fix-panel', 'walkthrough']);
    assert.equal(index['fix-panel'].file, 'fixpanel.js');
    assert.ok(existsSync(join(cacheDir, `${index['fix-panel'].entry}.json`)));
    const entries = readdirSync(cacheDir).filter(n => n !== 'index.json' && n !== 'models'); // models: the checker's verdicts (spec 16.5)
    assert.equal(entries.length, 2, 'one entry per file');
    const warm = sm(root, ['check']);
    assert.equal(warm.stdout, cold.stdout);
    assert.equal(sm(root, ['check', '--no-cache']).stdout, cold.stdout);
    assert.deepEqual(readdirSync(cacheDir).filter(n => n !== 'index.json' && n !== 'models'), entries, 'a warm run writes nothing new');
    // the index points `on` at one file: move the machine's file and the index miss falls back to the scan
    renameSync(join(root, 'fixpanel.js'), join(root, 'panel.js'));
    const moved = sm(root, ['on', 'fix-panel', 'holding', 'escape']);
    assert.equal(moved.code, 0, moved.stdout);
    assert.equal(moved.json.to, 'resting');
    assert.equal(JSON.parse(readFileSync(join(cacheDir, 'index.json'), 'utf8'))['fix-panel'].file, 'panel.js', 'the index learns the new file');
    assert.equal(sm(root, ['show', 'fix-panel']).json.machine.file, 'panel.js');
    // an edit to that file is seen by the fast path (the entry is keyed by contents)
    writeFileSync(join(root, 'panel.js'), readFileSync(join(root, 'panel.js'), 'utf8').replace("escape: 'resting', close: 'closed', unmount: 'closed' } },\n    keeping", "escape: 'keeping', close: 'closed', unmount: 'closed' } },\n    keeping"));
    assert.equal(sm(root, ['on', 'fix-panel', 'holding', 'escape']).json.to, 'keeping');
    // a corrupt entry is a miss, not a failure
    for (const name of readdirSync(cacheDir)) if (name !== 'index.json' && name !== 'models') writeFileSync(join(cacheDir, name), '{ not json');
    const healed = sm(root, ['check']);
    assert.equal(healed.code, cold.code, healed.stdout);
    assert.deepEqual(healed.json.summary, cold.json.summary);
    const cleared = sm(root, ['cache', 'clear']);
    assert.equal(cleared.code, 0);
    assert.deepEqual(cleared.json, { cleared: true, command: 'cache', schema: 1 });
    assert.ok(!existsSync(cacheDir));
    assert.equal(sm(root, ['cache', 'nope']).json.error.code, 'unknown-command');
  } finally { remove(root); }
});

// LLD 3: findings on the pull request. Other tools read these forms, so the output is pinned to the letter.
test('cli: --format github writes one ::error per error finding, escaped the way the runner reads it, and exits 1', () => {
  // one finding whose file name holds a comma and a newline and whose message holds a percent sign: all three are escaped
  const source = readFileSync(fixture('format', 'id-shape', 'before.js'), 'utf8').replace("id: 'Lamp'", "id: 'Lamp%100'");
  const root = repo({ 'a,b\nc.js': { text: source }, 'ok.js': fixture('format', 'id-shape', 'after.js') });
  try {
    const result = sm(root, ['check', '--format', 'github', '--no-log']);
    assert.equal(result.code, 1);
    assert.equal(result.stdout, '::error file=a%2Cb%0Ac.js,line=4,endLine=4,col=7,endColumn=17,title=sm/machine-id-shape::Machine ids are lower-case, digits and dashes: `Lamp%25100`. Fix: Rename it to lamp-100.\n');
    assert.equal(sm(root, ['check', '--text', '--no-log']).stdout, sm(root, ['check', '--format', 'text', '--no-log']).stdout, '--text is --format text');
    const bad = sm(root, ['check', '--format', 'xml']);
    assert.equal(bad.code, 2);
    assert.equal(bad.json.error.code, 'bad-flag');
  } finally { remove(root); }
});

test('cli: --format github keeps to GitHub\'s ten error annotations per step and says how many were left out', () => {
  const lines = Array.from({ length: 12 }, (_, i) => `export const M${i} = { id: 'Bad${i}', initial: 'a', states: { a: {} } };`);
  // twelve machines with a badly shaped id: more than ten errors
  const root = repo({ 'many.js': { text: lines.map(l => `/** @machine */\n${l}`).join('\n') + '\n' } });
  try {
    const errors = sm(root, ['check', '--no-log']).json.findings.filter((/** @type {any} */ f) => f.level === 'error').length;
    assert.ok(errors > 10);
    const out = sm(root, ['check', '--format', 'github', '--no-log']).stdout.trim().split('\n');
    assert.equal(out.length, 11);
    assert.ok(out.slice(0, 10).every(l => l.startsWith('::error file=many.js,line=')));
    assert.equal(out[10], `::notice::sm: ${errors - 10} more findings not shown here (GitHub shows 10 error annotations per step). Run \`./node_modules/.bin/sm check --text --no-log\` to list them all.`);
  } finally { remove(root); }
});

test('cli: --format sarif is valid SARIF 2.1.0, one result per finding, and a finding keeps its fingerprint when lines move', () => {
  const source = readFileSync(fixture('format', 'id-shape', 'before.js'), 'utf8');
  const root = repo({ 'lamp.js': { text: source } });
  try {
    const json = sm(root, ['check', '--no-log']).json;
    const result = sm(root, ['check', '--format', 'sarif', '--no-log']);
    assert.equal(result.code, 1);
    assert.deepEqual(validateSarif(result.json), []);
    const [run] = result.json.runs;
    assert.equal(run.tool.driver.name, 'sm');
    assert.equal(run.results.length, json.findings.length);
    assert.deepEqual(run.results.map((/** @type {any} */ r) => [r.ruleId, r.locations[0].physicalLocation.region.startLine]), json.findings.map((/** @type {any} */ f) => [f.rule, f.line]));
    assert.deepEqual(run.tool.driver.rules.map((/** @type {any} */ r) => r.id), [...new Set(json.findings.map((/** @type {any} */ f) => f.rule))].sort());
    // a blank line above everything: the line moves, the fingerprint does not
    const moved = repo({ 'lamp.js': { text: '\n' + source } });
    try {
      const after = sm(moved, ['check', '--format', 'sarif', '--no-log']).json.runs[0].results;
      assert.notEqual(after[0].locations[0].physicalLocation.region.startLine, run.results[0].locations[0].physicalLocation.region.startLine);
      assert.deepEqual(after.map((/** @type {any} */ r) => r.partialFingerprints), run.results.map((/** @type {any} */ r) => r.partialFingerprints));
    } finally { remove(moved); }
  } finally { remove(root); }
});

test('cli: sarif writes a finding\'s evidence as relatedLocations, and the result is still valid SARIF', () => {
  // no rule on this branch produces evidence yet (the cross-file track adds it), so this is a finding written by hand
  const finding = { rule: 'sm/stuck-wait', level: 'error', file: 'src/a.ts', line: 3, column: 1, endLine: 3, endColumn: 9, machine: null, key: 'sm/stuck-wait|src/a.ts|A|x|1', message: 'It waits.', fix: 'Stop waiting.',
    evidence: [{ file: 'src/b.ts', line: 7, text: 'the call that never answers' }] };
  const out = sarif([finding], '0.0.0', { prefix: 'packages/app/' });
  assert.deepEqual(validateSarif(out), []);
  assert.deepEqual(out.runs[0].results[0].relatedLocations, [{ id: 0, message: { text: 'the call that never answers' }, physicalLocation: { artifactLocation: { uri: 'packages/app/src/b.ts' }, region: { startLine: 7 } } }]);
  assert.equal(out.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri, 'packages/app/src/a.ts');
});
