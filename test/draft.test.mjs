// Spec 18.5 and 13.4: a drafted table holds the transitions the code can make. The real CLI on five small files; the
// tables are output other tools read (the sidecar, `sm sync`, the edit hook), so their JSON is pinned.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { fixture, remove, repo, sm } from './helpers.mjs';

const config = { schema: 1, mode: 'both', include: ['*.ts', '*.tsx'], exclude: [] };
/** @param {string} name */
const draftOf = (name) => {
  const root = repo({ [name]: fixture('draft', name) }, { config });
  try {
    const d = sm(root, ['draft', name]);
    assert.equal(d.code, 0, d.stdout + d.stderr);
    assert.equal(d.json.drafts.length, 1, d.stdout);
    return d.json.drafts[0];
  } finally { remove(root); }
};
const kinds = (/** @type {any} */ d) => d.open.map((/** @type {any} */ o) => o.kind);

test('draft: a write under a test in the JSX is an edge from the tested state only, inline or through a named handler', () => {
  const d = draftOf('wizard.tsx');
  assert.deepEqual(d.table.states, {
    fill: { on: { back: 'pick', clickReview: 'review' } },
    pick: { on: { clickFill: 'fill' } },
    review: { on: { clickFill: 'fill' } },
  });
  assert.deepEqual(kinds(d), ['cancel']);
  assert.deepEqual(d.waits, []);
});

test('draft: a write after an await is an edge from the state the function was in when it began to wait, and is said', () => {
  const d = draftOf('loader.tsx');
  assert.deepEqual(d.table.states, {
    done: { final: true },
    idle: { on: { startLoading: 'loading' } },
    loading: { flight: 'start', on: { click: 'idle', startDone: 'done' } },
  });
  // spec 22.5: the state the answer comes home to is drafted as a wait, so `sm prove` has something to check
  assert.deepEqual(d.table.flights, { start: { ifLeft: 'drop' } });
  assert.equal(d.open.find((/** @type {any} */ o) => o.kind === 'flight').message,
    'Drafted as the wait of `loading` (`start`), with `ifLeft: "drop"`: an answer whose state was left should do nothing. `sm prove` says whether the code keeps to that; to hand a late answer on instead (`"handOff"`) is yours to decide.');
  // nothing in the code leaves `done`: it is drafted as the end, and said
  assert.deepEqual(kinds(d), ['cancel', 'end', 'flight', 'lands-late']);
  assert.equal(d.open.find((/** @type {any} */ o) => o.kind === 'lands-late').message,
    'Line 8: `startDone` is drafted from `loading`, where `start` waits. If another handler leaves `loading` first, the code still sets `done`.');
  assert.deepEqual(d.waits, [{ by: 'start', events: ['startDone'], kind: 'answer', state: 'loading' }]);
});

test('draft, flags: a step is drafted only from the combinations its guards allow; a combination no step reaches is no state', () => {
  const d = draftOf('finder.ts');
  assert.deepEqual(d.table.states, {
    active: { is: { active: true, working: false }, on: { applyWorking: 'activeWorking', close: 'idle' } },
    activeWorking: { flight: 'apply', is: { active: true, working: true }, on: { applyIdle: 'active' } },
    idle: { is: { active: false, working: false }, on: { open: 'active' } },
  });
  assert.ok(!('working' in d.table.states), '`working` alone cannot happen: a search starts only while the finder is open');
  assert.deepEqual(kinds(d), ['cancel', 'flight', 'lands-late'], 'every step has a guard: nothing is widened');
  assert.deepEqual(d.waits, [{ by: 'apply', events: ['applyIdle'], kind: 'answer', state: 'activeWorking' }]);
  assert.deepEqual(d.table.flights, { apply: { ifLeft: 'drop' } });
});

test('draft: a named test of the state (`const isPick = step === \'pick\'`) is read where the name is tested; `!` is every other state', () => {
  const d = draftOf('alias.tsx');
  assert.deepEqual(d.table.states, {
    done: { on: { clickPick: 'pick' } },
    fill: { on: { clickDone: 'done' } },
    pick: { on: { clickFill: 'fill' } },
  });
  assert.deepEqual(kinds(d), ['cancel']);
});

test('draft: a handler used under a test and also with none stays an edge from every other state, and is listed as open', () => {
  const d = draftOf('mixed.tsx');
  assert.deepEqual(d.table.states, {
    a: { on: { clickB: 'b' } },
    b: { on: { clickC: 'c', reset: 'a' } },
    c: { on: { reset: 'a' } },
  });
  assert.deepEqual(kinds(d), ['cancel', 'unknown-source']);
  assert.match(d.open[1].message, /^Line 5: `reset` sets `a` with no guard that says which state it leaves/);
});

test('draft: the tables written are clean against the code they were read from', () => {
  const names = ['wizard.tsx', 'loader.tsx', 'finder.ts', 'alias.tsx', 'mixed.tsx'];
  const root = repo(Object.fromEntries(names.map(n => [n, fixture('draft', n)])), { config });
  try {
    const w = sm(root, ['draft', '--write']);
    assert.equal(w.json.written.length, 5, w.stdout);
    const c = sm(root, ['check', '--no-cache']);
    // what is left is true of the code: the loader's two bugs (a table does not fix them; the late answer is now told by
    // the model, with its steps). Its `done` is drafted as the end, so it is no longer a dead end.
    assert.deepEqual(c.json.findings.filter((/** @type {any} */ f) => f.level === 'error').map((/** @type {any} */ f) => f.rule).sort(), ['sm/stale-answer', 'sm/stuck-wait']);
    assert.deepEqual(c.json.findings.filter((/** @type {any} */ f) => f.rule.startsWith('sm/write-')), []);
  } finally { remove(root); }
});

test('draft: a phase whose start depends on a prop is drafted from the last arm, and the other is said', () => {
  const d = draftOf('either.tsx');
  assert.equal(d.table.initial, 'predict');
  assert.deepEqual(d.table.states, {
    drive: { on: { clickLaid: 'laid' } },
    laid: { final: true },
    predict: { on: { clickDrive: 'drive' } },
  });
  assert.ok(d.open.some((/** @type {any} */ o) => o.kind === 'unknown-start' && /starts as `laid` or `predict`/.test(o.message)), JSON.stringify(d.open));
});

test('draft and check: a test in an `else if` after a write in the first branch still says which state it leaves', () => {
  const d = draftOf('chain.tsx');
  assert.ok(!d.open.some((/** @type {any} */ o) => o.kind === 'unknown-source'), JSON.stringify(d.open));
  const root = repo({ 'chain.tsx': fixture('draft', 'chain.tsx') }, { config });
  try {
    assert.equal(sm(root, ['draft', '--write']).code, 0);
    const c = sm(root, ['check', '--no-cache', '--advice']);
    assert.deepEqual(c.json.findings.filter((/** @type {any} */ f) => f.rule === 'sm/source-unknown'), []);
  } finally { remove(root); }
});

test('draft: a handler called only from another handler runs in the state the caller is drawn in', () => {
  // `animate()` is called from `onCorrect`, which is drawn under `stage === 'predict'`: it leaves `predict`, not every state
  const d = draftOf('caller.tsx');
  assert.deepEqual(d.table.states, {
    animate: { on: { animateShow: 'show' } },
    done: { final: true },
    predict: { on: { animateAnimate: 'animate' } },
    show: { on: { finish: 'done' } },
  });
  assert.ok(!d.open.some((/** @type {any} */ o) => o.kind === 'unknown-source'), JSON.stringify(d.open));
});

test('draft and check: a step counted 0, 1, 2 is a table of numbered states, and a step the table lacks is reported', () => {
  const d = draftOf('steps.tsx');
  assert.equal(d.table.initial, '0');
  assert.deepEqual(Object.fromEntries(Object.entries(d.table.states).map(([k, v]) => [k, Object.values(/** @type {any} */ (v).on ?? {})])), { 0: ['1'], 1: ['2'], 2: ['0'] });
  const root = repo({ 'steps.tsx': fixture('draft', 'steps.tsx') }, { config });
  try {
    assert.equal(sm(root, ['draft', '--write']).code, 0);
    const clean = sm(root, ['check', '--no-cache', '--advice']);
    assert.deepEqual(clean.json.findings.filter((/** @type {any} */ f) => f.rule.startsWith('sm/write-') || f.rule === 'sm/machine-name-shape'), []);
    // take away 1 → 2: the `s => s + 1` drawn under `step === 1` is now a step the table does not have
    const path = join(root, '.state', 'machines', d.table.id + '.json');
    const t = JSON.parse(readFileSync(path, 'utf8'));
    t.states['1'].on = {};
    writeFileSync(path, JSON.stringify(t));
    const broken = sm(root, ['check', '--no-cache']);
    assert.ok(broken.json.findings.some((/** @type {any} */ f) => f.rule === 'sm/write-transition' && f.line === 7), broken.stdout);
  } finally { remove(root); }
});

test('check: a late answer to a request that changed the server is not to be dropped; the fix keeps the person waiting', () => {
  const root = repo({ 'reset.tsx': fixture('draft', 'reset.tsx') }, { config });
  try {
    assert.equal(sm(root, ['draft', '--write']).code, 0);
    const c = sm(root, ['check', '--no-cache']);
    const late = c.json.findings.find((/** @type {any} */ f) => f.rule === 'sm/stale-answer');
    assert.ok(late, c.stdout);
    // the fix names the request that changed something, and does not tell the code to ignore its answer
    assert.match(late.fix, /`signIn`/);
    assert.doesNotMatch(late.fix, /run number/);
  } finally { remove(root); }
});

test('check: writes from callbacks that run later, with no guard, are one note for the machine that lists each', () => {
  const root = repo({ 'quiz.tsx': fixture('later', 'quiz.tsx') }, { config });
  try {
    assert.equal(sm(root, ['draft', '--write']).code, 0);
    const c = sm(root, ['check', '--no-cache', '--advice']);
    const notes = c.json.findings.filter((/** @type {any} */ f) => f.rule === 'sm/source-unknown');
    assert.equal(notes.length, 1, c.stdout);
    assert.match(notes[0].message, /2 callbacks that run later/);
    assert.match(notes[0].message, /line 6 .*line 7/);
  } finally { remove(root); }
});

test('check: a way out the code turns off while the request is out (disabled, or an early return on its flag) is not a late answer', () => {
  /** @param {string} name */
  const late = (name) => {
    const root = repo({ 'reset.tsx': fixture('held', name) }, { config });
    try {
      assert.equal(sm(root, ['draft', '--write']).code, 0);
      return sm(root, ['check', '--no-cache']).json.findings.some((/** @type {any} */ f) => f.rule === 'sm/stale-answer');
    } finally { remove(root); }
  };
  // `loading` is up from before the wait until its `finally`: the button is off, or its handler returns
  assert.equal(late('disabled.tsx'), false);
  assert.equal(late('returns.tsx'), false);
  // the flag cleared in the answer's callback (awaited, or a promise chain), the send inside \`startTransition\` in the
  // turned-off button, a request whose function \`draft\` renamed (\`handle_verify\` is \`handleVerify\`): held too
  for (const name of ['finally-callback.tsx', 'chain.tsx', 'transition.tsx', 'snake.tsx']) assert.equal(late(name), false, name);
  // nothing turns the way out off, or the flag drops before the wait: the late answer is still told
  assert.equal(late('open.tsx'), true);
  assert.equal(late('early.tsx'), true);
  // a second way out that is never turned off, the flag down between two waits, a flag raised only sometimes, the
  // button's function reached another way (Escape): each one leaves a way out open while the request is out
  for (const name of ['callback.tsx', 'between.tsx', 'sometimes.tsx', 'escape.tsx']) assert.equal(late(name), true, name);
});
