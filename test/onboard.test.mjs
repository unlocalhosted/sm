// Spec 22: onboarding a codebase whose code may not be edited. The real CLI on a git repository: `init` writes only
// `.state/`, the tables follow the code through renames, new states, moves and deletions (by the agent's edit hook, the
// pre-commit sync, or CI), and the edit hook tells an agent only what its edit brought.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, remove, repo, sm } from './helpers.mjs';
import { validateSarif } from './schema.mjs';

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

test('pull request: init names the folders it left out; CI forms say what to do, annotate the changed line and describe the change in words', () => {
  const root = repo({ 'src/app.tsx': fixture('onboard', 'app.tsx'), 'web/page.js': { text: 'export const page = 1;\n' } }, { config: null });
  try {
    git(root, ['init', '-q']);
    git(root, ['add', '-A']); git(root, ['commit', '-qm', 'app']);
    const init = sm(root, ['init']);
    assert.equal(init.code, 0, init.stdout + init.stderr);
    assert.deepEqual(init.json.steps[0].skipped, ['web']);
    assert.ok(init.json.next.includes('Not read: web/. Add them to `include` in .state/config.json if they hold source.'));
    const wf = readFileSync(join(root, '.state/hooks/github-workflow.yml'), 'utf8');
    assert.match(wf, /fetch-depth: 0/);
    assert.match(wf, /sm sync --check --format github\n/);
    assert.match(wf, /sm check --format github --no-log\n/);
    assert.match(wf, /sm diff origin\/\$\{\{ github\.base_ref \}\} --text >> "\$GITHUB_STEP_SUMMARY"\n\s+if: always\(\)/);
    git(root, ['add', '-A']); git(root, ['commit', '-qm', 'sm init']);

    // CI: a rename with no `sm sync` run. The failure says what to do, in the form it was asked for
    edit(root, 'src/app.tsx', s => s.replace('export function Steps()', 'export function Wizard()'));
    const plain = sm(root, ['sync', '--check']);
    assert.equal(plain.code, 1);
    assert.equal(plain.stderr, 'sm: 1 state table is behind the code. Run `sm sync` and commit .state/. (A new sm version can redraft every generated table once.)\n');
    assert.equal(plain.json.actions[0].id, 'steps-stage');
    const gh = sm(root, ['sync', '--check', '--format', 'github']);
    assert.equal(gh.code, 1);
    assert.match(gh.stdout, /^::error::1 state table is behind the code\. Run `sm sync` and commit \.state\/\. \(A new sm version can redraft every generated table once\.\)\nsm kept the state tables/);
    assert.equal(sm(root, ['sync']).code, 0);
    git(root, ['add', '-A']); git(root, ['commit', '-qm', 'rename']);

    // a new step: the table changes, and the diff against the last commit says so in one paragraph
    edit(root, 'src/app.tsx', s => s.replace("{stage === 'gate' && <button onClick={() => setStage('done')}>next</button>}", "{stage === 'gate' && <button onClick={() => setStage('review')}>next</button>}\n    {stage === 'review' && <button onClick={() => setStage('done')}>next</button>}").replace("'lab' | 'gate' | 'done'", "'lab' | 'gate' | 'review' | 'done'"));
    assert.equal(sm(root, ['sync']).code, 0);
    git(root, ['add', '-A']); git(root, ['commit', '-qm', 'review step']);
    const d = sm(root, ['diff', 'HEAD~1', '--text']);
    assert.equal(d.code, 0, d.stderr);
    assert.match(d.stdout, /^sm: what this change did to the state tables, against HEAD~1:\n\nThis edit adds state `review`.* in `steps-stage`\.\n$/);
    assert.equal(sm(root, ['diff', 'HEAD', '--text']).stdout, 'sm: no state table changed against HEAD.\n');

    // the one new bug is annotated on its line, and in SARIF; the known one (in the baseline) is not
    edit(root, 'src/app.tsx', s => s.replace('try { await pay(); } finally { setPaying(false); }', 'await pay(); setPaying(false);'));
    const line = readFileSync(join(root, 'src/app.tsx'), 'utf8').split('\n').findIndex(l => l.includes('await pay(); setPaying(false);')) + 1;
    const a = sm(root, ['check', '--format', 'github', '--no-log']);
    assert.equal(a.code, 1);
    assert.match(a.stdout, new RegExp(`^::error file=src/app\\.tsx,line=${line},endLine=${line},col=\\d+,endColumn=\\d+,title=sm/stuck-wait::\`Pay\\(\\)\\.paying\` is set to .*Fix: Put it back in a \`finally\`.*\\n$`));
    assert.equal(a.stdout.trim().split('\n').length, 1);
    const sar = sm(root, ['check', '--format', 'sarif', '--no-log']);
    assert.deepEqual(validateSarif(sar.json), []);
    assert.deepEqual(sar.json.runs[0].results.filter((/** @type {any} */ r) => r.level === 'error').map((/** @type {any} */ r) => [r.ruleId, r.locations[0].physicalLocation.region.startLine]), [['sm/stuck-wait', line]]);
  } finally { remove(root); }
});

test('pull request: in a monorepo, annotation paths are relative to the repository, not to sm\'s root', () => {
  const root = repo({ 'packages/app/src/app.tsx': fixture('onboard', 'app.tsx') }, { config: null });
  try {
    git(root, ['init', '-q']);
    const pkg = join(root, 'packages/app');
    assert.equal(sm(pkg, ['init']).code, 0);
    edit(root, 'packages/app/src/app.tsx', s => s.replace('try { await pay(); } finally { setPaying(false); }', 'await pay(); setPaying(false);'));
    const a = sm(pkg, ['check', '--format', 'github', '--no-log']);
    assert.match(a.stdout, /^::error file=packages\/app\/src\/app\.tsx,line=\d+,/);
    assert.equal(sm(pkg, ['check', '--format', 'sarif', '--no-log']).json.runs[0].results.find((/** @type {any} */ r) => r.level === 'error').locations[0].physicalLocation.artifactLocation.uri, 'packages/app/src/app.tsx');
  } finally { remove(root); }
});

test('onboarding: after init, an edit that adds one guarded step is told as one move, by sync and by the hook', () => {
  const root = repo({ 'src/wizard.tsx': fixture('draft', 'wizard.tsx') }, { config: null });
  try {
    git(root, ['init', '-q']);
    assert.equal(sm(root, ['init']).code, 0);
    git(root, ['add', '-A']); git(root, ['commit', '-qm', 'app and sm init']);
    assert.deepEqual(table(root, 'wizard-step').states, { fill: { on: { back: 'pick', clickReview: 'review' } }, pick: { on: { clickFill: 'fill' } }, review: { on: { clickFill: 'fill' } } });
    // one more button, drawn only in `review`
    edit(root, 'src/wizard.tsx', s => s.replace("    {step === 'review' && <button onClick={() => setStep('fill')}>Edit</button>}", "    {step === 'review' && <button onClick={() => setStep('fill')}>Edit</button>}\n    {step === 'review' && <button onClick={() => setStep('done')}>Done</button>}").replace("'pick' | 'fill' | 'review'", "'pick' | 'fill' | 'review' | 'done'"));
    const behind = sm(root, ['sync', '--check']);
    assert.equal(behind.code, 1, 'the table is behind the code');
    assert.equal(behind.stderr, 'sm: 1 state table is behind the code. Run `sm sync` and commit .state/. (A new sm version can redraft every generated table once.)\n');
    const s = sm(root, ['sync']);
    assert.deepEqual(s.json.actions, [{ action: 'updated', file: 'src/wizard.tsx', id: 'wizard-step', why: 'new state `done`; now lets `review --clickDone--> done`' }]);
    const h = hook(root, 'src/wizard.tsx');
    assert.equal(h.code, 0, h.stderr);
    const said = JSON.parse(h.stdout).hookSpecificOutput.additionalContext;
    assert.match(said, /This edit adds state `done`; now lets `clickDone` take `review` to `done` in `wizard-step`\./);
    assert.equal(said.match(/now lets/g).length, 1, said);
  } finally { remove(root); }
});
