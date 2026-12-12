// @ts-check
// Spec 17.1, recording a run: the code as it runs says each step its machines take, so a run can be checked against the
// tables (`sm conform`, spec 17.2).
//
// `instrument(file, text)` returns the file with one call beside each machine's single assignment in its send (the one
// place a phase changes, spec 3.8): the machine, the owner, the state left, the event and the state entered. Nothing
// else changes, and every line stays where it was (the recorder goes at the start of line 1), so a stack trace or a
// finding still points at the right line. The recorder keeps each step in `globalThis.__smRuns` and, given an endpoint,
// posts them there in batches.
//
// A step is `{ run, seq, tick, t, m, inst, from, ev, to }`: `run` is one page load, `seq` the order, `tick` the task the
// step happened in (steps of one task happened together), `inst` which copy of the owner (an owner made twice is two
// copies; a function's own `let`s have none and are 0).
import { refCall } from './schemas.mjs';
import { analyzeFile } from './analyze.mjs';
import { walk, unwrap, isFunction, thisMember } from './parse.mjs';
import { fieldOf, setterCall, ownerNames } from './lint.mjs';
import { shadowedIdentifiers } from './scope.mjs';

/** @typedef {import('./parse.mjs').Node} Node */
/** @typedef {import('./machine.mjs').Machine} Machine */

/**
 * The recorder, as source: a function of the endpoint (or null) that returns the call each step makes. Runs in the page.
 * A tick ends at the next task, so a step and the steps its own code set off before yielding share one. A post is
 * `keepalive` only as the page goes: Chrome sends a keepalive request outside the page, where an https page's accepted
 * certificate does not hold, and the failed post showed as a console error the page never made. The source is joined
 * into one line where it is injected, so it holds no `//` comment.
 */
export const RECORDER = `(endpoint, sync) => {
  const g = globalThis;
  const run = g.crypto?.randomUUID?.() ?? String(Math.random()).slice(2);
  const copies = new WeakMap(); let copy = 0, seq = 0, tick = 0, open = false, buf = [], timer = 0;
  const ch = typeof g.MessageChannel === 'function' ? new g.MessageChannel() : null;
  if (ch) { ch.port1.onmessage = () => { open = false; }; ch.port1.unref?.(); ch.port2.unref?.(); }
  const flush = (leaving) => {
    timer = 0;
    if (!endpoint || !buf.length) return;
    const body = JSON.stringify(buf); buf = [];
    try { g.fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: leaving === true && body.length < 60000 }).catch(() => {}); } catch {}
  };
  if (endpoint && !sync && typeof g.addEventListener === 'function') g.addEventListener('pagehide', () => flush(true));
  const proc = g.process, sink = proc?.env?.SM_RECORD_FILE, fs = sink ? proc.getBuiltinModule?.('node:fs') : null;
  const runs = fs || (endpoint && sync) ? null : (g.__smRuns ??= []);
  const testOf = () => {
    try { const s = g.expect?.getState?.(); if (s?.testPath) return s.currentTestName ? s.testPath + ' > ' + s.currentTestName : s.testPath; } catch {}
    try { const w = g.__vitest_worker__, c = w?.current, f = c?.file?.filepath ?? w?.filepath; if (f) return c?.name ? f + ' > ' + c.name : f; } catch {}
    return proc?.env?.SM_RECORD_TEST || (sink ? proc?.argv?.[1] : undefined);
  };
  return (m, self, from, ev, to, w) => {
    if (!open) { open = true; tick++; if (ch) ch.port2.postMessage(0); else g.setTimeout(() => { open = false; }, 0); }
    let inst = 0;
    if (self && (typeof self === 'object' || typeof self === 'function')) { inst = copies.get(self); if (!inst) copies.set(self, inst = ++copy); }
    const step = { run, seq: seq++, tick, t: Math.round(g.performance?.now() ?? 0), m, inst, from, ev, to };
    if (w) step.w = 1;
    const test = testOf(); if (test) step.test = test;
    if (runs) runs.push(step);
    if (fs) { try { fs.appendFileSync(sink, JSON.stringify(step) + '\\n'); return; } catch {} }
    if (endpoint && sync && typeof g.XMLHttpRequest === 'function') {
      try { const x = new g.XMLHttpRequest(); x.open('POST', endpoint, false); x.setRequestHeader('Content-Type', 'text/plain'); x.send(JSON.stringify([step])); return; } catch {}
    }
    if (endpoint) { buf.push(step); if (!timer) timer = g.setTimeout(flush, 250); }
  };
}`;

/** The recorder for a TypeScript file: the same code with every name typed \`any\`, so a strict type check passes. */
const RECORDER_TS = RECORDER
  .replace('(endpoint, sync) =>', '(endpoint: any, sync: any): any =>')
  .replace('const g = globalThis;', 'const g: any = globalThis;')
  .replace('buf = [],', 'buf: any[] = [],')
  .replace('const ch = ', 'const ch: any = ')
  .replace('(leaving) =>', '(leaving?: any) =>')
  .replace('(m, self, from, ev, to, w) =>', '(m: any, self: any, from: any, ev: any, to: any, w?: any) =>')
  .replace('const step = {', 'const step: any = {');

/**
 * The file with every machine's send recording its steps, or the text unchanged when it has none. `endpoint` is where the
 * page posts its steps (null: kept in the page only). `sidecars` are the config-bound machines of this file (spec 13):
 * they have no send, so each write of a bound field (a React setter call, `r.current = …`, an assignment) records the
 * value it writes, as a **write** (`w: 1`, `ev` the field, `to` the value, `from` null): what the state became, not
 * the step that made it. `conform` leaves writes out; a driver reads them to know a state was reached (spec 20).
 * @param {string} file repo-relative path @param {string} text
 * @param {{ endpoint?: string | null, sidecars?: import('./machine.mjs').Machine[], sync?: boolean }} [options] `sync`: a page
 *   posts each step as it is taken, before the code goes on (`sm record`: a test may close the page at any moment)
 * @returns {Promise<{ text: string, machines: string[] }>}
 */
export async function instrument(file, text, options = {}) {
  const { machines, parsed } = await analyzeFile(file, text, { sidecars: options.sidecars ?? [] });
  if (!parsed) return { text, machines: [] };
  /** @type {{ start: number, end: number, with: string }[]} */
  const edits = [];
  const done = [];
  for (const m of machines) {
    const t = m.table, owner = m.owner;
    if (m.form === 'config' && m.canonical && m.bound && owner && t) { if (writes(m, text, edits)) done.push(m.id); continue; }
    if (!m.canonical || !m.bound || !owner || !t || !t.send || !t.field) continue;
    const fn = owner.methods.get(t.send);
    const param = fn?.params?.[0];
    if (!fn?.body || param?.type !== 'Identifier') continue;
    const isClass = owner.kind === 'class';
    /** @type {Node[]} */
    const assigns = [];
    walk(fn.body, (node) => {
      if (node !== fn.body && isFunction(node)) return false;
      if (node.type !== 'AssignmentExpression' || node.operator !== '=') return;
      const left = unwrap(node.left);
      const name = isClass ? thisMember(left) : left?.type === 'Identifier' ? left.name : null;
      if (name === t.field) assigns.push(node);
    });
    // the send the oracle checked has one; anything else is not recorded rather than guessed at
    if (assigns.length !== 1) continue;
    const a = assigns[0];
    const left = text.slice(a.left.start, a.left.end), right = text.slice(a.right.start, a.right.end);
    edits.push({ start: a.start, end: a.end, with: `(__smStep(${JSON.stringify(m.id)}, ${isClass ? 'this' : 'null'}, ${left}, ${param.name}, ${right}), ${left} = ${right})` });
    done.push(m.id);
  }
  if (!edits.length) return { text, machines: [] };
  // nested edits (a write inside another's value) would overlap: the outer one is kept
  edits.sort((x, y) => x.start - y.start || y.end - x.end);
  for (let i = 1; i < edits.length; i++) if (edits[i].start < edits[i - 1].end) edits.splice(i--, 1);
  let out = text;
  for (const e of edits.sort((x, y) => y.start - x.start)) out = out.slice(0, e.start) + e.with + out.slice(e.end);
  const endpoint = options.endpoint == null ? 'null' : JSON.stringify(options.endpoint);
  const ts = /\.[cm]?tsx?$/.test(file);
  const a = ts ? ': any' : '', o = ts ? '?: any' : '';
  // a write of a function (a React updater) is passed on wrapped: the value it returns is the one recorded
  const set = out.includes('__smSet(') ? `, __smSet = (m${a}, f${a}, v${a}, k${o}, s${o})${a} => { const at = (r${a}) => (k && r && typeof r === 'object' ? r[k] : r); if (typeof v !== 'function') { __smStep(m, s ?? null, null, f, at(v), 1); return v; } return (...x${ts ? ': any[]' : ''}) => { const r = v(...x); __smStep(m, s ?? null, null, f, at(r), 1); return r; }; }` : '';
  // one recorder per page, shared by every file
  const head = `const __smStep${a} = ((globalThis${ts ? ' as any' : ''}).__smTrace ??= (${(ts ? RECORDER_TS : RECORDER).replace(/\n\s*/g, ' ')})(${endpoint}, ${options.sync ? 'true' : 'false'}))${set};`;
  // it goes where the first statement starts, after any shebang, comment, pragma or directive, on that statement's line,
  // so no line moves and a 'use client' stays first
  const first = /** @type {any[]} */ (parsed.program.body).find(n => !n.directive);
  const directives = /** @type {any[]} */ (parsed.program.body).filter(n => n.directive);
  const at = first ? first.start : directives.length ? directives[directives.length - 1].end : (text.startsWith('#!') ? text.indexOf('\n') + 1 || text.length : 0);
  return { text: out.slice(0, at) + (!first && directives.length ? ';' : '') + head + out.slice(at), machines: done.sort() };
}

/**
 * A config-bound machine's writes, each wrapped to record the value it writes: `setX(v)` → `setX(__smSet(id, 'x', v))`,
 * `r.current = v` → `r.current = __smSet(id, 'r', v)`. An updater is passed on as it is and recorded with no value.
 * @param {import('./machine.mjs').Machine} m @param {string} text @param {{ start: number, end: number, with: string }[]} edits
 */
function writes(m, text, edits) {
  const t = /** @type {any} */ (m.table), owner = /** @type {any} */ (m.owner);
  const fields = new Set(t.field ? [t.field] : t.flags);
  const ctx = { isClass: owner.kind === 'class', owner, shadowed: owner.kind === 'class' ? new Set() : shadowedIdentifiers(owner.node, ownerNames(owner)) };
  const id = JSON.stringify(m.id);
  // a tagged machine's state is its value's tag (`binding.tag`);
  // each write says which copy wrote, so two stores or two mounted components are two runs of the table: a class's
  // \`this\`, a component's setter (React makes one per mounted copy), a ref's object; a module's \`let\` has one copy
  const tag = t.tag ? `, ${JSON.stringify(t.tag)}` : ', null';
  const who = (/** @type {Node | null} */ n) => `${tag}, ${n ? text.slice(n.start, n.end) : ctx.isClass ? 'this' : 'null'}`;
  let n = 0;
  walk(owner.node, (node) => {
    const sc = owner.react ? setterCall(ctx, node) : null;
    if (sc && fields.has(sc.field)) {
      const arg = node.arguments[0];
      edits.push({ start: arg.start, end: arg.end, with: `__smSet(${id}, ${JSON.stringify(sc.field)}, ${text.slice(arg.start, arg.end)}${who(node.callee)})` });
      n++;
      return;
    }
    // `Ref.set(state, v)`: the value it sets (an update's function is passed on as it is, as a React updater is)
    const rc = refCall(node);
    if (rc?.op === 'write' && node.arguments[1] && !isFunction(unwrap(node.arguments[1]))) {
      const f = fieldOf(ctx, rc.target);
      if (f && fields.has(f)) { const arg = node.arguments[1]; edits.push({ start: arg.start, end: arg.end, with: `__smSet(${id}, ${JSON.stringify(f)}, ${text.slice(arg.start, arg.end)}${who(rc.target)})` }); n++; }
      return;
    }
    if (node.type === 'AssignmentExpression' && node.operator === '=') {
      const f = fieldOf(ctx, node.left);
      const l = unwrap(node.left);
      const obj = l?.type === 'MemberExpression' && unwrap(l.object)?.type !== 'ThisExpression' ? l.object : null;
      if (f && fields.has(f)) { edits.push({ start: node.right.start, end: node.right.end, with: `__smSet(${id}, ${JSON.stringify(f)}, ${text.slice(node.right.start, node.right.end)}${who(obj)})` }); n++; }
    }
  });
  return n > 0;
}
