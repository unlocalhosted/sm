// @ts-check
// Where a write is pinned: the helpers that say what the code around a function tells about the state it runs in.
// One copy, used by the machine test of spec 18.3 (`historyOf`, src/implicit.mjs: yes or no) and by the write-site walk
// of spec 13.4 (`entryKnowledge`, src/writes.mjs: which states). Nothing here reports a finding.
//
//   deferred(fn, parents)        a timer's or an answer's callback: it runs later, with an old render's values (18.2)
//   handedOn(fn, parents)        any callback that runs later (deferred, or handed to a call that is not in NOW)
//   runsNow(fn, parents)         a callback its call runs at once (`items.map(…)`, `useMemo(…)`), or a function called
//                                where it is written
//   nameOf(fn, parents)          the name a function is held by, or null
//   refsOf(root)                 every reference to a name under `root`, with its parents
//   guardedBy(ctx, owner)        → (node, parents, name): does the node run only while `name` passed a test of itself
//   guardedByRun(w, fn)          a write under a test that asks whether this run is still the current one
//   waiterOf(chain)              the function a late write waits in, when the write is an answer's step (not a timer's)
import { armOf } from './schemas.mjs';
import { walk, unwrap, isFunction, keyName, isReference } from './parse.mjs';
import { fieldOf } from './lint.mjs';

/** @typedef {import('./parse.mjs').Node} Node */
/** @typedef {import('./machine.mjs').Owner} Owner */

// callbacks that run later; a frame or a microtask runs within the same frame, so the value it reads is old only in
// theory, and is not counted (18.2)
const LATER = new Set(['setTimeout', 'setInterval', 'requestIdleCallback']);

/** Calls that run a callback now, for each item: a callback given to one of these is no later step. */
export const NOW = new Set(['map', 'forEach', 'filter', 'reduce', 'some', 'every', 'find', 'findIndex', 'flatMap', 'sort', 'useMemo', 'useCallback', 'flushSync', 'startTransition',
  // MobX and signal batching: the callback runs at once (\`runInAction(() => { this.status = 'ready' })\` after an await is that
  // function's own write)
  'runInAction', 'transaction', 'untracked', 'batch']);

/** The name a call is made by (`f(…)`: `f`; `a.f(…)`: `f`), or null. @param {Node | undefined} call */
function calleeName(call) {
  const c = unwrap(call?.callee);
  return c?.type === 'Identifier' ? c.name : c?.type === 'MemberExpression' && !c.computed ? c.property?.name ?? null : null;
}

/**
 * True when a function is a callback that runs later, with the values of the render that made it (spec 18.2): an argument
 * of `setTimeout`, `setInterval`, `requestIdleCallback`, or of `.then`/`.catch`/`.finally`.
 * @param {Node} fn @param {Node[]} parents
 */
export function deferred(fn, parents) {
  const call = parents[parents.length - 1];
  if (call?.type !== 'CallExpression' || !call.arguments.includes(fn)) return false;
  const c = unwrap(call.callee);
  const name = calleeName(call);
  if (!name) return false;
  if (LATER.has(name)) return true;
  return c.type === 'MemberExpression' && ['then', 'catch', 'finally'].includes(name);
}

/**
 * A callback that runs later: a timer's or an answer's (`deferred`), or one handed to any other call, such as an app's own
 * timer helper (`after(300, () => setPhase('fill'))`) or a player's event (`p.on('ended', …)`); a callback that runs
 * now, for each item, is not one. @param {Node} fn @param {Node[]} parents
 */
export function handedOn(fn, parents) {
  if (deferred(fn, parents)) return true;
  const call = parents[parents.length - 1];
  if (call?.type !== 'CallExpression' || !call.arguments.includes(fn)) return false;
  const name = calleeName(call);
  return !!name && !NOW.has(name);
}

/**
 * True when the function runs where it is written, before the code around it goes on: a callback of a call in `NOW`
 * that is not kept for later (`useCallback` keeps it), or a function called on the spot (`(() => { … })()`).
 * @param {Node} fn @param {Node[]} parents
 */
export function runsNow(fn, parents) {
  let i = parents.length - 1;
  while (i >= 0 && unwrap(parents[i]) !== parents[i] && unwrap(parents[i]) === fn) i--;   // `(fn)()`, `(fn as F)()`
  // a pattern-match arm runs where the match is: `Match.tag('A', arm)`, ts-pattern's `.with({ … }, arm)`, `$match`
  if (armOf(fn, parents.slice(0, i + 1))) return true;
  const call = parents[i];
  if (call?.type !== 'CallExpression') return false;
  if (unwrap(call.callee) === fn) return true;
  if (!call.arguments.includes(fn)) return false;
  const name = calleeName(call);
  return !!name && NOW.has(name) && name !== 'useCallback';
}

/** Calls that wrap a callback and hand it on to run later as it is (MobX \`action\`, \`action.bound\`). */
export const WRAPS = new Set(['action', 'bound']);

/** Calls that run their callback once, at once, before they return (a batch, not a loop). */
const ONCE = new Set(['runInAction', 'transaction', 'untracked', 'batch', 'flushSync', 'startTransition', 'unstable_batchedUpdates']);

/**
 * True when a function runs exactly once, where it is written: the callback of a batching call
 * (\`runInAction(() => { this.status = 'ready' })\`) or a function called on the spot. Its body is read as part of the
 * code around it, in order. @param {Node} fn @param {Node[]} parents
 */
export function runsOnce(fn, parents) {
  let i = parents.length - 1;
  while (i >= 0 && unwrap(parents[i]) !== parents[i] && unwrap(parents[i]) === fn) i--;
  const call = parents[i];
  if (call?.type !== 'CallExpression') return false;
  if (unwrap(call.callee) === fn) return true;
  const name = calleeName(call);
  return !!name && ONCE.has(name) && call.arguments.includes(fn);
}

/**
 * A function the code that drafts reads in place, as part of the code around it: it runs once, at once (\`runsOnce\`),
 * all of it before the call returns (not \`async\`, not a generator). A \`return\` in it leaves the callback, not its
 * caller: the reader joins what each return knew into what follows the call. Anything else is a function of its own.
 * @param {Node} fn @param {Node[]} parents
 */
export function readsInPlace(fn, parents) {
  // an arrow keeps the caller's \`this\`; a \`function\` has its own, so it is read as a function of its own
  if (fn?.type !== 'ArrowFunctionExpression' || !fn.body || fn.async || !runsOnce(fn, parents)) return false;
  // a return under a \`try\` with a \`finally\` runs the \`finally\` first: read as a function of its own
  let tricky = false;
  walk(fn.body, (n, up) => { if (tricky || (n !== fn.body && isFunction(n))) return false; if (n.type === 'ReturnStatement' && up.some(p => p.type === 'TryStatement' && p.finalizer)) tricky = true; });
  return !tricky;
}

/**
 * The name a function is held by: `function go`, `const go = () => …`, `const go = useCallback(() => …)`; a class's
 * method is `this.<name>`. Null for a function with no name of its own (an inline handler, a callback).
 * @param {Node} fn @param {Node[]} parents the chain that holds `fn` (it may go on below it)
 */
export function nameOf(fn, parents) {
  if (fn.type === 'FunctionDeclaration') return fn.id?.name ?? null;
  const i = parents.includes(fn) ? parents.indexOf(fn) : parents.length;
  let p = parents[i - 1];
  if (p?.type === 'MethodDefinition' || (p?.type === 'PropertyDefinition' && p.value === fn)) { const k = keyName(p.key, p.computed); return k ? `this.${k}` : null; }
  if (p?.type === 'CallExpression') p = parents[i - 2];
  return p?.type === 'VariableDeclarator' && p.id?.type === 'Identifier' ? p.id.name : null;
}

/**
 * Every reference to a name under `root`, each with its parents and itself last: an identifier that names a variable
 * (not where it is declared), and a class's own member named through `this` (`this.onClose`, as `this.onClose`).
 * @param {Node} root @returns {Map<string, Node[][]>}
 */
export function refsOf(root) {
  /** @type {Map<string, Node[][]>} */
  const refs = new Map();
  walk(root, (n, parents) => {
    const up = parents[parents.length - 1];
    if (n.type === 'Identifier' && isReference(n, up) && !(up?.type === 'VariableDeclarator' && up.id === n)) refs.set(n.name, [...(refs.get(n.name) ?? []), [...parents, n]]);
    // a class's own method, named through `this` (`this.onClose()`, `this.#load()`)
    if (n.type === 'MemberExpression' && !n.computed && unwrap(n.object)?.type === 'ThisExpression') {
      const k = keyName(n.property);
      if (k) refs.set(`this.${k}`, [...(refs.get(`this.${k}`) ?? []), [...parents, n]]);
    }
  });
  return refs;
}

/**
 * The yes-or-no test of spec 18.3: does a node run only while a field passed a test of itself, anywhere between the
 * node and the owner (an `if` or `?:` arm, the right of `&&`/`||`, a `switch` on it, an early `return` above it).
 * It says that the code looks at the value, not which values pass; `entryKnowledge` (src/writes.mjs) says which.
 * @param {{ isClass: boolean, owner: Owner, shadowed: Set<Node> }} ctx @param {Owner} owner
 * @returns {(node: Node, parents: Node[], name: string) => boolean}
 */
export function guardedBy(ctx, owner, aliases = new Map()) {
  const reads = (/** @type {Node | null | undefined} */ test, /** @type {string} */ name) => {
    let hit = false;
    if (test) walk(test, (u, up) => {
      if (hit || isFunction(u)) return false;
      // a name that holds the value read out of an Effect ref (`const now = yield* Ref.get(state)`) reads the field
      const f = u.type === 'Identifier' ? (isReference(u, up[up.length - 1] ?? test) ? fieldOf(ctx, u) ?? aliases.get(u.name) ?? null : null) : fieldOf(ctx, u);
      if (f === name) hit = true;
    });
    return hit;
  };
  const leaves = (/** @type {Node} */ s) => s.type === 'ReturnStatement' || s.type === 'ThrowStatement'
    || (s.type === 'BlockStatement' && s.body.some((/** @type {Node} */ x) => x.type === 'ReturnStatement' || x.type === 'ThrowStatement'));
  return (node, parents, name) => {
    for (let i = parents.length - 1; i >= 0; i--) {
      const p = parents[i], c = parents[i + 1] ?? node;
      if (p === owner.node) return false;
      // inside a pattern-match arm on the value: `Match.tag('A', () => …)`, `.with({ status: 'a' }, () => …)`, `$match`
      if (isFunction(p)) { const arm = armOf(p, parents.slice(0, i)); if (arm && reads(arm.subject, name)) return true; }
      if ((p.type === 'IfStatement' || p.type === 'ConditionalExpression') && c !== p.test && reads(p.test, name)) return true;
      if (p.type === 'LogicalExpression' && c === p.right && reads(p.left, name)) return true;
      if (p.type === 'SwitchStatement' && c !== p.discriminant && reads(p.discriminant, name)) return true;
      if (p.type === 'BlockStatement') {
        const k = p.body.indexOf(c);
        if (p.body.slice(0, k).some((/** @type {Node} */ s) => s.type === 'IfStatement' && leaves(s.consequent) && reads(s.test, name))) return true;
      }
    }
    return false;
  };
}

/** Names that ask whether this run is still wanted: a token, a cancel flag, a ref. */
const STALE = /cancel|ignore|stale|abort|active|mounted|alive|current|latest|unmount|disposed|valid|live|run|token|seq|generation|request|flight|epoch|version/i;

/** A write under a test that asks whether this run is still the current one (a token, a cancel flag, a ref). @param {{ node: Node, parents: Node[] }} w @param {Node} fn the function that waits */
export function guardedByRun(w, fn) {
  const i = w.parents.indexOf(fn);
  const inside = w.parents.slice(i + 1);
  const asks = (/** @type {Node} */ test) => {
    let hit = false;
    walk(test, (u) => {
      if (hit) return false;
      if (u.type === 'Identifier' && STALE.test(u.name)) hit = true;
      if (u.type === 'MemberExpression' && !u.computed && (u.property?.name === 'current' || u.property?.name === 'aborted')) hit = true;
    });
    return hit;
  };
  if (inside.some(p => (p.type === 'IfStatement' || p.type === 'ConditionalExpression' || p.type === 'LogicalExpression') && asks(p.type === 'LogicalExpression' ? p.left : p.test))) return true;
  // an early return on such a test before the write, in the function or a callback inside it
  let early = false;
  walk(fn, (n) => {
    if (early) return false;
    if (n.type === 'IfStatement' && n.end <= w.node.start && asks(n.test)) {
      const c = n.consequent;
      if (c.type === 'ReturnStatement' || (c.type === 'BlockStatement' && c.body.some((/** @type {Node} */ s) => s.type === 'ReturnStatement'))) early = true;
    }
  });
  return early;
}


/** The generator an Effect runs (`Effect.gen(function* () { … })`): handed to a call, but it is the code that waits. @param {Node} fn @param {Node | undefined} parent */
export function effectBody(fn, parent) {
  // a MobX \`flow\` generator (marked when the file is read) runs as one async action
  if (fn.flowFn) return true;
  if (!fn.generator || parent?.type !== 'CallExpression' || !parent.arguments.includes(fn)) return false;
  const c = unwrap(parent.callee);
  const name = c?.type === 'MemberExpression' && !c.computed ? keyName(c.property) : c?.type === 'CallExpression' ? keyName(unwrap(c.callee)?.property) : null;
  return !!name && /^(gen|fn|fnUntraced)$/.test(name);
}

/**
 * The function a late write waits in, when the write is the step of an answer: it stands after an await in its own
 * function, or in a `.then`/`.catch`/`.finally` callback (the function around the promise chain waits). Null for a
 * step of a timer, a frame or a listener: such a callback has a handle the code can clear, and is not an answer.
 * @param {Node[]} chain from the root to the write, the write last @returns {Node | null}
 */
export function waiterOf(chain) {
  // the write's own function, past any callback that runs where it is written (`flushSync(() => { … })`)
  let i = chain.length - 2;
  while (i >= 0 && !(isFunction(chain[i]) && !runsNow(chain[i], chain.slice(0, i)))) i--;
  if (i < 0) return null;
  const settles = (/** @type {number} */ j) => {
    let at = j;
    // through a wrapper that hands the callback on as it is: \`.then(action(() => …))\`
    if (WRAPS.has(calleeName(chain[at - 1]) ?? '') && chain[at - 1]?.arguments?.includes(chain[at])) at -= 1;
    const call = chain[at - 1], c = unwrap(call?.type === 'CallExpression' ? call.callee : null);
    return call?.type === 'CallExpression' && call.arguments.includes(chain[at]) && c?.type === 'MemberExpression' && ['then', 'catch', 'finally'].includes(keyName(c.property) ?? '');
  };
  if (!handedOn(chain[i], chain.slice(0, i)) || effectBody(chain[i], chain[i - 1])) return chain[i];
  if (!settles(i)) return null;
  // the function around the chain, past any further then-callbacks (`a.then(() => b.then(() => …))`)
  for (let j = i - 1; j >= 0; j--) if (isFunction(chain[j]) && !settles(j)) return handedOn(chain[j], chain.slice(0, j)) ? null : chain[j];
  return null;
}
