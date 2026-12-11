// @ts-check
// Spec 15, `sm prove`: a declared machine as a TLA+ model, checked by everystate (a TLA+ model checker with no Java).
// The table says which event moves which state; the code says which events change the token. The model puts the two
// together with the one thing a table alone cannot show: answers still in the air. Every flight started leaves an answer
// that may land at any later moment; the code lets it through when its token is still the current one. The property:
// an answer whose state was left never moves the machine (`NoStaleMove`). A failure is a story in the table's words.
import { readFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { parse, walk, unwrap, isFunction, keyName, thisMember, isStringLiteral } from './parse.mjs';
import { changesByFunction } from './server.mjs';
import { findOwner } from './machine.mjs';
import { fieldOf, setterCall, ownerNames } from './lint.mjs';
import { shadowedIdentifiers } from './scope.mjs';
import { camel, cmp } from './findings.mjs';
import { checkModel, modelCache } from './model.mjs';
import { loadProver } from './prover/index.mjs';
import { waiterOf, guardedByRun, effectBody, handedOn, WRAPS } from './pins.mjs';
import { indexSchemas, plainValues, taggedValues, refCall, keepsTag, isWait } from './schemas.mjs';

/** @typedef {import('./machine.mjs').Canonical} Canonical */
/** @typedef {import('./parse.mjs').Node} Node */

/**
 * What the code says about a machine (spec 15.2), per method of the owner: which events are sent by code that also changes
 * the token (`bumps`), and which are sent after an await, so may land late (`answers`). A call of another method counts
 * one level deep: `stop()` calling `#settle()` that does `#run++` bumps; `await read(); this.#landed()` answers with what
 * `#landed` sends. `answers` is null when the code cannot be read: the model then takes every non-cancel event out of a
 * flight state as its answer.
 * `senders` says, per event, the owner's methods whose own code sends it: how a counterexample is replayed (spec 19.4).
 *
 * For a sidecar-bound machine with no token (spec 22.5: every generated table) three more facts, because there the code
 * does not ask the table before it writes:
 * - `pushes`: the events the person or the code can send at any moment, also out of a waiting state: every event the
 *   code is not known to send only as an answer (a Cancel button drawn while loading).
 * - `unguarded`: the answer events whose write runs with nothing that says the wait is still wanted: the 13.4 walk does
 *   not know the field there (`sm/source-unknown` with a home), and no test asks whether this run is the current one
 *   (`guardedByRun`). Such an answer lands whatever state the machine is in.
 * - `unguardedAt`: where that write is, per `<flight>.<event>`.
 * - `forced`: per unguarded event and the state its wait began in, the state its write makes of each state it can land
 *   in: the state it names (a phase), or the combination the flags it sets make of the one that holds (flags); a state
 *   it leaves as it is, is left out.
 * In the flag form the events are read from the flag steps (18.5): a step is the events between the states it joins.
 * @param {string} root @param {Canonical} c @param {string | null} code
 * @returns {Promise<{ bumps: string[], answers: string[] | null, senders?: Record<string, string[]>, owner?: { kind: string, name: string, react?: boolean }, pushes?: string[], unguarded?: string[], unguardedAt?: Record<string, { file: string, line: number }>, forced?: Record<string, Record<string, Record<string, string>>> }>}
 */
export async function factsOf(root, c, code, read = null) {
  // \`read\`: the code's text from elsewhere (the committed file, for the edit hook)
  const text = !code ? null : read ? read(code) : existsSync(join(root, code)) ? readFileSync(join(root, code), 'utf8') : null;
  if (!code || text === null) return { bumps: [], answers: null };
  const parsed = await parse(code, text);
  const owner = findOwner(parsed.program, c.owner, c.function);
  if (!owner) return { bumps: [], answers: null };
  const isClass = owner.kind === 'class';
  const token = c.token;
  const send = c.send ?? (isClass ? '#send' : 'send');
  const ctx = { isClass, owner, shadowed: isClass ? new Set() : shadowedIdentifiers(owner.node, ownerNames(owner)) };
  // `this.<x>`, a module or function `let`, a React state variable or a ref's `.current` (18.1)
  const field = (/** @type {Node} */ n) => (isClass ? thisMember(unwrap(n)) : fieldOf(ctx, n));
  // A sidecar-bound machine has no send: a write of the phase is the events that lead to the state it writes (13.4, 18.4).
  // A write the oracle cannot read leaves the answers unknown, and the model then takes every one.
  const config = c.form === 'config' && c.field;
  let unreadable = false;
  /** @param {string[]} targets */
  const leadingTo = (targets) => c.states.flatMap(s => (s.on ?? []).filter(o => targets.includes(o.to)).map(o => o.event));
  /** The events a node sends: a send call's literals, or (sidecar form) the events leading to what a write sets; null when it sends none. @param {Node} n */
  // In a sidecar with no token (a generated table names each event after the function that writes it) a write is the
  // events to its target that carry its method's name, when any do: `_download()` writing `'idle'` is `download`, not
  // every event that ends in `idle`.
  let method = '';
  const mine = (/** @type {string[]} */ events) => {
    if (token || !method) return events;
    const base = camel(method.replace(/^this\./, ''));
    const named = events.filter(e => e.startsWith(base));
    return named.length ? named : events;
  };
  const schemas = indexSchemas(parsed.program);
  const numbered = c.states.length > 0 && c.states.every(st => /^\d+$/.test(st.name));
  /** The states a written value names: strings and Zod enum members, or with a tag, the tag each object or constructor sets. @param {Node | null} v */
  const valuesOf = (v) => {
    const x = v && unwrap(v);
    if (!x) return [];
    if (x.type === 'ConditionalExpression') return [...valuesOf(x.consequent), ...valuesOf(x.alternate)];
    if (x.type === 'LogicalExpression') return [...valuesOf(x.left), ...valuesOf(x.right)];
    // a numbered step's states are its whole numbers (\`setStep(1)\`)
    if (numbered && x.type === 'Literal' && Number.isInteger(x.value)) return [String(x.value)];
    return c.tag ? taggedValues(x, schemas).filter(([k]) => k === c.tag).map(([, s]) => s) : plainValues(x, schemas, c.states.some(s => s.name === 'null' || s.name === 'undefined'));
  };
  const eventsOf = (n) => {
    if (n.type === 'CallExpression' && callee(n) === send && !config) return literalsOf(unwrap(n.arguments[0]));
    if (!config) return null;
    /** @type {Node | null | undefined} */
    let value;
    if (n.type === 'AssignmentExpression' && n.operator === '=' && field(n.left) === c.field) value = n.right;
    else if (n.type === 'CallExpression' && owner.react) { const sc = setterCall(ctx, n); if (sc?.field === c.field) value = sc.value; }
    // an Effect ref written: `Ref.set(state, Open())`; an updater's answer is what it returns
    if (value === undefined && n.type === 'CallExpression') {
      const rc = refCall(n);
      if (rc?.op === 'write' && field(rc.target) === c.field) { const f = rc.value && unwrap(rc.value); value = f && isFunction(f) && f.body?.type !== 'BlockStatement' ? unwrap(f.body) : rc.value; }
    }
    if (value === undefined) return null;
    const targets = valuesOf(value ?? null);
    if (!targets.length && !(value && (isFunction(unwrap(value)) || (c.tag && keepsTag(value, c.tag))))) unreadable = true;
    return mine(leadingTo(targets));
  };
  const callee = (/** @type {Node} */ n) => { const x = unwrap(n.callee); return isClass ? thisMember(x) : x?.type === 'Identifier' ? x.name : null; };
  const settles = (/** @type {Node[]} */ parents) => parents.some((p, i) => {
    if (!isFunction(p) || i === 0) return false;
    let call = parents[i - 1];
    // through \`action(…)\`: \`.then(action(() => …))\`
    const w = call?.type === 'CallExpression' ? unwrap(call.callee) : null;
    if (w && (w.type === 'Identifier' ? WRAPS.has(w.name) : w.type === 'MemberExpression' && !w.computed && WRAPS.has(keyName(w.property) ?? '')) && i > 1) call = parents[i - 2];
    const c2 = call?.type === 'CallExpression' ? unwrap(call.callee) : null;
    return c2?.type === 'MemberExpression' && ['then', 'catch', 'finally'].includes(keyName(c2.property) ?? '');
  });
  /** @param {Node} fn */
  const own = (fn) => {
    /** @type {Set<string>} */ const sends = new Set(); /** @type {Set<string>} */ const late = new Set(); /** @type {Set<string>} */ const prompt = new Set();
    /** @type {Set<string>} */ const calls = new Set(); /** @type {Set<string>} */ const lateCalls = new Set();
    let bumps = false;
    /** @type {number[]} */ const awaits = [];
    walk(fn, (n, up) => { if (n !== fn && isFunction(n) && n.type !== 'ArrowFunctionExpression' && !effectBody(n, up[up.length - 1])) return false; if (n.type === 'AwaitExpression' || (n.type === 'YieldExpression' && isWait(n))) awaits.push(n.end); });
    walk(fn, (n, parents) => {
      if (n !== fn && isFunction(n) && n.type !== 'ArrowFunctionExpression' && !effectBody(n, parents[parents.length - 1])) return false;
      if (token && ((n.type === 'UpdateExpression' && field(n.argument) === token) || (n.type === 'AssignmentExpression' && field(n.left) === token))) bumps = true;
      const after = awaits.some(a => a <= n.start) || settles(parents);
      const events = eventsOf(n);
      if (events) { for (const v of events) { sends.add(v); if (after) late.add(v); else prompt.add(v); } return; }
      if (n.type !== 'CallExpression') return;
      const name = callee(n);
      if (!name) return;
      calls.add(name); if (after) lateCalls.add(name);
    });
    return { sends, late, prompt, calls, lateCalls, bumps };
  };
  /** @type {Map<string, ReturnType<typeof own>>} */
  const facts = new Map();
  // a function owner's own body is not one of its methods: walked whole, every write after any await would look late
  for (const [name, fn] of owner.methods) if (fn !== owner.node) { method = name; facts.set(name, own(fn)); }
  method = '';
  const answers = new Set();
  for (const f of facts.values()) {
    for (const e of f.late) answers.add(e);
    for (const n of f.lateCalls) for (const e of facts.get(n)?.sends ?? []) answers.add(e);
  }
  // Spec 16.2: an event changes the token only when every place that sends it changes it on the same path: a statement
  // that always runs beside the send (in the send's own block or a block around it, not in a branch the send is not in,
  // nor in a callback), or a call of a method that always changes it. A send on a path that leaves the token as it was
  // (the fix panel's close) is not a bump, however many other paths in the method change it.
  const tokenWrite = (/** @type {Node} */ n) => !!token && ((n.type === 'UpdateExpression' && field(n.argument) === token) || (n.type === 'AssignmentExpression' && field(n.left) === token));
  /** Writes the token whenever it runs: not inside a branch, a short-circuit, or a function. @param {Node} node @param {Set<string>} always */
  const writesAlways = (node, always) => {
    let hit = false;
    walk(node, (n) => {
      if (hit) return false;
      if (n !== node && (isFunction(n) || n.type === 'ConditionalExpression' || n.type === 'IfStatement' || n.type === 'SwitchStatement' || n.type === 'TryStatement'
        || n.type === 'ForStatement' || n.type === 'ForOfStatement' || n.type === 'ForInStatement' || n.type === 'WhileStatement' || n.type === 'DoWhileStatement')) return false;
      if (n.type === 'LogicalExpression') { walk(n.left, (m) => { if (tokenWrite(m)) hit = true; }); return false; }
      if (tokenWrite(n)) hit = true;
      if (n.type === 'CallExpression' && always.has(callee(n) ?? '')) hit = true;
    });
    return hit;
  };
  const bodyOf = (/** @type {Node} */ fn) => fn.body?.type === 'BlockStatement' ? fn.body.body : fn.body ? [fn.body] : [];
  /** @type {Set<string>} methods that always change the token */
  const always = new Set();
  for (let changed = true; changed;) {
    changed = false;
    for (const [name, fn] of owner.methods) if (!always.has(name) && bodyOf(fn).some((st) => writesAlways(st, always))) { always.add(name); changed = true; }
  }
  /** @type {Map<string, boolean>} event → every send of it changes the token */
  const sentWithBump = new Map();
  for (const [, fn] of owner.methods) {
    walk(fn, (n, parents) => {
      if (n !== fn && isFunction(n) && n.type !== 'ArrowFunctionExpression' && !effectBody(n, parents[parents.length - 1])) return false;
      const events = eventsOf(n);
      if (!events?.length) return;
      // the blocks around the send, inside its own function: a statement beside it in any of them that always writes
      const chain = [...parents, n];
      let fnIndex = -1;
      for (let i = chain.length - 1; i >= 0; i--) if (isFunction(chain[i])) { fnIndex = i; break; }
      let bumped = false;
      for (let i = fnIndex + 1; i < chain.length && !bumped; i++) {
        const b = chain[i];
        const list = b.type === 'BlockStatement' || b.type === 'StaticBlock' ? b.body : null;
        if (!list) continue;
        const inside = chain[i + 1];
        for (const st of list) if (st !== inside && writesAlways(st, always)) { bumped = true; break; }
      }
      // the send's own statement: `this.#run++; this.#send(…)` written on one line as two statements is covered above; a
      // sequence (`this.#run++, this.#send(…)`) is not
      for (const e of events) sentWithBump.set(e, (sentWithBump.get(e) ?? true) && bumped);
    });
  }
  const bumps = [...sentWithBump].filter(([, b]) => b).map(([e]) => e);
  /** @type {Record<string, string[]>} */
  const senders = {};
  for (const [name, f] of facts) for (const e of f.sends) (senders[e] ??= []).push(name);
  // a method a caller can reach (public, not `#`) first, then by name
  for (const e of Object.keys(senders)) senders[e].sort((a, b) => Number(a.startsWith('#')) - Number(b.startsWith('#')) || cmp(a, b));
  const base = { bumps: bumps.sort(cmp), answers: unreadable ? null : [...answers].sort(cmp), senders, owner: { kind: owner.kind, name: owner.name, react: !!owner.react }, changes: changesByFunction(owner.node) };
  if (c.form !== 'config' || token || unreadable) return base;
  // ── a sidecar with no token: what can be sent at any moment, and which answers land unasked
  const allEvents = [...new Set(c.states.flatMap(s => s.on.map(o => o.event)))];
  /** @type {Set<string>} */ const unguarded = new Set();
  /** @type {Record<string, { file: string, line: number }>} */ const unguardedAt = {};
  /** @type {Record<string, Record<string, Record<string, string>>>} */ const forced = {};
  const lands = (/** @type {Canonical['states'][number]} */ home, /** @type {string} */ e, /** @type {number} */ line, /** @type {(s: Canonical['states'][number]) => string | null} */ makes) => {
    if (!home.flight || forced[e]?.[home.name]) return;
    unguarded.add(e); unguardedAt[`${home.flight}.${e}`] ??= { file: code, line };
    (forced[e] ??= {})[home.name] = Object.fromEntries(c.states.map(s => [s.name, makes(s)]).filter(([name, to]) => to && to !== name));
  };
  if (c.field) {
    const prompt = new Set([...facts.values()].flatMap(f => [...f.prompt]));
    const { configFindings } = await import('./writes.mjs');
    const table = { ...c, send: null, states: Object.fromEntries(c.states.map(s => [s.name, { on: Object.fromEntries(s.on.map(o => [o.event, o.to])), ignores: s.ignores, flight: s.flight, final: s.final, is: s.is }])), flights: {}, domains: {}, queue: [], serialCalls: false, promises: [] };
    /** @type {Map<number, Node[]>} */
    const chains = new Map();
    walk(owner.node, (n, parents) => { if (n.type === 'CallExpression' || n.type === 'AssignmentExpression') chains.set(n.start, [...parents, n]); });
    for (const f of configFindings(code, parsed, /** @type {any} */ ({ id: c.id, file: code, table, owner }), ctx.shadowed)) {
      /** @type {string[] | undefined} */
      const home = /** @type {any} */ (f)._home;
      const chain = chains.get(f._start);
      if (f.rule !== 'sm/source-unknown' || !home || !chain) continue;
      const waiter = waiterOf(chain);
      if (!waiter || guardedByRun({ node: chain[chain.length - 1], parents: chain.slice(0, -1) }, waiter)) continue;
      const to = f.key.split('|')[3];
      for (const s of c.states) if (home.includes(s.name)) for (const o of s.on) if (o.to === to) lands(s, o.event, f.line, () => to);
    }
    const known = new Set(base.answers ?? []);
    const { eventParts } = await import('./draft.mjs');
    const held = heldWhileOut(ctx, owner, c, eventsOf, (/** @type {string} */ m) => { method = m; }, eventParts, (/** @type {Node} */ v) => (c.tag ? plainValues(v, schemas) : valuesOf(v)));
    return { ...base, pushes: allEvents.filter(e => !known.has(e) || prompt.has(e)).sort(cmp), unguarded: [...unguarded].sort(cmp), unguardedAt, forced, held };
  }
  if (!c.flags.length || c.states.some(s => !s.is || Object.values(s.is).some(v => typeof v !== 'boolean'))) return base;
  const { flagSteps } = await import('./draft.mjs');
  const { steps, late, fits, tested } = flagSteps(code, parsed, owner, c.flags);
  /** @type {Set<string>} */ const landing = new Set(); /** @type {Set<string>} */ const prompt = new Set();
  const same = (/** @type {any} */ a, /** @type {any} */ b) => c.flags.every(f => a[f] === b[f]);
  for (const g of steps) {
    const waiter = late(g) ? waiterOf(g.chain) : null;
    const asked = waiter ? guardedByRun({ node: g.chain[g.chain.length - 1], parents: g.chain.slice(0, -1) }, waiter) : false;
    for (const h of c.states) {
      const is = /** @type {Record<string, boolean>} */ (h.is);
      if (!fits(g, is)) continue;
      const next = { ...is, ...Object.fromEntries(g.set) };
      const t = c.states.find(x => same(x.is, next));
      if (!t || t === h) continue;
      // a state the step's own test rules out is left as it is (`if (!this.closed) this.disposing = false`)
      const made = (/** @type {Canonical['states'][number]} */ s) => !tested(g, /** @type {any} */ (s.is)) ? null : c.states.find(x => same(x.is, { .../** @type {any} */ (s.is), ...Object.fromEntries(g.set) }))?.name ?? null;
      // the events between the two states; when several steps join them, the ones named after this step's function
      const joins = h.on.filter(o => o.to === t.name);
      const named = joins.filter(o => o.event.startsWith(g.event));
      for (const o of named.length ? named : joins) { if (waiter) { landing.add(o.event); if (!asked) lands(h, o.event, g.line, made); } else prompt.add(o.event); }
    }
  }
  return { ...base, answers: [...landing].sort(cmp), pushes: allEvents.filter(e => !landing.has(e) || prompt.has(e)).sort(cmp), unguarded: [...unguarded].sort(cmp), unguardedAt, forced };
}

/**
 * Spec 22.6: the ways out the code turns off while a request is out. A request's function sets a flag before its first
 * wait and clears it after (`setLoading(true); try { await save() } finally { setLoading(false) }`): the flag is up
 * exactly while that flight is out. A write that sends an event is held by the flag when the code cannot reach it
 * while the flag is up: an `if (loading) return` before it in its function (or the write inside `if (!loading)`), or
 * its function is the handler of an element drawn `disabled={loading}`. An event every send of which is held is not
 * sent while that flight is out. Returns, per event, the flights that hold it.
 * @param {any} ctx @param {any} owner @param {Canonical} c @param {(n: Node) => string[] | null} eventsOf @param {(m: string) => void} setMethod
 * @returns {Record<string, string[]>}
 */
function heldWhileOut(ctx, owner, c, eventsOf, setMethod, eventParts, named) {
  const field = (/** @type {Node} */ n) => (ctx.isClass ? thisMember(unwrap(n)) : fieldOf(ctx, n));
  /** a boolean write: the flag and the value, or null @param {Node} n @returns {[string, boolean] | null} */
  const flagWrite = (n) => {
    if (n.type === 'AssignmentExpression' && n.operator === '=') {
      const r = unwrap(n.right), f = field(n.left);
      return f && r?.type === 'Literal' && typeof r.value === 'boolean' ? [f, r.value] : null;
    }
    if (n.type === 'CallExpression' && owner.react) {
      const sc = setterCall(ctx, n), v = sc?.value && unwrap(sc.value);
      return sc && v?.type === 'Literal' && typeof v.value === 'boolean' ? [sc.field, v.value] : null;
    }
    return null;
  };
  const flights = new Set(c.states.map(s => s.flight).filter(Boolean));
  // each flight's function, found by the name \`draft\` gives a wait (\`handle_verify\` is \`handleVerify\`, a \`useCallback\`
  // is its constant's name, an inline handler its attribute's); a second wait of one function is its numbered flight
  /** @type {Map<string, Node>} */ const fnOf = new Map();
  walk(owner.node, (n, parents) => {
    if (n.type !== 'AwaitExpression' && !(n.type === 'YieldExpression' && isWait(n)) && !promiseCall(n)) return;
    const name = eventParts(parents, owner.node)?.name;
    const fn = [...parents].reverse().find(p => isFunction(p) && !promiseCallback(p, parents));
    if (name && fn && !fnOf.has(name)) fnOf.set(name, fn);
  });
  /** flag → the flights during which it is up */
  /** @type {Map<string, Set<string>>} */ const busy = new Map();
  for (const name of flights) {
    const fn = fnOf.get(name) ?? fnOf.get(name.replace(/\d+$/, ''));
    if (!fn || fn === owner.node) continue;
    /** @type {number[]} */ const waits = [];
    /** @type {[string, boolean, number, boolean][]} */ const writes = [];
    walk(fn, (n, up) => {
      // an answer's callback (\`.then\`, \`.catch\`, \`.finally\`) runs once the request is back: a write there comes after
      // every wait; any other function inside is not this one's to read
      const later = up.some(p => p !== fn && isFunction(p) && promiseCallback(p, up));
      if (n !== fn && isFunction(n) && !promiseCallback(n, up) && !atOnce(n, up[up.length - 1])) return false;
      if (!later && (n.type === 'AwaitExpression' || (n.type === 'YieldExpression' && isWait(n)) || promiseCall(n))) waits.push(n.start);
      const w = flagWrite(n);
      // a raise inside an \`if\`, a \`?:\`, a \`&&\` or a \`case\` may not happen, so it holds nothing
      if (w) writes.push([w[0], w[1], later ? Infinity : n.start, up.slice(up.indexOf(fn) + 1).some(p => p.type === 'IfStatement' || p.type === 'ConditionalExpression' || p.type === 'LogicalExpression' || p.type === 'SwitchCase')]);
    });
    if (!waits.length) continue;
    const first = Math.min(...waits), last = Math.max(...waits);
    for (const [flag, v, at, maybe] of writes) {
      if (!v || maybe || at > first) continue;
      // the flag stays up from the raise through the last wait (a drop between them, even in an earlier \`finally\`, leaves it
      // down while the request is out), and comes down after the last wait
      if (writes.some(([g, w, at2]) => g === flag && !w && at2 > at && at2 < last)) continue;
      if (writes.some(([g, w, at2]) => g === flag && !w && at2 > last)) (busy.get(flag) ?? busy.set(flag, new Set()).get(flag))?.add(name);
    }
  }
  // a test of the phase itself names its waiting state (\`disabled={status === 'loading'}\`, \`if (status === 'loading')
  // return\`): it is up exactly while a flight that waits in that state is out
  // (\`@loading\`): the state itself, not its flight, since two states may wait on one flight and a test names one of them
  if (c.field) for (const st of c.states) if (st.flight) (busy.get(`=${st.name}`) ?? busy.set(`=${st.name}`, new Set()).get(`=${st.name}`))?.add(`@${st.name}`);
  if (!busy.size) return {};
  /** \`status === 'loading'\` (either way round): the phase's state it names, or null @param {Node} x */
  // The value side is read the way a write is (a string, a Zod enum member, a whole number, \`null\`); with a tag, the
  // test reads the tag (\`state.status === 'loading'\`, \`state._tag === 'Loading'\`)
  const phaseIs = (x) => {
    if (!c.field || x.type !== 'BinaryExpression' || (x.operator !== '===' && x.operator !== '==')) return null;
    for (const [a, b] of [[x.left, x.right], [x.right, x.left]]) {
      const u = unwrap(a);
      const subject = c.tag ? (u?.type === 'MemberExpression' && !u.computed && keyName(u.property) === c.tag ? u.object : null) : u;
      if (!subject || field(subject) !== c.field) continue;
      // one value, not a choice between values (\`status === (locked ? 'loading' : other)\` names no one state)
      const v = unwrap(b), names = v && v.type !== 'ConditionalExpression' && v.type !== 'LogicalExpression' ? named(v) : [];
      if (names.length === 1) return busy.has(`=${names[0]}`) ? `=${names[0]}` : null;
    }
    return null;
  };
  /** the flags read as true by a test (`loading`, `this.busy`, `a || loading`, `status === 'loading'`) @param {Node | null | undefined} t @returns {string[]} */
  const upIn = (t) => {
    const x = t && unwrap(t);
    if (!x) return [];
    if (x.type === 'LogicalExpression' && x.operator === '||') return [...upIn(x.left), ...upIn(x.right)];
    const p = phaseIs(x);
    if (p) return [p];
    const f = field(x);
    return f && busy.has(f) ? [f] : [];
  };
  /** the flags read as false by a test (`!loading`, `!a && !loading`) @param {Node | null | undefined} t @returns {string[]} */
  const downIn = (t) => {
    const x = t && unwrap(t);
    if (!x) return [];
    if (x.type === 'LogicalExpression' && x.operator === '&&') return [...downIn(x.left), ...downIn(x.right)];
    // \`status !== 'loading'\` is the phase out of that state
    if (x.type === 'BinaryExpression' && (x.operator === '!==' || x.operator === '!=')) { const p = phaseIs({ ...x, operator: '===' }); return p ? [p] : []; }
    return x.type === 'UnaryExpression' && x.operator === '!' ? upIn(x.argument) : [];
  };
  const leaves = (/** @type {Node} */ st) => {
    const x = st.type === 'BlockStatement' ? st.body[st.body.length - 1] : st;
    return x?.type === 'ReturnStatement' || x?.type === 'ThrowStatement';
  };
  /** the flags `disabled={…}` holds up on the element whose handler attribute is `attr` @param {Node} attr */
  const disabledBy = (attr) => /** @type {any} */ (elementOf.get(attr))?.attributes?.flatMap((/** @type {any} */ a) => a.type === 'JSXAttribute' && a.name?.name === 'disabled' && a.value?.type === 'JSXExpressionContainer' ? upIn(a.value.expression) : []) ?? [];
  // each handler attribute, with its element, and the method names it hands on (`onClick={handleBack}`)
  /** @type {Map<string, Node[]>} */ const handedBy = new Map();
  /** @type {Map<Node, Node>} */ const elementOf = new Map();
  // every reference to a method, so a disabled button is trusted only when it is the method's one way in
  /** @type {Map<string, number>} */ const refs = new Map();
  walk(owner.node, (n, up) => {
    const p = /** @type {any} */ (up[up.length - 1]);
    /** @type {string | null} */ let ref = null;
    if (ctx.isClass) ref = n.type === 'MemberExpression' && /** @type {any} */ (n).object?.type === 'ThisExpression' && !/** @type {any} */ (n).computed ? /** @type {any} */ (n).property?.name ?? null : null;
    else if (n.type === 'Identifier' && !(p && ((p.type === 'FunctionDeclaration' || p.type === 'FunctionExpression' || p.type === 'VariableDeclarator') && p.id === n || p.type === 'MemberExpression' && p.property === n && !p.computed || p.type === 'Property' && p.key === n && !p.shorthand))) ref = /** @type {any} */ (n).name;
    if (ref && owner.methods.has(ref)) refs.set(ref, (refs.get(ref) ?? 0) + 1);
  });
  walk(owner.node, (n, up) => {
    if (n.type !== 'JSXAttribute' || !/^on[A-Z]/.test(/** @type {any} */ (n).name?.name ?? '')) return;
    elementOf.set(n, up[up.length - 1]);
    const v = /** @type {any} */ (n).value?.type === 'JSXExpressionContainer' ? unwrap(/** @type {any} */ (n).value.expression) : null;
    const handed = v?.type === 'Identifier' ? v.name : ctx.isClass && v?.type === 'MemberExpression' && v.object?.type === 'ThisExpression' && !v.computed ? v.property?.name : null;
    if (handed && owner.methods.has(handed)) (handedBy.get(handed) ?? handedBy.set(handed, []).get(handed))?.push(n);
  });
  /** the flags that keep the code from reaching this write while they are up @param {Node[]} chain */
  const holding = (chain) => {
    let fi = -1;
    for (let i = chain.length - 1; i >= 0; i--) if (isFunction(chain[i])) { fi = i; break; }
    // a callback run at once (\`startTransition(() => …)\`, \`items.forEach(…)\`) is part of the function that calls it
    while (fi > 0 && atOnce(chain[fi], chain[fi - 1])) {
      let j = -1;
      for (let i = fi - 1; i >= 0; i--) if (isFunction(chain[i])) { j = i; break; }
      if (j < 0) break;
      fi = j;
    }
    if (fi < 0) return [];
    /** @type {Set<string>} */ const out = new Set();
    // a test read before a wait says nothing about the flag after it: the request may start during the wait
    /** @type {number[]} */ const waits = [];
    walk(chain[fi], (n) => { if (n !== chain[fi] && isFunction(n)) return false; if (n.type === 'AwaitExpression' || (n.type === 'YieldExpression' && isWait(n))) waits.push(n.start); });
    const write = chain[chain.length - 1];
    // in a component, a callback that runs later (a timer, an answer, a listener) reads the state of the render that made
    // it: its test of the flag is old, and holds nothing
    const old = !!owner.react && handedOn(chain[fi], chain.slice(0, fi));
    const fresh = (/** @type {Node} */ test) => !old && !waits.some(w => w > test.start && w < write.start);
    for (let i = fi + 1; i < chain.length; i++) {
      const p = chain[i];
      if (p.type === 'IfStatement' && chain[i + 1] === p.consequent && fresh(p)) for (const f of downIn(p.test)) out.add(f);
      if (p.type === 'IfStatement' && chain[i + 1] === p.alternate && fresh(p)) for (const f of upIn(p.test)) out.add(f);
      if (p.type === 'BlockStatement' || p.type === 'SwitchCase') for (const st of p.type === 'BlockStatement' ? p.body : p.consequent) {
        if (st === chain[i + 1]) break;
        if (st.type === 'IfStatement' && !st.alternate && leaves(st.consequent) && fresh(st)) for (const f of upIn(st.test)) out.add(f);
      }
    }
    // the handler of an element drawn disabled while the flag is up: inline, or a method every use of which is
    const fn = chain[fi], attr = chain[fi - 2];
    if (attr?.type === 'JSXAttribute' && chain[fi - 1]?.type === 'JSXExpressionContainer') for (const f of disabledBy(attr)) out.add(f);
    const named = [...owner.methods].find(([, m]) => m === fn)?.[0];
    const uses = named ? handedBy.get(named) ?? [] : [];
    if (uses.length && uses.length === (refs.get(/** @type {string} */ (named)) ?? 0)) { const each = uses.map(disabledBy); for (const f of each[0]) if (each.every(x => x.includes(f))) out.add(f); }
    return [...out];
  };
  /** event → per send, the flights that hold it @type {Map<string, Set<string>[]>} */
  const sends = new Map();
  // every send in the owner, at any depth (methods, inline handlers, useCallback, effects, listeners): an event is held
  // only when every one of its sends is, so a send this walk missed would read as held
  /** @type {Map<Node, string>} */ const nameOf = new Map([...owner.methods].filter(([, m]) => m !== owner.node).map(([k, m]) => [m, k]));
  walk(owner.node, (n, parents) => {
    let m = '';
    for (let i = parents.length - 1; i >= 0; i--) if (nameOf.has(parents[i])) { m = /** @type {string} */ (nameOf.get(parents[i])); break; }
    setMethod(m);
    const events = eventsOf(n);
    if (!events?.length) return;
    // each as the states it holds (a flight is every state that waits on it), so a flag on one send and a test of the
    // phase on another are compared alike
    const by = new Set(holding([...parents, n]).flatMap(f => [...(busy.get(f) ?? [])]).flatMap(x => x.startsWith('@') ? [x] : c.states.filter(s => s.flight === x).map(s => `@${s.name}`)));
    for (const e of events) (sends.get(e) ?? sends.set(e, []).get(e))?.push(by);
  });
  setMethod('');
  /** @type {Record<string, string[]>} */ const held = {};
  for (const [e, list] of sends) {
    const all = [...list[0]].filter(fl => list.every(s => s.has(fl)));
    if (all.length) held[e] = all.sort(cmp);
  }
  return held;
}

/** A call answered later: \`x.then(…)\`, \`x.catch(…)\`, \`x.finally(…)\`. @param {Node} n */
function promiseCall(n) {
  if (n.type !== 'CallExpression') return false;
  const c = unwrap(/** @type {any} */ (n).callee);
  return c?.type === 'MemberExpression' && !c.computed && ['then', 'catch', 'finally'].includes(c.property?.name);
}
/** A function handed to \`.then\`, \`.catch\` or \`.finally\`. @param {Node} fn @param {Node[]} parents ending at (or past) fn */
function promiseCallback(fn, parents) {
  const i = parents.indexOf(fn), call = i >= 0 ? parents[i - 1] : parents[parents.length - 1];
  return !!call && promiseCall(call) && /** @type {any} */ (call).arguments.includes(fn);
}
/** The calls that run a callback at once, before they return: React's batching helpers and the array methods. */
const AT_ONCE = new Set(['startTransition', 'flushSync', 'unstable_batchedUpdates', 'batch', 'runInAction', 'transaction', 'untracked', 'forEach', 'map', 'filter', 'some', 'every', 'find', 'findIndex', 'reduce', 'flatMap']);
/** A function handed to a call that runs it at once. @param {Node} fn @param {Node} call */
function atOnce(fn, call) {
  if (call?.type !== 'CallExpression' || !/** @type {any} */ (call).arguments.includes(fn)) return false;
  const c = unwrap(/** @type {any} */ (call).callee);
  const name = c?.type === 'Identifier' ? c.name : c?.type === 'MemberExpression' && !c.computed ? c.property?.name : null;
  return !!name && AT_ONCE.has(name);
}

/** What the late answer's request changed on the server, when the story names its flight (`the late handleVerify answer`). @param {Record<string, string | null> | undefined} by @param {string[] | undefined} story */
function lateChange(by, story) {
  if (!by || !story) return null;
  for (const [name, change] of Object.entries(by)) if (change && story.some(s => s.includes(`late ${name} answer`) || s.includes(`late answer to \`${name}\``))) return change;
  return null;
}

/** The string values an event argument can have: a literal, or either side of `a ? 'x' : 'y'` / `a || 'x'`. @param {Node | null} n @returns {string[]} */
function literalsOf(n) {
  const x = unwrap(n);
  if (!x) return [];
  if (isStringLiteral(x)) return [x.value];
  if (x.type === 'ConditionalExpression') return [...literalsOf(x.consequent), ...literalsOf(x.alternate)];
  if (x.type === 'LogicalExpression') return [...literalsOf(x.left), ...literalsOf(x.right)];
  return [];
}

/** @typedef {import('./cache.mjs').Slim} Slim */
/** @typedef {import('./systems.mjs').System} System */

/**
 * What to do about a broken check, by kind (spec 16.5). A sidecar with no token is fixed in the code, never by a line in
 * the table: a team that generated its tables does not edit them (spec 22.5).
 * @param {string} kind @param {string[]} refs @param {Canonical | null} c @param {{ kind: string, react?: boolean }} [owner]
 */
function fixFor(kind, refs, c, owner, changes = null) {
  if (kind === 'builtin' && c && c.form === 'config' && !c.token) {
    const what = c.field ? `\`${c.field}\`` : c.flags.map(f => `\`${f}\``).join(', ');
    // the request changed something on the server (`signIn`, `save`, a mutation): its answer is news, not noise
    if (changes) return `Do not drop this answer: \`${changes}\` changes something on the server, so its answer says the change was made, and ignoring it hides that. Keep the person in the waiting state until it lands: turn off what leaves that state (the step after it in the story above) while the request is out. If leaving must stay possible, still take the answer and show its result where they are.`;
    return owner?.react
      ? `Ignore an answer that is no longer current: keep a run number in a ref, take one before the await (\`const mine = ++run.current\`), and set ${what} only when it is still the latest (\`if (run.current !== mine) return\`); or abort the request when the state is left.`
      : `Ignore an answer that is no longer current: keep a run number on the owner, take one before the await (\`const mine = ++${owner?.kind === 'class' ? 'this.' : ''}run\`), and write ${what} only when it is still the latest (\`if (${owner?.kind === 'class' ? 'this.' : ''}run !== mine) return\`); or abort the request when the state is left.`;
  }
  if (kind === 'builtin') return c?.token
    ? `Change \`${c.token}\` where the code leaves the state the answer belongs to, so it no longer passes the guard; or stop the state it landed in from taking that event.`
    : `Give \`${c?.id}\` a token (\`token\` in its table), captured before the await and checked after it, and change it when the state is left.`;
  if (kind === 'never') return `Make one wait for the other. When the code already keeps them apart, say how: a link on the event that starts one, \`{ "when": "<machine>.<event>", "unless": ["<machine>.<state>"] }\` (or \`only\`). When it does not, make that event wait in the code first, then add the link.`;
  if (kind === 'answered') return `The state the answer lands in does not take it, so it is lost. Add the event to that state's \`on\` (where the answer should take the person), or change the token where that state was entered, so the answer stops at the guard and goes where \`ifLeft\` says.`;
  if (kind === 'settles') return `Nothing takes ${refs.map(r => `\`${r}\``).join(', ')} out once it is in the loop the story ends on. Give its flight a \`timeout\` the code sends when the answer is slow, or make the answer that arrives one the state takes.`;
  if (kind === 'oneAtATime') return 'Change the token every time the flight starts (`++token` before the await), so an older answer no longer counts.';
  return 'The expression is false at the end of the story: change the code (or the table, if it allows a step the code cannot take).';
}

/**
 * `sm prove [ids…]` (spec 15, 16): every machine with a flight or a promise, and every valid system, each checked by
 * everystate. One verdict per check: `kept`, `broken` (with the story) or `error`. A system that does not read is
 * reported with its findings' count and is not checked.
 * @param {string} root @param {Slim[]} machines @param {string[]} ids machine or system ids; none: all @param {System[]} systems
 * @param {{ prover?: string, cache?: boolean, models?: string }} [opts] which model checker runs (src/prover/): everystate unless asked
 */
export async function prove(root, machines, ids, systems = [], opts = {}) {
  const prover = await loadProver(opts.prover ?? 'everystate', root);
  modelCache(opts.cache !== false);
  const dir = opts.models ?? join(root, '.state', 'models');
  mkdirSync(dir, { recursive: true });
  const results = [];
  const byId = new Map(machines.filter(m => m.canonical).map(m => [m.id, m]));
  /** @type {Map<string, Awaited<ReturnType<typeof factsOf>>>} */
  const facts = new Map();
  const factsFor = async (/** @type {Slim} */ m) => {
    if (!facts.has(m.id)) facts.set(m.id, await factsOf(root, /** @type {Canonical} */ (m.canonical), m.code, opts.read ?? null));
    return /** @type {Awaited<ReturnType<typeof factsOf>>} */ (facts.get(m.id));
  };
  for (const m of [...byId.values()].filter(m => !ids.length || ids.includes(m.id)).sort((a, b) => cmp(a.id, b.id))) {
    const c = /** @type {Canonical} */ (m.canonical);
    const promises = (c.promises ?? []).map(p => ({ ...p, refs: p.refs.map(r => `${c.id}.${r}`) }));
    if (!c.states.some(s => s.flight) && !promises.length) { results.push({ kind: 'machine', id: c.id, status: 'skipped', reason: 'no flight and no promise: nothing lands late, and the graph checks cover the rest' }); continue; }
    const f = await factsFor(m);
    const name = 'Sm' + camel(c.id).replace(/^./, ch => ch.toUpperCase());
    const { results: checks, distinct } = await checkModel(prover, dir, name, [{ id: c.id, c, facts: f }], [], promises, 3);
    const lines = /** @type {Record<string, number>} */ (m.promiseLines ?? {});
    // a late answer the code lets land is shown where the code writes it: the line a person can fix
    const landsAt = (/** @type {any} */ ch) => {
      const stale = ch.kind === 'builtin' && ch.status === 'broken' ? (ch.reproduce?.calls ?? []).findLast((/** @type {any} */ x) => x.kind === 'stale') : null;
      return (stale && f.unguardedAt?.[`${stale.flight}.${stale.event}`]) || null;
    };
    results.push(summarise({ kind: 'machine', id: c.id, model: `.state/models/${name}${prover.ext}`, file: m.file, distinct, bumps: f.bumps, answers: f.answers, ...(f.unguarded ? { unguarded: f.unguarded } : {}),
      // the lines the model saw an answer land at (what a kept verdict speaks for)
      ...(f.unguardedAt ? { lands: [...new Set(Object.values(f.unguardedAt).map(x => x.line))].sort((a, b) => a - b) } : {}),
      checks: checks.map(ch => ({ ...ch, line: landsAt(ch)?.line ?? (ch.kind === 'builtin' ? m.line : lines[ch.name] ?? m.line), file: landsAt(ch)?.file ?? m.file,
        ...(ch.status === 'broken' ? { fix: fixFor(ch.kind, (c.promises ?? []).find(p => p.name === ch.name)?.refs ?? [], c, f.owner, lateChange(f.changes, ch.story)) } : {}) })) }));
  }
  for (const sys of systems.filter(s => !ids.length || ids.includes(s.id)).sort((a, b) => cmp(a.id, b.id))) {
    if (!sys.valid) { results.push({ kind: 'system', id: sys.id, file: sys.file, status: 'invalid', reason: `${sys.findings.length} finding${sys.findings.length === 1 ? '' : 's'} in ${sys.file}: \`sm check ${sys.file}\` says what` }); continue; }
    const members = [];
    for (const mid of sys.machines) { const m = /** @type {Slim} */ (byId.get(mid)); members.push({ id: mid, c: /** @type {Canonical} */ (m.canonical), facts: await factsFor(m) }); }
    const name = 'SmSys' + camel(sys.id).replace(/^./, ch => ch.toUpperCase());
    const { results: checks, distinct } = await checkModel(prover, dir, name, members, sys.links, sys.promises, sys.bound);
    results.push(summarise({ kind: 'system', id: sys.id, about: sys.about, machines: sys.machines, model: `.state/models/${name}${prover.ext}`, file: sys.file, distinct,
      checks: checks.map(ch => ({ ...ch, line: ch.kind === 'builtin' ? 1 : sys.promiseLines[ch.name] ?? 1, file: sys.file,
        ...(ch.status === 'broken' ? { fix: fixFor(ch.kind, sys.promises.find(p => p.name === ch.name)?.refs ?? [], null) } : {}) })) }));
  }
  return results;
}

/** A result's status: broken if any check broke, error if any could not run, else kept. @param {any} r */
function summarise(r) {
  const status = r.checks.some((/** @type {any} */ c) => c.status === 'broken') ? 'broken' : r.checks.some((/** @type {any} */ c) => c.status === 'error') ? 'error' : 'kept';
  return { ...r, status };
}
