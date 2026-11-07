// The loop (spec 8, 5.1): `check --hook` on Claude Code's PostToolUse JSON, the baseline as the committed debt list, and
// `check` applying it so old debt passes and new findings fail. Every test runs the real CLI; hook input is piped to stdin.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, remove, repo, sm, sorted } from './helpers.mjs';

const BASELINE = '.state/baseline.json';
const SCRUB = 'sm/pointer-pair|scrub.js|module||1';
const CARD = ['sm/listener-pair|card.js|ElementCard.constructor|keydown:space|1', 'sm/listener-pair|card.js|ElementCard.constructor|keyup:space|1'];
const FOLD = 'sm/timer-handle|fold.js|FixPanel.celebrate|setTimeout|1';

/**
 * A PostToolUse payload as Claude Code sends it (code.claude.com/docs/en/hooks, "PostToolUse": the common fields, `tool_input`
 * with an absolute `file_path`, and `tool_response`).
 * @param {string} root @param {string} file @param {'Edit' | 'Write' | 'MultiEdit'} [tool]
 */
function postToolUse(root, file, tool = 'Edit') {
  const file_path = join(root, file);
  const tool_input = tool === 'Write' ? { file_path, content: readFileSync(file_path, 'utf8') }
    : tool === 'MultiEdit' ? { file_path, edits: [{ old_string: 'end(false)', new_string: 'end(true)' }] }
    : { file_path, old_string: 'end(false)', new_string: 'end(true)' };
  return JSON.stringify({
    session_id: 'abc123', transcript_path: '/Users/someone/.claude/projects/plumb/00893aaf.jsonl', cwd: root, permission_mode: 'default',
    hook_event_name: 'PostToolUse', tool_name: tool, tool_input,
    tool_response: { filePath: file_path, type: tool === 'Write' ? 'create' : 'update' }, tool_use_id: 'toolu_01ABC123', duration_ms: 12,
  });
}

/** @param {string} root @param {string} input @param {string[]} [args] */
function hook(root, input, args = []) {
  return sm(root, ['check', '--hook', ...args], { input });
}

/** @param {string} root */
function logLines(root) {
  const path = join(root, '.state', 'log.jsonl');
  return existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
}

test('hook: the edited file is checked alone; findings go to stderr with exit 2, a clean file is silence with exit 0', () => {
  const root = repo({ 'scrub.js': fixture('pointer-pair', 'scrub-module', 'before.js'), 'card.js': fixture('listener-pair', 'elementcard-space', 'before.js') });
  try {
    for (const tool of /** @type {const} */ (['Edit', 'Write', 'MultiEdit'])) {
      const result = hook(root, postToolUse(root, 'scrub.js', tool));
      assert.equal(result.code, 2, `${tool}: exit 2 is the hook contract's "show stderr to Claude"`);
      assert.equal(result.stdout, '', `${tool}: nothing on stdout`);
      const answer = JSON.parse(result.stderr);
      assert.equal(result.stderr, sorted(answer), 'stderr carries the sorted check JSON');
      assert.deepEqual(answer.files, ['scrub.js'], 'only the edited file, never the whole repo');
      assert.deepEqual(answer.findings.map(f => [f.rule, f.key]), [['sm/pointer-pair', SCRUB]]);
      assert.equal(answer.baseline, null);
      assert.deepEqual(answer.summary, { advice: 0, error: 1 });
    }
    assert.deepEqual(logLines(root).map(l => [l.kind, l.key]), [['drift', SCRUB]], 'a hook run is a real check: it opens the drift once');

    copyFileSync(fixture('pointer-pair', 'scrub-module', 'after.js'), join(root, 'scrub.js'));
    const clean = hook(root, postToolUse(root, 'scrub.js'));
    assert.deepEqual([clean.code, clean.stdout, clean.stderr], [0, '', '']);
    assert.deepEqual(logLines(root).map(l => [l.kind, l.key]), [['drift', SCRUB], ['aligned', SCRUB]]);

    writeFileSync(join(root, 'notes.md'), '# not included\n');
    const outside = hook(root, postToolUse(root, 'notes.md', 'Write'));
    assert.deepEqual([outside.code, outside.stdout, outside.stderr], [0, '', ''], 'a file outside include is silence');

    const elsewhere = hook(root, JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: '/somewhere/else/scrub.js' } }));
    assert.deepEqual([elsewhere.code, elsewhere.stdout, elsewhere.stderr], [0, '', ''], 'a file outside the repo is silence');

    const noFile = hook(root, JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } }));
    assert.deepEqual([noFile.code, noFile.stdout, noFile.stderr], [0, '', ''], 'input naming no file is silence');

    const notJson = hook(root, 'not json at all');
    assert.deepEqual([notJson.code, notJson.stdout, notJson.stderr], [0, '', '']);
  } finally { remove(root); }
});

test('hook: a repo with no config is a non-blocking notice: one line of stderr, exit 1, nothing on stdout', () => {
  const root = repo({ 'scrub.js': fixture('pointer-pair', 'scrub-module', 'before.js') }, { config: null });
  try {
    const result = hook(root, postToolUse(root, 'scrub.js'));
    assert.equal(result.code, 1);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr.split('\n').filter(Boolean).length, 1);
    assert.equal(JSON.parse(result.stderr).error.code, 'no-config');
  } finally { remove(root); }
});

test('baseline: write records the error keys; check applies the file so debt passes and only new findings fail; growth is refused unless allowed; shrink is a plain write', () => {
  const root = repo({ 'scrub.js': fixture('pointer-pair', 'scrub-module', 'before.js'), 'card.js': fixture('listener-pair', 'elementcard-space', 'before.js') });
  try {
    const bare = sm(root, ['check']);
    assert.equal(bare.code, 1);
    assert.deepEqual(bare.json.findings.map(f => f.key), [...CARD, SCRUB]);
    assert.deepEqual([bare.json.baseline, bare.json.suppressed], [null, 0]);
    assert.equal(sm(root, ['baseline', 'show']).json.error.code, 'no-baseline');

    const first = sm(root, ['baseline', 'write']);
    assert.equal(first.code, 0, first.stdout);
    assert.deepEqual(first.json, { action: 'write', added: [...CARD, SCRUB], command: 'baseline', count: 3, path: BASELINE, removed: [], schema: 1 });
    assert.equal(readFileSync(join(root, BASELINE), 'utf8'), sorted({ keys: [...CARD, SCRUB], schema: 1 }));
    const again = sm(root, ['baseline', 'write']);
    assert.deepEqual(again.json, { ...first.json, added: [] }, 'writing again adds nothing');
    assert.equal(again.stdout, sm(root, ['baseline', 'write']).stdout, 'byte-identical across runs');
    assert.equal(readFileSync(join(root, BASELINE), 'utf8'), sorted({ keys: [...CARD, SCRUB], schema: 1 }));

    const withDebt = sm(root, ['check']);
    assert.equal(withDebt.code, 0, 'existing debt passes');
    assert.deepEqual([withDebt.json.baseline, withDebt.json.suppressed, withDebt.json.findings], [BASELINE, 3, []]);
    assert.equal(sm(root, ['check', '--baseline', BASELINE]).stdout, withDebt.stdout, 'naming the file is the same answer');
    const everything = sm(root, ['check', '--no-baseline']);
    assert.deepEqual([everything.code, everything.json.baseline, everything.json.findings.length], [1, null, 3]);
    assert.deepEqual(sm(root, ['baseline', 'show']).json, { command: 'baseline', keys: [...CARD, SCRUB], path: BASELINE, schema: 1 });

    copyFileSync(fixture('timer-handle', 'fixpanel-fold', 'before.js'), join(root, 'fold.js'));
    const grown = sm(root, ['check']);
    assert.equal(grown.code, 1, 'a new finding fails');
    assert.deepEqual(grown.json.findings.map(f => f.key), [FOLD], 'the new finding only');
    assert.equal(grown.json.suppressed, 3);

    const refused = sm(root, ['baseline', 'write']);
    assert.equal(refused.code, 1);
    assert.equal(refused.json.error.code, 'baseline-growth');
    assert.deepEqual(refused.json.error.new, [FOLD]);
    assert.equal(readFileSync(join(root, BASELINE), 'utf8'), sorted({ keys: [...CARD, SCRUB], schema: 1 }), 'nothing written');

    const allowed = sm(root, ['baseline', 'write', '--allow-growth']);
    assert.equal(allowed.code, 0);
    assert.deepEqual([allowed.json.added, allowed.json.removed, allowed.json.count], [[FOLD], [], 4]);
    assert.equal(sm(root, ['check']).code, 0);

    copyFileSync(fixture('pointer-pair', 'scrub-module', 'after.js'), join(root, 'scrub.js'));
    const shrunk = sm(root, ['baseline', 'write']);
    assert.equal(shrunk.code, 0);
    assert.deepEqual([shrunk.json.added, shrunk.json.removed, shrunk.json.count], [[], [SCRUB], 3]);
    assert.equal(readFileSync(join(root, BASELINE), 'utf8'), sorted({ keys: [...CARD, FOLD], schema: 1 }));

    writeFileSync(join(root, BASELINE), '{ not json');
    assert.equal(sm(root, ['check']).json.error.code, 'bad-flag', 'a broken baseline is a usage error, never silently ignored');
  } finally { remove(root); }
});

test('baseline: write is bookkeeping, not a check: it logs nothing, and the next check opens no drift for accepted debt', () => {
  const root = repo({ 'scrub.js': fixture('pointer-pair', 'scrub-module', 'before.js') });
  try {
    assert.equal(sm(root, ['baseline', 'write']).code, 0);
    assert.deepEqual(logLines(root), []);
    assert.equal(sm(root, ['check']).code, 0);
    assert.deepEqual(logLines(root), []);
    assert.equal(sm(root, ['baseline', 'nope']).json.error.code, 'unknown-command');
  } finally { remove(root); }
});

test('hook with the baseline: an edit to a file with old debt is silence; a new violation in it fails with the new finding only', () => {
  const root = repo({ 'scrub.js': fixture('pointer-pair', 'scrub-module', 'before.js') });
  try {
    assert.equal(sm(root, ['baseline', 'write']).code, 0);
    const debt = hook(root, postToolUse(root, 'scrub.js'));
    assert.deepEqual([debt.code, debt.stdout, debt.stderr], [0, '', '']);

    appendFileSync(join(root, 'scrub.js'), "\nexport class Knob {\n  constructor() { addEventListener('keydown', () => this.turn()); }\n  turn() {}\n}\n");
    const drift = hook(root, postToolUse(root, 'scrub.js'));
    assert.equal(drift.code, 2);
    const answer = JSON.parse(drift.stderr);
    assert.deepEqual(answer.findings.map(f => f.key), ['sm/listener-pair|scrub.js|Knob.constructor|keydown:(anonymous)|1']);
    assert.deepEqual([answer.baseline, answer.suppressed], [BASELINE, 1]);
  } finally { remove(root); }
});
