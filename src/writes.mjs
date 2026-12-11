// @ts-check
// Config-bound checking (spec 13.4, 13.5): the code's own writes to the bound field (or flags) are read where they are.
// One positional walk per function body carries a knowledge value K: variable → the set of values it can hold, or unknown
// (absent). Tests narrow it, writes set it, awaits and writing calls reset it. Nothing here guesses: a source the syntax
// does not pin down is advice, never an error.
import { finding, listed, cmp } from './findings.mjs';
import { walk, unwrap, isFunction, isStringLiteral, thisMember, keyName } from './parse.mjs';
import { scopeOf, rebinds, refOf, setterCall } from './lint.mjs';
import { deferred, handedOn, runsNow, readsInPlace, nameOf, refsOf } from './pins.mjs';
import { indexSchemas, plainValues, taggedValues, refCall, refMade, tagTest, keepsTag, matchWrite, isWait, armOf } from './schemas.mjs';

export { deferred };

/** @typedef {import('./parse.mjs').Node} Node */
/** @typedef {import('./machine.mjs').Machine} Machine */
/** @typedef {import('./machine.mjs').Owner} Owner */
/** @typedef {import('./machine.mjs').Table} Table */
/** @typedef {Map<string, Set<string>>} K */

/**
 * @typedef {{
 *   file: string, lines: number[], m: Machine, t: Table, owner: Owner, isClass: boolean, field: string | null, flags: string[], vars: Set<string>,
 *   writers: Set<string>, scope: string, shadowed: Set<Node>, out: any[], seen: Set<Node>, stale: boolean,
 *   prev: { name: string, v: string } | null, kept: boolean,
 *   aliases: Map<string, Node>, aliasing: boolean, refs: Map<string, Node[][]> | null, madeWith: Map<Node, { k: K, stale: boolean }>,
 *   collect: Map<number, K> | null, fn: Node | null, scans: Map<Node, Scan>, closed: boolean | null,
 *   tag: string | null, S: import('./schemas.mjs').Schemas, snaps: Map<string, string>
 * }} Ctx
 * `tag`: the field holds an object and this property of it is the state (binding.tag); `S`: the file's Zod and Effect
 * schemas, so `Status.enum.a`, `{ status: 'a' }` and `State.A()` read as the state they name.
 * @typedef {{ writes: { v: string, values: string[] | null, start: number, end: number, looped: boolean, top: Node | null }[], calls: { start: number, top: Node | null }[] }} Scan
 * `prev`: inside an updater (`setX(prev => …)`), its parameter reads the current value of `v` (18.1).
 * `stale`: in this function, a React state variable no longer reads the current value (after an await, or in a callback
 * that runs later; spec 18.2), so a test on it says nothing.
 * `aliases`: a component's `const isPick = step === 'pick'`, read where `isPick` is tested. `madeWith`: what was known
 * where a nested function was written. `collect`: when set, the knowledge before each write, by the write's offset.
 *
 * Besides what a variable holds now, K keeps where the function last knew it to be: `home(v)`, under the key `HOME + v`.
 * An await drops what `v` holds and keeps its home; a write sets both. A write whose source is unknown but whose home is
 * known is a late write: `sm/source-unknown` carries the home states as `_home`, for `sm draft` and for the flights of
 * generated tables. Home is never used to judge a write.
 */

/** The key K keeps a variable's home under. */
export const HOME = '^';

/**
 * @param {string} file @param {{ program: Node, lines: number[] }} parsed @param {Machine} m
 * @param {Set<Node>} shadowed identifiers in the owner that are another variable of the same name (spec 14.2)
 * @param {{ collect?: Map<number, K> }} [options] collect: filled with the knowledge before each write, by its offset
 */
export function configFindings(file, parsed, m, shadowed, options = {}) {
  const t = /** @type {Table} */ (m.table);
  const owner = /** @type {Owner} */ (m.owner);
  /** @type {Ctx} */
  const ctx = {
    file, lines: parsed.lines, m, t, owner, isClass: owner.kind === 'class', field: t.field, flags: t.flags, vars: new Set(t.field ? [t.field] : t.flags),
    writers: new Set(), scope: owner.name, shadowed, out: [], seen: new Set(), stale: false, prev: null, kept: false, returns: null,
    aliases: new Map(), aliasing: false, refs: null, madeWith: new Map(), collect: options.collect ?? null, fn: null, scans: new Map(), closed: null,
    tag: t.field ? t.tag ?? null : null, S: indexSchemas(parsed.program), snaps: new Map(),
  };
  // a table whose states are all numbers (`0`, `1`, `2`) is bound to a field the code sets with numbers
  ctx.numbered = !!t.field && Object.keys(t.states).length > 0 && Object.keys(t.states).every(s => NUM.test(s));
  ctx.writers = writers(ctx);
  ctx.aliases = aliases(ctx);
  // a ref's value read into a name (`const now = yield* Ref.get(state)`): a test of the name is a test of the ref
  // only a name every binding of which is such a read of one variable: the same name in another function is another value
  /** @type {Map<string, Set<string>>} */
  const bound = new Map();
  const bind = (/** @type {string} */ n, /** @type {string} */ v) => { if (!bound.has(n)) bound.set(n, new Set()); /** @type {Set<string>} */ (bound.get(n)).add(v); };
  walk(owner.node, (n, up) => {
    // an updater's parameter is the ref's value: `Ref.update(state, s => …)`
    if (isFunction(n)) {
      const call = up[up.length - 1];
      const rc = call?.type === 'CallExpression' && call.arguments[1] === n ? refCall(call) : null;
      const rv = rc?.op === 'write' ? varOf(ctx, rc.target) : null;
      n.params.forEach((/** @type {Node} */ p, /** @type {number} */ i) => { const q = unwrap(p); if (q?.type === 'Identifier') bind(q.name, (i === 0 && rv) || ''); });
    }
    if (n.type !== 'VariableDeclarator' || n.id?.type !== 'Identifier') return;
    let u = n.init && unwrap(n.init);
    if (u?.type === 'YieldExpression') u = unwrap(u.argument);
    const rc = u && refCall(u);
    bind(n.id.name, (rc?.op === 'get' ? varOf(ctx, rc.target) : null) ?? '');
  });
  for (const [n, vs] of bound) if (vs.size === 1 && !vs.has('')) ctx.snaps.set(n, /** @type {string} */ ([...vs][0]));
  initializers(ctx);
  walk(owner.node, (node, parents) => {
    if (node !== owner.node && rebinds(ctx, node, parents)) return false;
    // a callback read in place is read with the code around it (once: its writes are judged there)
    // (one outside any function or module body, a class field's initializer, has no code around it to be read with)
    const around = owner.kind === 'module' || parents.some(p => p !== owner.node && isFunction(p)) || (owner.kind === 'function');
    if (node !== owner.node && isFunction(node) && !(around && readsInPlace(node, parents))) analyseFunction(ctx, node, parents);
  });
  if (owner.kind === 'module') {
    // Module owners: the top-level statements run once, like a function body (`let mode = …; if (x) mode = 'y';`).
    ctx.scope = 'module';
    ctx.fn = owner.node;
    block(ctx, owner.node.body, new Map());
  } else if (owner.kind === 'function') {
    // Function owners (14.2): the owner's own body is walked once like any function body; its nested functions were walked above.
    analyseFunction(ctx, owner.node, []);
  }
  return ctx.out;
}

// ---------- knowledge ----------

/** Both hold: intersection per variable; unknown is the identity. An empty intersection is dead code, which knows nothing. @param {K} a @param {K} b */
function meet(a, b) {
  /** @type {K} */
  const out = new Map();
  for (const [v, s] of a) out.set(v, new Set(s));
  for (const [v, s] of b) {
    const have = out.get(v);
    if (!have) { out.set(v, new Set(s)); continue; }
    const both = new Set([...have].filter(x => s.has(x)));
    if (both.size) out.set(v, both); else out.delete(v);
  }
  return out;
}

/** Either holds: union per variable; a variable unknown on one side is unknown. @param {K} a @param {K} b */
function join(a, b) {
  /** @type {K} */
  const out = new Map();
  for (const [v, s] of a) if (b.has(v)) out.set(v, new Set([...s, .../** @type {Set<string>} */ (b.get(v))]));
  return out;
}

/**
 * True when the field can hold nothing but the table's states: it starts as one, and every write to it in the owner is a
 * state name the syntax shows. Only then does "not `a`" mean "one of the others"; a field that starts as `null`, or is
 * set from a variable (`this.#phase = next`), may hold something the table does not name.
 * @param {Ctx} ctx
 */
function closed(ctx) {
  if (ctx.closed !== null) return ctx.closed;
  ctx.closed = false;
  const v = ctx.field;
  const decl = v ? ctx.owner.fields.get(v) : null;
  if (!v || !decl) return false;
  const react = ctx.owner.react;
  let init = react?.state.get(v)?.init ?? react?.refs.get(v)?.init ?? unwrap(ctx.isClass ? decl.value : decl.init);
  const made = refMade(init);
  if (made !== undefined) init = made;
  const start = oneValue(ctx, init);
  if (start === undefined || !(start in ctx.t.states)) return false;
  const all = scan(ctx, ctx.owner.node);
  ctx.closed = all.writes.every(w => w.v !== v || (!!w.values && w.values.every(x => x in ctx.t.states)));
  return ctx.closed;
}

/** The owner variable a node names (`this.<x>` in a class; an unshadowed top-level `let` in a module; `r.current` for a ref, 18.1), or null. @param {Ctx} ctx @param {Node} node */
function varOf(ctx, node) {
  const n = unwrap(node);
  if (!n) return null;
  // an updater's parameter, or a name holding a ref's read: in a class too (`Ref.update(this.state, s => …)`)
  if (n.type === 'Identifier' && ctx.prev && n.name === ctx.prev.name) return ctx.prev.v;
  if (n.type === 'Identifier' && ctx.snaps?.has(n.name) && !ctx.shadowed.has(n)) return /** @type {string} */ (ctx.snaps.get(n.name));
  if (ctx.isClass) { const f = thisMember(n); return f && ctx.vars.has(f) ? f : null; }
  if (n.type === 'Identifier') {
    return ctx.vars.has(n.name) && !ctx.shadowed.has(n) && !ctx.owner.react?.refs.has(n.name) ? n.name : null;
  }
  const r = refOf(ctx, n);
  return r && ctx.vars.has(r) ? r : null;
}

/** A setter call that writes one of the variables (18.1), or null. @param {Ctx} ctx @param {Node} node */
function setterWrite(ctx, node) {
  const sc = ctx.owner.react ? setterCall(ctx, node) : null;
  return sc && ctx.vars.has(sc.field) ? sc : null;
}

/**
 * An Effect ref written as a setter is (`Ref.set(state, Loading())`; `Ref.update(state, s => …)` decides on its
 * parameter, as a React updater does), or null. @param {Ctx} ctx @param {Node} node
 * @returns {{ field: string, value: Node | null, prev: string | null } | null}
 */
function refWrite(ctx, node) {
  const rc = refCall(node);
  const v = rc?.op === 'write' ? varOf(ctx, rc.target) : null;
  if (!rc || !v) return null;
  const f = rc.value;
  if (f && (f.type === 'ArrowFunctionExpression' || f.type === 'FunctionExpression')) {
    const p = f.params?.[0];
    return { field: v, value: f.body?.type !== 'BlockStatement' ? unwrap(f.body) : null, prev: p?.type === 'Identifier' ? p.name : null };
  }
  return { field: v, value: f, prev: null };
}

/** A write the way a setter makes it: a React setter, or an Effect ref's. @param {Ctx} ctx @param {Node} node */
const anyWrite = (ctx, node) => setterWrite(ctx, node) ?? refWrite(ctx, node);

/** An Effect value: a call on `Effect`, a ref, `Layer` or `Stream` (`Ref.update(…)`, `Effect.gen(…)`), run later by whoever runs it. @param {Node} init */
function isEffect(init) {
  const u = unwrap(init);
  const c = u?.type === 'CallExpression' ? unwrap(u.callee) : null;
  const on = c?.type === 'MemberExpression' ? unwrap(c.object) : null;
  const name = on?.type === 'Identifier' ? on.name : on?.type === 'MemberExpression' ? (on.property?.name ?? null) : null;
  return !!name && /^(Effect|Ref|SubscriptionRef|SynchronizedRef|Layer|Stream|STM)$/.test(name);
}

/**
 * The variable a test reads as the state: the field itself, or with a `tag`, the field's tag (`state.status`,
 * `this.state._tag`, a ref's read `(yield* Ref.get(state))._tag`). @param {Ctx} ctx @param {Node} node
 */
function readOf(ctx, node) {
  if (!ctx.tag) return varOf(ctx, node);
  const n = unwrap(node);
  if (n?.type !== 'MemberExpression' || n.computed || (n.property?.name ?? n.property?.value) !== ctx.tag) return null;
  let o = unwrap(n.object);
  if (o?.type === 'YieldExpression') o = unwrap(o.argument);
  const rc = o && refCall(o);
  return varOf(ctx, rc?.op === 'get' ? rc.target : o);
}

/** The one state a value names, or undefined: `'a'`, `Status.enum.a`; with a tag, `{ status: 'a' }` or `State.A()`. @param {Ctx} ctx @param {Node | null | undefined} v */
const NUM = /^(0|[1-9][0-9]*)$/;

/** The state names a value can be: a string, a Zod enum's member, or, for a numbered table, a whole number. @param {Ctx} ctx @param {Node | null | undefined} n */
function vals(ctx, n) {
  const u = n && unwrap(n);
  if (ctx.numbered && u?.type === 'Literal' && Number.isInteger(u.value) && u.value >= 0) return [String(u.value)];
  return n ? plainValues(n, ctx.S, !!ctx.t?.states && ('null' in ctx.t.states || 'undefined' in ctx.t.states)) : [];
}

function oneValue(ctx, v) {
  const xs = ctx.tag ? taggedValues(v, ctx.S).filter(([k]) => k === ctx.tag).map(([, x]) => x) : vals(ctx, v);
  const u = v && unwrap(v);
  return xs.length === 1 && u?.type !== 'ConditionalExpression' ? xs[0] : undefined;
}

/** True when a variable is React state, whose reads in a stale function say nothing (18.2). @param {Ctx} ctx @param {string} v */
function isState(ctx, v) {
  return !!ctx.owner.react?.state.has(v);
}

/** The method a call invokes on the owner, or null. @param {Ctx} ctx @param {Node} node */
function calledMethod(ctx, node) {
  if (node.type !== 'CallExpression') return null;
  const callee = unwrap(node.callee);
  if (ctx.isClass) return thisMember(callee);
  return callee?.type === 'Identifier' && !ctx.shadowed.has(callee) ? callee.name : null;
}

/** Methods whose own body assigns one of the variables (spec 13.4: the writing-method set, for these variables alone). @param {Ctx} ctx */
function writers(ctx) {
  const out = new Set();
  for (const [name, fn] of ctx.owner.methods) {
    let writes = false;
    walk(fn, (node, up) => {
      if (node !== fn && isFunction(node) && !readsInPlace(node, up)) return false;
      if ((node.type === 'AssignmentExpression' && varOf(ctx, node.left)) || (node.type === 'UpdateExpression' && varOf(ctx, node.argument)) || anyWrite(ctx, node)) writes = true;
    });
    if (writes) out.add(name);
  }
  return out;
}

/** The literal value a flag is assigned, as the table spells it, or undefined when the syntax does not say. @param {Node} rhs */
function flagValue(rhs) {
  const v = unwrap(rhs);
  if (!v) return undefined;
  if (v.type === 'Literal') {
    if (typeof v.value === 'boolean') return String(v.value);
    if (v.value === null) return 'null';
    return 'set';
  }
  if (v.type === 'Identifier') return v.name === 'undefined' ? 'null' : undefined;
  if (['ObjectExpression', 'ArrayExpression', 'NewExpression', 'FunctionExpression', 'ArrowFunctionExpression', 'TemplateLiteral', 'ClassExpression'].includes(v.type)) return 'set';
  return undefined;
}

/** @param {Node} node */
function containsAwait(node) {
  let found = false;
  walk(node, n => { if (found || (isFunction(n) && n !== node)) return false; if (isWait(n)) found = true; });
  return found;
}

/** A write to a variable, an await, or a call of a writing method, anywhere in the node outside nested functions. @param {Ctx} ctx @param {Node} node */
function effects(ctx, node) {
  let found = false;
  walk(node, (n, up) => {
    if (found || (isFunction(n) && n !== node && !readsInPlace(n, up))) return false;
    if (isWait(n)) found = true;
    else if (n.type === 'AssignmentExpression' && varOf(ctx, n.left)) found = true;
    else if (n.type === 'UpdateExpression' && varOf(ctx, n.argument)) found = true;
    else if (anyWrite(ctx, n)) found = true;
    else if (calledMethod(ctx, n) && ctx.writers.has(/** @type {string} */ (calledMethod(ctx, n)))) found = true;
  });
  return found;
}

/**
 * What a test says when it is `want` (true or false), as knowledge (spec 13.4 field tests, 13.5 flag tests).
 * @param {Ctx} ctx @param {Node} test @param {boolean} want @returns {K}
 */
function truth(ctx, test, want) {
  const t = unwrap(test);
  if (!t || containsAwait(t)) return new Map();
  if (t.type === 'Identifier' && !ctx.aliasing && ctx.aliases.has(t.name) && !ctx.shadowed.has(t)) {
    // a named test of the component's state (`const isPick = step === 'pick'`): one level, state only
    ctx.aliasing = true;
    const k = truth(ctx, /** @type {Node} */ (ctx.aliases.get(t.name)), want);
    ctx.aliasing = false;
    for (const v of [...k.keys()]) if (!isState(ctx, v)) k.delete(v);
    return k;
  }
  if (t.type === 'UnaryExpression' && t.operator === '!') return truth(ctx, t.argument, !want);
  // an Effect tagged enum's own test: `$is('Loading')(state)`, `State.$is('Loading')(state)`
  const tt = ctx.tag === '_tag' ? tagTest(t, ctx.S) : null;
  if (tt && tt.kind === 'is' && tt.tags.length === 1) {
    let o = tt.subject;
    if (o?.type === 'YieldExpression') o = unwrap(o.argument);
    const rc = o && refCall(o);
    const v = varOf(ctx, rc?.op === 'get' ? rc.target : o);
    if (v) {
      const x = tt.tags[0];
      if (want) return new Map([[v, new Set([x])]]);
      const others = x in ctx.t.states && closed(ctx) ? Object.keys(ctx.t.states).filter(y => y !== x) : [];
      return others.length ? new Map([[v, new Set(others)]]) : new Map();
    }
  }
  if (t.type === 'LogicalExpression' && (t.operator === '&&' || t.operator === '||')) {
    const l = truth(ctx, t.left, want), r = truth(ctx, t.right, want);
    return (t.operator === '&&') === want ? meet(l, r) : join(l, r);
  }
  // a numbered table's order: `step >= 2`, `3 > step`
  if (ctx.numbered && t.type === 'BinaryExpression' && ['<', '<=', '>', '>='].includes(t.operator)) {
    const [l, r] = [unwrap(t.left), unwrap(t.right)];
    const read = (/** @type {Node} */ x) => readOf(ctx, x);
    const left = !!read(l), v = read(l) ?? read(r), lit = left ? r : l;
    if (!v || !lit || lit.type !== 'Literal' || typeof lit.value !== 'number') return new Map();
    if (ctx.stale && isState(ctx, v)) return new Map();
    const op = left ? t.operator : /** @type {Record<string, string>} */ ({ '<': '>', '<=': '>=', '>': '<', '>=': '<=' })[t.operator];
    const n = lit.value;
    const pass = (/** @type {number} */ x) => op === '<' ? x < n : op === '<=' ? x <= n : op === '>' ? x > n : x >= n;
    if (!closed(ctx)) return new Map();
    return new Map([[v, new Set(Object.keys(ctx.t.states).filter(s => pass(Number(s)) === want))]]);
  }
  if (t.type === 'BinaryExpression' && ['===', '!==', '==', '!='].includes(t.operator)) {
    const eq = t.operator === '===' || t.operator === '==';
    const strict = t.operator === '===' || t.operator === '!==';
    const [l, r] = [unwrap(t.left), unwrap(t.right)];
    const read = (/** @type {Node} */ x) => ctx.field ? readOf(ctx, x) : varOf(ctx, x);
    const v = read(l) ?? read(r);
    const lit = read(l) ? r : l;
    if (!v || !lit) return new Map();
    if (ctx.stale && isState(ctx, v)) return new Map();
    if (ctx.field) {
      const said = vals(ctx, lit);
      if (!strict || said.length !== 1 || unwrap(lit)?.type === 'ConditionalExpression') return new Map();
      if (want === eq) return new Map([[v, new Set([said[0]])]]);
      // not this state: every other state of the table, when the field holds nothing but the table's states
      const others = said[0] in ctx.t.states && closed(ctx) ? Object.keys(ctx.t.states).filter(x => x !== said[0]) : [];
      return others.length ? new Map([[v, new Set(others)]]) : new Map();
    }
    const domain = ctx.t.domains[v];
    /** @type {string | undefined} */
    let value;
    if (lit.type === 'Literal' && lit.value === null) value = 'null';
    else if (lit.type === 'Identifier' && lit.name === 'undefined') value = 'null';
    else if (strict && lit.type === 'Literal' && typeof lit.value === 'boolean') value = String(lit.value);
    if (value === undefined) return new Map();
    if ((domain === 'nullable') !== (value === 'null')) return new Map();
    const other = value === 'null' ? 'set' : value === 'true' ? 'false' : 'true';
    return new Map([[v, new Set([want === eq ? value : other])]]);
  }
  if (!ctx.field) {
    const v = varOf(ctx, t);
    if (v && !(ctx.stale && isState(ctx, v))) {
      const nullable = ctx.t.domains[v] === 'nullable';
      return new Map([[v, new Set([want ? (nullable ? 'set' : 'true') : (nullable ? 'null' : 'false')])]]);
    }
  }
  return new Map();
}

// ---------- the walk ----------

/** @param {Ctx} ctx @param {Node} node @param {string} rule @param {string} detail @param {string} message @param {string} fix @param {'error' | 'advice'} [level] */
function report(ctx, node, rule, detail, message, fix, level = 'error') {
  const f = finding({ rule, level, file: ctx.file, lines: ctx.lines, node, machine: ctx.m.id, scope: ctx.scope, detail, message, fix });
  ctx.out.push(f);
  return f;
}

/** @param {Ctx} ctx @param {Node} fn @param {Node[]} parents */
function analyseFunction(ctx, fn, parents) {
  ctx.scope = scopeOf(/** @type {any} */ (ctx), [...parents, fn]);
  const made = ctx.madeWith.get(fn);
  // a callback that runs where it is written reads what the code around it reads
  ctx.stale = deferred(fn, parents) || (!!made && made.stale && runsNow(fn, parents));
  // a callback that runs later (a timer's, an answer's, a helper's like `after(300, …)`): its writes are told together
  ctx.later = handedOn(fn, parents);
  if (!fn.body) return;
  ctx.fn = fn;
  const k = entryKnowledge(ctx, fn, parents);
  if (fn.body.type === 'BlockStatement') block(ctx, fn.body.body, k);
  else expression(ctx, fn.body, k);
}

// ---------- knowledge at a function's entry ----------

/** What K knows of each variable, as its home alone (at the start of a `catch`, at the end of a `try`). @param {Ctx} ctx @param {K} k */
function homes(ctx, k) {
  /** @type {K} */
  const out = new Map();
  for (const v of ctx.vars) { const s = k.get(v) ?? k.get(HOME + v); if (s) out.set(HOME + v, new Set(s)); }
  return out;
}

/** The literal values a written expression can be, or null: `'a'`, `c ? 'a' : 'b'`, an updater's own parameter (no value: it keeps the state); a flag's value as 13.5 reads it. @param {Ctx} ctx @param {Node | null} rhs @param {string | null} [prev] @returns {string[] | null} */
function literals(ctx, rhs, prev = null) {
  const r = rhs && unwrap(rhs);
  if (!r) return null;
  if (!ctx.field) { const value = flagValue(r); return value === undefined ? null : [value]; }
  const one = oneValue(ctx, r);
  if (one !== undefined) return [one];
  if (prev && r.type === 'Identifier' && r.name === prev) return [];
  if (ctx.tag && keepsTag(r, ctx.tag)) return [];
  // a numbered step moved by a number may land on any state next to another
  if (ctx.numbered && r.type === 'BinaryExpression' && ['+', '-'].includes(r.operator) && unwrap(r.right)?.type === 'Literal') {
    const by = (r.operator === '+' ? 1 : -1) * Number(unwrap(r.right).value), states = Object.keys(ctx.t.states);
    return states.filter(s => states.includes(String(Number(s) - by)));
  }
  if (r.type === 'ConditionalExpression') { const a = literals(ctx, r.consequent, prev), b = literals(ctx, r.alternate, prev); return a && b ? [...a, ...b] : null; }
  // `State.$match(s, { A: () => B(), B: (b) => b })`: what each arm writes; an arm that returns its argument keeps the state
  const mw = ctx.tag === '_tag' ? matchWrite(r, ctx.S) : null;
  if (mw) {
    const out = [];
    for (const arm of mw.arms) { if (arm.keeps) continue; const x = literals(ctx, arm.body, prev); if (!x) return null; out.push(...x); }
    return out;
  }
  return null;
}

/** The variable a match is on: the field, a name holding its read, or the read itself (`yield* Ref.get(state)`). @param {Ctx} ctx @param {Node | null | undefined} x */
function subjectVar(ctx, x) {
  let o = x && unwrap(x);
  if (o?.type === 'YieldExpression') o = unwrap(o.argument);
  const rc = o && refCall(o);
  return o ? varOf(ctx, rc?.op === 'get' ? rc.target : o) : null;
}

/**
 * Every write to a variable anywhere under a function, and every call of a writing method, each with the function
 * written directly inside `fn` that holds it (`top`; null for `fn`'s own body). Read once per function.
 * @param {Ctx} ctx @param {Node} fn @returns {Scan}
 */
function scan(ctx, fn) {
  const had = ctx.scans.get(fn);
  if (had) return had;
  /** @type {Scan} */
  const out = { writes: [], calls: [] };
  walk(fn, (n, parents) => {
    if (n === fn) return;
    // the function written inside `fn` that holds it; a pattern-match arm is `fn`'s own code, run where the match is
    let top = null;
    // a batch's callback (\`runInAction(() => …)\`) is \`fn\`'s own code too, run in order
    for (let j = 1; j < parents.length && !top; j++) if (isFunction(parents[j]) && !armOf(parents[j], parents.slice(0, j)) && !readsInPlace(parents[j], parents.slice(0, j))) top = parents[j];
    const looped = parents.some(p => ['WhileStatement', 'ForStatement', 'DoWhileStatement', 'ForOfStatement', 'ForInStatement'].includes(p.type));
    const sw = anyWrite(ctx, n);
    if (sw) out.writes.push({ v: sw.field, values: literals(ctx, sw.value, sw.prev), start: n.start, end: n.end, looped, top });
    else if (n.type === 'AssignmentExpression' && varOf(ctx, n.left)) out.writes.push({ v: /** @type {string} */ (varOf(ctx, n.left)), values: n.operator === '=' ? literals(ctx, n.right) : null, start: n.start, end: n.end, looped, top });
    else if (n.type === 'UpdateExpression' && varOf(ctx, n.argument)) out.writes.push({ v: /** @type {string} */ (varOf(ctx, n.argument)), values: null, start: n.start, end: n.end, looped, top });
    else { const method = calledMethod(ctx, n); if (method && ctx.writers.has(method)) out.calls.push({ start: n.start, top }); }
  });
  ctx.scans.set(fn, out);
  return out;
}

/**
 * The values other steps of a function can leave in `v` while one of its steps waits: what the functions written inside
 * it write (a timer or an answer set up earlier may land first; `but` is the waiting step itself), and what its own body
 * writes from `after` on (a callback is set up, then the body goes on). Null when one of them cannot be read.
 * @param {Ctx} ctx @param {Node | null} fn @param {string} v @param {Node | null} but @param {number} [after]
 * @returns {Set<string> | null}
 */
function meanwhile(ctx, fn, v, but, after = Infinity) {
  if (!fn) return new Set();
  const s = scan(ctx, fn);
  const counts = (/** @type {{ start: number, top: Node | null }} */ x) => (x.top ? x.top !== but : x.start >= after);
  if (s.calls.some(counts)) return null;
  const out = new Set();
  for (const w of s.writes) {
    if (w.v !== v || !counts(w)) continue;
    if (!w.values) return null;
    for (const x of w.values) out.add(x);
  }
  return out;
}

/**
 * The homes a step starts with after it waited: what was known of each variable when the wait began, widened by what
 * the function's other steps can leave there meanwhile. A variable with no known start, or with a step that cannot be
 * read, has no home.
 * @param {Ctx} ctx @param {K} k what was known where the wait began @param {Node | null} fn the function that holds the wait
 * @param {Node | null} but @param {number} [after]
 * @returns {K}
 */
function homeAfter(ctx, k, fn, but, after) {
  /** @type {K} */
  const out = new Map();
  for (const v of ctx.vars) {
    const start = k.get(v) ?? k.get(HOME + v);
    const more = start ? meanwhile(ctx, fn, v, but, after) : null;
    if (start && more) out.set(HOME + v, new Set([...start, ...more]));
  }
  return out;
}

/** @param {K} k @param {string} v */
function forget(k, v) { k.delete(v); k.delete(HOME + v); }

/**
 * What is known when a function starts to run (spec 13.4, "Knowledge at a function's entry").
 * - A function written inside another function of the owner: when it runs where it is written (`items.forEach(…)`), what
 *   was known there; when it is a callback that runs later (a timer, an answer, a listener), nothing, with what was known
 *   there as its home.
 * - A component's handler (React state only): what the tests around it say in the render that made it. An inline
 *   handler is read where it is written; a named one (`const back = () => …`, also through `useCallback`) at every place
 *   that names it, and one place with no test means nothing is known. A handler runs with the value of the render that
 *   made it, which is the current value when the event fires. Not used for refs, classes or modules, where a callback
 *   made under a test can run after the value moved; nor for an effect or a callback kept by another call.
 * @param {Ctx} ctx @param {Node} fn @param {Node[]} parents @returns {K}
 */
function entryKnowledge(ctx, fn, parents) {
  const made = ctx.madeWith.get(fn);
  if (made) {
    // also a pattern-match arm, which runs where the match is (runsNow)
    if (runsNow(fn, parents)) return new Map(made.k);
    // a callback that runs later starts from where the function around it was, or went on to after setting it up
    if (handedOn(fn, parents)) return homeAfter(ctx, made.k, parents.findLast(isFunction) ?? null, fn, fn.end);
    // a component's handler drawn inside a ts-pattern arm is read as a handler, from the render that drew it (below)
    const arm = ctx.tag && ctx.owner.react ? parents.some((p, i) => isFunction(p) && armOf(p, parents.slice(0, i))) : false;
    if (!arm) return new Map();
  }
  const owner = ctx.owner;
  if (!owner.react || owner.kind !== 'function') return new Map();
  const at = parents.indexOf(owner.node);
  if (at === -1 || !inRender(parents, at)) return new Map();
  if (handedOn(fn, parents)) return new Map();   // an effect, a debounced or scheduled callback: not the event's own run
  const was = { stale: ctx.stale, prev: ctx.prev };
  ctx.stale = false; ctx.prev = null;
  /** @type {K} */
  let k;
  const name = runsNow(fn, parents) ? null : nameOf(fn, parents);
  if (!name) k = guardsOn(ctx, [...parents, fn], at);
  else {
    ctx.refs ??= refsOf(owner.node);
    const uses = (ctx.refs.get(name) ?? []).filter(chain => !chain.includes(fn));
    /** @type {K | null} */
    let all = uses.length ? null : new Map();
    for (const chain of uses) {
      // a hook's list of what it depends on (`useCallback(…, [animate])`) names it without running it
      if (inDeps(chain)) continue;
      // named inside another function (a handler that calls it): what holds there is that function's to know
      const ku = inRender(chain.slice(0, -1), at) ? guardsOn(ctx, chain, at) : viaCaller(ctx, chain, at);
      all = all ? join(all, ku) : ku;
      if (!all.size) break;
    }
    k = all ?? new Map();
  }
  ctx.stale = was.stale; ctx.prev = was.prev;
  for (const v of [...k.keys()]) if (!isState(ctx, v)) k.delete(v);
  return k;
}

const HOOKS = new Set(['useCallback', 'useMemo', 'useEffect', 'useLayoutEffect', 'useInsertionEffect', 'useImperativeHandle']);

/** True when a name sits in a hook's list of what it depends on: `useCallback(() => …, [animate])`. @param {Node[]} chain */
function inDeps(chain) {
  const arr = chain[chain.length - 2], call = chain[chain.length - 3];
  if (arr?.type !== 'ArrayExpression' || call?.type !== 'CallExpression' || call.arguments[call.arguments.length - 1] !== arr || call.arguments.length < 2) return false;
  const c = unwrap(call.callee);
  const n = c?.type === 'Identifier' ? c.name : c?.type === 'MemberExpression' ? keyName(c.property) : null;
  return !!n && HOOKS.has(n);
}

/**
 * What holds where a named handler is called from another handler: `const onCorrect = () => { animate() }`, drawn under
 * `stage === 'predict'`, runs `animate` in `predict`. What held when the caller started, narrowed by the tests above the
 * call inside it. Nothing is known when the call comes after a wait or after a write of the state in the caller: the
 * value it started with may have moved by then.
 * @param {Ctx} ctx @param {Node[]} chain the name's parents, the name last @param {number} at the owner's index @returns {K}
 */
function viaCaller(ctx, chain, at) {
  const id = chain[chain.length - 1], call = chain[chain.length - 2];
  if (call?.type !== 'CallExpression' || unwrap(call.callee) !== id) return new Map();
  let gi = -1;
  for (let i = chain.length - 2; i > at; i--) if (isFunction(chain[i]) && !runsNow(chain[i], chain.slice(0, i))) { gi = i; break; }
  if (gi === -1) return new Map();
  const g = chain[gi];
  let moved = false;
  walk(g, (n) => {
    if (moved || n.start >= call.start) return false;
    if (n !== g && isFunction(n)) return false;
    if (n.type === 'AwaitExpression' || (n.type === 'YieldExpression' && isWait(n))) moved = true;
  });
  const sc = scan(ctx, g);
  if (moved || sc.writes.some(w => !w.top && w.start < call.start) || sc.calls.some(c => !c.top && c.start < call.start)) return new Map();
  ctx.entering ??= new Set();
  if (ctx.entering.has(g)) return new Map();
  ctx.entering.add(g);
  const kg = entryKnowledge(ctx, g, chain.slice(0, gi));
  ctx.entering.delete(g);
  return kg.size ? meet(kg, guardsOn(ctx, chain, gi)) : kg;
}

/** True when every function between the owner and the end of the chain runs during the render (`items.map(…)`). @param {Node[]} chain @param {number} at */
function inRender(chain, at) {
  // a ts-pattern arm runs during the render, as a `.map` callback does
  for (let i = at + 1; i < chain.length; i++) if (isFunction(chain[i]) && !runsNow(chain[i], chain.slice(0, i))) return false;
  return true;
}

/** True when a statement always leaves its list: a `return`, `throw`, `break` or `continue`, or a block that ends in one. @param {Node | null | undefined} s */
function leaves(s) {
  if (!s) return false;
  if (s.type === 'BlockStatement') return leaves(s.body[s.body.length - 1]);
  return s.type === 'ReturnStatement' || s.type === 'ThrowStatement' || s.type === 'BreakStatement' || s.type === 'ContinueStatement';
}

/**
 * What the tests between the owner and a node say while the node is reached, in one render: the arm of an `if` or `?:`
 * it sits in, the left of the `&&` or `||` it follows, its `case` labels, and every early return above it.
 * @param {Ctx} ctx @param {Node[]} chain from the root to the node, the node last @param {number} at the owner's index
 * @returns {K}
 */
function guardsOn(ctx, chain, at) {
  /** @type {K} */
  let k = new Map();
  for (let i = at; i < chain.length - 1; i++) {
    const p = chain[i], c = chain[i + 1];
    if ((p.type === 'IfStatement' || p.type === 'ConditionalExpression') && c !== p.test) k = meet(k, truth(ctx, p.test, c === p.consequent));
    else if (p.type === 'LogicalExpression' && c === p.right && (p.operator === '&&' || p.operator === '||')) k = meet(k, truth(ctx, p.left, p.operator === '&&'));
    else if (p.type === 'SwitchStatement' && c !== p.discriminant) k = meet(k, caseKnowledge(ctx, p, c));
    else if (ctx.tag && isFunction(c)) {
      // drawn inside a ts-pattern arm: `match(state).with({ status: 'ready' }, () => <Button onClick={…} />)`
      const arm = armOf(c, chain.slice(0, i + 1));
      const v = arm && arm.tag === ctx.tag ? subjectVar(ctx, arm.subject) : null;
      if (v && arm) k = meet(k, new Map([[v, new Set(arm.values)]]));
    }
    const list = p.type === 'BlockStatement' ? p.body : p.type === 'SwitchCase' && c !== p.test ? p.consequent : null;
    if (!list) continue;
    for (const s of list.slice(0, Math.max(0, list.indexOf(c)))) {
      if (s.type !== 'IfStatement') continue;
      const out = leaves(s.consequent), outElse = leaves(s.alternate);
      if (out && !outElse) k = meet(k, truth(ctx, s.test, false));
      else if (outElse && !out) k = meet(k, truth(ctx, s.test, true));
    }
  }
  return k;
}

/** What a `case` clause of `switch (field)` knows: its labels and those of the empty clauses just before it (13.4). @param {Ctx} ctx @param {Node} sw @param {Node} clause @returns {K} */
function caseKnowledge(ctx, sw, clause) {
  const v = ctx.field ? readOf(ctx, sw.discriminant) : null;
  if (!v) return new Map();
  /** @type {string[]} */
  let labels = [];
  let known = true, fell = false;
  for (const c of sw.cases) {
    if (!c.test) known = false;
    else { const t = vals(ctx, c.test); if (t.length === 1) labels.push(t[0]); else known = false; }
    if (c === clause) return known && !fell && labels.length ? new Map([[v, new Set(labels)]]) : new Map();
    if (!c.consequent.length) continue;
    fell = !leaves(c.consequent[c.consequent.length - 1]);
    labels = []; known = true;
  }
  return new Map();
}

/**
 * A component's named tests: `const isPick = step === 'pick'` in its body, declared once. `truth` reads the test where
 * the name is tested. @param {Ctx} ctx @returns {Map<string, Node>}
 */
function aliases(ctx) {
  /** @type {Map<string, Node>} */
  const out = new Map();
  const owner = ctx.owner;
  if (!owner.react || owner.kind !== 'function' || owner.node.body?.type !== 'BlockStatement') return out;
  for (const s of owner.node.body.body) {
    if (s.type !== 'VariableDeclaration' || s.kind !== 'const') continue;
    for (const d of s.declarations) {
      const init = unwrap(d.init);
      if (d.id?.type !== 'Identifier' || !init || !['BinaryExpression', 'LogicalExpression', 'UnaryExpression'].includes(init.type)) continue;
      out.set(d.id.name, init);
    }
  }
  if (!out.size) return out;
  // a name declared again anywhere in the component (a parameter, an inner `const`) may be another variable: not read
  /** @type {Map<string, number>} */
  const declared = new Map();
  const bind = (/** @type {Node | null | undefined} */ n) => {
    if (!n) return;
    if (n.type === 'Identifier') declared.set(n.name, (declared.get(n.name) ?? 0) + 1);
    else if (n.type === 'ObjectPattern') for (const p of n.properties) bind(p.type === 'RestElement' ? p.argument : p.value);
    else if (n.type === 'ArrayPattern') for (const e of n.elements) bind(e);
    else if (n.type === 'AssignmentPattern') bind(n.left);
    else if (n.type === 'RestElement') bind(n.argument);
    else if (n.type === 'TSParameterProperty') bind(n.parameter);
  };
  walk(owner.node, (n) => {
    if (n.type === 'VariableDeclarator') bind(n.id);
    else if (isFunction(n)) { if (n.type === 'FunctionDeclaration' || n.type === 'FunctionExpression') bind(n.id); for (const p of n.params ?? []) bind(p); }
    else if (n.type === 'CatchClause') bind(n.param);
    else if (n.type === 'ClassDeclaration') bind(n.id);
  });
  for (const name of [...out.keys()]) if (declared.get(name) !== 1) out.delete(name);
  return out;
}

/** @param {Ctx} ctx @param {Node} s */
function isFlagWrite(ctx, s) {
  if (s.type !== 'ExpressionStatement') return false;
  const e = unwrap(s.expression);
  const one = (/** @type {Node} */ x) => { const a = unwrap(x); return a?.type === 'AssignmentExpression' && a.operator === '=' && !!varOf(ctx, a.left); };
  return e?.type === 'SequenceExpression' ? e.expressions.every(one) : one(e);
}

/** A statement list in order; flag-write groups are judged where they end (spec 13.5). @param {Ctx} ctx @param {Node[]} stmts @param {K} k */
function block(ctx, stmts, k) {
  /** @type {Node[]} */
  let group = [];
  const close = () => { if (group.length) { if (!ctx.field) checkGroup(ctx, group, k); group = []; } };
  for (const s of stmts) {
    if (!ctx.field && isFlagWrite(ctx, s)) group.push(s); else close();
    const r = statement(ctx, s, k);
    k = r.k;
    if (r.stop) { close(); return { k, stop: true }; }
  }
  close();
  return { k, stop: false };
}

/** @param {Ctx} ctx @param {Node} s @param {K} k @returns {{ k: K, stop: boolean }} */
function statement(ctx, s, k) {
  switch (s.type) {
    case 'BlockStatement': return block(ctx, s.body, k);
    case 'ExpressionStatement': return { k: expression(ctx, s.expression, k), stop: false };
    case 'ExportNamedDeclaration': return s.declaration ? statement(ctx, s.declaration, k) : { k, stop: false };
    case 'VariableDeclaration':
      // an Effect made here runs when it is run, not here: `const close = Ref.update(state, …)` is read with nothing
      // known, and leaves what is known as it was
      for (const d of s.declarations) if (d.init) { if (isEffect(d.init)) expression(ctx, d.init, new Map()); else k = expression(ctx, d.init, k); }
      return { k, stop: false };
    case 'ReturnStatement': case 'ThrowStatement':
      if (s.argument) k = expression(ctx, s.argument, k);
      // a return from a callback read in place goes on after its call, with what it knew
      if (s.type === 'ReturnStatement' && ctx.returns) { ctx.returns.push(k); if (ctx.stale) ctx.staleReturn = true; }
      return { k, stop: true };
    case 'BreakStatement': case 'ContinueStatement': return { k, stop: true };
    case 'IfStatement': {
      k = expression(ctx, s.test, k);
      const kt = meet(k, truth(ctx, s.test, true)), kf = meet(k, truth(ctx, s.test, false));
      // each branch reads the state as it stood before the if: a setter call in one branch does not make a test in the
      // other stale (`if (a) setStep('x') else if (step === 'x') setStep('y')`), as for a ternary's arms. After the if,
      // the variable is stale when a branch that goes on past it wrote; a branch that returns takes its writes with it.
      const stale = ctx.stale;
      const rc = statement(ctx, s.consequent, kt);
      const staleC = ctx.stale;
      ctx.stale = stale;
      const ra = s.alternate ? statement(ctx, s.alternate, kf) : { k: kf, stop: false };
      const staleA = ctx.stale;
      ctx.stale = stale || (!rc.stop && staleC) || (!ra.stop && staleA);
      if (rc.stop && ra.stop) return { k: new Map(), stop: true };
      if (rc.stop) return { k: ra.k, stop: false };
      if (ra.stop) return { k: rc.k, stop: false };
      return { k: join(rc.k, ra.k), stop: false };
    }
    case 'SwitchStatement': {
      const k0 = expression(ctx, s.discriminant, k);
      // `switch (this.s.status)` with a tag, `case Stage.enum.draft:` with a Zod enum
      const v = ctx.field ? readOf(ctx, s.discriminant) : null;
      /** @type {string[]} */
      let labels = [];
      let known = true;
      let fell = false;
      for (const c of s.cases) {
        if (!c.test) known = false;
        else { const t = vals(ctx, c.test); if (t.length === 1) labels.push(t[0]); else known = false; }
        if (!c.consequent.length) continue;
        const kc = v && known && !fell ? meet(k0, new Map([[v, new Set(labels)]])) : v ? new Map() : k0;
        const r = block(ctx, c.consequent, kc);
        fell = !r.stop;
        labels = []; known = true;
      }
      return { k: effects(ctx, s) ? new Map() : k0, stop: false };
    }
    case 'WhileStatement': case 'ForStatement': {
      if (s.type === 'ForStatement' && s.init) k = s.init.type === 'VariableDeclaration' ? statement(ctx, s.init, k).k : expression(ctx, s.init, k);
      const body = s.body;
      const kt = s.test ? truth(ctx, s.test, true) : new Map();
      statement(ctx, body, effects(ctx, body) ? kt : meet(k, kt));
      return { k: effects(ctx, s) ? new Map() : k, stop: false };
    }
    case 'DoWhileStatement': case 'ForOfStatement': case 'ForInStatement': {
      statement(ctx, s.body, effects(ctx, s.body) ? new Map() : k);
      return { k: effects(ctx, s) ? new Map() : k, stop: false };
    }
    case 'TryStatement': {
      // What a variable holds is unknown wherever the try can be left with an effect behind it, as before. Its home is
      // kept: an exception leaves the block from where it started or from a write with something after it that can throw.
      const rb = statement(ctx, s.block, k);
      const eff = effects(ctx, s.block);
      const thrown = eff ? thrownFrom(ctx, s.block, k) : k;
      const rh = s.handler ? statement(ctx, s.handler.body, thrown) : null;
      const effAll = eff || !!(s.handler && effects(ctx, s.handler));
      const ends = [...(rb.stop ? [] : [rb.k]), ...(rh && !rh.stop ? [rh.k] : [])].map(x => homes(ctx, x));
      let after = ends.length ? ends.reduce(join) : new Map();
      if (s.finalizer) {
        const into = [homes(ctx, rb.k), rh ? homes(ctx, rh.k) : thrown].reduce(join);
        const rf = statement(ctx, s.finalizer, effAll ? into : k);
        if (effects(ctx, s.finalizer)) after = homes(ctx, rf.k);
      }
      return { k: effects(ctx, s) ? after : k, stop: false };
    }
    case 'LabeledStatement': return statement(ctx, s.body, k);
    default: return { k, stop: false };
  }
}

/**
 * An expression in source order: writes are checked under the knowledge in force where they stand, then set it; an await
 * resets it; a call of a writing method resets the variables. Nested functions are left alone (their own walk).
 * @param {Ctx} ctx @param {Node} e @param {K} k
 */
function expression(ctx, e, k) {
  let kk = k;
  walk(e, (node, parents) => {
    // a function is its own walk, also when it is the whole expression (`const go = () => { … }`, `return () => { … }`)
    if (isFunction(node)) {
      // a function run once on the spot (\`runInAction(() => { this.status = 'loading' })\`) is read in order, as this code
      if (readsInPlace(node, parents)) {
        ctx.madeWith.set(node, { k: kk, stale: ctx.stale });
        if (node.body.type !== 'BlockStatement') { kk = expression(ctx, node.body, kk); return false; }
        // what follows the call starts from the end of the body and from each \`return\` in it, joined
        const outer = ctx.returns, outerStale = ctx.staleReturn;
        ctx.returns = []; ctx.staleReturn = false;
        const r = block(ctx, node.body.body, kk);
        const ends = [...(r.stop ? [] : [r.k]), ...ctx.returns];
        // a branch that returned from the callback still goes on after the call: what it made stale stays stale
        if (ctx.staleReturn) ctx.stale = true;
        ctx.returns = outer; ctx.staleReturn = outerStale;
        kk = ends.length ? ends.reduce((a, b) => join(a, b)) : r.k;
        return false;
      }
      // a pattern-match arm runs only in the states it names: `.with({ status: 'ready' }, () => …)`, `Match.tag('A', …)`, `$match`
      const arm = ctx.tag ? armOf(node, parents) : null;
      const v = arm && arm.tag === ctx.tag ? subjectVar(ctx, arm.subject) : null;
      ctx.madeWith.set(node, { k: v ? meet(kk, new Map([[v, new Set(/** @type {any} */ (arm).values)]])) : kk, stale: ctx.stale });
      return false;
    }
    // an arm runs only when its test went its way: `enabled ? setOff(true) : setOn(true)`, `open && close()`. After
    // it, either arm may have run. With nothing in it that changes what is known, it is read straight through.
    if ((node.type === 'ConditionalExpression' || node.type === 'LogicalExpression') && effects(ctx, node)) {
      if (node.type === 'ConditionalExpression') {
        const k0 = expression(ctx, node.test, kk);
        // both arms read the test as it stood: a setter call in one arm does not make the test stale for the other
        const yes = meet(k0, truth(ctx, node.test, true)), no = meet(k0, truth(ctx, node.test, false));
        const stale = ctx.stale;
        const a = expression(ctx, node.consequent, yes);
        const staleA = ctx.stale;
        ctx.stale = stale;
        const b = expression(ctx, node.alternate, no);
        ctx.stale = ctx.stale || staleA;
        kk = join(a, b);
      } else {
        const k0 = expression(ctx, node.left, kk);
        const ran = node.operator === '&&' ? truth(ctx, node.left, true) : node.operator === '||' ? truth(ctx, node.left, false) : new Map();
        const skipped = node.operator === '&&' ? truth(ctx, node.left, false) : node.operator === '||' ? truth(ctx, node.left, true) : new Map();
        kk = join(expression(ctx, node.right, meet(k0, ran)), meet(k0, skipped));
      }
      return false;
    }
    if (isWait(node)) { kk = homeAfter(ctx, kk, ctx.fn, null); ctx.stale = true; return; }
    const sw = anyWrite(ctx, node);
    if (sw) {
      if (ctx.seen.has(node)) return;
      ctx.seen.add(node);
      ctx.collect?.set(node.start, kk);
      if (sw.prev) {
        // an updater decides on the current value: its parameter, fresh even where the state variable is stale
        const was = { stale: ctx.stale, prev: ctx.prev };
        // what the parameter holds, when nothing earlier in this run set the state: the value the run started with
        ctx.stale = false; ctx.prev = { name: sw.prev, v: sw.field, now: was.stale ? null : kk.get(sw.field) ?? null };
        const base = new Map(kk); base.delete(sw.field);
        ctx.kept = false;
        const after = write(ctx, node, sw.field, sw.value, '=', base, true);
        if (ctx.kept) {   // an arm that keeps the state: after it, the state is what it was, or what the other arms set
          const h = kk.get(sw.field) ?? kk.get(HOME + sw.field), to = after.get(HOME + sw.field);
          forget(after, sw.field);
          if (h && to) after.set(HOME + sw.field, new Set([...h, ...to]));
        }
        ctx.stale = was.stale; ctx.prev = was.prev;
        kk = after;
      } else kk = write(ctx, node, sw.field, sw.value, '=', kk);
      // after a setter call the variable still holds this render's value: a test on it is stale from here on (18.2)
      if (isState(ctx, sw.field)) ctx.stale = true;
      return;
    }
    if (node.type === 'AssignmentExpression' && varOf(ctx, node.left)) {
      if (ctx.seen.has(node)) return;
      ctx.seen.add(node);
      ctx.collect?.set(node.start, kk);
      kk = write(ctx, node, /** @type {string} */ (varOf(ctx, node.left)), node.right, node.operator, kk);
      return;
    }
    if (node.type === 'UpdateExpression' && varOf(ctx, node.argument)) {
      const v = /** @type {string} */ (varOf(ctx, node.argument));
      if (ctx.field && !ctx.seen.has(node)) {
        ctx.seen.add(node);
        report(ctx, node, 'sm/target-unknown', '', `\`${v}\` is set to something that is not a state name the oracle can read.`,
          'Assign a string literal state name, one per branch, so the write can be checked.', 'advice');
      }
      kk = new Map(kk); forget(kk, v);
      return;
    }
    const method = calledMethod(ctx, node);
    if (method && ctx.writers.has(method)) { kk = new Map(kk); for (const v of ctx.vars) forget(kk, v); }
  });
  return kk;
}

/**
 * One write to a variable (an assignment, or a React setter call, 18.1): checked, then the knowledge after it.
 * @param {Ctx} ctx @param {Node} a the node reported @param {string} v @param {Node | null} rhs the written value (null: unknown) @param {string} op @param {K} k
 * @param {boolean} [updater] an updater's arm that returns its parameter keeps the state: no write on that arm
 */
function write(ctx, a, v, rhs, op, k, updater = false) {
  const next = new Map(k);
  if (!ctx.field) {
    const value = op === '=' && rhs ? flagValue(rhs) : undefined;
    if (value === undefined) forget(next, v); else { next.set(v, new Set([value])); next.set(HOME + v, new Set([value])); }
    return next;
  }
  if (op !== '=' || !rhs) {
    report(ctx, a, 'sm/target-unknown', '', `\`${v}\` is set to something that is not a state name the oracle can read.`,
      'Assign a string literal state name, one per branch, so the write can be checked.', 'advice');
    forget(next, v);
    return next;
  }
  const was = ctx.kept;
  ctx.kept = false;
  const arms = targets(ctx, rhs, k, updater);
  if (!updater && arms && !arms.length && ctx.kept) { ctx.kept = was; return next; }
  if (!updater) ctx.kept = was;
  if (!arms) {
    report(ctx, a, 'sm/target-unknown', '', `\`${v}\` is set to something that is not a state name the oracle can read.`,
      'Assign a string literal state name, one per branch, so the write can be checked.', 'advice');
    forget(next, v);
    return next;
  }
  const states = Object.keys(ctx.t.states).sort(cmp);
  const self = ctx.isClass ? 'this.' : '';
  const read = ctx.owner.react?.refs.has(v) ? `${v}.current` : `${self}${v}`;
  const after = new Set();
  let unknownTarget = false;
  for (const { to, k: ka } of arms) {
    if (!(to in ctx.t.states)) {
      unknownTarget = true;
      report(ctx, a, 'sm/write-state', to, `\`${v}\` is set to \`'${to}'\`, which is not a state of \`${ctx.m.id}\` (states: ${listed(states)}).`,
        `Add \`${to}\` to \`states\` in ${ctx.m.file}, or set one of ${listed(states)}.`);
      continue;
    }
    after.add(to);
    const source = ka.get(v);
    if (!source) {
      const f = report(ctx, a, 'sm/source-unknown', to, `\`${v}\` is set to \`'${to}'\` with no guard that says which state it leaves.`,
        isState(ctx, v) && ctx.stale
          ? `Here \`${v}\` is the value of an earlier render, so no guard on it can say which state this leaves. Decide in an updater, \`set${v[0].toUpperCase()}${v.slice(1)}(prev => prev === '<from>' ? '${to}' : prev)\`, or keep the phase in a ref and guard on that.`
          : `Wrap the write in \`if (${read} === '<from>')\`, or make an earlier \`if (${read} !== '<from>') return;\` the last thing before it (no await between), so the transition can be checked.`, 'advice');
      // where the function last knew the field to be (before its await, or where its timer or answer was set up)
      const home = ka.get(HOME + v);
      if (home) /** @type {any} */ (f)._home = [...home].sort(cmp);
      if (ctx.later) /** @type {any} */ (f)._later = true;
      continue;
    }
    for (const s of [...source].sort(cmp)) {
      // a write of the state it is already in is no move; a tested value that is no state of the table is `write-state`'s
      if (s === to || !(s in ctx.t.states)) continue;
      if (Object.values(ctx.t.states[s].on).includes(to)) continue;
      report(ctx, a, 'sm/write-transition', `${s}->${to}`, `\`${v}\` goes from \`${s}\` to \`${to}\`, but no event of \`${s}\` leads there.`,
        `Add an event to \`${s}.on\` that points at \`${to}\` in ${ctx.m.file}, or guard this write with the state it belongs to.`);
    }
  }
  if (unknownTarget || !after.size) forget(next, v); else { next.set(v, after); next.set(HOME + v, new Set(after)); }
  return next;
}

/**
 * The literal targets of a written value, each with the knowledge its arm runs under, or null when not literal. In an
 * updater, an arm that returns the parameter keeps the state and is no target (`prev === 'a' ? 'b' : prev`).
 * @param {Ctx} ctx @param {Node} rhs @param {K} k @param {boolean} [updater] @returns {{ to: string, k: K }[] | null}
 */
function targets(ctx, rhs, k, updater = false) {
  const r = unwrap(rhs);
  if (!r) return null;
  // `State.$match(x, { A: () => B(), B: (b) => b })`: each arm runs while x has its tag; an arm returning its argument keeps it
  const mw = ctx.tag === '_tag' ? matchWrite(r, ctx.S) : null;
  if (mw) {
    const v = subjectVar(ctx, mw.subject);
    const out = [];
    for (const arm of mw.arms) {
      const ka = v ? meet(k, new Map([[v, new Set([arm.tag])]])) : k;
      if (arm.keeps) { out.push({ to: arm.tag, k: ka }); continue; }
      const t = targets(ctx, arm.body, ka, updater);
      if (!t) return null;
      out.push(...t);
    }
    return out;
  }
  const one = oneValue(ctx, r);
  if (one !== undefined) return [{ to: one, k }];
  if (updater && r.type === 'Identifier' && ctx.prev && r.name === ctx.prev.name) { ctx.kept = true; return []; }
  // a numbered step moved by a number: `setStep(s => s + 1)`, `setStep(step - 1)`, from each state it can be in
  const moved = ctx.numbered ? step(ctx, r, k) : null;
  if (moved) return moved;
  // a copy that keeps the tag (`{ ...s, data }`) changes the data, not the state
  if (ctx.tag && keepsTag(r, ctx.tag)) { ctx.kept = true; return []; }
  if (r.type === 'ConditionalExpression') {
    const a = targets(ctx, r.consequent, meet(k, truth(ctx, r.test, true)), updater);
    const b = targets(ctx, r.alternate, meet(k, truth(ctx, r.test, false)), updater);
    return a && b ? [...a, ...b] : null;
  }
  return null;
}

/**
 * A numbered table's step: `s + 1` (an updater's parameter) or `step - 1` (the field), one arm per state it can be in.
 * With nothing known, every state whose neighbour is a state: a step that would leave the table is not drafted from
 * a state the code may never be in.
 * @param {Ctx} ctx @param {Node} r @param {K} k @returns {{ to: string, k: K }[] | null}
 */
function step(ctx, r, k) {
  if (r.type !== 'BinaryExpression' || !['+', '-'].includes(r.operator)) return null;
  const [l, n] = [unwrap(r.left), unwrap(r.right)];
  if (n?.type !== 'Literal' || !Number.isInteger(n.value)) return null;
  const v = l?.type === 'Identifier' && ctx.prev && l.name === ctx.prev.name ? ctx.prev.v : l ? readOf(ctx, l) : null;
  if (!v || !ctx.vars.has(v)) return null;
  const by = r.operator === '+' ? n.value : -n.value;
  const states = Object.keys(ctx.t.states);
  const now = k.get(v) ?? k.get(HOME + v) ?? (ctx.prev?.v === v ? ctx.prev.now : null);
  const from = now ? [...now] : states.filter(s => states.includes(String(Number(s) + by)));
  if (!from.length) return null;
  return from.map(s => ({ to: String(Number(s) + by), k: meet(k, new Map([[v, new Set([s])]])) }));
}

/**
 * The homes a `catch` starts with: for each variable, where the `try` block started (what it held, or its home) and every
 * value the block writes with something after the write that can throw (a call, an await, a `throw`). Nothing for a
 * variable the block writes in a way the syntax does not say, and nothing at all unless the block awaits: only then is
 * the catch a late step.
 * @param {Ctx} ctx @param {Node} block @param {K} k @returns {K}
 */
function thrownFrom(ctx, block, k) {
  /** @type {K} */
  const out = new Map();
  if (!containsAwait(block)) return out;
  const inside = scan(ctx, block);
  if (inside.calls.some(c => !c.top)) return out;
  /** @type {number[]} */
  const points = [];
  walk(block, (n, up) => {
    if (n !== block && isFunction(n) && !readsInPlace(n, up)) return false;
    if ((n.type === 'CallExpression' && !anyWrite(ctx, n)) || n.type === 'NewExpression' || isWait(n) || n.type === 'ThrowStatement') points.push(n.start);
  });
  const waited = homeAfter(ctx, k, ctx.fn, null);
  for (const v of ctx.vars) {
    const start = waited.get(HOME + v);
    const mine = inside.writes.filter(w => w.v === v && !w.top);
    if (!start || mine.some(w => !w.values)) continue;
    const set = new Set(start);
    for (const w of mine) if (w.looped || points.some(p => p >= w.end)) for (const x of /** @type {string[]} */ (w.values)) set.add(x);
    out.set(HOME + v, set);
  }
  return out;
}

// ---------- flags (spec 13.5) ----------

/** @param {Ctx} ctx @param {K} k */
function fits(ctx, k) {
  return Object.values(ctx.t.states).some(s => ctx.flags.every(f => !k.has(f) || /** @type {Set<string>} */ (k.get(f)).has(String(/** @type {any} */ (s.is)[f]))));
}

/** @param {Ctx} ctx @param {K} k */
function describe(ctx, k) {
  return ctx.flags.filter(f => k.has(f)).map(f => `\`${f} = ${[.../** @type {Set<string>} */ (k.get(f))].sort(cmp).join(' | ')}\``).join(', ');
}

/** A write group's end state against the table (spec 13.5). @param {Ctx} ctx @param {Node[]} group @param {K} k */
function checkGroup(ctx, group, k) {
  if (![...k.keys()].some(v => ctx.vars.has(v)) || fits(ctx, k)) return;
  const written = new Set();
  for (const s of group) walk(s, n => { if (n.type === 'AssignmentExpression') { const v = varOf(ctx, n.left); if (v) written.add(v); } });
  const node = { type: 'Group', start: group[0].start, end: group[group.length - 1].end };
  report(ctx, node, 'sm/flags-combination', [...written].sort(cmp).join(','), `After this write the flags are ${describe(ctx, k)}, a combination no state of \`${ctx.m.id}\` has.`,
    `Add the state this combination is to \`states\` in ${ctx.m.file} (with its \`is\`), or set the flag this write forgot.`, 'advice');
}

/** The declaration initializers: the field against `initial` (13.4), the flags against `initial`'s combination (13.5). @param {Ctx} ctx */
function initializers(ctx) {
  const react = ctx.owner.react;
  const init = (/** @type {Node} */ decl) => {
    for (const [, f] of [...(react?.state ?? []), ...(react?.refs ?? [])]) if (f.decl === decl) return f.init;
    return unwrap(ctx.isClass ? decl.value : decl.init);
  };
  if (ctx.field) {
    const decl = ctx.owner.fields.get(ctx.field);
    if (!decl) return;
    ctx.scope = `${ctx.owner.name}.${ctx.field}`;
    let v = init(decl);
    const made = refMade(v);
    if (made !== undefined) v = made;
    if (!v) return;
    const start = oneValue(ctx, v);
    if (start === undefined) {
      report(ctx, v, 'sm/target-unknown', '', `\`${ctx.field}\` starts as something that is not a state name the oracle can read.`,
        `Initialize it with \`'${ctx.t.initial}'\` so the start can be checked.`, 'advice');
    } else if (start !== ctx.t.initial) {
      report(ctx, v, 'sm/write-initial', start, `\`${ctx.field}\` starts as \`'${start}'\`, but \`${ctx.m.id}\` starts in \`${ctx.t.initial}\`.`,
        `Set \`initial\` to \`${start}\` in ${ctx.m.file}, or initialize the field with \`'${ctx.t.initial}'\`.`);
    }
    return;
  }
  /** @type {K} */
  const k = new Map();
  /** @type {Node | null} */
  let first = null;
  for (const flag of ctx.flags) {
    const decl = ctx.owner.fields.get(flag);
    const v = decl && init(decl);
    if (!v) continue;
    const value = flagValue(v);
    if (value === undefined) continue;
    k.set(flag, new Set([value]));
    if (!first) first = v;
  }
  if (!first || !k.size) return;
  const initial = ctx.t.states[ctx.t.initial];
  if (ctx.flags.every(f => !k.has(f) || /** @type {Set<string>} */ (k.get(f)).has(String(/** @type {any} */ (initial.is)[f])))) return;
  ctx.scope = `${ctx.owner.name}.${ctx.flags[0]}`;
  report(ctx, first, 'sm/flags-combination', 'initial', `The fields start as ${describe(ctx, k)}, which is not \`${ctx.t.initial}\`'s combination.`,
    `Set \`${ctx.t.initial}.is\` in ${ctx.m.file} to how the fields start, or set \`initial\` to the state they start in.`, 'advice');
}
