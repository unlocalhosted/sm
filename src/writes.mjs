// @ts-check
// Config-bound checking (spec 13.4, 13.5): the code's own writes to the bound field (or flags) are read where they are.
// One positional walk per function body carries a knowledge value K: variable → the set of values it can hold, or unknown
// (absent). Tests narrow it, writes set it, awaits and writing calls reset it. Nothing here guesses: a source the syntax
// does not pin down is advice, never an error.
import { finding, listed, cmp } from './findings.mjs';
import { walk, unwrap, isFunction, isStringLiteral, thisMember } from './parse.mjs';
import { scopeOf, rebinds, refOf, setterCall } from './lint.mjs';

/** @typedef {import('./parse.mjs').Node} Node */
/** @typedef {import('./machine.mjs').Machine} Machine */
/** @typedef {import('./machine.mjs').Owner} Owner */
/** @typedef {import('./machine.mjs').Table} Table */
/** @typedef {Map<string, Set<string>>} K */

/**
 * @typedef {{
 *   file: string, lines: number[], m: Machine, t: Table, owner: Owner, isClass: boolean, field: string | null, flags: string[], vars: Set<string>,
 *   writers: Set<string>, scope: string, shadowed: Set<Node>, out: any[], seen: Set<Node>, stale: boolean,
 *   prev: { name: string, v: string } | null, kept: boolean
 * }} Ctx
 * `prev`: inside an updater (`setX(prev => …)`), its parameter reads the current value of `v` (18.1).
 * `stale`: in this function, a React state variable no longer reads the current value (after an await, or in a callback
 * that runs later; spec 18.2), so a test on it says nothing.
 */

/**
 * @param {string} file @param {{ program: Node, lines: number[] }} parsed @param {Machine} m
 * @param {Set<Node>} shadowed identifiers in the owner that are another variable of the same name (spec 14.2)
 */
export function configFindings(file, parsed, m, shadowed) {
  const t = /** @type {Table} */ (m.table);
  const owner = /** @type {Owner} */ (m.owner);
  /** @type {Ctx} */
  const ctx = {
    file, lines: parsed.lines, m, t, owner, isClass: owner.kind === 'class', field: t.field, flags: t.flags, vars: new Set(t.field ? [t.field] : t.flags),
    writers: new Set(), scope: owner.name, shadowed, out: [], seen: new Set(), stale: false, prev: null, kept: false,
  };
  ctx.writers = writers(ctx);
  initializers(ctx);
  walk(owner.node, (node, parents) => {
    if (node !== owner.node && rebinds(ctx, node, parents)) return false;
    if (node !== owner.node && isFunction(node)) analyseFunction(ctx, node, parents);
  });
  if (owner.kind === 'module') {
    // Module owners: the top-level statements run once, like a function body (`let mode = …; if (x) mode = 'y';`).
    ctx.scope = 'module';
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

/** The owner variable a node names (`this.<x>` in a class; an unshadowed top-level `let` in a module; `r.current` for a ref, 18.1), or null. @param {Ctx} ctx @param {Node} node */
function varOf(ctx, node) {
  const n = unwrap(node);
  if (!n) return null;
  if (ctx.isClass) { const f = thisMember(n); return f && ctx.vars.has(f) ? f : null; }
  if (n.type === 'Identifier') {
    if (ctx.prev && n.name === ctx.prev.name) return ctx.prev.v;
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
    walk(fn, node => {
      if (node !== fn && isFunction(node)) return false;
      if ((node.type === 'AssignmentExpression' && varOf(ctx, node.left)) || (node.type === 'UpdateExpression' && varOf(ctx, node.argument)) || setterWrite(ctx, node)) writes = true;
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
  walk(node, n => { if (found || (isFunction(n) && n !== node)) return false; if (n.type === 'AwaitExpression' || (n.type === 'ForOfStatement' && n.await)) found = true; });
  return found;
}

/** A write to a variable, an await, or a call of a writing method, anywhere in the node outside nested functions. @param {Ctx} ctx @param {Node} node */
function effects(ctx, node) {
  let found = false;
  walk(node, n => {
    if (found || (isFunction(n) && n !== node)) return false;
    if (n.type === 'AwaitExpression' || (n.type === 'ForOfStatement' && n.await)) found = true;
    else if (n.type === 'AssignmentExpression' && varOf(ctx, n.left)) found = true;
    else if (n.type === 'UpdateExpression' && varOf(ctx, n.argument)) found = true;
    else if (setterWrite(ctx, n)) found = true;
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
  if (t.type === 'UnaryExpression' && t.operator === '!') return truth(ctx, t.argument, !want);
  if (t.type === 'LogicalExpression' && (t.operator === '&&' || t.operator === '||')) {
    const l = truth(ctx, t.left, want), r = truth(ctx, t.right, want);
    return (t.operator === '&&') === want ? meet(l, r) : join(l, r);
  }
  if (t.type === 'BinaryExpression' && ['===', '!==', '==', '!='].includes(t.operator)) {
    const eq = t.operator === '===' || t.operator === '==';
    const strict = t.operator === '===' || t.operator === '!==';
    const [l, r] = [unwrap(t.left), unwrap(t.right)];
    const v = varOf(ctx, l) ?? varOf(ctx, r);
    const lit = varOf(ctx, l) ? r : l;
    if (!v || !lit) return new Map();
    if (ctx.stale && isState(ctx, v)) return new Map();
    if (ctx.field) {
      if (!strict || !isStringLiteral(lit)) return new Map();
      return want === eq ? new Map([[v, new Set([lit.value])]]) : new Map();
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
  ctx.out.push(finding({ rule, level, file: ctx.file, lines: ctx.lines, node, machine: ctx.m.id, scope: ctx.scope, detail, message, fix }));
}

/** @param {Ctx} ctx @param {Node} fn @param {Node[]} parents */
function analyseFunction(ctx, fn, parents) {
  ctx.scope = scopeOf(/** @type {any} */ (ctx), [...parents, fn]);
  ctx.stale = deferred(fn, parents);
  if (!fn.body) return;
  if (fn.body.type === 'BlockStatement') block(ctx, fn.body.body, new Map());
  else expression(ctx, fn.body, new Map());
}

// callbacks that run later; a frame or a microtask runs within the same frame, so the value it reads is old only in
// theory, and is not counted (18.2)
const LATER = new Set(['setTimeout', 'setInterval', 'requestIdleCallback']);

/**
 * True when a function is a callback that runs later, with the values of the render that made it (spec 18.2): an argument
 * of `setTimeout`, `setInterval`, `requestIdleCallback`, or of `.then`/`.catch`/`.finally`.
 * @param {Node} fn @param {Node[]} parents
 */
export function deferred(fn, parents) {
  const call = parents[parents.length - 1];
  if (call?.type !== 'CallExpression' || !call.arguments.includes(fn)) return false;
  const c = unwrap(call.callee);
  const name = c?.type === 'Identifier' ? c.name : c?.type === 'MemberExpression' && !c.computed ? c.property?.name : null;
  if (!name) return false;
  if (LATER.has(name)) return true;
  return c.type === 'MemberExpression' && ['then', 'catch', 'finally'].includes(name);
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
    case 'VariableDeclaration':
      for (const d of s.declarations) if (d.init) k = expression(ctx, d.init, k);
      return { k, stop: false };
    case 'ReturnStatement': case 'ThrowStatement':
      if (s.argument) k = expression(ctx, s.argument, k);
      return { k, stop: true };
    case 'BreakStatement': case 'ContinueStatement': return { k, stop: true };
    case 'IfStatement': {
      k = expression(ctx, s.test, k);
      const kt = meet(k, truth(ctx, s.test, true)), kf = meet(k, truth(ctx, s.test, false));
      const rc = statement(ctx, s.consequent, kt);
      const ra = s.alternate ? statement(ctx, s.alternate, kf) : { k: kf, stop: false };
      if (rc.stop && ra.stop) return { k: new Map(), stop: true };
      if (rc.stop) return { k: ra.k, stop: false };
      if (ra.stop) return { k: rc.k, stop: false };
      return { k: join(rc.k, ra.k), stop: false };
    }
    case 'SwitchStatement': {
      const k0 = expression(ctx, s.discriminant, k);
      const v = ctx.field ? varOf(ctx, s.discriminant) : null;
      /** @type {string[]} */
      let labels = [];
      let known = true;
      let fell = false;
      for (const c of s.cases) {
        if (!c.test) known = false;
        else { const t = unwrap(c.test); if (isStringLiteral(t)) labels.push(t.value); else known = false; }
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
      statement(ctx, s.block, k);
      const eff = effects(ctx, s.block);
      if (s.handler) statement(ctx, s.handler.body, eff ? new Map() : k);
      if (s.finalizer) statement(ctx, s.finalizer, eff || (s.handler && effects(ctx, s.handler)) ? new Map() : k);
      return { k: effects(ctx, s) ? new Map() : k, stop: false };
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
    if (node !== e && isFunction(node)) return false;
    if (node.type === 'AwaitExpression') { kk = new Map(); ctx.stale = true; return; }
    const sw = setterWrite(ctx, node);
    if (sw) {
      if (ctx.seen.has(node)) return;
      ctx.seen.add(node);
      if (sw.prev) {
        // an updater decides on the current value: its parameter, fresh even where the state variable is stale
        const was = { stale: ctx.stale, prev: ctx.prev };
        ctx.stale = false; ctx.prev = { name: sw.prev, v: sw.field };
        const base = new Map(kk); base.delete(sw.field);
        ctx.kept = false;
        const after = write(ctx, node, sw.field, sw.value, '=', base, true);
        if (ctx.kept) after.delete(sw.field);   // an arm that keeps the state: after it, the state is what it was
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
      kk = new Map(kk); kk.delete(v);
      return;
    }
    const method = calledMethod(ctx, node);
    if (method && ctx.writers.has(method)) { kk = new Map(kk); for (const v of ctx.vars) kk.delete(v); }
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
    if (value === undefined) next.delete(v); else next.set(v, new Set([value]));
    return next;
  }
  if (op !== '=' || !rhs) {
    report(ctx, a, 'sm/target-unknown', '', `\`${v}\` is set to something that is not a state name the oracle can read.`,
      'Assign a string literal state name, one per branch, so the write can be checked.', 'advice');
    next.delete(v);
    return next;
  }
  const arms = targets(ctx, rhs, k, updater);
  if (!arms) {
    report(ctx, a, 'sm/target-unknown', '', `\`${v}\` is set to something that is not a state name the oracle can read.`,
      'Assign a string literal state name, one per branch, so the write can be checked.', 'advice');
    next.delete(v);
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
      report(ctx, a, 'sm/source-unknown', to, `\`${v}\` is set to \`'${to}'\` with no guard that says which state it leaves.`,
        isState(ctx, v) && ctx.stale
          ? `Here \`${v}\` is the value of an earlier render, so no guard on it can say which state this leaves. Decide in an updater, \`set${v[0].toUpperCase()}${v.slice(1)}(prev => prev === '<from>' ? '${to}' : prev)\`, or keep the phase in a ref and guard on that.`
          : `Wrap the write in \`if (${read} === '<from>')\`, or make an earlier \`if (${read} !== '<from>') return;\` the last thing before it (no await between), so the transition can be checked.`, 'advice');
      continue;
    }
    for (const s of [...source].sort(cmp)) {
      if (Object.values(ctx.t.states[s].on).includes(to)) continue;
      report(ctx, a, 'sm/write-transition', `${s}->${to}`, `\`${v}\` goes from \`${s}\` to \`${to}\`, but no event of \`${s}\` leads there.`,
        `Add an event to \`${s}.on\` that points at \`${to}\` in ${ctx.m.file}, or guard this write with the state it belongs to.`);
    }
  }
  if (unknownTarget || !after.size) next.delete(v); else next.set(v, after);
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
  if (isStringLiteral(r)) return [{ to: r.value, k }];
  if (updater && r.type === 'Identifier' && ctx.prev && r.name === ctx.prev.name) { ctx.kept = true; return []; }
  if (r.type === 'ConditionalExpression') {
    const a = targets(ctx, r.consequent, meet(k, truth(ctx, r.test, true)), updater);
    const b = targets(ctx, r.alternate, meet(k, truth(ctx, r.test, false)), updater);
    return a && b ? [...a, ...b] : null;
  }
  return null;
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
    const v = init(decl);
    if (!v) return;
    if (!isStringLiteral(v)) {
      report(ctx, v, 'sm/target-unknown', '', `\`${ctx.field}\` starts as something that is not a state name the oracle can read.`,
        `Initialize it with \`'${ctx.t.initial}'\` so the start can be checked.`, 'advice');
    } else if (v.value !== ctx.t.initial) {
      report(ctx, v, 'sm/write-initial', v.value, `\`${ctx.field}\` starts as \`'${v.value}'\`, but \`${ctx.m.id}\` starts in \`${ctx.t.initial}\`.`,
        `Set \`initial\` to \`${v.value}\` in ${ctx.m.file}, or initialize the field with \`'${ctx.t.initial}'\`.`);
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
