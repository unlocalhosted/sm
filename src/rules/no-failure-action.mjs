// @ts-check
// sm/no-failure-action (spec 21.6.3): a Redux thunk that dispatches a "request started" action before an await
// (`dispatch({ type: USERS_REQUEST })`, `dispatch(fetchUsersRequest())`, `dispatch(setLoading(true))`) and has no way
// out of a failure that dispatches anything: the await is in no `try` whose `catch` or `finally` dispatches, has no
// `.catch` that does, and no later dispatch names a failure. The reducer is left in "loading" for good.
// A loading flag set with a setter, a class field or Zustand's `set({ loading: true })` is `sm/stuck-wait`'s; this
// rule reads only what goes through `dispatch`, which that rule does not.
import { finding } from '../findings.mjs';
import { walk, unwrap, isFunction, keyName } from '../parse.mjs';

/** @typedef {import('../parse.mjs').Node} Node */

const RULE = 'sm/no-failure-action';
/** An action that says a request has started, by its type or its creator's name. */
const STARTED = /(^|_)(REQUEST|REQUESTED|PENDING|LOADING|STARTED|START|BEGIN|FETCHING)$|[a-z](Request|Requested|Pending|Loading|Started|Start|Begin)$/;
/** A creator that takes the flag: `setLoading(true)`, `setIsFetching(true)`. */
const FLAG = /^set(Is)?(Loading|Pending|Fetching|Submitting|Saving|Busy)$/;
/** An action that says the request failed or ended. */
const ENDED = /FAIL|ERROR|REJECT|FINISH|DONE|COMPLETE|END|STOP|RESET|CANCEL/i;

/** The last name of an expression: `a.b.C` → `C`. @param {Node | undefined} node */
function lastName(node) {
  const c = unwrap(/** @type {Node} */ (node));
  return c?.type === 'Identifier' ? c.name : c?.type === 'MemberExpression' && !c.computed ? keyName(c.property) : c?.type === 'Literal' && typeof c.value === 'string' ? c.value.split('/').pop() ?? null : null;
}

/**
 * What a `dispatch(…)` call sends: the action's type (`{ type: T }`) or its creator's name, and the creator's first
 * argument when it is a literal. Null when it is not a dispatch. @param {Node} n
 * @returns {{ name: string | null, arg: unknown } | null}
 */
function dispatched(n) {
  if (n.type !== 'CallExpression') return null;
  const c = unwrap(n.callee);
  if (!(c?.type === 'Identifier' && c.name === 'dispatch') && !(c?.type === 'MemberExpression' && !c.computed && keyName(c.property) === 'dispatch')) return null;
  const a = unwrap(n.arguments[0]);
  if (a?.type === 'ObjectExpression') {
    const t = a.properties.find((/** @type {Node} */ p) => p.type === 'Property' && keyName(p.key, p.computed) === 'type');
    return { name: t ? lastName(t.value) : null, arg: undefined };
  }
  if (a?.type === 'CallExpression') {
    const v = unwrap(a.arguments[0]);
    return { name: lastName(a.callee), arg: v?.type === 'Literal' ? v.value : undefined };
  }
  return { name: null, arg: undefined };
}

/** True when a dispatch starts a request. @param {{ name: string | null, arg: unknown }} d */
const starts = (d) => !!d.name && (FLAG.test(d.name) ? d.arg === true : STARTED.test(d.name));

/** True when a dispatch is found under a node. @param {Node | null | undefined} node */
function dispatches(node) {
  let hit = false;
  if (node) walk(node, (u) => { if (dispatched(u)) hit = true; });
  return hit;
}

/** The name a thunk goes by: the nearest named function, variable, property or method above. @param {Node[]} parents */
function scopeOf(parents) {
  for (let i = parents.length - 1; i >= 0; i--) {
    const p = parents[i];
    if (p.type === 'FunctionDeclaration' && p.id?.name) return p.id.name;
    if (p.type === 'VariableDeclarator' && p.id?.type === 'Identifier') return p.id.name;
    if ((p.type === 'Property' || p.type === 'MethodDefinition' || p.type === 'PropertyDefinition') && keyName(p.key, p.computed)) return /** @type {string} */ (keyName(p.key, p.computed));
  }
  return 'module';
}

/**
 * @param {string} file @param {any} parsed @param {any[]} _machines
 * @param {((wait: Node) => import('../facts.mjs').CallFact) | null} [facts]
 * @returns {any[]} findings
 */
export function noFailureAction(file, parsed, _machines, facts) {
  /** @type {any[]} */
  const out = [];
  const line = (/** @type {Node} */ node) => parsed.lines.findLastIndex((/** @type {number} */ s) => s <= node.start) + 1;
  walk(parsed.program, (fn, fnParents) => {
    if (!isFunction(fn) || !fn.async || fn.body?.type !== 'BlockStatement') return;
    // what this function itself does, in source order: nested functions are another run
    /** @type {{ node: Node, parents: Node[], d: { name: string | null, arg: unknown } }[]} */
    const sent = [];
    /** @type {{ node: Node, parents: Node[] }[]} */
    const waits = [];
    walk(fn.body, (n, parents) => {
      if (isFunction(n)) return false;
      const d = dispatched(n);
      if (d) sent.push({ node: n, parents: [...parents], d });
      if (n.type === 'AwaitExpression') waits.push({ node: n, parents: [...parents] });
    });
    const start = sent.find(s => starts(s.d) && fn.body.body.some((/** @type {Node} */ st) => st.type === 'ExpressionStatement' && unwrap(st.expression) === s.node));
    if (!start) return;
    // the first wait after it that is not itself a dispatch of another thunk's start
    const wait = waits.find(w => w.node.start > start.node.end);
    if (!wait) return;
    // a later dispatch that names a failure or an end: the code checks the answer by value (`if (error) dispatch(FAILED)`)
    // (one on the straight way down, `dispatch(setLoading(false))` after the await, is not reached when the call throws)
    const byValue = (/** @type {Node[]} */ parents) => parents.some(p => p.type === 'IfStatement' || p.type === 'ConditionalExpression' || p.type === 'LogicalExpression' || p.type === 'SwitchCase');
    if (sent.some(s => s.node.start > wait.node.end && byValue(s.parents) && ((s.d.name && ENDED.test(s.d.name)) || (FLAG.test(s.d.name ?? '') && s.d.arg === false)))) return;
    // a `try` around the wait whose `catch` or `finally` dispatches, or a `.catch(…)` on what is awaited that does
    const guarded = wait.parents.some((p, i) => p.type === 'TryStatement' && wait.parents[i + 1] === p.block && (dispatches(p.handler) || dispatches(p.finalizer)));
    if (guarded) return;
    // a `catch` that lets the function go on, and a dispatch past the `try`: the end is told on both ways
    const tried = wait.parents.find((p, i) => p.type === 'TryStatement' && wait.parents[i + 1] === p.block && p.handler);
    if (tried && sent.some(s => s.node.start > tried.end)) return;
    let caught = false;
    walk(wait.node, (u) => { if (u.type === 'CallExpression' && ['catch', 'finally'].includes(keyName(unwrap(u.callee)?.property) ?? '') ) caught = true; });
    if (caught) return;
    // what the awaited call is known to do (spec 21.2): one that cannot fail leaves nothing stuck
    const fact = facts?.(wait.node);
    if (fact && (fact.fails === 'never' || fact.leaves === false)) return;
    const name = start.d.name;
    const inTry = wait.parents.some((p, i) => p.type === 'TryStatement' && wait.parents[i + 1] === p.block && p.handler);
    out.push(finding({
      rule: RULE, level: 'advice', file, lines: parsed.lines, node: start.node, machine: null,
      scope: scopeOf([...fnParents, fn]), detail: String(name),
      message: `\`${name}\` is dispatched before the await on line ${line(wait.node)}, and ${inTry ? 'the `catch` dispatches nothing' : 'nothing is dispatched when that call fails'}. The store stays in its loading state after a failed request.`,
      fix: `Wrap the await in \`try\` and dispatch the failure in \`catch\` (or put the flag back in \`finally\`), so every way out of the request tells the store it has ended.`,
    }));
  });
  return out;
}
