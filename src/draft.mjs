// @ts-check
import { createHash } from 'node:crypto';
// Spec 18.5, `sm draft`: for each machine with no table that the code holds (3.10, 18.3), the sidecar the code already
// implies. States, the start and every transition whose source the syntax pins down are read from the code. A write
// after an await, or in a timer or an answer, is an edge from the state its function was in when it began to wait
// (`lands-late`); any other write whose source is unknown is an edge from every other state. What the code cannot say
// (which events cancel, what a late answer does, edges that were widened) is listed as `open`, never invented.
import { parse } from './parse.mjs';
import { walk, unwrap, isFunction, keyName, isStringLiteral, position } from './parse.mjs';
import { extractMachines, findOwner, topLevelFunctions } from './machine.mjs';
import { implicitFindings } from './implicit.mjs';
import { configFindings, deferred, HOME } from './writes.mjs';
import { waiterOf } from './pins.mjs';
import { fieldOf, setterCall, ownerNames } from './lint.mjs';
import { shadowedIdentifiers } from './scope.mjs';
import { readSidecar } from './sidecar.mjs';
import { graphFindings } from './graph.mjs';
import { kebab, cmp } from './findings.mjs';
import { indexSchemas, plainValues, taggedValues, refMade } from './schemas.mjs';

/** @typedef {import('./parse.mjs').Node} Node */
/** @typedef {import('./machine.mjs').Owner} Owner */
/** @typedef {{ kind: string, message: string }} Open */
/** @typedef {{ state: string, by: string, events: string[], kind: 'answer' | 'timer' }} Wait a state a late write comes home from, the function that waits there, the events that land, and what lands: an awaited answer, or a timer or listener callback */
/** @typedef {{ id: string, file: string, sidecar: string, table: any, open: Open[], waits: Wait[] }} Draft */

const NAME = /^[a-z][a-zA-Z0-9]*$/;
/** A state name a sidecar takes as the code spells it (machine.mjs). */
const STATE_NAME = /^([A-Za-z][A-Za-z0-9_-]*|0|[1-9][0-9]*)$/;
const LATER = { setTimeout: 'Timeout', setInterval: 'Interval', requestAnimationFrame: 'Frame', queueMicrotask: 'Microtask', requestIdleCallback: 'Idle', then: 'Then', catch: 'Catch', finally: 'Finally' };
const MAX_STATES = 16;

/** A lower-camel name from any identifier-ish text, or null. @param {string} s */
function camel(s) {
  const parts = s.replace(/[^A-Za-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return null;
  const out = parts.map((p, i) => (i ? p[0].toUpperCase() + p.slice(1) : p[0].toLowerCase() + p.slice(1))).join('');
  return NAME.test(out) ? out : null;
}

/** @param {string} s */
const cap = (s) => s[0].toUpperCase() + s.slice(1);

/**
 * The event a write is drafted as: the function that writes (`copy`), an inline JSX handler's attribute without `on`
 * (`pointerDown`), an effect (`effect`), a callback that runs later named after where it was made and when it runs
 * (`copyTimeout`), or `render` for the component's own body.
 * @param {Node[]} parents from the root to the write @param {Node} ownerNode
 */
function eventOf(parents, ownerNode) {
  const { name, suffix } = eventParts(parents, ownerNode);
  return name + suffix;
}

/** The event's two parts: the function a write belongs to (`copy`), and when a later callback of it runs (`Timeout`). @param {Node[]} parents @param {Node} ownerNode */
export function eventParts(parents, ownerNode) {
  let suffix = '';
  for (let i = parents.length - 1; i >= 0; i--) {
    const p = parents[i];
    if (p === ownerNode) break;
    if (!isFunction(p)) continue;
    const parent = parents[i - 1];
    if (deferred(p, parents.slice(0, i))) {
      const c = unwrap(parent.callee);
      const name = c?.type === 'Identifier' ? c.name : keyName(c?.property);
      suffix = /** @type {any} */ (LATER)[name ?? ''] ?? 'Later';
      continue;
    }
    let name = null;
    if (p.type === 'FunctionDeclaration' && p.id) name = p.id.name;
    else if (parent?.type === 'VariableDeclarator' && parent.id?.type === 'Identifier') name = parent.id.name;
    else if ((parent?.type === 'MethodDefinition' || parent?.type === 'Property' || parent?.type === 'PropertyDefinition') && !parent.computed) name = keyName(parent.key);
    else if (parent?.type === 'JSXExpressionContainer' && parents[i - 2]?.type === 'JSXAttribute') {
      const attr = parents[i - 2].name?.name ?? '';
      name = /^on[A-Z]/.test(attr) ? attr.slice(2) : attr;
    } else if (parent?.type === 'CallExpression' && (parent.arguments[0] === p || (unwrap(parent.arguments[0])?.type === 'ThisExpression' && parent.arguments[1] === p))) {
      // `Effect.fn('connect')(function* () { … })`: the call is made by a call; `Effect.gen(this, function* …)`
      let c = unwrap(parent.callee);
      if (c?.type === 'CallExpression') c = unwrap(c.callee);
      const callee = c?.type === 'Identifier' ? c.name : keyName(c?.property);
      if (callee && /^use(Layout|Insertion)?Effect$/.test(callee)) name = 'effect';
      // `const connect = Effect.gen(function* () { … })`, `Effect.fn('name')(function* () { … })`: the constant's name
      else if (callee && /^(gen|fn|fnUntraced|suspend|sync|promise|tryPromise)$/.test(callee)) {
        const d = parents.slice(0, i - 1).reverse().find(x => x.type === 'VariableDeclarator' || isFunction(x));
        if (d?.type === 'VariableDeclarator' && d.id?.type === 'Identifier') name = d.id.name; else continue;
      }
      // MobX: \`load = flow(function* () { … })\` is \`load\`
      else if (callee === 'flow') {
        const d = parents[i - 2];
        if ((d?.type === 'VariableDeclarator' && d.id?.type === 'Identifier') || ((d?.type === 'PropertyDefinition' || d?.type === 'Property') && !d.computed)) name = d.type === 'VariableDeclarator' ? d.id.name : keyName(d.key); else continue;
      }
      else if (callee && /^use(Callback|Memo)$/.test(callee)) {
        // `const go = useCallback(() => …, [])` is `go`
        const d = parents[i - 2];
        if (d?.type === 'VariableDeclarator' && d.id?.type === 'Identifier') name = d.id.name; else continue;
      }
    }
    const n = name && camel(name);
    if (n) return { name: n, suffix };
  }
  // no function around it: a module's constant made of an Effect (`const close = Ref.update(…)`) is named by it
  for (let i = parents.length - 1; i >= 0 && parents[i] !== ownerNode; i--) {
    if (isFunction(parents[i])) break;
    const d = parents[i];
    const c = d.type === 'VariableDeclarator' && d.id?.type === 'Identifier' ? camel(d.id.name) : null;
    if (c) return { name: c, suffix };
  }
  return { name: 'render', suffix };
}

/** Every write node under the owner by its start offset, with its parents. @param {Node} root */
function index(root) {
  /** @type {Map<number, Node[]>} */
  const at = new Map();
  walk(root, (node, parents) => {
    if (node.type === 'CallExpression' || node.type === 'AssignmentExpression') at.set(node.start, [...parents, node]);
  });
  return at;
}

/**
 * Edges `from --event--> to`, one name per meaning. A phase write means its target; a flag write group means the values
 * it sets (`meaning`, with its own `suffix`), whatever combination that makes from each state. An event name two meanings
 * share takes the suffix everywhere (`copyCopied`, `copyFailed`; `goBusy`, `goIdle`), so one name never means two moves.
 * @template {{ from: string, event: string, to: string, meaning?: string, suffix?: string, sets?: string }} E
 * @param {E[]} edges @returns {E[]}
 */
function nameEdges(edges) {
  /** @type {Map<string, Set<string>>} */
  const meanings = new Map();
  for (const e of edges) meanings.set(e.event, (meanings.get(e.event) ?? new Set()).add(e.meaning ?? e.to));
  // a state spelled `unverified-email` is the suffix `UnverifiedEmail`: an event name is letters and digits
  const named = edges.map(e => ((/** @type {Set<string>} */ (meanings.get(e.event))).size > 1 ? { ...e, event: e.event + cap(camel(e.suffix ?? e.to) ?? (/^[0-9]+$/.test(e.suffix ?? e.to) ? `to${e.suffix ?? e.to}` : 'state')) } : e));
  // two flag steps of one function whose values make the same state alone (`tick` clears `sound`; `tick` clears
  // `playing`) still share a name: each takes what it sets (`tickSoundOff`, `tickPlayingOff`)
  /** @type {Map<string, Set<string>>} */
  const still = new Map();
  for (const e of named) still.set(e.event, (still.get(e.event) ?? new Set()).add(e.meaning ?? e.to));
  return named.map((e, i) => ((/** @type {Set<string>} */ (still.get(e.event))).size > 1 && e.sets ? { ...e, event: edges[i].event + e.sets } : e));
}

/**
 * The late edges of a table, said: one `lands-late` line per write, and the waits (a home state, the function that waits
 * there, the events that land). An edge is late when it was drafted from its function's home, not from a test.
 * @param {{ from: string, event: string, to: string, late?: { by: string, line: number, answer: boolean, waits?: boolean } }[]} edges named edges;
 *   `waits: false`: the function was not in `from` when it began to wait (a flag step is drafted from more states than that)
 * @param {(state: string) => string} [say] how a state is named in a sentence
 */
function lateOf(edges, say = (s) => `\`${s}\``) {
  /** @type {Open[]} */
  const open = [];
  /** @type {Map<string, Wait>} */
  const waits = new Map();
  /** @type {Map<string, { event: string, to: string, by: string, line: number, from: string[] }>} */
  const byWrite = new Map();
  for (const e of edges) {
    if (!e.late) continue;
    const k = `${e.late.line}\0${e.event}\0${e.to}`;
    const w = byWrite.get(k) ?? { event: e.event, to: e.to, by: e.late.by, line: e.late.line, from: [] };
    if (!w.from.includes(e.from)) w.from.push(e.from);
    byWrite.set(k, w);
    if (e.late.waits === false) continue;
    const wk = `${e.from}\0${e.late.by}`;
    const wait = waits.get(wk) ?? { state: e.from, by: e.late.by, events: [], kind: e.late.answer ? 'answer' : 'timer' };
    if (e.late.answer) wait.kind = 'answer';
    if (!wait.events.includes(e.event)) wait.events.push(e.event);
    waits.set(wk, wait);
  }
  for (const w of byWrite.values()) {
    const from = w.from.sort(cmp).map(say).join(', ');
    open.push({ kind: 'lands-late', message: `Line ${w.line}: \`${w.event}\` is drafted from ${from}, where \`${w.by}\` waits. If another handler leaves ${from} first, the code still sets ${say(w.to)}.` });
  }
  return { open, waits: [...waits.values()].map(w => ({ ...w, events: w.events.sort(cmp) })).sort((a, b) => cmp(a.state, b.state) || cmp(a.by, b.by)) };
}

/** @param {{ from: string, event: string, to: string }[]} edges @param {string[]} states */
function statesWith(edges, states) {
  /** @type {Record<string, any>} */
  const out = {};
  for (const s of [...states].sort(cmp)) {
    const on = {};
    for (const e of edges.filter(x => x.from === s).sort((a, b) => cmp(a.event, b.event))) /** @type {any} */ (on)[e.event] = e.to;
    out[s] = Object.keys(on).length ? { on } : {};
  }
  return out;
}

/**
 * A phase field's table (spec 18.5): the 13.4 walk run against a table with every value as a state and no transitions,
 * so each write it reads comes back with the states it can leave.
 * @param {string} file @param {any} parsed @param {Owner} owner @param {string} field @param {string[]} values @param {string} initial
 */
function phaseTable(file, parsed, owner, field, values, initial, tag = null) {
  /** @type {any} */
  const states = {};
  for (const v of values) states[v] = { on: {}, ignores: [], flight: null, final: false, is: null };
  const t = { id: 'draft', form: 'config', owner: owner.kind === 'class' ? owner.name : 'module', function: owner.kind === 'function' ? owner.name : null, field, flags: [], token: null, send: null, initial, cancel: [], states, flights: {}, domains: {}, queue: [], serialCalls: false, promises: [], ...(tag ? { tag } : {}) };
  const m = /** @type {any} */ ({ id: 'draft', file: 'draft', table: t, owner });
  const shadowed = owner.kind === 'class' ? new Set() : shadowedIdentifiers(owner.node, ownerNames(owner));
  const found = configFindings(file, parsed, m, shadowed);
  const nodes = index(owner.node);
  /** @type {{ from: string, event: string, to: string, late?: { by: string, line: number, answer: boolean } }[]} */
  const edges = [];
  /** @type {Open[]} */
  const open = [];
  for (const f of found) {
    const path = nodes.get(f._start);
    const parts = path ? eventParts(path.slice(0, -1), owner.node) : { name: 'write', suffix: '' };
    const event = parts.name + parts.suffix;
    const detail = f.key.split('|')[3];
    if (f.rule === 'sm/write-transition') {
      const [from, to] = detail.split('->');
      edges.push({ from, event, to });
    } else if (f.rule === 'sm/source-unknown') {
      const to = detail;
      /** @type {string[] | undefined} */
      const home = /** @type {any} */ (f)._home;
      if (home) {
        // a late write: from where its function was when it began to wait
        for (const s of home) if (s !== to) edges.push({ from: s, event, to, late: { by: parts.name, line: f.line, answer: !!path && !!waiterOf(path) } });
        continue;
      }
      for (const s of values) if (s !== to) edges.push({ from: s, event, to });
      open.push({ kind: 'unknown-source', message: `Line ${f.line}: \`${event}\` sets \`${to}\` with no guard that says which state it leaves, so it is drafted from every other state. Keep the ones the code means, or guard the write.` });
    } else if (f.rule === 'sm/target-unknown' && f.key.split('|')[2] !== `${owner.name}.${field}`) {
      open.push({ kind: 'unknown-target', message: `Line ${f.line}: \`${field}\` is set to a value the oracle cannot read, so that write is not in the table.` });
    }
  }
  const named = dedupe(nameEdges(edges));
  const late = lateOf(named);
  const out = statesWith(named, values);
  // where the code ends: a state some write enters and nothing in the code leaves (a lesson's `COMPLETE`) is drafted
  // as final. Left unmarked, the graph checks reported it as a dead end and every state before it as a latch: on one
  // app, 1,484 of 2,069 advice findings were sm's own drafts saying so. A state whose name says something went wrong
  // is left as it is, so a failure with no way out is still reported.
  for (const s of Object.keys(out)) {
    if (s === initial || Object.keys(out[s]).length || !named.some(e => e.to === s)) continue;
    if (wentWrong(s)) continue; // the graph's own note says it has no way out
    out[s] = { final: true };
    open.push({ kind: 'end', message: `\`${s}\` is drafted as final: nothing in the code leaves it. If something should, remove \`final\` and add the event.` });
  }
  return { states: out, open: [...open, ...late.open], waits: late.waits };
}

/** A state name that says something went wrong (`error`, `uploadFailed`, `TIMED_OUT`): never drafted as a natural end. @param {string} s */
function wentWrong(s) {
  const words = s.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/);
  return words.some(w => /^(?:err|error|errored|errors|fail|fails|failed|failure|broken|stuck|timeout|timedout|rejected|denied|offline|crashed)$/.test(w))
    || /timed[ _-]?out/i.test(s);
}

/** One edge per `from`, event and `to`; an edge the code pins by a test wins over the same edge drafted from a home. @template {{ from: string, event: string, to: string, late?: any }} E @param {E[]} edges @returns {E[]} */
function dedupe(edges) {
  const seen = new Set();
  return [...edges.filter(e => !e.late), ...edges.filter(e => e.late)].filter(e => { const k = `${e.from}\0${e.event}\0${e.to}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

/**
 * @typedef {{ event: string, by: string, line: number, set: Map<string, boolean>, before: Map<string, Set<string>> | null, chain: Node[] }} Step
 * A run of literal writes to flags in one block: what it sets, what 13.4's walk knew before its first write, and the
 * path to that write.
 */

/**
 * The flag steps of an owner (13.5, 18.5), and how a step is held to a combination. Used by `sm draft` to make the
 * table, and by `sm prove` to read which of a table's events are answers (src/tla.mjs).
 * @param {string} file @param {any} parsed @param {Owner} owner @param {string[]} flags
 */
export function flagSteps(file, parsed, owner, flags) {
  const shadowed = owner.kind === 'class' ? new Set() : shadowedIdentifiers(owner.node, ownerNames(owner));
  const ctx = { isClass: owner.kind === 'class', owner, shadowed };
  // what is known before each write: the 13.4 walk, run against a table that only names the flags
  /** @type {Map<number, Map<string, Set<string>>>} */
  const before = new Map();
  const stub = { id: 'draft', form: 'config', owner: owner.kind === 'class' ? owner.name : 'module', function: owner.kind === 'function' ? owner.name : null, field: null, flags, token: null, send: null, initial: 'idle', cancel: [],
    states: { idle: { on: {}, ignores: [], flight: null, final: false, is: Object.fromEntries(flags.map(f => [f, false])) } }, flights: {}, domains: Object.fromEntries(flags.map(f => [f, 'boolean'])), queue: [], serialCalls: false, promises: [] };
  configFindings(file, parsed, /** @type {any} */ ({ id: 'draft', file: 'draft', table: stub, owner }), shadowed, { collect: before });
  /** @type {Map<string, Step>} */
  const groups = new Map();
  // a group is a run of consecutive statements that only write flags (13.5); a write inside any other statement is its own
  const writesFlags = (/** @type {Node} */ st) => {
    if (st.type !== 'ExpressionStatement') return false;
    const e = unwrap(st.expression);
    const one = (/** @type {Node} */ x) => { const sc = owner.react ? setterCall(ctx, x) : null; if (sc) return flags.includes(sc.field); return x?.type === 'AssignmentExpression' && flags.includes(fieldOf(ctx, x.left) ?? ''); };
    return e?.type === 'SequenceExpression' ? e.expressions.every(one) : one(e);
  };
  /** @type {Map<Node, number[]>} statement list → the index each statement's run starts at */
  const runs = new Map();
  const runStart = (/** @type {Node[]} */ list, /** @type {number} */ i) => {
    if (!runs.has(list)) {
      const starts = []; let start = -1;
      for (let j = 0; j < list.length; j++) { if (writesFlags(list[j])) { if (start === -1) start = j; starts.push(start); } else { start = -1; starts.push(j); } }
      runs.set(list, starts);
    }
    return /** @type {number[]} */ (runs.get(list))[i];
  };
  let groupId = 0;
  /** @type {Map<Node, Map<number, string>>} */
  const ids = new Map();
  walk(owner.node, (node, parents) => {
    /** @type {{ flag: string, value: Node | null } | null} */
    let w = null;
    const sc = owner.react ? setterCall(ctx, node) : null;
    if (sc && flags.includes(sc.field)) w = { flag: sc.field, value: sc.value };
    else if (node.type === 'AssignmentExpression' && node.operator === '=') { const f = fieldOf(ctx, node.left); if (f && flags.includes(f)) w = { flag: f, value: unwrap(node.right) }; }
    if (!w) return;
    const v = w.value?.type === 'Literal' && typeof w.value.value === 'boolean' ? w.value.value : null;
    if (v === null) return;
    // the statement list it stands in, and its statement there
    let list = null, index = -1;
    const chain = [...parents, node];
    for (let i = chain.length - 1; i > 0; i--) {
      const p = chain[i - 1];
      if (isFunction(chain[i])) break;
      const l = p.type === 'BlockStatement' || p.type === 'Program' ? p.body : p.type === 'SwitchCase' ? p.consequent : null;
      if (l) { list = l; index = l.indexOf(chain[i]); break; }
    }
    let key;
    if (list) {
      const start = runStart(list, index);
      const byList = ids.get(list) ?? ids.set(list, new Map()).get(list);
      key = /** @type {any} */ (byList).get(start) ?? (/** @type {any} */ (byList).set(start, `g${groupId++}`).get(start));
    } else key = `g${groupId++}`;
    const parts = eventParts(parents, owner.node);
    // the group knows what its first write knew
    const g = groups.get(key) ?? { event: parts.name + parts.suffix, by: parts.name, line: position(parsed.lines, node.start).line, set: new Map(), before: before.get(node.start) ?? null, chain };
    g.set.set(w.flag, v);
    groups.set(key, g);
  });
  // A group applies from a combination that fits what was known before it: what each flag held. After a wait only the
  // flags the group itself writes count, at their home: another handler may have moved the others meanwhile (a child
  // told to stop, then its exit lands), and that is the usual run, not a race.
  const heldBy = (/** @type {Step} */ g, /** @type {string} */ f) => g.before?.get(f) ?? (g.set.has(f) ? g.before?.get(HOME + f) : undefined);
  const known = (/** @type {Step} */ g) => flags.filter(f => heldBy(g, f));
  const late = (/** @type {Step} */ g) => flags.some(f => !g.before?.has(f) && heldBy(g, f));
  const fits = (/** @type {Step} */ g, /** @type {Record<string, boolean>} */ c) => known(g).every(f => /** @type {Set<string>} */ (heldBy(g, f)).has(String(c[f])));
  // what the step itself tested just before it wrote (not what it remembers from before its wait)
  const tested = (/** @type {Step} */ g, /** @type {Record<string, boolean>} */ c) => flags.every(f => !g.before?.has(f) || /** @type {Set<string>} */ (g.before.get(f)).has(String(c[f])));
  // where the function was when it began to wait: every flag as it was known then, also the ones the step does not write
  const began = (/** @type {Step} */ g, /** @type {Record<string, boolean>} */ c) => flags.every(f => { const s = g.before?.get(f) ?? g.before?.get(HOME + f); return !s || s.has(String(c[f])); });
  return { steps: [...groups.values()], known, late, fits, tested, began };
}

/**
 * A boolean machine's table (flag form, 13.5): the start is the initializers' combination; each run of literal writes in
 * one block is a step. A step is drafted from the combinations that fit what the 13.4 walk knows just before it (the
 * tests around it; after an await or in a timer, where its function was when it began to wait); a step nothing is known
 * about is drafted from every state reached so far. States are named after the flags that are true (`dragging`,
 * `draggingGliding`; none: `idle`).
 * @param {string} file @param {any} parsed @param {Owner} owner @param {string[]} flags @param {Map<string, Node | null>} inits
 */
function flagTable(file, parsed, owner, flags, inits) {
  const { steps, known, late, fits, began } = flagSteps(file, parsed, owner, flags);
  const groups = new Map(steps.map((g, i) => [`g${i}`, g]));
  /** @type {Open[]} */
  const open = [];
  const nameOf = (/** @type {Record<string, boolean>} */ c) => camel(flags.filter(f => c[f]).map(f => f.replace(/Ref$/, '')).join(' ')) ?? 'idle';
  /** @type {Record<string, boolean>} */
  const start = {};
  for (const f of flags) {
    const i = inits.get(f);
    start[f] = i?.type === 'Literal' && i.value === true;
    if (!(i?.type === 'Literal' && typeof i.value === 'boolean')) open.push({ kind: 'unknown-start', message: `\`${f}\` does not start as \`true\` or \`false\`; it is drafted as \`false\`.` });
  }
  /** @type {Map<string, Record<string, boolean>>} */
  const states = new Map([[nameOf(start), start]]);
  /** @type {{ from: string, event: string, to: string, meaning: string, suffix: string, sets: string, late?: { by: string, line: number, answer: boolean, waits?: boolean } }[]} */
  const edges = [];
  const queue = [nameOf(start)];
  // what a group means: the values it sets; its suffix, when two groups share a name, the state those values make alone
  const meaning = (/** @type {{ set: Map<string, boolean> }} */ g) => [...g.set].sort((a, b) => cmp(a[0], b[0])).map(([f, v]) => `${f}=${v}`).join(',');
  const suffix = (/** @type {{ set: Map<string, boolean> }} */ g) => nameOf(Object.fromEntries(flags.map(f => [f, g.set.get(f) ?? false])));
  const sets = (/** @type {{ set: Map<string, boolean> }} */ g) => [...g.set].sort((a, b) => cmp(a[0], b[0])).map(([f, v]) => cap(camel(f.replace(/Ref$/, '')) ?? 'flag') + (v ? 'On' : 'Off')).join('');
  let capped = false;
  while (queue.length) {
    const s = /** @type {string} */ (queue.shift());
    const c = /** @type {Record<string, boolean>} */ (states.get(s));
    for (const g of [...groups.values()].sort((a, b) => cmp(a.event, b.event) || a.line - b.line)) {
      if (!fits(g, c)) continue;
      const next = { ...c };
      for (const [f, v] of g.set) next[f] = v;
      const n = nameOf(next);
      if (n === s) continue;
      if (!states.has(n)) {
        if (states.size >= MAX_STATES) { capped = true; continue; }
        states.set(n, next); queue.push(n);
      }
      edges.push({ from: s, event: g.event, to: n, meaning: meaning(g), suffix: suffix(g), sets: sets(g), ...(late(g) ? { late: { by: g.by, line: g.line, answer: !!waiterOf(g.chain), waits: began(g, c) } } : {}) });
    }
  }
  const blind = [...groups.values()].filter(g => !known(g).length);
  if (blind.length) open.push({ kind: 'widened', message: `${blind.length === groups.size ? 'Each write' : `${blind.length} of the ${groups.size} writes (${[...new Set(blind.map(g => `\`${g.event}\``))].sort(cmp).join(', ')})`} is drafted as possible from every state it can reach; keep the edges the code means, or guard the writes.` });
  if (capped) open.push({ kind: 'capped', message: `More than ${MAX_STATES} combinations: the draft stops there. These flags are probably more than one machine.` });
  /** @type {Record<string, any>} */
  const named = dedupe(nameEdges(edges));
  const landed = lateOf(named);
  const table = statesWith(named, [...states.keys()]);
  for (const [n, c] of states) table[n].is = Object.fromEntries(flags.map(f => [f, c[f]]));
  return { states: table, initial: nameOf(start), open: [...open, ...landed.open], waits: landed.waits };
}


/**
 * Drafts for the files given: one per implicit machine of shape phase, flags or latch.
 * @param {string} file @param {string} text @param {string} mode @param {Set<string>} taken ids already used in the repo
 * @param {import('./machine.mjs').Machine[]} [sidecars] the sidecars bound to this file: what they bind has a table
 * @param {{ singles?: boolean }} [options] singles: one React boolean is drafted as a two-state table (implicitFindings)
 * @returns {Promise<{ drafts: Draft[], skipped: { file: string, machine: string, reason: string }[] }>}
 */
export async function draftFile(file, text, mode, taken, sidecars = [], options = {}) {
  const parsed = await parse(file, text);
  /** @type {Draft[]} */
  const drafts = [];
  /** @type {{ file: string, machine: string, reason: string }[]} */
  const skipped = [];
  if (parsed.errors.length) return { drafts, skipped: [{ file, machine: '', reason: 'The file does not parse.' }] };
  const { machines } = extractMachines(file, parsed, text, { mode, sidecars });
  const fns = new Set(topLevelFunctions(parsed.program).map(([n]) => n));
  // `reported`: only the machines `check` reports (sync's generated tables); otherwise every shape, as asked
  for (const f of implicitFindings(file, parsed, machines, mode, { ...options, draft: !(/** @type {any} */ (options).reported) })) {
    const [, , scope, detail] = f.key.split('|');
    const [shape, rest] = [detail.slice(0, detail.indexOf(':')), detail.slice(detail.indexOf(':') + 1)];
    // the finding's scope is the owner: `module`, a class, or a function owner (18.3)
    const owner = scope === 'module' ? findOwner(parsed.program, 'module') : findOwner(parsed.program, scope) ?? (fns.has(scope) ? findOwner(parsed.program, 'module', scope) : null);
    if (!owner) continue;
    const label = owner.kind === 'function' ? `${owner.name}()` : owner.name;
    const binding = { file, owner: owner.kind === 'class' ? owner.name : 'module', ...(owner.kind === 'function' ? { function: owner.name } : {}) };
    const base = kebab(owner.kind === 'module' ? 'module' : owner.name);
    /** @type {Open[]} */
    let open = [];
    /** @type {Wait[]} */
    let waits = [];
    /** @type {any} */
    let table;
    let id;
    if (shape === 'phase') {
      const field = rest;
      let init = initOf(owner, field);
      const made = refMade(init);
      if (made !== undefined) init = made;
      // a string, or a Zod enum's member (`Stage.enum.draft`)
      const start = init ? plainValues(init, indexSchemas(parsed.program)) : [];
      const known = /** @type {string[] | undefined} */ (/** @type {any} */ (f)._states);
      // a start that depends on something (`useState(done ? 'laid' : 'predict')`): a table has one start, so it is
      // drafted from the last arm (the usual case), and the other is left open for the person
      const either = !!known && start.length > 1 && start.every(v => known.includes(v));
      let stateValues = known && (!init || start.length === 1 || either)
        ? { values: known, initial: init ? start[either ? start.length - 1 : 0] : known[0] }
        : valuesOf(owner, field, indexSchemas(parsed.program));
      // spec 25.6: a reset to nothing (\`setStatus(null)\`) is a state even when the start is a string, which the values
      // sm reported (\`known\`) leave out
      if (known && stateValues && stateValues.values === known) {
        const all = valuesOf(owner, field, indexSchemas(parsed.program));
        const nothing = (all?.values ?? []).filter(v => (v === 'null' || v === 'undefined') && !known.includes(v));
        if (nothing.length) stateValues = { ...stateValues, values: [...known, ...nothing].sort(cmp) };
      }
      if (!stateValues) {
        const reason = 'sm cannot read every value it starts as or is set to; write its table by hand.';
        skipped.push({ file, machine: `${label}.${field}`, reason }); continue;
      }
      const bad = stateValues.values.filter(v => !STATE_NAME.test(v));
      if (bad.length) { skipped.push({ file, machine: `${label}.${field}`, reason: `Its values ${bad.map(v => `\`${v}\``).join(', ')} are not names a table can hold; write its table by hand.` }); continue; }
      const drafted = phaseTable(file, parsed, owner, field, stateValues.values, stateValues.initial);
      id = unique(`${base}-${kebab(field)}`, taken);
      table = { schema: 1, id, binding: { ...binding, field }, initial: stateValues.initial, states: drafted.states };
      open = drafted.open; waits = drafted.waits;
      if (either) open.push({ kind: 'unknown-start', message: `\`${field}\` starts as ${start.map(v => `\`${v}\``).join(' or ')}, depending on the code; it is drafted as starting in \`${stateValues.initial}\`.` });
    } else if (shape === 'tagged') {
      // an object (or an Effect tagged enum) whose tag is the state: `{ status: 'loading' }`, `State.Loading()`
      const [field, tag] = rest.split(':');
      const values = /** @type {string[]} */ (/** @type {any} */ (f)._states);
      const init = initOf(owner, field);
      const made = refMade(init);
      const start = taggedValues(made !== undefined ? made : init, indexSchemas(parsed.program)).filter(([k]) => k === tag).map(([, x]) => x);
      const initial = start.length === 1 ? start[0] : values[0];
      const bad = values.filter(v => !STATE_NAME.test(v));
      if (bad.length) { skipped.push({ file, machine: `${label}.${field}`, reason: `Its values ${bad.map(v => `\`${v}\``).join(', ')} are not names a table can hold; write its table by hand.` }); continue; }
      const drafted = phaseTable(file, parsed, owner, field, values, initial, tag);
      id = unique(`${base}-${kebab(field)}`, taken);
      table = { schema: 1, id, binding: { ...binding, field, tag }, initial, states: drafted.states };
      open = drafted.open; waits = drafted.waits;
    } else if (shape === 'flags' || shape === 'latch') {
      const flags = rest.split(',').sort(cmp);
      const inits = new Map(flags.map(fl => [fl, initOf(owner, fl)]));
      const drafted = flagTable(file, parsed, owner, flags, inits);
      id = unique(`${base}-${kebab(flags.length === 1 ? flags[0] : flags.join('-'))}`, taken);
      table = { schema: 1, id, binding: { ...binding, flags }, initial: drafted.initial, states: drafted.states };
      open = drafted.open; waits = drafted.waits;
    } else continue;
    // A state an awaited answer comes home to is a wait: it gets a flight named after the function that waits there, with
    // `ifLeft: drop` (an answer whose state was left should do nothing). `sm prove` then says whether the code keeps to
    // that. A timer's or a listener's callback is no flight: the code holds a handle it can clear.
    /** @type {Record<string, { ifLeft: string }>} */
    const flights = {};
    for (const w of waits) {
      // a state has one flight: where two functions wait in one state, the first by name stands for both
      if (w.kind !== 'answer' || !table.states[w.state] || table.states[w.state].flight) continue;
      // a phase: a second state the same function waits in is its second await (`go`, `go2`); flags: the one wait, met
      // in each combination it can begin in
      let name = w.by, n = 2;
      if (!table.binding.flags) while (name in flights) name = `${w.by}${n++}`;
      flights[name] = { ifLeft: 'drop' };
      table.states[w.state] = { ...table.states[w.state], flight: name };
    }
    if (Object.keys(flights).length) table.flights = flights;
    // what the code cannot say: the graph checks on the drafted table, the cancel events, the flights
    const sidecar = `.state/machines/${id}.json`;
    const m = await readSidecar(sidecar, JSON.stringify(table));
    if (m.canonical) for (const g of graphFindings(sidecar, m.lines, m)) open.push({ kind: g.rule.replace('sm/graph-', ''), message: g.message });
    open.push({ kind: 'cancel', message: 'Which events end every state (Escape, close, unmount) is intent, not syntax: add them to `cancel` and decide them in each state.' });
    const drafted = Object.entries(flights).map(([name]) => `\`${Object.keys(table.states).find(st => table.states[st].flight === name)}\` (\`${name}\`)`);
    if (drafted.length) open.push({ kind: 'flight', message: `Drafted as the wait${drafted.length > 1 ? 's' : ''} of ${drafted.join(', ')}, with \`ifLeft: "drop"\`: an answer whose state was left should do nothing. \`sm prove\` says whether the code keeps to that; to hand a late answer on instead (\`"handOff"\`) is yours to decide.` });
    else if (owner.hasAsync) open.push({ kind: 'flight', message: `\`${label}\` awaits; decide which state owns that work (\`flight\`), what a late answer does (\`ifLeft\`), and name the token in \`binding.token\`.` });
    drafts.push({ id, file, sidecar, table, open: open.sort((a, b) => cmp(a.kind, b.kind) || cmp(a.message, b.message)), waits });
  }
  return { drafts, skipped };
}

/** @param {string} id @param {Set<string>} taken */
function unique(id, taken) {
  // a name a file system takes: an id made of twenty flags (VS Code's voice controller) is cut, with a hash of the whole
  // so it stays the same id run after run
  if (id.length > 64) id = `${id.slice(0, 48).replace(/-[^-]*$/, '')}-${createHash('sha256').update(id).digest('hex').slice(0, 8)}`;
  let out = id, n = 2;
  while (taken.has(out)) out = `${id}-${n++}`;
  taken.add(out);
  return out;
}

/** A field's initializer node (state: useState's argument; ref: useRef's; else the declaration's). @param {Owner} owner @param {string} f */
function initOf(owner, f) {
  const st = owner.react?.state.get(f), rf = owner.react?.refs.get(f);
  if (st) return st.init;
  if (rf) return rf.init;
  const d = owner.fields.get(f);
  return d ? unwrap(d.value ?? d.init) : null;
}

/**
 * A numbered step's states: it starts as a whole number, and every whole number it is set to or compared with by `===`,
 * `!==` or a `case`. Null when it does not start as a number. @param {Owner} owner @param {string} field
 * @returns {{ values: string[], initial: string } | null}
 */
function numberedValues(owner, field) {
  const shadowed = owner.kind === 'class' ? new Set() : shadowedIdentifiers(owner.node, ownerNames(owner));
  const ctx = { isClass: owner.kind === 'class', owner, shadowed };
  const init = initOf(owner, field);
  const whole = (/** @type {Node | null | undefined} */ x) => { const u = x && unwrap(x); return u?.type === 'Literal' && Number.isInteger(u.value) && u.value >= 0 ? u.value : null; };
  const start = whole(init);
  if (start === null) return null;
  const values = new Set([start]);
  const lits = (/** @type {Node | null} */ v) => {
    const u = unwrap(v);
    const w = whole(u);
    if (w !== null) values.add(w);
    else if (u?.type === 'ConditionalExpression') { lits(u.consequent); lits(u.alternate); }
    else if ((u?.type === 'ArrowFunctionExpression' || u?.type === 'FunctionExpression') && u.body?.type !== 'BlockStatement') lits(u.body);
  };
  walk(owner.node, (node) => {
    const sc = owner.react ? setterCall(ctx, node) : null;
    if (sc?.field === field) lits(sc.value);
    if (node.type === 'AssignmentExpression' && node.operator === '=' && fieldOf(ctx, node.left) === field) lits(node.right);
    if (node.type === 'BinaryExpression' && ['===', '!==', '==', '!='].includes(node.operator)) {
      for (const [a, b] of [[node.left, node.right], [node.right, node.left]]) { const w = fieldOf(ctx, a) === field ? whole(b) : null; if (w !== null) values.add(w); }
    }
    if (node.type === 'SwitchStatement' && fieldOf(ctx, node.discriminant) === field) for (const c of node.cases) { const w = whole(c.test); if (w !== null) values.add(w); }
  });
  if (values.size < 2) return null;
  return { values: [...values].sort((a, b) => a - b).map(String), initial: String(start) };
}

/**
 * A phase field's states: every string it is set to, starts as or is compared with; null when it is numbered.
 * @param {Owner} owner @param {string} field
 */
function valuesOf(owner, field, S) {
  const n = numberedValues(owner, field);
  if (n) return n;
  const shadowed = owner.kind === 'class' ? new Set() : shadowedIdentifiers(owner.node, ownerNames(owner));
  const ctx = { isClass: owner.kind === 'class', owner, shadowed };
  const values = new Set();
  // a start of \`null\` (not chosen yet, read on mount) is no state of its own: the first value it is set to is. But a
  // value the code sets back to \`null\` or \`undefined\` (a reset) has nothing as a state: then that is a state too,
  // and the start (spec 25.6)
  const isNothing = (/** @type {Node | null | undefined} */ v) => { const u = v && unwrap(v); return !!u && ((u.type === 'Literal' && u.raw === 'null') || (u.type === 'Identifier' && u.name === 'undefined')); };
  let nothing = false;
  walk(owner.node, (node) => {
    const sc = owner.react ? setterCall(ctx, node) : null;
    if (sc?.field === field && isNothing(sc.value)) nothing = true;
    if (node.type === 'AssignmentExpression' && node.operator === '=' && fieldOf(ctx, node.left) === field && isNothing(node.right)) nothing = true;
  });
  const raw = initOf(owner, field), init = !nothing && raw?.type === 'Literal' && raw.value === null ? null : raw;
  const first = init ? plainValues(init, S, nothing) : [];
  if (init && first.length !== 1) return null;
  if (init) values.add(first[0]);
  const lits = (/** @type {Node | null} */ v) => {
    const u = unwrap(v);
    const one = u ? plainValues(u, S, nothing) : [];
    if (one.length === 1 && u?.type !== 'ConditionalExpression') values.add(one[0]);
    else if (u?.type === 'ConditionalExpression') { lits(u.consequent); lits(u.alternate); }
    else if ((u?.type === 'ArrowFunctionExpression' || u?.type === 'FunctionExpression') && u.body?.type !== 'BlockStatement') lits(u.body);
  };
  walk(owner.node, (node) => {
    const sc = owner.react ? setterCall(ctx, node) : null;
    if (sc?.field === field) lits(sc.value);
    if (node.type === 'AssignmentExpression' && node.operator === '=' && fieldOf(ctx, node.left) === field) lits(node.right);
    if (node.type === 'BinaryExpression' && ['===', '!==', '==', '!='].includes(node.operator)) {
      for (const [a, b] of [[node.left, node.right], [node.right, node.left]]) { const x = fieldOf(ctx, a) === field ? plainValues(b, S, nothing) : []; if (x.length === 1) values.add(x[0]); }
    }
    if (node.type === 'SwitchStatement' && fieldOf(ctx, node.discriminant) === field) for (const c of node.cases) { const x = c.test ? plainValues(c.test, S) : []; if (x.length === 1) values.add(x[0]); }
  });
  if (!values.size) return null;
  const sorted = [...values].sort(cmp);
  return { values: sorted, initial: init ? first[0] : sorted[0] };
}
