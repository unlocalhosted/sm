// Spec 22: onboarding a codebase whose code may not be edited. The real CLI on a git repository: `init` writes only
// `.state/`, the tables follow the code through renames, new states, moves and deletions (by the agent's edit hook, the
// pre-commit sync, or CI), and the edit hook tells an agent only what its edit brought.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, remove, repo, sm } from './helpers.mjs';

const git = (/** @type {string} */ root, /** @type {string[]} */ args) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: root, stdio: 'ignore' });
const table = (/** @type {string} */ root, /** @type {string} */ id) => JSON.parse(readFileSync(join(root, '.state/machines', `${id}.json`), 'utf8'));
const edit = (/** @type {string} */ root, /** @type {string} */ file, /** @type {(s: string) => string} */ f) => writeFileSync(join(root, file), f(readFileSync(join(root, file), 'utf8')));
const hook = (/** @type {string} */ root, /** @type {string} */ file) => sm(root, ['check', '--hook'], { input: JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: join(root, file) } }) });

test('onboarding: init writes only .state, a table per real machine and today\'s findings as the baseline; the tables follow renames, new states, moves and deletions; the hook names only what an edit brought', () => {
  const root = repo({ 'src/app.tsx': fixture('onboard', 'app.tsx') }, { config: null });
  try {
    git(root, ['init', '-q']);
    git(root, ['add', '-A']); git(root, ['commit', '-qm', 'app']);
    const before = readFileSync(join(root, 'src/app.tsx'), 'utf8');
    const init = sm(root, ['init']);
    assert.equal(init.code, 0, init.stdout + init.stderr);
    assert.equal(readFileSync(join(root, 'src/app.tsx'), 'utf8'), before, 'init edits no code');
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(root, '.state/generated.json'), 'utf8')).tables), ['loader-status', 'steps-stage']);
    assert.deepEqual(JSON.parse(readFileSync(join(root, '.state/baseline.json'), 'utf8')).keys, ['sm/stuck-wait|src/app.tsx|Save.onClick|saving|1']);
    assert.ok(existsSync(join(root, '.state/hooks/pre-commit')) && existsSync(join(root, '.state/hooks/claude-settings.json')));
    assert.equal(sm(root, ['check']).code, 0, 'a fresh init checks clean');
    git(root, ['add', '-A']); git(root, ['commit', '-qm', 'sm init']);

    // an agent renames the wizard: its table is bound again
    edit(root, 'src/app.tsx', s => s.replace('export function Steps()', 'export function Wizard()'));
    let h = hook(root, 'src/app.tsx');
    assert.equal(h.code, 0, h.stderr);
    assert.match(JSON.parse(h.stdout).hookSpecificOutput.additionalContext, /steps-stage: moved, now bound to src\/app\.tsx Wizard\(\)/);
    assert.equal(table(root, 'steps-stage').binding.function, 'Wizard');

    // it adds a step: the generated table follows
    edit(root, 'src/app.tsx', s => s.replace("{stage === 'gate' && <button onClick={() => setStage('done')}>next</button>}", "{stage === 'gate' && <button onClick={() => setStage('review')}>next</button>}\n    {stage === 'review' && <button onClick={() => setStage('done')}>next</button>}").replace("'lab' | 'gate' | 'done'", "'lab' | 'gate' | 'review' | 'done'"));
    h = hook(root, 'src/app.tsx');
    assert.equal(h.code, 0, h.stderr);
    assert.ok('review' in table(root, 'steps-stage').states);

    // it drops a finally: the hook blocks on that one finding, in text; the known one (in the baseline) is not shown
    edit(root, 'src/app.tsx', s => s.replace('try { await pay(); } finally { setPaying(false); }', 'await pay(); setPaying(false);'));
    h = hook(root, 'src/app.tsx');
    assert.equal(h.code, 2);
    assert.match(h.stderr, /Your edit to src\/app\.tsx brought 1 finding:\n\nsrc\/app\.tsx:\d+  stuck-wait\n  `Pay\(\)\.paying`/);
    assert.doesNotMatch(h.stderr, /Save\(\)\.saving/);
    edit(root, 'src/app.tsx', s => s.replace('await pay(); setPaying(false);', 'try { await pay(); } finally { setPaying(false); }'));
    git(root, ['add', '-A']); git(root, ['commit', '-qm', 'review step']);

    // a person moves the file with no agent: the staged sync rebinds, and the known finding stays known
    mkdirSync(join(root, 'src/flows'));
    git(root, ['mv', 'src/app.tsx', 'src/flows/app.tsx']);
    const s = sm(root, ['sync', '--staged', '--stage']);
    assert.deepEqual(s.json.actions.map((/** @type {any} */ a) => [a.id, a.action]), [['loader-status', 'moved'], ['steps-stage', 'moved']]);
    assert.equal(sm(root, ['sync', '--check']).code, 0, 'CI: the tables are in step');
    const c = sm(root, ['check', '--text']);
    assert.equal(c.code, 0, c.stdout);
    assert.match(c.stdout, /no findings \(1 known, in the baseline\)/);

    // the loader is deleted: its untouched table goes; a table a person edited is kept and said
    const t = table(root, 'steps-stage'); t.cancel = ['reset'];
    writeFileSync(join(root, '.state/machines/steps-stage.json'), JSON.stringify(t, null, 2) + '\n');
    edit(root, 'src/flows/app.tsx', x => x.slice(0, x.indexOf('export function Wizard')) + x.slice(x.indexOf('export function Tabs')));
    const gone = sm(root, ['sync']);
    assert.deepEqual(gone.json.actions.map((/** @type {any} */ a) => [a.id, a.action]), [['steps-stage', 'orphaned'], ['loader-status', 'removed']]);
    assert.ok(!existsSync(join(root, '.state/machines/loader-status.json')) && existsSync(join(root, '.state/machines/steps-stage.json')));
    void renameSync;
  } finally { remove(root); }
});
