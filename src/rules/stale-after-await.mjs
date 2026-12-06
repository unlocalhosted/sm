// @ts-check
// sm/stale-closure (spec 21.3.2): a function keeps the state of the render that made it. When it waits (an await, a
// timer, a promise's callback) and reads that state afterwards, the state on screen may have moved on. Three shapes,
// built from the mined fixes in bench/recall (class `stale-closure`):
//   set      `setItems([...items, r])` after a wait: the next value is worked out from the old one, so a change made
//            while it waited is overwritten (the functional form `setItems(prev => …)` never is)
//   read     a state first looked at after the wait, while another handler can set it: the code acts on the old value
//   updater  a caller's updater run on the captured state (`value(stored)` in a hook's own setter): two calls before the
//            next render both start from the same value (Outline `usePersistedState`)
// The set shape is also read one step away (`const next = [...items, x]; setItems(next)`), as a toggle
// (`setOpen(!open)`), as a copy (`new Set(selected)`), in a listener an effect adds once, in a class
// (`this.setState({ items: [...this.state.items, x] })`) and in a Zustand action that takes `get()` before the wait.
import { finding } from '../findings.mjs';
import { walk, unwrap, isFunction, isReference, position, keyName, thisMember } from '../parse.mjs';
import { findOwner, topLevelFunctions, reactFields } from '../machine.mjs';
import { fieldOf, setterCall, ownerNames, scopeOf } from '../lint.mjs';
import { deferred } from '../writes.mjs';
import { guardedByRun, runsNow, nameOf } from '../pins.mjs';
import { shadowedIdentifiers } from '../scope.mjs';
import { evidenceOf } from '../usages.mjs';

/** @typedef {import('../parse.mjs').Node} Node */
/** @typedef {{ field: string, node: Node, parents: Node[], top: Node | null }} Ref */

const RULE = 'sm/stale-closure';
const EFFECTS = new Set(['useEffect', 'useLayoutEffect', 'useInsertionEffect']);

/** @param {Node | undefined} call */
function calleeName(call) {
  const c = unwrap(call?.callee);
  return c?.type === 'Identifier' ? c.name : c?.type === 'MemberExpression' && !c.computed ? c.property?.name ?? null : null;
}

/** A statement that leaves its function or loop. @param {Node | undefined} s */
const leaves = (s) => !!s && ['ReturnStatement', 'ThrowStatement', 'ContinueStatement', 'BreakStatement'].includes(s.type);

/**
 * True when control cannot go from an await to a node: they sit in the two arms of one `if` or `?:`, or the await sits
 * in a `return`, or in a block that ends by leaving, that does not hold the node.
 * @param {Node[]} chain the await's parents inside its function @param {Node} wait @param {Node} node
 */
function apart(chain, wait, node) {
  const holds = (/** @type {Node | null | undefined} */ box, /** @type {Node} */ n) => !!box && n.start >= box.start && n.end <= box.end;
  return chain.some(p => {
    if (holds(p, node)) return (p.type === 'IfStatement' || p.type === 'ConditionalExpression') && ((holds(p.consequent, wait) && holds(p.alternate, node)) || (holds(p.alternate, wait) && holds(p.consequent, node)));
    return leaves(p) || (p.type === 'BlockStatement' && leaves(p.body[p.body.length - 1]));
  });
}

/** The first await of `fn`'s own body that ends before `node` and that control can pass on its way there. @param {Node} fn @param {Node} node */
function firstAwait(fn, node) {
  /** @type {Node | null} */
  let hit = null;
  walk(fn.body, (n, parents) => {
    if (hit || isFunction(n)) return false;
    if (n.type === 'AwaitExpression' && n.end <= node.start && !apart(parents, n, node)) hit = n;
  });
  return hit;
}

/** Calls that keep a callback and run it on every event, long after the render that made it. */
const LISTENS = new Set(['addEventListener', 'subscribe', 'on']);

/** @typedef {{ name: string, call: Node, parents: Node[] }} Listen a function handed to a listener call by name */

/** The effect call a chain sits in, when it has a dependency list. @param {Node[]} parents */
const effectOf = (parents) => parents.find(p => p.type === 'CallExpression' && EFFECTS.has(calleeName(p) ?? '') && unwrap(p.arguments[1])?.type === 'ArrayExpression') ?? null;

/** True when an effect's dependency list names one of `names`. @param {Node} effect @param {(string | null)[]} names */
function depends(effect, names) {
  let hit = false;
  walk(unwrap(effect.arguments[1]), (u) => { if (u.type === 'Identifier' && names.includes(u.name)) hit = true; });
  return hit;
}

/**
 * The listener call that keeps `f`, when an effect with a dependency list makes it: `f` written in the call
 * (`window.addEventListener('keydown', e => …)`, `socket.on('message', m => …)`) or handed to it by name.
 * @param {Node} f @param {Node[]} before @param {Listen[]} listens
 * @returns {{ by: string, effect: Node, name: string | null } | null}
 */
function listenerOf(f, before, listens) {
  const call = before[before.length - 1];
  if (call?.type === 'CallExpression' && call.arguments.includes(f) && LISTENS.has(calleeName(call) ?? '') && (calleeName(call) === 'addEventListener' || unwrap(call.callee)?.type === 'MemberExpression')) {
    const effect = effectOf(before);
    return effect ? { by: /** @type {string} */ (calleeName(call)), effect, name: null } : null;
  }
  const name = nameOf(f, [...before, f]);
  if (!name || name.startsWith('this.')) return null;
  for (const l of listens) {
    const effect = l.name === name ? effectOf(l.parents) : null;
    if (effect) return { by: /** @type {string} */ (calleeName(l.call)), effect, name };
  }
  return null;
}

/**
 * The wait a node runs after: the function it waits in (past callbacks that run where they are written), and either
 * the await before it or the later call (`setTimeout`, `.then`) that runs the function. With `listens`, a listener an
 * effect adds counts too (the set shape only).
 * @param {Node} node @param {Node[]} parents @param {Listen[] | null} [listens]
 * @returns {{ fn: Node, wait: Node | null, by: string | null, listen?: { effect: Node, name: string | null } } | null}
 */
function waitOf(node, parents, listens = null) {
  for (let i = parents.length - 1; i >= 1; i--) {
    const f = parents[i];
    if (!isFunction(f)) continue;
    const before = parents.slice(0, i);
    if (runsNow(f, before)) continue;
    if (deferred(f, before)) return { fn: f, wait: null, by: calleeName(before[before.length - 1]) };
    const a = f.async ? firstAwait(f, node) : null;
    if (a) return { fn: f, wait: a, by: null };
    const l = listens ? listenerOf(f, before, listens) : null;
    return l ? { fn: f, wait: null, by: l.by, listen: l } : null;
  }
  return null;
}

/**
 * True when an old value is carried into the new one at this read: it is spread, a method is called on it, it is
 * copied (`new Set(old)`), or, with `box`, it is flipped (`!old` as the whole value).
 * @param {Node} node the read @param {Node[]} parents @param {Node | null} [box] the value handed to the setter
 */
function mergedAt(node, parents, box = null) {
  let i = parents.length - 1;
  while (i >= 0 && unwrap(parents[i]) === node && parents[i] !== node) i--;   // `(old as T[])`
  const up = parents[i], call = parents[i - 1];
  if (!up) return false;
  if (up.type === 'SpreadElement') return true;
  if (up.type === 'MemberExpression' && unwrap(up.object) === node && call?.type === 'CallExpression' && unwrap(call.callee) === up) return true;
  if (up.type === 'NewExpression' && unwrap(up.arguments[0]) === node && ['Set', 'Map'].includes(unwrap(up.callee)?.name)) return true;
  return !!box && up === box && up.type === 'UnaryExpression' && up.operator === '!';
}

/** How a wait is named in a message. @param {{ wait: Node | null, by: string | null, listen?: object }} w @param {(n: Node) => number} at */
function waitWords(w, at) {
  if (w.wait) return `the await on line ${at(w.wait)}`;
  if (w.listen) return `the \`${w.by}\` that keeps this function`;
  return w.by === 'setTimeout' || w.by === 'setInterval' || w.by === 'requestIdleCallback' ? `the \`${w.by}\`` : `the promise's \`.${w.by}\``;
}

/** True under an effect that names `field` in its dependencies: it runs again, with the new value, when the field changes. @param {Node[]} parents @param {string} field */
function rerunsOn(parents, field) {
  return parents.some(p => {
    if (p.type !== 'CallExpression' || !EFFECTS.has(calleeName(p) ?? '')) return false;
    const deps = unwrap(p.arguments[1]);
    let hit = false;
    if (deps?.type === 'ArrayExpression') walk(deps, (u) => { if (u.type === 'Identifier' && u.name === field) hit = true; });
    return hit;
  });
}

/** A prop that is a callback, or never data: reading it late is not acting on old data. */
const NOT_VALUE = /^(on[A-Z]|handle[A-Z]|set[A-Z]|children$|className$|style$|ref$|key$|t$)/;

/**
 * A prop read after a wait (spec 21.4): it counts like state when a file that renders the component passes its own
 * state for it, so the value can change while the wait is out. Advice, like a state's `read`.
 * @param {string} file @param {any} parsed @param {string} name @param {Node} fnNode @param {any} usages @param {any[]} out
 */
function staleProps(file, parsed, name, fnNode, usages, out) {
  if (!usages || !/^[A-Z]/.test(name) || !/\.[jt]sx$/.test(file)) return;
  const p = fnNode.params?.[0]?.type === 'AssignmentPattern' ? fnNode.params[0].left : fnNode.params?.[0];
  if (p?.type !== 'ObjectPattern') return;
  /** local name → the prop's name @type {Map<string, string>} */
  const props = new Map();
  for (const q of p.properties) {
    const local = q.type === 'Property' ? (q.value?.type === 'AssignmentPattern' ? q.value.left : q.value) : null;
    const key = q.type === 'Property' && !q.computed ? q.key?.name : null;
    if (key && local?.type === 'Identifier' && !NOT_VALUE.test(key)) props.set(local.name, key);
  }
  if (!props.size) return;
  const shadowed = shadowedIdentifiers(fnNode, new Set(props.keys()));
  /** @type {Ref[]} */
  const reads = [];
  walk(fnNode, (n, parents) => {
    if (n.type !== 'Identifier' || !props.has(n.name) || shadowed.has(n) || parents.length < 2 || !isReference(n, parents[parents.length - 1])) return;
    if (n.start >= p.start && n.end <= p.end) return;
    reads.push({ field: n.name, node: n, parents: [...parents], top: parents.slice(1).find(isFunction) ?? null });
  });
  const at = (/** @type {Node} */ n) => position(parsed.lines, n.start).line;
  const told = new Set();
  for (const r of reads) {
    const top = r.top;
    if (!top || told.has(`${top.start}|${r.field}`)) continue;
    const w = waitOf(r.node, r.parents);
    if (!w) continue;
    told.add(`${top.start}|${r.field}`);
    const from = w.wait ? w.wait.end : w.fn.start;
    // used before the wait too: one snapshot carried through on purpose; called: a callback, not data
    if (reads.some(o => o.field === r.field && o.top === top && o.node.start < from)) continue;
    const up = r.parents[r.parents.length - 1];
    if (up?.type === 'CallExpression' && unwrap(up.callee) === r.node) continue;
    if (rerunsOn(r.parents, r.field) || guardedByRun(r, w.fn)) continue;
    const hits = usages.live(name, props.get(r.field), 'state');
    if (!hits.length) continue;
    const { chain } = hits[0];
    const topSite = chain[chain.length - 1];
    const waitText = w.wait ? `the await on line ${at(w.wait)}` : w.by === 'setTimeout' || w.by === 'setInterval' || w.by === 'requestIdleCallback' ? `the \`${w.by}\`` : `the promise's \`.${w.by}\``;
    out.push({ ...finding({ rule: RULE, level: 'advice', file, lines: parsed.lines, node: r.node, machine: null, scope: name, detail: `prop:${r.field}`,
      message: `\`${r.field}\` is read on line ${at(r.node)}, after ${waitText}, but it is the prop from the render that made this function: ${topSite.parent ? `\`${topSite.parent}\` ` : ''}(${topSite.file}:${topSite.line}) passes its own state for it, so if that state changes while the wait is out, the code after the wait still acts on the old \`${r.field}\`, not the one on screen.`,
      fix: `Read it from a ref that is kept current (\`${r.field}Ref.current\`), or take it before the wait and pass it on as an argument, so the old value is used on purpose.` }), evidence: chain.map(evidenceOf), _prop: true });
  }
}

/**
 * The set shape in a class component. With a local taken from `this.state` before the wait (`const { items } =
 * this.state; await …; this.setState({ items: [...items, x] })`) it is the same bug as in a function, and an error.
 * `this.setState({ items: [...this.state.items, x] })` after a wait reads the state of that moment, so only a change
 * not applied yet is lost (two answers in one tick): advice, `detail` `class:<state>` (0 real of 3 read, spec 21.3.2).
 * The updater form (`this.setState(s => …)`) is never reported.
 * @param {string} file @param {any} parsed @param {any[]} out
 */
function classSets(file, parsed, out) {
  const at = (/** @type {Node} */ n) => position(parsed.lines, n.start).line;
  walk(parsed.program, (cls, above) => {
    if (cls.type !== 'ClassDeclaration' && cls.type !== 'ClassExpression') return;
    const holder = above[above.length - 1];
    const name = cls.id?.name ?? (holder?.type === 'VariableDeclarator' && holder.id?.type === 'Identifier' ? holder.id.name : 'default');
    /** a local taken from `this.state`: local name → { key, fn } @type {{ name: string, key: string, decl: Node }[]} */
    const taken = [];
    /** @type {{ node: Node, parents: Node[] }[]} */
    const calls = [];
    walk(cls.body, (n, parents) => {
      if (n.type === 'VariableDeclarator' && n.init) {
        const init = unwrap(n.init);
        if (n.id?.type === 'ObjectPattern' && thisMember(init) === 'state') {
          for (const q of n.id.properties) if (q.type === 'Property' && !q.computed && q.value?.type === 'Identifier' && keyName(q.key)) taken.push({ name: q.value.name, key: /** @type {string} */ (keyName(q.key)), decl: n });
        } else if (n.id?.type === 'Identifier' && init?.type === 'MemberExpression' && !init.computed && thisMember(init.object) === 'state' && keyName(init.property)) taken.push({ name: n.id.name, key: /** @type {string} */ (keyName(init.property)), decl: n });
      }
      if (n.type === 'CallExpression' && thisMember(n.callee) === 'setState' && unwrap(n.arguments[0])?.type === 'ObjectExpression') calls.push({ node: n, parents: [...above, cls, ...parents] });
    }, []);
    const told = new Set();
    for (const c of calls) {
      if (c.parents.some(p => p.type === 'CatchClause')) continue;
      const w = waitOf(c.node, c.parents);
      if (!w || w.by === 'catch' || guardedByRun(c, w.fn)) continue;
      const member = c.parents.find(p => p.type === 'MethodDefinition' || p.type === 'PropertyDefinition');
      const method = member ? keyName(member.key, member.computed) : null;
      for (const prop of unwrap(c.node.arguments[0]).properties) {
        const key = prop.type === 'Property' ? keyName(prop.key, prop.computed) : null;
        if (!key || !prop.value || told.has(`${member?.start}|${key}`)) continue;
        const box = unwrap(prop.value);
        /** @type {'old' | 'now' | null} */
        let merged = null;
        // taken before the wait: ahead of the await, or outside the callback that runs later
        const old = (/** @type {Node} */ decl) => !!member && decl.start >= member.start && (w.wait ? decl.end <= w.wait.start : decl.end <= w.fn.start);
        walk(prop.value, (u, ps) => {
          const whole = [prop, ...ps];
          const direct = u.type === 'MemberExpression' && !u.computed && keyName(u.property) === key && thisMember(u.object) === 'state';
          const local = u.type === 'Identifier' && isReference(u, whole[whole.length - 1]) ? taken.find(t => t.name === u.name && t.key === key && !!member && t.decl.start >= member.start && t.decl.end <= c.node.start) : null;
          if (!(direct || local) || !mergedAt(u, whole, box)) return;
          if (local && old(local.decl)) merged = 'old';
          else merged ??= 'now';
        }, []);
        if (!merged) continue;
        told.add(`${member?.start}|${key}`);
        out.push(finding({ rule: RULE, level: merged === 'old' ? 'error' : 'advice', file, lines: parsed.lines, node: c.node, machine: null, scope: method ? `${name}.${method}` : name, detail: `${merged === 'old' ? 'set' : 'class'}:${key}`,
          message: merged === 'old'
            ? `\`this.setState(…)\` on line ${at(c.node)} runs after ${waitWords(w, at)} and works out the next \`${key}\` from the one taken from \`this.state\` before the wait: a change to \`${key}\` made while it waited (a second click, another answer) is overwritten.`
            : `\`this.setState(…)\` on line ${at(c.node)} runs after ${waitWords(w, at)} and works out the next \`${key}\` from \`this.state.${key}\`: \`setState\` is applied later, so a change to \`${key}\` that is not applied yet (another answer in the same tick) is overwritten.`,
          fix: `Use the updater form, which gets the current state: \`this.setState(state => ({ ${key}: … state.${key} … }))\`.` }));
      }
    }
  });
}

/**
 * The set shape in a Zustand store (`create((set, get) => ({ … }))`): an action takes a value from `get()`, waits, and
 * then writes the state from that value (`const { items } = get(); const r = await load(); set({ items: [...items, r] })`).
 * What another action wrote while it waited is overwritten; `set(state => …)` and a fresh `get()` after the wait are not.
 * @param {string} file @param {any} parsed @param {any[]} out
 */
function storeSets(file, parsed, out) {
  const at = (/** @type {Node} */ n) => position(parsed.lines, n.start).line;
  const param = (/** @type {Node | undefined} */ p) => (p?.type === 'AssignmentPattern' ? p.left : p)?.name;
  const isGet = (/** @type {Node | null | undefined} */ n) => n?.type === 'CallExpression' && unwrap(n.callee)?.type === 'Identifier' && unwrap(n.callee).name === 'get' && !n.arguments.length;
  walk(parsed.program, (maker, above) => {
    if (!isFunction(maker) || param(maker.params?.[0]) !== 'set' || param(maker.params?.[1]) !== 'get' || above[above.length - 1]?.type !== 'CallExpression') return;
    const holder = above.find(p => p.type === 'VariableDeclarator' && p.id?.type === 'Identifier');
    const store = holder?.id.name ?? 'store';
    /** @type {{ name: string, key: string, decl: Node }[]} */
    const taken = [];
    /** @type {{ node: Node, parents: Node[] }[]} */
    const calls = [];
    walk(maker.body, (n, parents) => {
      if (n.type === 'VariableDeclarator' && n.init) {
        const init = unwrap(n.init);
        if (n.id?.type === 'ObjectPattern' && isGet(init)) {
          for (const q of n.id.properties) if (q.type === 'Property' && !q.computed && q.value?.type === 'Identifier' && keyName(q.key)) taken.push({ name: q.value.name, key: /** @type {string} */ (keyName(q.key)), decl: n });
        } else if (n.id?.type === 'Identifier' && init?.type === 'MemberExpression' && !init.computed && isGet(unwrap(init.object)) && keyName(init.property)) taken.push({ name: n.id.name, key: /** @type {string} */ (keyName(init.property)), decl: n });
      }
      if (n.type === 'CallExpression' && unwrap(n.callee)?.type === 'Identifier' && unwrap(n.callee).name === 'set' && unwrap(n.arguments[0])?.type === 'ObjectExpression') calls.push({ node: n, parents: [...above, maker, ...parents] });
    }, []);
    const told = new Set();
    for (const c of calls) {
      if (c.parents.some(p => p.type === 'CatchClause')) continue;
      const w = waitOf(c.node, c.parents);
      if (!w || w.by === 'catch' || guardedByRun(c, w.fn)) continue;
      const i = c.parents.indexOf(maker);
      const action = c.parents.slice(i + 1).find(p => p.type === 'Property' && p.value && isFunction(unwrap(p.value)));
      const actionName = action ? keyName(action.key, action.computed) : null;
      // taken before the wait: ahead of the await, or outside the callback that runs later
      const old = (/** @type {Node} */ decl) => (w.wait ? decl.end <= w.wait.start : decl.end <= w.fn.start) && (!action || decl.start >= action.start);
      for (const prop of unwrap(c.node.arguments[0]).properties) {
        const key = prop.type === 'Property' ? keyName(prop.key, prop.computed) : null;
        if (!key || !prop.value || told.has(`${action?.start}|${key}`)) continue;
        const box = unwrap(prop.value);
        let merged = false;
        walk(prop.value, (u, ps) => {
          const whole = [prop, ...ps];
          if (u.type === 'Identifier' && isReference(u, whole[whole.length - 1]) && taken.some(t => t.name === u.name && t.key === key && old(t.decl)) && mergedAt(u, whole, box)) merged = true;
        }, []);
        if (!merged) continue;
        told.add(`${action?.start}|${key}`);
        out.push(finding({ rule: RULE, level: 'error', file, lines: parsed.lines, node: c.node, machine: null, scope: actionName ? `${store}.${actionName}` : store, detail: `set:${key}`,
          message: `\`set(…)\` on line ${at(c.node)} runs after ${waitWords(w, at)} and works out the next \`${key}\` from the one \`get()\` gave before the wait: what another action wrote to \`${key}\` while it waited is overwritten.`,
          fix: `Use the functional form, which gets the current state: \`set(state => ({ ${key}: … state.${key} … }))\`; or call \`get()\` again after the wait.` }));
      }
    }
  });
}

/**
 * @param {string} file @param {any} parsed @param {any[]} machines @param {any} facts
 * @param {any} [usages] how the files that render a component of this file use it (spec 21.4)
 * @returns {any[]} findings
 */
export function staleAfterAwait(file, parsed, machines, facts, usages = null) {
  void machines; void facts;
  /** @type {any[]} */
  const out = [];
  classSets(file, parsed, out);
  storeSets(file, parsed, out);
  for (const [name, fnNode] of topLevelFunctions(parsed.program)) {
    staleProps(file, parsed, name, fnNode, usages, out);
    if (!reactFields(fnNode)) continue;
    const owner = /** @type {import('../machine.mjs').Owner} */ (findOwner(parsed.program, 'module', name));
    const react = owner?.react;
    if (!react?.state.size) continue;
    const ctx = { isClass: false, owner, shadowed: shadowedIdentifiers(owner.node, ownerNames(owner)) };
    const declares = (/** @type {Node} */ n) => [...react.state.values()].some(s => n.start >= s.decl.start && n.end <= s.decl.id.end);
    /** @type {Ref[]} */
    const reads = [], setterRefs = [];
    /** @type {(Ref & { value: Node | null })[]} */
    const sets = [];
    /** @type {(Ref & { fn: Node, param: string })[]} */
    const applied = [];
    /** `const next = …` @type {{ name: string, decl: Node, init: Node }[]} */
    const locals = [];
    /** @type {Listen[]} */
    const listens = [];
    walk(owner.node, (n, parents) => {
      const top = parents.slice(1).find(isFunction) ?? null;
      const up = parents[parents.length - 1];
      if (n.type === 'VariableDeclarator' && n.id?.type === 'Identifier' && n.init && up?.kind === 'const') locals.push({ name: n.id.name, decl: n, init: n.init });
      if (n.type === 'CallExpression' && LISTENS.has(calleeName(n) ?? '') && (calleeName(n) === 'addEventListener' || unwrap(n.callee)?.type === 'MemberExpression')) {
        for (const a of n.arguments) if (unwrap(a)?.type === 'Identifier') listens.push({ name: unwrap(a).name, call: n, parents: [...parents] });
      }
      if (n.type === 'Identifier' && isReference(n, up) && !ctx.shadowed.has(n) && !declares(n)) {
        if (react.state.has(n.name) && fieldOf(ctx, n) === n.name) reads.push({ field: n.name, node: n, parents: [...parents], top });
        else if (react.setters.has(n.name)) setterRefs.push({ field: /** @type {string} */ (react.setters.get(n.name)), node: n, parents: [...parents], top });
      }
      const sc = setterCall(ctx, n);
      if (sc && !sc.prev && !(sc.value && isFunction(sc.value))) sets.push({ field: sc.field, value: sc.value, node: n, parents: [...parents], top });
      // a caller's updater run on the captured state: `value(stored)` where `value` is a parameter
      if (n.type === 'CallExpression' && unwrap(n.callee)?.type === 'Identifier' && n.arguments.length === 1) {
        const arg = unwrap(n.arguments[0]), callee = unwrap(n.callee);
        const fn = parents.slice(1).reverse().find(p => isFunction(p) && p.params?.some((/** @type {Node} */ q) => (q.type === 'AssignmentPattern' ? q.left : q)?.name === callee.name));
        if (fn && arg?.type === 'Identifier' && react.state.has(arg.name) && fieldOf(ctx, arg) === arg.name && !ctx.shadowed.has(arg)) applied.push({ field: arg.name, node: n, parents: [...parents], top, fn, param: callee.name });
      }
    });
    const at = (/** @type {Node} */ n) => position(parsed.lines, n.start).line;
    const inside = (/** @type {Node} */ n, /** @type {Node} */ box) => n.start >= box.start && n.end <= box.end;
    const setterOf = (/** @type {string} */ f) => react.state.get(f)?.setter ?? 'set';
    const waitText = (/** @type {{ wait: Node | null, by: string | null }} */ w) => waitWords(w, at);
    const report = (/** @type {Ref} */ r, /** @type {string} */ kind, /** @type {string} */ message, /** @type {string} */ fix) =>
      out.push(finding({ rule: RULE, level: kind === 'read' ? 'advice' : 'error', file, lines: parsed.lines, node: r.node, machine: null, scope: scopeOf(ctx, r.parents), detail: `${kind}:${r.field}`, message, fix }));
    /** @type {Set<string>} one finding for a state in a handler */
    const told = new Set();
    const once = (/** @type {Ref} */ r) => { const k = `${r.top?.start}|${r.field}`; if (told.has(k)) return false; told.add(k); return true; };

    // ── updater: `value(stored)` handed to the state's own setter
    for (const a of applied) {
      if (!sets.some(s => s.field === a.field && inside(s.node, a.fn)) || waitOf(a.node, a.parents) || !once(a)) continue;
      const s = setterOf(a.field);
      report(a, 'updater',
        `\`${a.param}(${a.field})\` works out the next value from the \`${a.field}\` of the render that made this function: two calls before the next render both start from the same value, and the first change is lost.`,
        `Hand the updater to the setter, which runs it on the current value: \`${s}(prev => ${a.param}(prev))\`; or keep the latest value in a ref and read it from there.`);
    }

    // ── set: the next value worked out from the captured one, after a wait. Reported where the old value is merged
    // into the new one (a spread, `items.concat(…)`), so what others added is lost, or a timer counts from it. A
    // `catch` that puts the old value back, and `setX(x)`, use the old value on purpose.
    const timers = new Set(['setTimeout', 'setInterval']);
    for (const s of sets) {
      let value = s.value;
      if (!value || (value.type === 'Identifier' && value.name === s.field) || s.parents.some(p => p.type === 'CatchClause')) continue;
      /** @type {ReturnType<typeof waitOf> | undefined} */
      let w;
      if (value.type === 'Identifier' && !react.state.has(value.name)) {
        // one step away: `const next = [...items, x]; setItems(next)`, where `next` is made after the wait
        w = waitOf(s.node, s.parents, listens);
        if (!w) continue;
        const fn = w.fn, from = w.wait ? w.wait.end : fn.start, name = value.name;
        const local = locals.find(l => l.name === name && l.decl.start >= from && l.decl.end <= s.node.start && inside(l.decl, fn));
        if (!local) continue;
        value = local.init;
      }
      const box = value;
      const mine = reads.filter(r => r.field === s.field && inside(r.node, box));
      if (!mine.length) continue;
      w ??= waitOf(s.node, s.parents, listens);
      if (!w || w.by === 'catch') continue;   // `.catch(() => setX({ ...x }))` puts the old value back too
      // a listener made again when the state changes (its effect names the state, or the function) holds the new value
      if (w.listen && depends(w.listen.effect, [s.field, w.listen.name])) continue;
      const merged = mine.some(r => mergedAt(r.node, r.parents, box));
      if (!(merged || timers.has(w.by ?? '')) || rerunsOn(s.parents, s.field) || guardedByRun(s, w.fn) || !once(s)) continue;
      const set = setterOf(s.field);
      report(s, 'set',
        `\`${set}(…)\` on line ${at(s.node)} runs after ${waitText(w)} and works out the next value from the \`${s.field}\` of the render that made this function: a change to \`${s.field}\` made while it waited (a second click, another handler) is overwritten.`,
        `Use the functional form, which gets the current value: \`${set}(prev => …)\`.`);
    }

    // ── read: a state first looked at after the wait, while another handler can set it
    for (const r of reads) {
      if (!r.top || told.has(`${r.top.start}|${r.field}`)) continue;
      const w = waitOf(r.node, r.parents);
      if (!w) continue;
      const top = r.top;
      const from = w.wait ? w.wait.end : w.fn.start;
      // the function already worked with this value before the wait: it carries one snapshot through, on purpose
      if (reads.some(o => o.field === r.field && o.top === top && o.node.start < from)) { told.add(`${top.start}|${r.field}`); continue; }
      // the function sets it itself: what it reads next is its own business (and `set` above)
      if (setterRefs.some(o => o.field === r.field && o.top === top)) continue;
      const other = setterRefs.find(o => o.field === r.field && o.top !== top);
      if (!other || rerunsOn(r.parents, r.field) || guardedByRun(r, w.fn) || !once(r)) continue;
      report(r, 'read',
        `\`${r.field}\` is read on line ${at(r.node)}, after ${waitText(w)}, but it is the value from the render that made this function: if \`${setterOf(r.field)}\` (line ${at(other.node)}) changes it while the wait is out, the code after the wait still acts on the old \`${r.field}\`, not the one on screen.`,
        `Read it from a ref that is kept current (\`${r.field}Ref.current\`), or take it before the wait and pass it on as an argument, so the old value is used on purpose.`);
    }
  }
  return out;
}
