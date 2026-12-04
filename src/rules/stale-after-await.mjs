// @ts-check
// sm/stale-closure (spec 21.3.2): a function keeps the state of the render that made it. When it waits (an await, a
// timer, a promise's callback) and reads that state afterwards, the state on screen may have moved on. Three shapes,
// built from the mined fixes in bench/recall (class `stale-closure`):
//   set      `setItems([...items, r])` after a wait: the next value is worked out from the old one, so a change made
//            while it waited is overwritten (the functional form `setItems(prev => …)` never is)
//   read     a state first looked at after the wait, while another handler can set it: the code acts on the old value
//   updater  a caller's updater run on the captured state (`value(stored)` in a hook's own setter): two calls before the
//            next render both start from the same value (Outline `usePersistedState`)
import { finding } from '../findings.mjs';
import { walk, unwrap, isFunction, isReference, position } from '../parse.mjs';
import { findOwner, topLevelFunctions, reactFields } from '../machine.mjs';
import { fieldOf, setterCall, ownerNames, scopeOf } from '../lint.mjs';
import { deferred } from '../writes.mjs';
import { guardedByRun, runsNow } from '../pins.mjs';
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

/**
 * The wait a node runs after: the function it waits in (past callbacks that run where they are written), and either
 * the await before it or the later call (`setTimeout`, `.then`) that runs the function.
 * @param {Node} node @param {Node[]} parents @returns {{ fn: Node, wait: Node | null, by: string | null } | null}
 */
function waitOf(node, parents) {
  for (let i = parents.length - 1; i >= 1; i--) {
    const f = parents[i];
    if (!isFunction(f)) continue;
    const before = parents.slice(0, i);
    if (runsNow(f, before)) continue;
    if (deferred(f, before)) return { fn: f, wait: null, by: calleeName(before[before.length - 1]) };
    const a = f.async ? firstAwait(f, node) : null;
    return a ? { fn: f, wait: a, by: null } : null;
  }
  return null;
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
 * @param {string} file @param {any} parsed @param {any[]} machines @param {any} facts
 * @param {any} [usages] how the files that render a component of this file use it (spec 21.4)
 * @returns {any[]} findings
 */
export function staleAfterAwait(file, parsed, machines, facts, usages = null) {
  void machines; void facts;
  /** @type {any[]} */
  const out = [];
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
    walk(owner.node, (n, parents) => {
      const top = parents.slice(1).find(isFunction) ?? null;
      const up = parents[parents.length - 1];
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
    const waitText = (/** @type {{ wait: Node | null, by: string | null }} */ w) => w.wait ? `the await on line ${at(w.wait)}` : w.by === 'setTimeout' || w.by === 'setInterval' || w.by === 'requestIdleCallback' ? `the \`${w.by}\`` : `the promise's \`.${w.by}\``;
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
      const value = s.value;
      if (!value || (value.type === 'Identifier' && value.name === s.field) || s.parents.some(p => p.type === 'CatchClause')) continue;
      const mine = reads.filter(r => r.field === s.field && inside(r.node, value));
      if (!mine.length) continue;
      const w = waitOf(s.node, s.parents);
      if (!w || w.by === 'catch') continue;   // `.catch(() => setX({ ...x }))` puts the old value back too
      const merged = mine.some(r => {
        const up = r.parents[r.parents.length - 1], call = r.parents[r.parents.length - 2];
        return up?.type === 'SpreadElement' || (up?.type === 'MemberExpression' && unwrap(up.object) === r.node && call?.type === 'CallExpression' && unwrap(call.callee) === up);
      });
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
