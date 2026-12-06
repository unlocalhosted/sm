// @ts-check
// sm/timer-leak (spec 21.3.4): a timer a component or hook starts and nothing stops. No table is needed: the timer, the
// effect that starts it and the cleanup that should end it are all in one function. Four shapes, from the mined fixes
// in bench/recall (class `timer-leak`):
//   interval  `setInterval` in an effect whose cleanup does not clear it: it ticks on after the component is gone, and
//             a second one starts each time the effect runs again
//   again     a `setTimeout` that starts its own function again, in an effect: the cleanup does not clear it, or clears
//             it while a request is out, and the answer starts the next round (Supabase LiveButton, 8bebf82)
//   spinner   a timer that shows a waiting state after a delay, started before an await that the same function puts
//             back after: it is not cleared on every way out, so it can fire after the work is done
//   unmount   a timer kept in a ref that no effect's cleanup clears, when it turns a state on (Outline useIdle, 3cc39e6)
import { finding } from '../findings.mjs';
import { walk, unwrap, isFunction, position, keyName } from '../parse.mjs';
import { topLevelFunctions, reactFields } from '../machine.mjs';
import { nameOf } from '../pins.mjs';

/** @typedef {import('../parse.mjs').Node} Node */
/** @typedef {{ call: Node, parents: Node[], timer: 'setTimeout' | 'setInterval', handle: string | null | undefined, effect: Effect | null }} Timer */
/** @typedef {{ call: Node, fn: Node, cleanups: Node[], names: Set<string>, flags: Set<string> }} Effect */

const RULE = 'sm/timer-leak';
const EFFECTS = new Set(['useEffect', 'useLayoutEffect', 'useInsertionEffect']);
const CLEAR = { setTimeout: 'clearTimeout', setInterval: 'clearInterval' };
/** A test that asks whether the component is still there. */
const GONE = /mounted|cancel|abort|disposed|destroyed|stopped/i;

/** @param {Node | undefined} call */
function calleeName(call) {
  const c = unwrap(call?.callee);
  return c?.type === 'Identifier' ? c.name : c?.type === 'MemberExpression' && !c.computed ? c.property?.name ?? null : null;
}

/** `setTimeout(…)`, `window.setInterval(…)`: the timer's name, or null. @param {Node} node @returns {'setTimeout' | 'setInterval' | null} */
function timerOf(node) {
  if (node?.type !== 'CallExpression') return null;
  const c = unwrap(node.callee);
  const name = calleeName(node);
  if (name !== 'setTimeout' && name !== 'setInterval') return null;
  if (c.type === 'Identifier') return name;
  const o = unwrap(c.object);
  return o?.type === 'Identifier' && ['window', 'globalThis', 'self'].includes(o.name) ? name : null;
}

/** How a handle is written: `id`, `timer.current`, `this.timer`; null when it is something else. @param {Node | null | undefined} node */
function handleText(node) {
  const n = unwrap(node);
  if (n?.type === 'Identifier') return n.name;
  if (n?.type === 'MemberExpression' && !n.computed) {
    const o = unwrap(n.object), k = keyName(n.property);
    if (o?.type === 'Identifier' && k) return `${o.name}.${k}`;
    if (o?.type === 'ThisExpression' && k) return `this.${k}`;
  }
  return null;
}

/**
 * Where a timer's handle goes: a name (`const id = setInterval(…)`, `timer.current = setTimeout(…)`), null when it is
 * dropped (the call is a statement), undefined when it is handed on (returned, an argument) and cannot be followed.
 * @param {Node} call @param {Node[]} parents
 */
function handleOf(call, parents) {
  let i = parents.length - 1;
  while (i >= 0 && unwrap(parents[i]) === call) i--;
  const up = parents[i];
  if (!up) return undefined;
  if (up.type === 'ExpressionStatement') return null;
  if (up.type === 'VariableDeclarator' && up.id?.type === 'Identifier') return up.id.name;
  if (up.type === 'AssignmentExpression' && up.operator === '=') return handleText(up.left) ?? undefined;
  // `() => setTimeout(…)` as a callback whose result nobody takes
  if (up.type === 'ArrowFunctionExpression' && up.body === parents[i + 1] && parents[i - 1]?.type === 'CallExpression' && parents[i - 1].arguments.includes(up)) return null;
  return undefined;
}

/** The first part of a handle: `timer.current` → `timer`. @param {string} handle */
const root = (handle) => handle.split('.')[handle.startsWith('this.') ? 1 : 0];

/** Every name used under a node. @param {Node} node @param {Set<string>} into */
function namesIn(node, into) {
  walk(node, (u) => {
    if (u.type === 'Identifier') into.add(u.name);
    if (u.type === 'MemberExpression' && !u.computed && unwrap(u.object)?.type === 'ThisExpression' && keyName(u.property)) into.add(/** @type {string} */ (keyName(u.property)));
  });
}

/** True when a test asks whether the run is still wanted: it names a flag the cleanup sets, or reads like one. @param {Node} test @param {Set<string>} flags */
function asksGone(test, flags) {
  let hit = false;
  walk(test, (u) => {
    if (u.type === 'Identifier' && (flags.has(u.name) || GONE.test(u.name))) hit = true;
    if (u.type === 'MemberExpression' && !u.computed && keyName(u.property) === 'aborted') hit = true;
  });
  return hit;
}

/**
 * @param {string} file @param {any} parsed
 * @returns {any[]} findings
 */
export function timerLeak(file, parsed) {
  /** @type {any[]} */
  const out = [];
  const at = (/** @type {Node} */ n) => position(parsed.lines, n.start).line;
  for (const [name, owner] of topLevelFunctions(parsed.program)) {
    if (!/^([A-Z]|use[A-Z0-9]|default$)/.test(name)) continue;
    /** functions of the component by name @type {Map<string, Node>} */
    const named = new Map();
    /** @type {Effect[]} */
    const effects = [];
    /** @type {Timer[]} */
    const timers = [];
    /** @type {{ node: Node, parents: Node[] }[]} */
    const asyncs = [];
    let hooks = false;
    walk(owner, (n, parents) => {
      if (isFunction(n)) {
        const own = nameOf(n, [...parents, n]);
        if (own && !own.startsWith('this.')) named.set(own, n);
        if (n.async && n !== owner) asyncs.push({ node: n, parents: [...parents] });
      }
      if (n.type !== 'CallExpression') return;
      const callee = calleeName(n);
      if (callee && /^use[A-Z]/.test(callee)) hooks = true;
      if (callee && EFFECTS.has(callee) && n.arguments[0] && isFunction(unwrap(n.arguments[0]))) effects.push({ call: n, fn: unwrap(n.arguments[0]), cleanups: [], names: new Set(), flags: new Set() });
      const timer = timerOf(n);
      if (timer) timers.push({ call: n, parents: [...parents], timer, handle: handleOf(n, parents), effect: null });
    });
    if (!hooks || !timers.length) continue;
    /** @type {Map<string, unknown>} */
    const starts = new Map();
    for (const st of reactFields(owner)?.state.values() ?? []) if (st.setter && unwrap(st.init)?.type === 'Literal') starts.set(st.setter, unwrap(st.init).value);

    // each effect's cleanup: the function it returns, and what that function names (one call deep)
    for (const e of effects) {
      const body = e.fn.body;
      if (body?.type !== 'BlockStatement') e.cleanups.push(unwrap(body));   // `useEffect(() => clearTimers, [])`, `useEffect(() => subscribe(…))`
      else walk(body, (n) => {
        if (isFunction(n)) return false;
        if (n.type === 'ReturnStatement' && n.argument) e.cleanups.push(unwrap(n.argument));
      });
      for (const c of e.cleanups) {
        const fn = c.type === 'Identifier' ? named.get(c.name) ?? c : c;
        namesIn(fn, e.names);
        walk(fn, (u) => {
          if (u.type === 'AssignmentExpression') { const t = handleText(u.left); if (t) e.flags.add(root(t)); }
          if (u.type === 'CallExpression' && calleeName(u) === 'abort') { const t = handleText(unwrap(u.callee).object); if (t) e.flags.add(root(t)); }
        });
      }
      // a function the cleanup calls (`return () => stop()`) clears for it
      for (const c of e.cleanups) {
        walk(c, (u) => {
          const fn = u.type === 'CallExpression' && unwrap(u.callee)?.type === 'Identifier' ? named.get(unwrap(u.callee).name) : null;
          if (fn && fn !== e.fn) namesIn(fn, e.names);
        });
      }
    }
    const inside = (/** @type {Node} */ n, /** @type {Node} */ box) => n.start >= box.start && n.end <= box.end;
    for (const t of timers) {
      t.effect = effects.find(e => inside(t.call, e.fn)) ?? null;
      // a handle put somewhere else (`timers.set(index, id)`, `ids.push(id)`) is cleared from there: not followed
      const h = t.handle;
      if (h && !h.includes('.')) walk(owner, (u) => { if (u.type === 'CallExpression' && !/^clear/.test(calleeName(u) ?? '') && u.arguments.some((/** @type {Node} */ a) => unwrap(a)?.type === 'Identifier' && unwrap(a).name === h)) t.handle = undefined; });
    }
    /** names any cleanup of the component uses */
    const anyCleanup = new Set(effects.flatMap(e => [...e.names]));
    /** True when a handle is named by the cleanup that should clear it: the effect's own for a local, any effect's for a ref. @param {Timer} t */
    const cleared = (t) => {
      if (!t.handle) return false;
      const r = root(t.handle);
      return (t.effect?.names.has(r) ?? false) || (t.handle.includes('.') && anyCleanup.has(r)) || (!t.effect && anyCleanup.has(r));
    };
    const told = new Set();
    const report = (/** @type {Node} */ node, /** @type {string} */ scope, /** @type {string} */ detail, /** @type {string} */ message, /** @type {string} */ fix) => {
      if (told.has(node.start)) return;
      told.add(node.start);
      out.push(finding({ rule: RULE, level: LEVEL[detail.split(':')[0]] ?? 'advice', file, lines: parsed.lines, node, machine: null, scope, detail, message, fix }));
    };

    for (const t of timers) {
      if (t.handle === undefined) continue;
      const clear = CLEAR[t.timer];
      // ── again: a function that starts itself again with setTimeout
      const again = t.timer === 'setTimeout' ? selfOf(t, named) : null;
      if (again) {
        const e = t.effect ?? effects.find(x => x.names.has(again.name) || uses(x.fn, again.name)) ?? null;
        if (!e) continue;
        const flags = new Set(effects.flatMap(x => [...x.flags]));
        const i = t.parents.indexOf(again.fn);
        const within = t.parents.slice(i + 1);
        const guarded = within.some(p => (p.type === 'IfStatement' || p.type === 'ConditionalExpression' || p.type === 'LogicalExpression') && asksGone(p.type === 'LogicalExpression' ? p.left : p.test, flags)) || leavesWhenGone(again.fn, t.call, flags);
        if (guarded) continue;
        const waits = waitBefore(again.fn, t.call, within);
        const isCleared = cleared({ ...t, effect: e });
        if (isCleared && !waits) continue;
        const h = t.handle ?? 'timer';
        report(t.call, name, `again:${again.name}`,
          isCleared && waits
            ? `\`${again.name}\` starts itself again with \`setTimeout\` on line ${at(t.call)}, after the ${waits.words} on line ${at(waits.node)}. The effect's cleanup clears \`${h}\`, but while that wait is out there is no timer to clear: when the answer comes, line ${at(t.call)} starts the next round, and it goes on after the effect has ended.`
            : `\`${again.name}\` starts itself again with \`setTimeout\` on line ${at(t.call)}, and ${e.cleanups.length ? 'the effect\'s cleanup does not clear it' : 'the effect has no cleanup'}: it goes on after the component is gone, and each new run of the effect adds another round.`,
          isCleared
            ? `Set a flag in the cleanup and ask it before starting again: \`let active = true; … if (active) ${h} = setTimeout(${again.name}, …); … return () => { active = false; clearTimeout(${h}); }\`.`
            : `Keep the handle and clear it in the cleanup: \`${h} = setTimeout(${again.name}, …)\` and \`return () => clearTimeout(${h})\`.`);
        continue;
      }
      // ── interval: setInterval in an effect, not cleared by its cleanup
      if (t.timer === 'setInterval' && t.effect) {
        if (cleared(t)) continue;
        // an interval that clears itself (a count-up that ends at its last frame) stops by its own means
        if (t.handle && clearsItself(t.call, t.handle)) continue;
        // the effect hands the work to a cleanup we cannot read (`return stop`, `return subscribe(…)`)
        if (t.effect.cleanups.some(c => !isFunction(c) && !(c.type === 'Identifier' && named.has(c.name)))) continue;
        const h = t.handle ?? 'id';
        report(t.call, name, `interval:${t.handle ?? 'dropped'}`,
          `The \`setInterval\` on line ${at(t.call)} is started in an effect, and ${t.effect.cleanups.length ? `the effect's cleanup does not clear ${t.handle ? `\`${t.handle}\`` : 'it (its handle is dropped)'}` : 'the effect has no cleanup'}: it keeps ticking after the component is gone, and each new run of the effect starts one more.`,
          `Keep the handle and clear it in the cleanup: \`const ${root(h)} = setInterval(…); return () => clearInterval(${h});\`.`);
        continue;
      }
      // ── unmount: a timer kept in a ref that no cleanup clears
      if (t.handle?.endsWith('.current') && !t.handle.startsWith('this.') && !cleared(t) && (t.timer === 'setInterval' || setsState(t.call.arguments[0], starts))) {
        report(t.call, name, `unmount:${root(t.handle)}`,
          `The \`${t.timer}\` on line ${at(t.call)} is kept in \`${t.handle}\`, and no effect's cleanup clears it: it can fire after the component is gone${t.timer === 'setInterval' ? ', and keeps ticking' : ''}.`,
          `Clear it when the component goes: \`useEffect(() => () => ${clear}(${t.handle}), [])\`.`);
      }
    }

    // ── spinner: a delayed waiting state started before an await, not cleared on every way out
    for (const a of asyncs) {
      for (const t of timers) {
        if (t.timer !== 'setTimeout' || t.handle === undefined || t.parents.findLast(isFunction) !== a.node) continue;
        const cb = unwrap(t.call.arguments[0]);
        if (!cb || !isFunction(cb)) continue;
        /** setters the timer calls @type {Set<string>} */
        const shows = new Set();
        walk(cb, (u) => { if (u.type === 'CallExpression' && unwrap(u.callee)?.type === 'Identifier' && /^set[A-Z]/.test(unwrap(u.callee).name)) shows.add(unwrap(u.callee).name); });
        if (!shows.size) continue;
        /** @type {{ node: Node, parents: Node[] } | null} */
        let wait = null;
        /** @type {{ node: Node, parents: Node[] }[]} */
        const clears = [];
        let back = false;
        walk(a.node.body, (u, ps) => {
          if (u === cb) return false;
          const own = ps.findLast(isFunction) === undefined;
          if (u.type === 'AwaitExpression' && own && u.start > t.call.end && !wait) wait = { node: u, parents: [...ps] };
          if (u.type !== 'CallExpression') return;
          if (calleeName(u) === 'clearTimeout' && t.handle && handleText(u.arguments[0]) === t.handle) clears.push({ node: u, parents: [...ps] });
          const c = unwrap(u.callee);
          if (wait && c?.type === 'Identifier' && shows.has(c.name) && u.start > wait.node.start) back = true;
        });
        const w = /** @type {{ node: Node, parents: Node[] } | null} */ (wait);
        if (!w || !back) continue;
        // every way out: a `finally`, or after a try that catches, or both in the `catch` and on the way through
        const tries = (/** @type {Node[]} */ ps) => ps.filter(p => p.type === 'TryStatement');
        const inFinally = clears.some(c => tries(c.parents).some(tr => tr.finalizer && inside(c.node, tr.finalizer)));
        const inCatch = clears.some(c => tries(c.parents).some(tr => tr.handler && inside(c.node, tr.handler)));
        const through = clears.some(c => c.node.start > w.node.end && !tries(c.parents).some(tr => tr.handler && inside(c.node, tr.handler)));
        const caught = tries(w.parents).find(tr => tr.handler && inside(w.node, tr.block));
        const afterTry = !!caught && clears.some(c => c.node.start > caught.end);
        if (inFinally || afterTry || (inCatch && through)) continue;
        const setter = [...shows][0];
        const fn = nameOf(a.node, [...a.parents, a.node]);
        report(t.call, fn ? `${name}.${fn}` : name, `spinner:${setter}`,
          `The \`setTimeout\` on line ${at(t.call)} calls \`${setter}\` after a delay, and the await on line ${at(w.node)} is followed by \`${setter}\` again, but ${clears.length ? `\`clearTimeout(${t.handle})\` is not on every way out (it is skipped when the await throws)` : 'the timer is never cleared'}: the timer can still fire after the work is over, and its \`${setter}\` is then the last one.`,
          `Clear it in a \`finally\`: \`const ${t.handle && !t.handle.includes('.') ? t.handle : 'timer'} = setTimeout(…); try { await … } finally { clearTimeout(${t.handle ?? 'timer'}); ${setter}(…); }\`.`);
      }
    }
  }
  return out;
}

/** The level of each shape (spec 21.3.4): error only where the shape was real at least 3 times in 4 on 10 or more findings. @type {Record<string, 'error' | 'advice'>} */
const LEVEL = { interval: 'advice', again: 'advice', spinner: 'advice', unmount: 'advice' };

/**
 * What `fn` waits on before it reaches `call`: an await of its own that comes first, or the `.then` (`.catch`,
 * `.finally`) whose callback the call sits in; null when it gets there in one go.
 * @param {Node} fn @param {Node} call @param {Node[]} within the call's parents inside `fn`
 */
function waitBefore(fn, call, within) {
  for (let i = 0; i < within.length; i++) {
    const f = within[i], up = within[i - 1];
    if (isFunction(f) && up?.type === 'CallExpression' && up.arguments.includes(f) && ['then', 'catch', 'finally'].includes(calleeName(up) ?? '')) return { words: `\`.${calleeName(up)}\``, node: up };
  }
  /** @type {{ words: string, node: Node } | null} */
  let hit = null;
  walk(fn.body, (n) => {
    if (hit || isFunction(n)) return false;
    if (n.type === 'AwaitExpression' && n.end <= call.start) hit = { words: 'await', node: n };
  });
  return hit;
}

/**
 * The function a `setTimeout` starts again, when that is a function the call sits in: `setTimeout(tick, n)` or
 * `setTimeout(() => tick(), n)` inside `tick`.
 * @param {Timer} t @param {Map<string, Node>} named @returns {{ name: string, fn: Node } | null}
 */
function selfOf(t, named) {
  const arg = unwrap(t.call.arguments[0]);
  if (!arg) return null;
  for (const [name, fn] of named) {
    if (!t.parents.includes(fn)) continue;
    if (arg.type === 'Identifier' ? arg.name === name : isFunction(arg) && calls(arg, name)) return { name, fn };
  }
  return null;
}

/** True when `name(…)` is called under a node. @param {Node} node @param {string} name */
function calls(node, name) {
  let hit = false;
  walk(node, (u) => { if (u.type === 'CallExpression' && unwrap(u.callee)?.type === 'Identifier' && unwrap(u.callee).name === name) hit = true; });
  return hit;
}

/** True when a timer's own callback clears it: `if (frame === last) clearInterval(id)`. @param {Node} call @param {string} handle */
function clearsItself(call, handle) {
  let hit = false;
  walk(call, (u) => { if (u.type === 'CallExpression' && /^clear(Interval|Timeout)$/.test(calleeName(u) ?? '') && handleText(u.arguments[0]) === handle) hit = true; });
  return hit;
}

/** True when a name is used under a node. @param {Node} node @param {string} name */
function uses(node, name) {
  let hit = false;
  walk(node, (u) => { if (u.type === 'Identifier' && u.name === name) hit = true; });
  return hit;
}

/** True when `fn` returns early, before `call`, on a test that asks whether the run is still wanted. @param {Node} fn @param {Node} call @param {Set<string>} flags */
function leavesWhenGone(fn, call, flags) {
  let hit = false;
  walk(fn.body, (n) => {
    if (hit) return false;
    if (n.type === 'IfStatement' && n.end <= call.start && asksGone(n.test, flags)) {
      const c = n.consequent;
      if (c.type === 'ReturnStatement' || (c.type === 'BlockStatement' && c.body.some((/** @type {Node} */ s) => s.type === 'ReturnStatement'))) hit = true;
    }
  });
  return hit;
}

/**
 * True when a timer's callback turns something on or moves it (`setIdle(true)`, `setHovered(el)`). One that only puts
 * a state back off or where it started (`setCopied(false)`, `setLabel(null)`, `setState('idle')`) ends a note it
 * showed; fired late, it changes nothing.
 * @param {Node | undefined} cb @param {Map<string, unknown>} starts a setter's name → the literal its state starts with
 */
function setsState(cb, starts) {
  let hit = false;
  const off = (/** @type {string} */ setter, /** @type {Node | undefined} */ a) => {
    const v = unwrap(a);
    return !v || (v.type === 'Identifier' && v.name === 'undefined') || (v.type === 'Literal' && (!v.value || (starts.has(setter) && starts.get(setter) === v.value)));
  };
  if (cb) walk(cb, (u) => { if (u.type === 'CallExpression' && unwrap(u.callee)?.type === 'Identifier' && /^set[A-Z]/.test(unwrap(u.callee).name) && !off(unwrap(u.callee).name, u.arguments[0])) hit = true; });
  return hit;
}
