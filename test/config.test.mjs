// Config-bound machines (spec 13): a table in `.state/machines/<id>.json` bound to code that never changed for the oracle.
// The mode (13.1), the sidecar and its errors (13.2, 13.3), write-site checking (13.4), the flag form (13.5), and the queries,
// diff, hook and baseline on a config-bound machine (13.6). Every test runs the real CLI on a temp root.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fixture, lineOf, remove, repo, sm, sorted, hookFindings } from './helpers.mjs';

const F = (/** @type {string[]} */ ...p) => fixture('config', ...p);
const SIDECAR = (/** @type {string} */ id) => `.state/machines/${id}.json`;
const brief = (/** @type {any} */ f) => [f.rule, f.level, f.file, f.line, f.key];
const json = (/** @type {unknown} */ v) => ({ text: JSON.stringify(v, null, 2) + '\n' });

const LAMP_CODE = { text: "export class Lamp {\n  #phase = 'off';\n  #run = 0;\n  on() { if (this.#phase === 'off') this.#phase = 'on'; }\n  async wait() { await 0; }\n}\n" };
const LAMP = { schema: 1, id: 'lamp', binding: { file: 'lamp.js', owner: 'Lamp', field: '#phase', token: '#run' }, initial: 'off', states: { off: { on: { turnOn: 'on' } }, on: { on: { turnOff: 'off' } } } };
const FLAGS = { schema: 1, id: 'lamp', binding: { file: 'lamp.js', owner: 'Lamp', flags: ['#lit'] }, initial: 'off', states: { off: { is: { '#lit': false }, on: { turnOn: 'on' } }, on: { is: { '#lit': true }, on: { turnOff: 'off' } } } };
const LIT_CODE = { text: 'export class Lamp {\n  #lit = false;\n  on() { this.#lit = true; }\n  off() { this.#lit = false; }\n}\n' };

// ---------- 13.4 and the two real fixtures ----------

test('config: the pre-conversion words editor, unedited, with a sidecar: saving and error decide nothing about cancel or unmount', () => {
  const code = F('text-edit-old', 'text-edit.js'), table = F('text-edit-old', 'text-edit.json');
  const root = repo({ 'text-edit.js': code, [SIDECAR('text-edit')]: table });
  try {
    const r = sm(root, ['check', '--advice']);
    assert.equal(r.code, 1, r.stdout);
    assert.deepEqual(r.json.files, [SIDECAR('text-edit'), 'text-edit.js'], 'a whole-repo check covers the sidecars');
    const gaps = r.json.findings.filter(f => f.rule === 'sm/graph-cancel-gap');
    assert.deepEqual(gaps.map(f => f.key.split('|')[3]), ['resolving.unmount', 'saving.cancel', 'saving.unmount', 'error.cancel', 'error.unmount']);
    const saving = gaps.find(f => f.key.endsWith('|saving.cancel|1'));
    assert.equal(saving.message, '`saving` does not decide what `cancel` does.', 'the real bug: keys dead while saving, as a state with no cancel');
    assert.deepEqual([saving.file, saving.line], [SIDECAR('text-edit'), lineOf(table, '"saving":')], 'graph findings sit in the sidecar at the state');
    assert.deepEqual(r.json.findings.filter(f => f.rule === 'sm/timer-handle').map(f => f.key), [
      'sm/timer-handle|text-edit.js|TextEditor.#follow|requestAnimationFrame|1',
      'sm/timer-handle|text-edit.js|TextEditor.#finish|setTimeout|1',
      'sm/timer-handle|text-edit.js|TextEditor.#refusal|setTimeout|1',
    ], 'the timers the converted editor later stored, blocking, in the code file');
    assert.equal(r.json.findings.find(f => f.rule === 'sm/timer-handle').fix, 'Store it: `this.#followTimer = requestAnimationFrame(…)`, and `cancelAnimationFrame(this.#followTimer)` on the exit path and before starting it again.');
    assert.deepEqual(r.json.findings.filter(f => f.rule === 'sm/machine-token-missing').map(f => [f.level, f.file]), [['advice', SIDECAR('text-edit')]], 'no token is advice here, never an error');
    assert.equal(r.json.findings.filter(f => f.rule === 'sm/flight-check').length, 0, 'no token, no flight-check');
    assert.deepEqual(r.json.summary, { advice: 1, error: 8 });
    assert.ok(!r.stdout.includes('#send') && !r.stdout.includes('@machine'), 'nothing asks the code to change shape');
    assert.equal(sm(root, ['on', 'text-edit', 'saving', 'cancel']).json.result, 'unhandled');
    assert.deepEqual(sm(root, ['list']).json.machines.map(m => [m.id, m.form, m.file, m.code, m.line]), [['text-edit', 'config', SIDECAR('text-edit'), 'text-edit.js', 3]]);
    const gapsCmd = sm(root, ['gaps', 'text-edit']);
    assert.equal(gapsCmd.code, 1);
    assert.equal(gapsCmd.json.findings.length, 5);
    assert.equal(r.stdout, sm(root, ['check', '--advice', '--no-cache']).stdout, 'byte-identical without the cache');
    assert.equal(r.stdout, sm(root, ['check', '--advice']).stdout, 'byte-identical from the cache');
  } finally { remove(root); }
});

test("config: the old fix panel's flags in the flag form: a write that leaves a combination no state has is advice; the state added to the sidecar, it is clean", () => {
  const code = F('fixpanel-flags', 'fixpanel.js');
  const root = repo({ 'fixpanel.js': code, [SIDECAR('fix-panel-flags')]: F('fixpanel-flags', 'before.json') });
  try {
    const r = sm(root, ['check', '--advice']);
    assert.equal(r.code, 0, 'advice never blocks');
    const combo = r.json.findings.filter(f => f.rule === 'sm/flags-combination');
    assert.deepEqual(combo.map(brief), [['sm/flags-combination', 'advice', 'fixpanel.js', lineOf(code, 'celebrate() {'), 'sm/flags-combination|fixpanel.js|FixPanel.celebrate|#done,#holding|1']]);
    assert.equal(combo[0].message, 'After this write the flags are `#holding = false`, `#done = true`, a combination no state of `fix-panel-flags` has.');
    assert.equal(combo[0].fix, 'Add the state this combination is to `states` in .state/machines/fix-panel-flags.json (with its `is`), or set the flag this write forgot.');
    assert.equal(r.json.findings.filter(f => f.rule === 'sm/implicit-machine').length, 0, 'an owner with a sidecar is no longer a machine without a table');
    // the third advice: the table's `write` flight, checked by the model (spec 22.5); on the flag form it never blocks
    assert.deepEqual(r.json.findings.filter(f => f.rule === 'sm/stale-answer').map(f => [f.level, f.file, f.line]), [['advice', 'fixpanel.js', lineOf(code, 'finally { this.#writing = false;')]]);
    assert.deepEqual(r.json.summary, { advice: 3, error: 0 });
    const show = sm(root, ['show', 'fix-panel-flags']).json.machine;
    assert.deepEqual([show.form, show.field, show.flags, show.send, show.token, show.code], ['config', null, ['#done', '#holding', '#keeping', '#on', '#undoing', '#writing'], null, null, 'fixpanel.js']);
    assert.deepEqual(show.states.find(s => s.name === 'writing').is, { '#done': false, '#holding': true, '#keeping': false, '#on': true, '#undoing': false, '#writing': true });
    copyFileSync(F('fixpanel-flags', 'after.json'), join(root, SIDECAR('fix-panel-flags')));
    const fixed = sm(root, ['check', '--advice']);
    assert.deepEqual(fixed.json.findings.map(f => f.rule).sort(), ['sm/machine-token-missing', 'sm/stale-answer'], 'editing the sidecar misses the cache for its code file');
    assert.equal(fixed.code, 0);
  } finally { remove(root); }
});

test('config: write-site checking on the fix panel\'s MOVES shape: a literal that is no state and a transition the table lacks block, an unpinned source is advice; the pair is clean', () => {
  const code = F('writes', 'moves', 'before.js'), table = F('writes', 'moves', 'before.json');
  const root = repo({ 'fixpanel.js': code, [SIDECAR('fix-panel')]: table });
  try {
    const r = sm(root, ['check', '--advice']);
    assert.equal(r.code, 1);
    assert.deepEqual(r.json.findings.map(brief), [
      ['sm/graph-unreachable', 'error', SIDECAR('fix-panel'), lineOf(table, '"writing"'), 'sm/graph-unreachable|.state/machines/fix-panel.json|machine:fix-panel|writing|1'],
      ['sm/source-unknown', 'advice', 'fixpanel.js', lineOf(code, "    this.#phase = 'closed';"), 'sm/source-unknown|fixpanel.js|FixPanel.show|closed|1'],
      ['sm/write-transition', 'error', 'fixpanel.js', lineOf(code, "    this.#phase = 'writing';"), 'sm/write-transition|fixpanel.js|FixPanel.take|holding->writing|1'],
      ['sm/source-unknown', 'advice', 'fixpanel.js', lineOf(code, "    this.#phase = 'resting';"), 'sm/source-unknown|fixpanel.js|FixPanel.take|resting|1'],
      ['sm/write-state', 'error', 'fixpanel.js', lineOf(code, "close() { this.#phase = 'closd'; }"), 'sm/write-state|fixpanel.js|FixPanel.close|closd|1'],
    ]);
    const [, show, take, after, close] = r.json.findings;
    assert.equal(take.message, '`#phase` goes from `holding` to `writing`, but no event of `holding` leads there.');
    assert.equal(take.fix, 'Add an event to `holding.on` that points at `writing` in .state/machines/fix-panel.json, or guard this write with the state it belongs to.');
    assert.equal(close.message, "`#phase` is set to `'closd'`, which is not a state of `fix-panel` (states: `closed`, `holding`, `resting`, `writing`).");
    assert.equal(close.fix, 'Add `closd` to `states` in .state/machines/fix-panel.json, or set one of `closed`, `holding`, `resting`, `writing`.');
    assert.equal(after.message, "`#phase` is set to `'resting'` with no guard that says which state it leaves.");
    assert.equal(after.fix, "Wrap the write in `if (this.#phase === '<from>')`, or make an earlier `if (this.#phase !== '<from>') return;` the last thing before it (no await between), so the transition can be checked.");
    assert.equal(show.rule, 'sm/source-unknown');
    assert.equal(r.json.findings.filter(f => f.rule === 'sm/flight-check').length, 0, 'the token guard is seen with the bound token');
    assert.equal(r.stdout, sm(root, ['check', '--advice', '--no-cache']).stdout);
    // the fix is partly the table (holding.on.take) and partly a re-read after the await: both in the pair
    copyFileSync(F('writes', 'moves', 'after.js'), join(root, 'fixpanel.js'));
    copyFileSync(F('writes', 'moves', 'after.json'), join(root, SIDECAR('fix-panel')));
    const fixed = sm(root, ['check', '--advice']);
    assert.deepEqual([fixed.code, fixed.json.findings], [0, []]);
  } finally { remove(root); }
});

test('config: every guard form of 13.4: === block, !== early return, || and && chains, switch labels and default, a union source, an await, a writing call, a second write, a conditional, an else, a nested callback', () => {
  const code = F('writes', 'guards', 'code.js');
  const root = repo({ 'code.js': code, [SIDECAR('lamp')]: F('writes', 'guards', 'lamp.json') });
  try {
    const r = sm(root, ['check', '--advice']);
    assert.equal(r.code, 1);
    const expected = readFileSync(code, 'utf8').split('\n').map((l, i) => [i + 1, l]).filter(([, l]) => l.includes('// finding:') && !l.startsWith('//'));
    assert.deepEqual(r.json.findings.filter(f => f.rule !== 'sm/timer-handle').map(f => f.line), expected.map(([n]) => n), 'exactly the marked lines, in order');
    assert.deepEqual(r.json.findings.map(f => f.key), [
      'sm/write-transition|code.js|Lamp.key|warming->dim|1',
      'sm/source-unknown|code.js|Lamp.key|off|1',
      'sm/write-transition|code.js|Lamp.reset|dim->warming|1',
      'sm/source-unknown|code.js|Lamp.fade|off|1',
      'sm/source-unknown|code.js|Lamp.cycle|on|1',
      'sm/target-unknown|code.js|Lamp.set||1',
      'sm/write-state|code.js|Lamp.broken|of|1',
      'sm/source-unknown|code.js|Lamp.toggle|off|1',
      'sm/source-unknown|code.js|Lamp.other|off|1',
      'sm/timer-handle|code.js|Lamp.later|setTimeout|1',
      'sm/source-unknown|code.js|Lamp.later|off|1',
    ]);
    assert.deepEqual(r.json.summary, { advice: 7, error: 4 });
    assert.equal(r.json.findings.find(f => f.rule === 'sm/target-unknown').message, '`#phase` is set to something that is not a state name the oracle can read.');
    assert.equal(r.stdout, sm(root, ['check', '--advice', '--no-cache']).stdout);
  } finally { remove(root); }
});

test('config: a module owner binds a top-level let; a parameter that shadows it is not a write', () => {
  const root = repo({ 'api.js': F('writes', 'module', 'api.js'), [SIDECAR('api-batcher')]: F('writes', 'module', 'api-batcher.json') });
  try {
    const r = sm(root, ['check', '--advice']);
    assert.equal(r.code, 0, 'the one finding is advice');
    assert.deepEqual(r.json.findings.map(brief), [['sm/source-unknown', 'advice', 'api.js', lineOf(F('writes', 'module', 'api.js'), "mode = 'direct';"), 'sm/source-unknown|api.js|module.flush|direct|1']]);
    assert.equal(r.json.findings[0].fix, "Wrap the write in `if (mode === '<from>')`, or make an earlier `if (mode !== '<from>') return;` the last thing before it (no await between), so the transition can be checked.");
    assert.deepEqual(sm(root, ['paths', 'api-batcher', 'direct']).json.path, [{ event: 'refused', from: 'batched', to: 'direct' }]);
  } finally { remove(root); }
});

// ---------- 13.2, 13.3 sidecar errors ----------

const errors = [
  { name: 'not JSON', text: { text: '{ "id": "lamp", ' }, rule: 'sm/parse', fix: 'Fix the JSON; nothing in this file was checked.', table: false },
  { name: 'id is not the file name', value: { ...LAMP, id: 'torch' }, rule: 'sm/machine-id-file', message: '`.state/machines/lamp.json` declares id `torch`; a sidecar is named after its id.', fix: 'Rename the file to `torch.json`, or set `id` to `lamp`.', table: false },
  { name: 'binding missing', value: (({ binding, ...rest }) => rest)(LAMP), rule: 'sm/machine-key-missing', message: 'Machine lamp is missing `binding`.', table: false },
  { name: 'binding.file missing', value: { ...LAMP, binding: { owner: 'Lamp', field: '#phase' } }, rule: 'sm/machine-key-missing', message: 'Machine lamp is missing `binding.file`.', table: false },
  { name: 'binding.owner missing', value: { ...LAMP, binding: { file: 'lamp.js', field: '#phase' } }, rule: 'sm/machine-key-missing', message: 'Machine lamp is missing `binding.owner`.', table: false },
  { name: 'neither field nor flags', value: { ...LAMP, binding: { file: 'lamp.js', owner: 'Lamp' } }, rule: 'sm/machine-key-missing', message: 'Machine lamp is missing `binding.field`.', table: false },
  { name: 'owner at the top level', value: { ...LAMP, owner: 'Lamp' }, rule: 'sm/machine-key-unknown', message: '`owner` is not a machine key (allowed here: `binding`, `cancel`, `flights`, `id`, `initial`, `promises`, `schema`, `states`).', table: false },
  { name: 'send in the binding', value: { ...LAMP, binding: { ...LAMP.binding, send: '#send' } }, rule: 'sm/machine-key-unknown', message: '`send` is not a machine key (allowed here: `field`, `file`, `flags`, `function`, `owner`, `queue`, `serialCalls`, `tag`, `token`).', table: false },
  { name: 'both field and flags', value: { ...LAMP, binding: { ...LAMP.binding, flags: ['#lit'] } }, rule: 'sm/machine-binding-shape', message: '`binding` names both `field` and `flags`; a machine has one.', table: false },
  { name: 'flags empty', value: { ...FLAGS, binding: { ...FLAGS.binding, flags: [] } }, rule: 'sm/machine-binding-shape', message: '`binding.flags` is empty.', table: false },
  { name: 'is in the field form', value: { ...LAMP, states: { ...LAMP.states, off: { ...LAMP.states.off, is: { '#phase': true } } } }, rule: 'sm/machine-binding-shape', message: '`off.is` is for the flag form; this machine binds `field`.', table: false },
  { name: 'a state without is', value: { ...FLAGS, states: { ...FLAGS.states, on: { on: { turnOff: 'off' } } } }, rule: 'sm/machine-binding-shape', message: '`on` has no `is`; in the flag form every state says what each flag is.', table: false },
  { name: 'is names a flag not bound', value: { ...FLAGS, states: { ...FLAGS.states, on: { is: { '#lit': true, '#warm': true }, on: { turnOff: 'off' } } } }, rule: 'sm/machine-binding-shape', message: '`on.is` names `#warm`, which is not in `binding.flags`.', table: false },
  { name: 'is misses a flag', value: { ...FLAGS, states: { ...FLAGS.states, on: { is: {}, on: { turnOff: 'off' } } } }, rule: 'sm/machine-binding-shape', message: '`on.is` does not say what `#lit` is.', table: false },
  { name: 'an is value that is none of the four', value: { ...FLAGS, states: { ...FLAGS.states, on: { is: { '#lit': 'yes' }, on: { turnOff: 'off' } } } }, rule: 'sm/machine-binding-shape', message: '`on.is.#lit` is a string; a flag is `true`, `false`, `null` or `"set"`.', table: false },
  { name: 'a flag boolean here and nullable there', value: { ...FLAGS, states: { ...FLAGS.states, on: { is: { '#lit': 'set' }, on: { turnOff: 'off' } } } }, rule: 'sm/machine-binding-shape', message: '`#lit` is boolean in `off` and nullable in `on`.', table: false },
  { name: 'schema 2', value: { ...LAMP, schema: 2 }, rule: 'sm/machine-binding-shape', message: '`schema` is 2; this sidecar format is schema 1.', table: false },
  { name: 'binding.file does not exist', value: { ...LAMP, binding: { ...LAMP.binding, file: 'torch.js' } }, rule: 'sm/machine-file-missing', message: '`binding.file` `torch.js` does not exist.', table: true },
  { name: 'binding.file outside include', value: { ...LAMP, binding: { ...LAMP.binding, file: 'notes.md' } }, rule: 'sm/machine-file-missing', message: '`binding.file` `notes.md` is outside `include`.', table: true },
  { name: 'owner not in the file', value: { ...LAMP, binding: { ...LAMP.binding, owner: 'Torch' } }, rule: 'sm/machine-owner-missing', message: 'Owner `Torch` is not declared in lamp.js.', fix: 'Fix `binding.owner` in .state/machines/lamp.json, or `binding.file`.', table: true },
  { name: 'field not on the owner', value: { ...LAMP, binding: { ...LAMP.binding, field: '#state' } }, rule: 'sm/machine-field-missing', message: '`Lamp` has no field `#state`.', fix: 'Fix `binding.field` in .state/machines/lamp.json: it names a field the owner declares.', table: true },
  { name: 'token not on the owner', value: { ...LAMP, binding: { ...LAMP.binding, token: '#flight' } }, rule: 'sm/machine-field-missing', message: '`Lamp` has no field `#flight`.', fix: 'Fix `binding.token` in .state/machines/lamp.json: it names a field the owner declares.', table: true },
  { name: 'a flag not on the owner', value: { ...FLAGS, binding: { ...FLAGS.binding, flags: ['#glow'] }, states: { off: { is: { '#glow': false }, on: { turnOn: 'on' } }, on: { is: { '#glow': true }, on: { turnOff: 'off' } } } }, code: LIT_CODE, rule: 'sm/machine-field-missing', message: '`Lamp` has no field `#glow`.', fix: 'Fix `binding.flags` in .state/machines/lamp.json: it names a field the owner declares.', table: true },
];

for (const c of errors) {
  test(`config: sidecar error: ${c.name} → ${c.rule}, in the sidecar${c.table ? ', table still answerable' : ''}`, () => {
    const root = repo({ 'lamp.js': c.code ?? LAMP_CODE, 'notes.md': { text: '# notes\n' }, [SIDECAR('lamp')]: c.text ?? json(c.value) });
    try {
      const r = sm(root, ['check', '--advice']);
      const hits = r.json.findings.filter(f => f.rule === c.rule);
      assert.equal(hits.length, 1, r.stdout);
      const [f] = hits;
      assert.equal(f.file, SIDECAR('lamp'));
      assert.equal(f.level, 'error');
      assert.ok(f.line >= 1 && f.column >= 1);
      assert.ok(f.key.startsWith(`${c.rule}|.state/machines/lamp.json|machine:`), f.key);
      if (c.message) assert.equal(f.message, c.message);
      if (c.fix) assert.equal(f.fix, c.fix);
      assert.equal(r.code, 1);
      const show = sm(root, ['show', 'lamp']);
      if (c.table) assert.equal(show.code, 0, 'a binding error leaves the table answerable');
      else assert.deepEqual([show.code, show.json.error.code], [2, 'unknown-machine'], 'a table error makes the machine invalid');
      const list = sm(root, ['list']);
      assert.ok(list.json.invalid.some(i => i.file === SIDECAR('lamp') && i.findings.some(x => x.rule === c.rule)), 'list.invalid names the sidecar');
      assert.equal(r.stdout, sm(root, ['check', '--advice', '--no-cache']).stdout);
    } finally { remove(root); }
  });
}

test('config: a second sidecar on the same owner and field is field-shared (14.1); a sidecar as a named check target covers its code file; an unknown target is skipped', () => {
  const root = repo({ 'lamp.js': LAMP_CODE, [SIDECAR('lamp')]: json(LAMP), [SIDECAR('torch')]: json({ ...LAMP, id: 'torch' }) });
  try {
    const dup = sm(root, ['check', '--advice']).json.findings.filter(f => f.rule === 'sm/machine-field-shared');
    assert.deepEqual(dup.map(f => [f.file, f.message, f.fix]), [[SIDECAR('torch'), "`#phase` is bound by `lamp` and `torch`; a field holds one machine's state.", 'Bind each machine to its own field: one phase (or one set of flags) per concern.']]);
    const named = sm(root, ['check', '--advice', SIDECAR('torch')]);
    assert.deepEqual(named.json.files, [SIDECAR('torch')]);
    assert.ok(named.json.findings.some(f => f.rule === 'sm/machine-field-shared'), 'the sidecar target is analysed with its code file');
    const missing = sm(root, ['check', '--advice', '.state/machines/nothing.json', 'lamp.js']);
    assert.deepEqual([missing.json.files, missing.json.skipped], [['lamp.js'], ['.state/machines/nothing.json']]);
  } finally { remove(root); }
});

// ---------- 13.1 mode ----------

test('config: mode in-file refuses a sidecar and reads literals as before', () => {
  const root = repo({ 'fixpanel.js': fixture('cli', 'fixpanel.js'), 'lamp.js': LAMP_CODE, [SIDECAR('lamp')]: json(LAMP) }, { config: { schema: 1, include: ['*.js'], exclude: [], mode: 'in-file' } });
  try {
    const r = sm(root, ['check', '--advice']);
    assert.equal(r.code, 1);
    assert.deepEqual(r.json.findings.map(brief), [['sm/machine-mode', 'error', SIDECAR('lamp'), 1, 'sm/machine-mode|.state/machines/lamp.json|machine:lamp||1']]);
    assert.equal(r.json.findings[0].message, '`.state/machines/lamp.json` is not read: `mode` is `in-file`.');
    assert.equal(r.json.findings[0].fix, 'Set `mode` to `config` or `both` in .state/config.json, or remove the file.');
    const list = sm(root, ['list']);
    assert.deepEqual(list.json.machines.map(m => [m.id, m.form]), [['fix-panel', 'file']]);
    assert.deepEqual(list.json.invalid.map(i => i.file), [SIDECAR('lamp')]);
    assert.equal(sm(root, ['on', 'fix-panel', 'holding', 'escape']).json.to, 'resting');
  } finally { remove(root); }
});

test('config: mode config refuses a literal, binds sidecars, and never asks for #send or a literal', () => {
  const literal = fixture('cli', 'fixpanel.js');
  const flags = fixture('mode-flags', 'fixpanel-six-flags', 'before.js');
  const root = repo({ 'fixpanel.js': literal, 'flags.js': flags, 'lamp.js': LAMP_CODE, [SIDECAR('lamp')]: json(LAMP) }, { config: { schema: 1, include: ['*.js'], exclude: [], mode: 'config' } });
  try {
    const r = sm(root, ['check', '--advice']);
    assert.equal(r.code, 1);
    const mode = r.json.findings.filter(f => f.rule === 'sm/machine-mode');
    assert.deepEqual(mode.map(brief), [['sm/machine-mode', 'error', 'fixpanel.js', lineOf(literal, 'export const FIX_PANEL'), 'sm/machine-mode|fixpanel.js|machine:fix-panel|fix-panel|1']]);
    assert.equal(mode[0].message, 'Machine `fix-panel` is declared in code, but `mode` is `config`.');
    assert.equal(mode[0].fix, 'Move the table to `.state/machines/fix-panel.json` with a `binding`, or set `mode` to `both`.');
    const implicit = r.json.findings.find(f => f.rule === 'sm/implicit-machine');
    assert.equal(implicit.fix, 'Declare the states in `.state/machines/fix-panel.json` (`binding.field` for a phase, `binding.flags` for booleans); the code need not change.');
    assert.ok(!r.stdout.includes('#send') && !r.stdout.includes('@machine'), r.stdout);
    // the literal is no machine in config mode; its value is listed only as a table drafted from the code (spec 25)
    assert.deepEqual(sm(root, ['list']).json.machines.filter(m => !m.drafted).map(m => [m.id, m.form]), [['lamp', 'config']], 'the literal is not listed in config mode');
    assert.equal(sm(root, ['show', 'fix-panel']).json.error.code, 'unknown-machine');
  } finally { remove(root); }
});

test('config: mode both (the default) takes either per machine; one id in both places is id-duplicate on both', () => {
  const root = repo({ 'fixpanel.js': fixture('cli', 'fixpanel.js'), 'lamp.js': LAMP_CODE, [SIDECAR('lamp')]: json(LAMP) });
  try {
    assert.deepEqual(sm(root, ['list']).json.machines.map(m => [m.id, m.form, m.code]), [['fix-panel', 'file', 'fixpanel.js'], ['lamp', 'config', 'lamp.js']]);
    assert.equal(sm(root, ['check', '--advice']).json.summary.error, 0);
    writeFileSync(join(root, SIDECAR('fix-panel')), json({ ...LAMP, id: 'fix-panel' }).text);
    const r = sm(root, ['check', '--advice']);
    const dup = r.json.findings.filter(f => f.rule === 'sm/machine-id-duplicate');
    assert.deepEqual(dup.map(f => [f.file, f.message]), [
      [SIDECAR('fix-panel'), 'Machine id `fix-panel` is also declared in fixpanel.js.'],
      ['fixpanel.js', 'Machine id `fix-panel` is also declared in .state/machines/fix-panel.json.'],
    ]);
    assert.deepEqual(sm(root, ['list']).json.machines.map(m => m.id), ['lamp'], 'both leave the list while the id is ambiguous');
  } finally { remove(root); }
});

test('config: an unknown mode is the usage error bad-config for every command', () => {
  const root = repo({ 'lamp.js': LAMP_CODE }, { config: { schema: 1, include: ['*.js'], exclude: [], mode: 'sidecar' } });
  try {
    for (const args of [['list'], ['check', '--advice'], ['show', 'lamp'], ['gaps']]) {
      const r = sm(root, args);
      assert.equal(r.code, 2, args.join(' '));
      assert.deepEqual(r.json, { error: { code: 'bad-config', message: '`mode` is "sidecar"; it is one of `in-file`, `config`, `both`.' }, schema: 1 });
    }
  } finally { remove(root); }
});

// ---------- 13.6 queries, diff, hook, baseline ----------

const GIT_ENV = { ...process.env, LC_ALL: 'C', GIT_AUTHOR_NAME: 'sm', GIT_AUTHOR_EMAIL: 'sm@test', GIT_COMMITTER_NAME: 'sm', GIT_COMMITTER_EMAIL: 'sm@test', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (/** @type {string} */ root, /** @type {string[]} */ args) => execFileSync('git', args, { cwd: root, env: GIT_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

test('config: show, paths and diff treat a config-bound machine like any other; diff reads the sidecar at the ref', () => {
  const root = repo({ 'lamp.js': LAMP_CODE, [SIDECAR('lamp')]: json(LAMP) });
  try {
    const show = sm(root, ['show', 'lamp']).json.machine;
    assert.deepEqual([show.form, show.file, show.code, show.line, show.field, show.flags, show.send, show.token], ['config', SIDECAR('lamp'), 'lamp.js', 3, '#phase', [], null, '#run']);
    assert.deepEqual(show.states[0], { final: false, flight: null, ignores: [], is: null, name: 'off', on: [{ event: 'turnOn', to: 'on' }] });
    assert.deepEqual(sm(root, ['paths', 'lamp', 'on']).json.path, [{ event: 'turnOn', from: 'off', to: 'on' }]);
    git(root, ['init', '-q', '-b', 'main']);
    git(root, ['add', '.']);
    git(root, ['commit', '-q', '-m', 'one']);
    assert.deepEqual(sm(root, ['diff', 'main']).json.machines, []);
    writeFileSync(join(root, SIDECAR('lamp')), json({ ...LAMP, states: { ...LAMP.states, on: { on: { turnOff: 'off', dim: 'dim' } }, dim: { on: { turnOff: 'off' } } } }).text);
    const d = sm(root, ['diff', 'main']);
    assert.equal(d.code, 0, d.stdout);
    assert.deepEqual(d.json.machines.map(m => [m.id, m.change, m.states.added, m.transitions.added]), [['lamp', 'changed', ['dim'], [{ event: 'turnOff', from: 'dim', to: 'off' }, { event: 'dim', from: 'on', to: 'dim' }]]]);
    assert.deepEqual(sm(root, ['diff', 'main', SIDECAR('lamp')]).json.machines.map(m => m.id), ['lamp'], 'the sidecar names the machine');
    assert.deepEqual(sm(root, ['diff', 'main', 'lamp.js']).json.machines.map(m => m.id), ['lamp'], 'so does its code file');
    assert.equal(d.stdout, sm(root, ['diff', 'main', '--no-cache', '--no-log']).stdout);
  } finally { remove(root); }
});

test('config: the hook answers for a sidecar path and for its code file; the baseline holds config-bound keys', () => {
  const root = repo({ 'fixpanel.js': F('writes', 'moves', 'before.js'), [SIDECAR('fix-panel')]: F('writes', 'moves', 'before.json') });
  const payload = (/** @type {string} */ file) => JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: join(root, file), old_string: 'a', new_string: 'b' }, cwd: root });
  try {
    for (const file of [SIDECAR('fix-panel'), 'fixpanel.js']) {
      const r = sm(root, ['check', '--hook'], { input: payload(file) });
      assert.equal(r.code, 2, file);
      assert.equal(r.stdout, '');
      const found = hookFindings(r.stderr);
      assert.deepEqual(found.map(f => f.rule), ['sm/graph-unreachable', 'sm/write-transition', 'sm/write-state'], 'the sidecar target covers its code file and the code file its sidecars');
      assert.ok(found.every(f => f.file === SIDECAR('fix-panel') || f.file === 'fixpanel.js'));
    }
    const written = sm(root, ['baseline', 'write']);
    assert.equal(written.code, 0, written.stdout);
    assert.deepEqual(written.json.added, [
      'sm/graph-unreachable|.state/machines/fix-panel.json|machine:fix-panel|writing|1',
      'sm/write-state|fixpanel.js|FixPanel.close|closd|1',
      'sm/write-transition|fixpanel.js|FixPanel.take|holding->writing|1',
    ]);
    const checked = sm(root, ['check', '--advice']);
    assert.deepEqual([checked.code, checked.json.suppressed, checked.json.summary], [0, 3, { advice: 2, error: 0 }]);
    assert.deepEqual([sm(root, ['check', '--hook'], { input: payload(SIDECAR('fix-panel')) }).code], [0], 'debt is silence');
    copyFileSync(F('writes', 'moves', 'after.json'), join(root, SIDECAR('fix-panel')));
    const after = sm(root, ['check', '--hook'], { input: payload(SIDECAR('fix-panel')) });
    assert.equal(after.code, 0, 'the table fix removes two keys; the rest is debt');
    assert.equal(sm(root, ['check', '--advice']).json.suppressed, 1);
  } finally { remove(root); }
});

test('config: determinism: every command on a config-bound root is byte-identical across runs and with --no-cache / --no-log', () => {
  const root = repo({ 'code.js': F('writes', 'guards', 'code.js'), [SIDECAR('lamp')]: F('writes', 'guards', 'lamp.json'), 'fixpanel.js': fixture('cli', 'fixpanel.js') });
  try {
    for (const args of [['list'], ['show', 'lamp'], ['on', 'lamp', 'on', 'dim'], ['paths', 'lamp', 'dim'], ['gaps'], ['check', '--advice'], ['check', '--advice', SIDECAR('lamp')], ['check', '--advice', 'code.js']]) {
      const first = sm(root, args);
      assert.equal(first.stdout, sorted(first.json), args.join(' '));
      assert.equal(first.stdout, sm(root, args).stdout, `${args.join(' ')} again`);
      assert.equal(first.stdout, sm(root, [...args, '--no-cache']).stdout, `${args.join(' ')} --no-cache`);
      assert.equal(first.stdout, sm(root, [...args, '--no-log', '--no-cache']).stdout, `${args.join(' ')} --no-log`);
    }
  } finally { remove(root); }
});
