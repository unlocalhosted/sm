// Spec 18: React state. The real CLI on small components written after the shapes met in a React app (crafting-ui):
// machines with no table found in components and hooks, a sidecar binding a component's state, reads that see an earlier
// render, `sm draft` writing the tables, and prove reading a component's answers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, remove, repo, sm } from './helpers.mjs';

const F = (/** @type {string} */ name) => fixture('react', name);
const config = { schema: 1, include: ['*.tsx'], exclude: [] };
const keys = (/** @type {any} */ r) => r.json.findings.map((/** @type {any} */ f) => [f.rule, f.level, f.key]);

test('implicit: a copy button, a magnifier hook and a drag are machines; a refresh latch is a stuck wait, not a machine; a token-guarded latch, loose toggles, hover and press, two states and an effect flag are not', () => {
  const root = repo({ 'components.tsx': F('components.tsx') }, { config });
  try {
    const r = sm(root, ['check', 'components.tsx']);
    assert.equal(r.code, 1);
    assert.deepEqual(keys(r), [
      ['sm/implicit-machine', 'error', 'sm/implicit-machine|components.tsx|CopyChip|phase:state|1'],
      ['sm/implicit-machine', 'error', 'sm/implicit-machine|components.tsx|useMagnifier|flags:dragging,lingering|1'],
      ['sm/stuck-wait', 'error', 'sm/stuck-wait|components.tsx|Refresh.go|busy|1'],
      ['sm/implicit-machine', 'error', 'sm/implicit-machine|components.tsx|Knob|flags:dragging,settled|1'],
    ]);
    assert.match(r.json.findings[0].message, /^`CopyChip\(\)\.state` is a machine without a table: it holds `copied`, `failed`, `idle`/);
    assert.match(r.json.findings[1].message, /^`useMagnifier\(\)` steers on 2 booleans/);
    assert.match(r.json.findings[0].fix, /sm draft components\.tsx/);
  } finally { remove(root); }
});

test('stale-read: a decision after an await and in a timer; a ref, a passed value, a frame, a returning branch, an own setter and a property are left alone', () => {
  const root = repo({ 'stale.tsx': F('stale.tsx') }, { config });
  try {
    const r = sm(root, ['check', 'stale.tsx']);
    const stale = r.json.findings.filter((/** @type {any} */ f) => f.rule === 'sm/stale-read');
    assert.deepEqual(stale.map((/** @type {any} */ f) => [f.line, f.key]), [
      [12, 'sm/stale-read|stale.tsx|Save.save|status|1'],
      [16, 'sm/stale-read|stale.tsx|Save.later|count|1'],
    ]);
    assert.equal(stale[0].message, '`status` here is the value from the render that started this work, after its await, not the current one: it cannot see a change made since.');
    assert.equal(stale[1].fix, 'Keep the value in a ref as well (`countRef.current`) and read that, or decide in an updater: `setCount(prev => …)`.');
  } finally { remove(root); }
});

test('sidecar: setter calls are checked writes, an updater is a guarded move, a ref is the token, flight-check sees a late write', () => {
  const root = repo({ 'fetcher.tsx': F('fetcher.tsx'), '.state/machines/fetcher.json': F('fetcher.json') }, { config });
  try {
    const r = sm(root, ['check', 'fetcher.tsx', '--advice']);
    assert.equal(r.code, 1);
    assert.deepEqual(keys(r), [
      ['sm/source-unknown', 'advice', 'sm/source-unknown|fetcher.tsx|Fetcher.sloppy|loading|1'],
      ['sm/flight-check', 'error', 'sm/flight-check|fetcher.tsx|Fetcher.sloppy|phase|1'],
      ['sm/source-unknown', 'advice', 'sm/source-unknown|fetcher.tsx|Fetcher.sloppy|shown|1'],
      ['sm/write-transition', 'error', 'sm/write-transition|fetcher.tsx|Fetcher.skip|idle->shown|1'],
      ['sm/source-unknown', 'advice', 'sm/source-unknown|fetcher.tsx|Fetcher.cancel|idle|1'],
    ]);
    const flight = r.json.findings.find((/** @type {any} */ f) => f.rule === 'sm/flight-check');
    assert.match(flight.fix, /`if \(run\.current !== flight\) return;`/);
    const late = r.json.findings.find((/** @type {any} */ f) => f.key.endsWith('|shown|1'));
    assert.match(late.fix, /^Here `phase` is the value of an earlier render/);
    const p = sm(root, ['prove', 'fetcher']);
    assert.equal(p.code, 0, p.stdout);
    assert.deepEqual(p.json.results.map((/** @type {any} */ x) => [x.id, x.status, x.answers, x.bumps]), [['fetcher', 'kept', ['landed'], ['cancel']]]);
  } finally { remove(root); }
});

test('sidecar: an in-file table on React state is refused, with the sidecar as the way', () => {
  const text = readFileSync(F('fetcher.tsx'), 'utf8').replace('export function Fetcher', `/** @machine */
export const FETCHER = { id: 'fetcher', owner: 'module', function: 'Fetcher', field: 'phase', initial: 'idle', token: 'run', states: { idle: {} } };
export function Fetcher`);
  const root = repo({ 'fetcher.tsx': { text } }, { config });
  try {
    const r = sm(root, ['check', 'fetcher.tsx']);
    const shape = r.json.findings.find((/** @type {any} */ f) => f.rule === 'sm/machine-binding-shape');
    assert.equal(shape.message, 'React state is bound from a sidecar; `phase` is `useState` state.');
  } finally { remove(root); }
});

test('sidecar: a write under a test in the JSX is checked from the tested state; one the table does not allow is sm/write-transition', () => {
  // a hand-written table for the wizard of test/fixtures/draft: it lets `review` go nowhere, but the code's Edit button goes back to `fill`
  const table = { schema: 1, id: 'wizard', binding: { file: 'wizard.tsx', owner: 'module', function: 'Wizard', field: 'step' }, initial: 'pick',
    states: { pick: { on: { next: 'fill' } }, fill: { on: { back: 'pick', review: 'review' } }, review: {} } };
  const root = repo({ 'wizard.tsx': fixture('draft', 'wizard.tsx'), '.state/machines/wizard.json': { text: JSON.stringify(table) } }, { config });
  try {
    const r = sm(root, ['check', 'wizard.tsx']);
    assert.equal(r.code, 1);
    const writes = r.json.findings.filter((/** @type {any} */ f) => f.rule.startsWith('sm/write-') || f.rule === 'sm/source-unknown');
    assert.deepEqual(writes.map((/** @type {any} */ f) => [f.key, f.level]), [['sm/write-transition|wizard.tsx|Wizard|review->fill|1', 'error']]);
    assert.equal(writes[0].message, '`step` goes from `review` to `fill`, but no event of `review` leads there.');
    // with the move in the table, every write is known and allowed: nothing is left to guess
    table.states.review = /** @type {any} */ ({ on: { edit: 'fill' } });
    const fixed = repo({ 'wizard.tsx': fixture('draft', 'wizard.tsx'), '.state/machines/wizard.json': { text: JSON.stringify(table) } }, { config });
    try {
      const ok = sm(fixed, ['check', 'wizard.tsx']);
      assert.deepEqual(ok.json.findings.filter((/** @type {any} */ f) => f.rule.startsWith('sm/write-') || f.rule === 'sm/source-unknown'), []);
    } finally { remove(fixed); }
  } finally { remove(root); }
});

test('draft: the tables the code implies, with what it cannot say; --write never twice; check after it has no errors', () => {
  const root = repo({ 'components.tsx': F('components.tsx') }, { config });
  try {
    const d = sm(root, ['draft', 'components.tsx']);
    assert.equal(d.code, 0, d.stdout);
    assert.deepEqual(d.json.drafts.map((/** @type {any} */ x) => x.id), ['copy-chip-state', 'use-magnifier-dragging-lingering', 'refresh-busy', 'key-down-over', 'knob-dragging-settled', 'launcher-phase']);
    const [chip, magnifier, refresh] = d.json.drafts;
    assert.deepEqual(chip.table.binding, { field: 'state', file: 'components.tsx', function: 'CopyChip', owner: 'module' });
    assert.deepEqual(chip.table.states, {
      copied: { on: { copyFailed: 'failed', copyTimeout: 'idle' } },
      failed: { on: { copyCopied: 'copied', copyTimeout: 'idle' } },
      idle: { on: { copyCopied: 'copied', copyFailed: 'failed' } },
    });
    assert.deepEqual(chip.open.map((/** @type {any} */ o) => o.kind), ['cancel', 'flight', 'lands-late', 'unknown-source', 'unknown-source']);
    assert.deepEqual(chip.waits, [{ by: 'copy', events: ['copyTimeout'], kind: 'timer', state: 'copied' }, { by: 'copy', events: ['copyTimeout'], kind: 'timer', state: 'failed' }]);
    assert.equal(chip.table.flights, undefined, 'a timer the code can clear is no flight');
    assert.deepEqual(magnifier.table.states.idle, { is: { dragging: false, lingering: false }, on: { linger: 'lingering', press: 'dragging' } });
    assert.deepEqual(refresh.table.states, { busy: { flight: 'go', is: { busy: true }, on: { goIdle: 'idle' } }, idle: { is: { busy: false }, on: { goBusy: 'busy' } } });
    const w = sm(root, ['draft', 'components.tsx', '--write']);
    assert.deepEqual(w.json.written, ['.state/machines/copy-chip-state.json', '.state/machines/use-magnifier-dragging-lingering.json', '.state/machines/refresh-busy.json', '.state/machines/key-down-over.json', '.state/machines/knob-dragging-settled.json', '.state/machines/launcher-phase.json']);
    assert.deepEqual(JSON.parse(readFileSync(join(root, '.state/machines/copy-chip-state.json'), 'utf8')), chip.table);
    const again = sm(root, ['draft', 'components.tsx', '--write']);
    assert.deepEqual([again.json.drafts, again.json.written], [[], []]);
    // with the tables written, what is left is the refresh's bug, which a table does not fix
    const c = sm(root, ['check', 'components.tsx']);
    assert.deepEqual(c.json.findings.filter((/** @type {any} */ f) => f.level === 'error').map((/** @type {any} */ f) => f.key), ['sm/stuck-wait|components.tsx|Refresh.go|busy|1']);
  } finally { remove(root); }
});

test('reach: the way into each state as things a driver can do: the element, the outcome of its await', () => {
  const root = repo({ 'components.tsx': F('components.tsx') }, { config });
  try {
    sm(root, ['draft', 'components.tsx', '--write']);
    const r = sm(root, ['reach', 'copy-chip-state']);
    assert.equal(r.code, 0, r.stdout);
    const [chip] = r.json.machines;
    assert.deepEqual(chip.root, { column: 10, file: 'components.tsx', line: 13, tag: 'button' });
    const by = Object.fromEntries(chip.states.map((/** @type {any} */ s) => [s.state, s]));
    assert.deepEqual(by.idle.path, []);
    const step = (/** @type {string} */ st) => by[st].path[0].how;
    assert.deepEqual(step('copied').triggers, [{ attribute: 'onClick', element: { column: 10, file: 'components.tsx', line: 13 }, tag: 'button', needs: [] }]);
    assert.deepEqual([step('copied').wait, step('failed').wait], [
      { await: 'navigator.clipboard.writeText(text)', outcome: 'answer' },
      { await: 'navigator.clipboard.writeText(text)', outcome: 'failure' },
    ]);
    assert.equal(by.failed.drivable, true);
  } finally { remove(root); }
});

test('reach, flag form: inline handlers, and handlers in a spread object that reach the write through a call', () => {
  const root = repo({ 'components.tsx': F('components.tsx') }, { config });
  try {
    sm(root, ['draft', 'components.tsx', '--write']);
    const r = sm(root, ['reach', 'key-down-over', 'knob-dragging-settled']);
    assert.equal(r.code, 0, r.stdout);
    const [key, knob] = r.json.machines;
    const step = (/** @type {any} */ m, /** @type {string} */ st) => m.states.find((/** @type {any} */ s) => s.state === st).path.at(-1).how;
    assert.deepEqual(step(key, 'over').triggers.map((/** @type {any} */ t) => [t.attribute, t.tag]), [['onPointerEnter', 'span']]);
    assert.deepEqual(step(key, 'down').triggers.map((/** @type {any} */ t) => [t.attribute, t.tag]), [['onPointerDown', 'span']]);
    assert.ok(key.states.every((/** @type {any} */ s) => s.drivable), JSON.stringify(key.states.map((/** @type {any} */ s) => [s.state, s.why])));
    const moving = knob.states.find((/** @type {any} */ s) => s.state === 'dragging');
    assert.deepEqual(moving.path.at(-1).how.triggers.map((/** @type {any} */ t) => [t.attribute, t.tag]), [['onPointerDown', 'div']]);
    assert.equal(moving.path.at(-1).how.handler, 'begin');
  } finally { remove(root); }
});

test('reach: a handler passed to a child is followed to its element; an element under a condition says what it needs; the vocabulary', () => {
  const root = repo({ 'components.tsx': F('components.tsx') }, { config });
  try {
    sm(root, ['draft', 'components.tsx', '--write']);
    const r = sm(root, ['reach', 'launcher-phase']);
    assert.equal(r.code, 0, r.stdout);
    const [m] = r.json.machines;
    const going = m.states.find((/** @type {any} */ s) => s.state === 'going').path[0].how;
    assert.deepEqual(going.triggers.map((/** @type {any} */ t) => [t.attribute, t.tag, t.via]), [['onClick', 'button', 'onPress of <PressButton>']]);
    const ready = m.states.find((/** @type {any} */ s) => s.state === 'ready');
    assert.deepEqual(ready.path, []);
    const stop = m.actions.find((/** @type {any} */ a) => a.handler === 'stop');
    assert.deepEqual(stop.triggers[0].needs.map((/** @type {any} */ n) => [n.test, n.when, n.reads]), [['notes has items', true, ['notes']], ['notes.length > 0', true, ['notes']]]);
    assert.ok(m.actions.some((/** @type {any} */ a) => a.writes.includes('notes')), JSON.stringify(m.actions));
  } finally { remove(root); }
});

// A component's one toggle (a copy button's `copied`) is not a lint finding, but a tool that shows states (plumber's states
// row) asks for it: with `singles`, it is drafted as a two-state table.
test('one boolean toggle: no finding for the lint, a two-state table when singles is asked for', async () => {
  const { draftFile } = await import('../src/draft.mjs');
  const text = `import { useState } from 'react';
export function Copy() {
  const [copied, setCopied] = useState(false);
  const copy = () => { setCopied(true); setTimeout(() => setCopied(false), 1500); };
  return <button onClick={copy}>{copied ? 'Copied' : 'Copy'}</button>;
}
`;
  const lint = await draftFile('Copy.tsx', text, 'both', new Set());
  assert.deepEqual(lint.drafts.map((d) => d.id), []);
  const shown = await draftFile('Copy.tsx', text, 'both', new Set(), [], { singles: true });
  assert.deepEqual(shown.drafts.map((d) => [d.id, d.table.binding.flags, Object.keys(d.table.states).sort()]), [['copy-copied', ['copied'], ['copied', 'idle']]]);
});

// A toggle written through a condition (`setTheme(t => t === 'dark' ? 'light' : 'dark')`), starting from null until read on
// mount: its states are the strings the condition picks between.
test('a phase written through a condition or an updater, starting from null, is drafted with its strings', async () => {
  const { draftFile } = await import('../src/draft.mjs');
  const text = `import { useEffect, useState } from 'react';
export function ThemeToggle() {
  const [theme, setTheme] = useState<'dark' | 'light' | null>(null);
  useEffect(() => { setTheme(localStorage.getItem('t') === 'light' ? 'light' : 'dark'); }, []);
  const toggle = () => setTheme((t) => (t === 'dark' ? 'light' : 'dark'));
  return <button onClick={toggle}>{theme === 'dark' ? 'Light' : 'Dark'}</button>;
}
`;
  const { drafts } = await draftFile('ThemeToggle.tsx', text, 'both', new Set());
  assert.deepEqual(drafts.map((d) => [d.id, Object.keys(d.table.states).sort()]), [['theme-toggle-theme', ['dark', 'light']]]);
});
