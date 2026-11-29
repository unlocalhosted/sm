// Spec 16: promises in a table, systems of tables, and their checks by everystate, through the real CLI. One small upload
// (and a notice that shows while it sends) is written several ways: promises kept, each kind broken with its story at
// its own line, a timeout, a TLA+ promise, two machines linked, and every mistake a table or a system can hold.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { remove, repo, sm } from './helpers.mjs';

const text = (/** @type {string} */ t) => ({ text: t });

/**
 * An upload whose table is `states`, `flights` and `promises` as written; `send()` awaits and then sends `answer`.
 * `bumps`: cancel changes the token (the safe way).
 */
function upload({ states, flights = "{ send: { ifLeft: 'drop' } }", promises = '', answer = 'sent', bumps = true }) {
  const slow = states.includes('slow:');
  return `/** @machine */
export const UPLOAD = {
  id: 'upload',
  owner: 'Upload',
  field: '#status',
  token: '#run',
  initial: 'idle',
  cancel: ['cancel'],
  states: ${states},
  flights: ${flights},${promises ? `\n  promises: ${promises},` : ''}
};

export class Upload {
  #status = UPLOAD.initial;
  #run = 0;
  #send(event) {
    const next = UPLOAD.states[this.#status]?.on?.[event];
    if (next) this.#status = next;
    return !!next;
  }
  async send(file) {
    if (!this.#send('send')) return;
    const run = ++this.#run;
    await fetch('/up', { method: 'POST', body: file });
    if (run !== this.#run) return;
    this.#send('${answer}');
  }
${slow ? "  slow() { this.#send('slow'); }\n" : ''}  cancel() { ${bumps ? 'this.#run++; ' : ''}this.#send('cancel'); }
}
`;
}
const SAFE = `{
    idle:    { on: { send: 'sending' }, ignores: ['cancel'] },
    sending: { flight: 'send', on: { sent: 'done', cancel: 'idle' } },
    done:    { on: { send: 'sending' }, ignores: ['cancel'] },
  }`;
const lineOf = (/** @type {string} */ src, /** @type {string} */ needle) => src.split('\n').findIndex(l => l.includes(needle)) + 1;

test('promises kept: an answer always taken, one send at a time, sending always ends; prove says each, list names them', () => {
  const src = upload({ states: SAFE, promises: `{
    sentTaken: { answered: 'send', why: 'a finished upload is never lost' },
    oneSend: { oneAtATime: 'send' },
    sendingEnds: { settles: 'sending' },
  }` });
  const root = repo({ 'upload.js': text(src) });
  try {
    const p = sm(root, ['prove', 'upload']);
    assert.equal(p.code, 0, p.stdout);
    assert.deepEqual(p.json.results[0].checks.map(c => [c.name, c.kind, c.status]), [
      ['noLateMove', 'builtin', 'kept'], ['oneSend', 'oneAtATime', 'kept'], ['sendingEnds', 'settles', 'kept'], ['sentTaken', 'answered', 'kept'],
    ]);
    assert.equal(p.json.results[0].checks.find(c => c.name === 'sentTaken').why, 'a finished upload is never lost');
    assert.deepEqual(p.json.summary, { broken: 0, checked: 1, errors: 0, invalid: 0, kept: 4 });
    assert.deepEqual(sm(root, ['list']).json.machines[0].promises, ['oneSend', 'sendingEnds', 'sentTaken']);
    assert.equal(sm(root, ['check', 'upload.js']).code, 0);
  } finally { remove(root); }
});

test('answered broken: cancel keeps the token, the answer lands in idle, which does not take it; the finding is at the promise', () => {
  const src = upload({ states: SAFE, bumps: false, promises: `{
    sentTaken: { answered: 'send', why: 'a finished upload is never lost' },
  }` });
  const root = repo({ 'upload.js': text(src) });
  try {
    const r = sm(root, ['check', 'upload.js']);
    assert.equal(r.code, 1);
    const f = r.json.findings.find(x => x.rule === 'sm/promise-broken');
    assert.equal(f.line, lineOf(src, 'sentTaken:'));
    assert.equal(f.key, 'sm/promise-broken|upload.js|machine:upload|sentTaken|1');
    assert.equal(f.message, '`upload` breaks its promise `sentTaken` (a finished upload is never lost): starts in `idle`; `send` in `idle` → `sending`; `cancel` in `sending` → `idle`; the send answer `sent` lands in `idle`, which does not take it: it is lost.');
    assert.match(f.fix, /does not take it, so it is lost/);
  } finally { remove(root); }
});

test('settles: an answer that only restarts the wait never ends it; a timeout the code sends does', () => {
  const loop = `{
    idle:    { on: { send: 'sending' }, ignores: ['cancel'] },
    sending: { flight: 'send', on: { retry: 'sending', cancel: 'idle' } },
  }`;
  const broken = repo({ 'upload.js': text(upload({ states: loop, answer: 'retry', promises: "{ sendingEnds: { settles: 'sending' } }" })) });
  try {
    const p = sm(broken, ['prove', 'upload']);
    assert.equal(p.code, 1);
    const c = p.json.results[0].checks.find(x => x.name === 'sendingEnds');
    assert.equal(c.status, 'broken');
    assert.match(c.story.join('; '), /`send` in `idle` → `sending`/);
    assert.match(c.fix, /timeout/);
  } finally { remove(broken); }
  const timed = `{
    idle:    { on: { send: 'sending' }, ignores: ['cancel'] },
    sending: { flight: 'send', on: { retry: 'sending', slow: 'idle', cancel: 'idle' } },
  }`;
  const fixed = repo({ 'upload.js': text(upload({ states: timed, answer: 'retry', flights: "{ send: { ifLeft: 'drop', timeout: 'slow' } }", promises: "{ sendingEnds: { settles: 'sending' } }" })) });
  try {
    const p = sm(fixed, ['prove', 'upload']);
    assert.equal(p.code, 0, p.stdout);
    assert.equal(p.json.results[0].checks.find(x => x.name === 'sendingEnds').status, 'kept');
  } finally { remove(fixed); }
});

test('tla: an expression over st and run, kept or broken with its story; one that does not parse is an error at the promise', () => {
  const src = upload({ states: SAFE, promises: `{
    bounded: { tla: 'run.upload <= 4' },
    neverDone: { tla: 'st.upload # "done"' },
    typo: { tla: 'st.upload ===' },
  }` });
  const root = repo({ 'upload.js': text(src) });
  try {
    const p = sm(root, ['prove', 'upload']);
    const by = Object.fromEntries(p.json.results[0].checks.map(c => [c.name, c]));
    assert.equal(by.bounded.status, 'kept');
    assert.equal(by.neverDone.status, 'broken');
    assert.match(by.neverDone.story.at(-1), /the send answer `sent` lands in `sending` → `done`/);
    assert.equal(by.typo.status, 'error');
    const r = sm(root, ['check', 'upload.js']);
    assert.deepEqual(r.json.findings.map(f => [f.rule, f.line]).sort(), [['sm/promise-broken', lineOf(src, 'neverDone:')], ['sm/promise-error', lineOf(src, 'typo:')]]);
  } finally { remove(root); }
});

test('a table promise that cannot be checked says why, at its key, with the one edit that fixes it', () => {
  const src = upload({ states: SAFE, flights: "{ send: { ifLeft: 'drop', timeout: 'slow' } }", promises: `{
    sentTaken: { answered: 'sned' },
    idleEnds: { settles: 'idle' },
    both: { never: ['idle', 'done'] },
    vague: { why: 'something good' },
    two: { answered: 'send', oneAtATime: 'send' },
  }` });
  const root = repo({ 'upload.js': text(src) });
  try {
    const r = sm(root, ['check', 'upload.js']);
    assert.equal(r.code, 1);
    const got = r.json.findings.map(f => [f.rule, f.line, f.message]);
    const at = (/** @type {string} */ n) => lineOf(src, n);
    assert.deepEqual(got.filter(g => g[0] !== 'sm/machine-timeout-unhandled').map(g => [g[0], g[1]]).sort((a, b) => a[1] - b[1]), [
      ['sm/promise-ref', at('sentTaken:')], ['sm/promise-shape', at('idleEnds:')], ['sm/promise-shape', at('both:')], ['sm/promise-kind', at('vague:')], ['sm/promise-kind', at('two:')],
    ]);
    const msg = Object.fromEntries(r.json.findings.map(f => [f.rule + ':' + f.line, f]));
    assert.equal(msg[`sm/promise-ref:${at('sentTaken:')}`].message, 'this machine has no flight `sned` (flights: `send`).');
    assert.equal(msg[`sm/promise-ref:${at('sentTaken:')}`].fix, 'Use `send`.');
    assert.match(msg[`sm/promise-shape:${at('idleEnds:')}`].message, /waits on no answer/);
    assert.match(msg[`sm/promise-shape:${at('both:')}`].fix, /\.state\/systems\/<id>\.json/);
    assert.match(msg[`sm/promise-kind:${at('vague:')}`].fix, /answered/);
    const t = r.json.findings.find(f => f.rule === 'sm/machine-timeout-unhandled');
    assert.equal(t.message, 'Flight `send` times out with `slow`, but `sending` (which runs it) has no `slow` in its `on`.');
  } finally { remove(root); }
});

// ---------- systems ----------

const NOTICE = `/** @machine */
export const NOTICE = {
  id: 'notice',
  owner: 'Notice',
  field: '#shown',
  initial: 'hidden',
  states: {
    hidden: { on: { show: 'shown' } },
    shown:  { on: { hide: 'hidden' } },
  },
};
export class Notice {
  #shown = NOTICE.initial;
  #send(event) {
    const next = NOTICE.states[this.#shown]?.on?.[event];
    if (next) this.#shown = next;
    return !!next;
  }
  show() { this.#send('show'); }
  hide() { this.#send('hide'); }
}
`;
/** @param {object} extra */
const system = (extra) => JSON.stringify({ schema: 1, id: 'upload-notice', about: 'the notice says an upload is on its way', machines: ['upload', 'notice'], ...extra }, null, 2);

test('system: the notice outlives a cancelled upload until cancel hides it too, and shows only while sending', () => {
  const broken = system({
    links: [{ when: 'upload.send', then: ['notice.show'] }, { when: 'upload.sent', then: ['notice.hide'] }],
    promises: { noticeOnlyWhileSending: { never: ['upload.idle', 'notice.shown'], why: 'a notice says something is on its way' } },
  });
  const files = { 'upload.js': text(upload({ states: SAFE })), 'notice.js': text(NOTICE) };
  const root = repo({ ...files, '.state/systems/upload-notice.json': text(broken) });
  try {
    const p = sm(root, ['prove', 'upload-notice']);
    assert.equal(p.code, 1);
    const r = p.json.results[0];
    assert.deepEqual([r.kind, r.id, r.machines, r.status], ['system', 'upload-notice', ['upload', 'notice'], 'broken']);
    const c = r.checks.find(x => x.name === 'noticeOnlyWhileSending');
    assert.equal(c.status, 'broken');
    assert.equal(c.story[0], 'starts with `upload` in `idle`, `notice` in `hidden`');
    assert.ok(c.story.some(l => l === '`notice`: `show` in `hidden` → `shown`') || c.story.some(l => /`upload`: `send` in `idle` → `sending`; with it `notice` → `shown`/.test(l)), c.story.join('\n'));
    const ck = sm(root, ['check', 'upload.js']);
    const f = ck.json.findings.find(x => x.rule === 'sm/promise-broken');
    assert.equal(f.file, '.state/systems/upload-notice.json');
    assert.equal(f.line, broken.split('\n').findIndex(l => l.includes('noticeOnlyWhileSending')) + 1);
    assert.match(f.message, /^`upload-notice` breaks its promise `noticeOnlyWhileSending` \(a notice says something is on its way\): starts with/);
    assert.equal(sm(root, ['show', 'upload-notice']).json.system.links.length, 2);
    assert.deepEqual(sm(root, ['list']).json.systems.map(s => [s.id, s.machines, s.promises, s.valid]), [['upload-notice', ['upload', 'notice'], ['noticeOnlyWhileSending'], true]]);
  } finally { remove(root); }
  const fixed = system({
    links: [
      { when: 'upload.send', then: ['notice.show'] }, { when: 'upload.sent', then: ['notice.hide'] }, { when: 'upload.cancel', then: ['notice.hide'] },
      { when: 'notice.show', only: ['upload.sending'] },
    ],
    promises: { noticeOnlyWhileSending: { never: ['upload.idle', 'notice.shown'] } },
  });
  const root2 = repo({ ...files, '.state/systems/upload-notice.json': text(fixed) });
  try {
    const p = sm(root2, ['prove', 'upload-notice']);
    assert.equal(p.code, 0, p.stdout);
    assert.deepEqual(p.json.results[0].checks.map(c => [c.name, c.status]), [['noLateMove', 'kept'], ['noticeOnlyWhileSending', 'kept']]);
  } finally { remove(root2); }
});

test('system mistakes: an unknown machine, state or event names the nearest; a link says one thing; check reads it on its own', () => {
  const bad = system({
    machines: ['upload', 'notise'],
    links: [{ when: 'upload.sned', then: ['notice.show'] }, { when: 'upload.send', then: ['upload.cancel'], only: ['upload.idle'] }],
    promises: { p: { never: ['upload.idel', 'notice.shown'] } },
  });
  const root = repo({ 'upload.js': text(upload({ states: SAFE })), 'notice.js': text(NOTICE), '.state/systems/upload-notice.json': text(bad) });
  try {
    const r = sm(root, ['check', '.state/systems/upload-notice.json']);
    assert.equal(r.code, 1);
    assert.deepEqual(r.json.skipped, []);
    const msgs = r.json.findings.map(f => `${f.rule}: ${f.message} | ${f.fix}`);
    assert.ok(msgs.includes('sm/system-machine-unknown: No machine has id `notise`. | Use `notice`, or declare the machine first (`sm list` names every one).'), msgs.join('\n'));
    assert.ok(msgs.some(m => m.startsWith('sm/system-ref: `upload` has no event `sned`') && m.includes('Use `upload.send`')), msgs.join('\n'));
    assert.ok(msgs.some(m => m.startsWith('sm/system-link: A link says one of `then`, `only` or `unless`; this says `then` and `only`.')), msgs.join('\n'));
    assert.ok(msgs.some(m => m.startsWith('sm/promise-ref: `upload` has no state `idel`') && m.includes('Use `idle`')), msgs.join('\n'));
    assert.ok(r.json.findings.every(f => f.file === '.state/systems/upload-notice.json' && f.line > 1 && f.key.includes('|system:upload-notice|')));
    const p = sm(root, ['prove', 'upload-notice']);
    assert.equal(p.json.results[0].status, 'invalid');
    assert.match(p.json.results[0].reason, /sm check \.state\/systems\/upload-notice\.json/);
    assert.equal(sm(root, ['prove', 'nope']).json.error.code, 'unknown-machine');
  } finally { remove(root); }
});

test('hook: editing a system or a promised table blocks on a broken promise, with the story on stderr', () => {
  const sys = system({ links: [{ when: 'upload.send', then: ['notice.show'] }], promises: { noticeOnlyWhileSending: { never: ['upload.idle', 'notice.shown'] } } });
  const root = repo({ 'upload.js': text(upload({ states: SAFE })), 'notice.js': text(NOTICE), '.state/systems/upload-notice.json': text(sys) });
  try {
    for (const file of ['.state/systems/upload-notice.json', 'notice.js']) {
      const input = JSON.stringify({ session_id: 's', cwd: root, hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: `${root}/${file}` } });
      const r = sm(root, ['check', '--hook'], { input });
      assert.equal(r.code, 2, `${file}: ${r.stdout}${r.stderr}`);
      assert.match(r.stderr, /breaks its promise `noticeOnlyWhileSending`/);
      assert.match(r.stderr, /upload-notice\.json/);
    }
  } finally { remove(root); }
});

test('unless: an event that never happens while a state holds; the notice may show only when the upload is not idle', () => {
  const sys = system({
    links: [{ when: 'upload.send', then: ['notice.show'] }, { when: 'upload.sent', then: ['notice.hide'] }, { when: 'upload.cancel', then: ['notice.hide'] },
      { when: 'notice.show', unless: ['upload.idle', 'upload.done'] }],
    promises: { noticeOnlyWhileSending: { never: ['upload.idle', 'notice.shown'] } },
  });
  const root = repo({ 'upload.js': text(upload({ states: SAFE })), 'notice.js': text(NOTICE), '.state/systems/upload-notice.json': text(sys) });
  try {
    const p = sm(root, ['prove', 'upload-notice']);
    assert.equal(p.code, 0, p.stdout);
    assert.deepEqual(sm(root, ['show', 'upload-notice']).json.system.links.at(-1), { when: 'notice.show', then: [], only: [], unless: ['upload.idle', 'upload.done'] });
  } finally { remove(root); }
});

test('checksPhase: a flight whose code compares the phase after its guard hands a late answer over; a claim the code does not keep is a finding', () => {
  // close keeps the token: without checksPhase the answer lands in idle and is lost; the code below checks the phase first
  const phased = upload({ states: SAFE, bumps: false, flights: "{ send: { ifLeft: 'handOff', checksPhase: true } }", promises: "{ sentTaken: { answered: 'send' } }" })
    .replace("    if (run !== this.#run) return;\n    this.#send('sent');", "    if (run !== this.#run) return;\n    if (this.#status !== 'sending') { this.handOff?.(); return; }\n    this.#send('sent');");
  const root = repo({ 'upload.js': text(phased) });
  try {
    const r = sm(root, ['check', 'upload.js']);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(sm(root, ['prove', 'upload']).json.results[0].checks.find(c => c.name === 'sentTaken').status, 'kept');
  } finally { remove(root); }
  const claimed = upload({ states: SAFE, bumps: false, flights: "{ send: { ifLeft: 'handOff', checksPhase: true } }" });
  const root2 = repo({ 'upload.js': text(claimed) });
  try {
    const r = sm(root2, ['check', 'upload.js']);
    assert.equal(r.code, 1);
    const f = r.json.findings.find(x => x.rule === 'sm/flight-phase');
    assert.equal(f.message, "`flights.send` says `checksPhase`, but this sends `sent` without comparing `#status` with 'sending' first.");
    assert.match(f.fix, /^Before the send: `if \(this\.#status !== 'sending'\)/);
  } finally { remove(root2); }
});

test('a verdict is kept until the model changes: the second prove of an unchanged system reads it back', () => {
  const sys = system({ links: [{ when: 'upload.send', then: ['notice.show'] }], promises: { p: { never: ['upload.done', 'notice.hidden'] } } });
  const root = repo({ 'upload.js': text(upload({ states: SAFE })), 'notice.js': text(NOTICE), '.state/systems/upload-notice.json': text(sys) });
  try {
    const first = sm(root, ['prove']);
    const t0 = performance.now(); const second = sm(root, ['prove']); const ms = performance.now() - t0;
    assert.equal(second.stdout, first.stdout);
    assert.ok(ms < 1500, `${ms} ms`);
  } finally { remove(root); }
});
