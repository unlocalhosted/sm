// @ts-check
// sm/impure-updater: a React state updater (`setX(prev => …)`) that does something which is not the same when done twice:
// another setter given an updater, a reducer's dispatch, or a timer. (A setter given a plain value sets the same value
// twice, which does no harm, so it is not reported.) React calls an
// updater twice in StrictMode during development, and may call it again when a render is redone, so whatever it does
// besides returning the next value happens twice: an edge appended twice, a second timer. React's rule is that an
// updater only computes. Built from a run on a private learning app, where a tap in a dependency-graph step appended a
// wrong edge twice and started two timers to remove it.
import { finding } from '../findings.mjs';
import { walk, unwrap, isFunction, keyName, position } from '../parse.mjs';
import { topLevelFunctions } from '../machine.mjs';

/** @typedef {import('../parse.mjs').Node} Node */

const RULE = 'sm/impure-updater';
const TIMERS = new Set(['setTimeout', 'setInterval', 'requestAnimationFrame', 'queueMicrotask']);

// A call that does something outside the state, by its name: a sound, a report, a callback, a navigation, a timer helper.
// (A sound played twice while developing is left alone: it is heard once in production, and apps play many.)
const ACTS = /^(on[A-Z]|report|track|log[A-Z]|emit|notify|toast|alert|navigate|send)/;

/**
 * True when an updater gives the same state run twice as once: it returns its argument, a value that does not read it,
 * one of those picked by a test (`next > prev ? next : prev`), `Math.max(prev, x)`, a Set or an object with a key set
 * (`new Set(prev).add(x)`, `{ ...prev, k: v }`), or a filter of it. An append, a count, a toggle or anything else is not.
 * @param {Node} f
 */
function sameTwice(f) {
  const p = unwrap(f.params?.[0]);
  if (p?.type !== 'Identifier') return true;
  const reads = (/** @type {Node} */ e) => { let hit = false; walk(e, (u) => { if (u.type === 'Identifier' && u.name === p.name) hit = true; }); return hit; };
  const isP = (/** @type {Node} */ e) => unwrap(e)?.type === 'Identifier' && unwrap(e).name === p.name;
  /** @param {Node | null | undefined} x @returns {boolean} */
  const ok = (x) => {
    const e = x && unwrap(x);
    if (!e) return true;
    if (isP(e) || !reads(e)) return true;
    if (e.type === 'ConditionalExpression') {
      // `prev.includes(x) ? prev : [...prev, x]`, `next > prev ? next : prev`: kept as it is once the test says it is done
      if ((isP(e.consequent) || isP(e.alternate)) && reads(e.test)) return true;
      // a test that does not read it picks one result for both runs; one that does, between two that do not, can toggle
      if (!reads(e.test)) return ok(e.consequent) && ok(e.alternate);
      return false;
    }
    if (e.type === 'CallExpression') {
      const c = unwrap(e.callee);
      if (c?.type === 'MemberExpression' && unwrap(c.object)?.type === 'Identifier' && unwrap(c.object).name === 'Math' && ['max', 'min'].includes(keyName(c.property) ?? '') && e.arguments.some(isP)) return e.arguments.every((/** @type {Node} */ a) => isP(a) || !reads(a));
      if (c?.type === 'MemberExpression' && isP(c.object) && ['filter'].includes(keyName(c.property) ?? '')) return true;
      if (c?.type === 'MemberExpression' && keyName(c.property) === 'add' && unwrap(c.object)?.type === 'NewExpression') return true;
      return false;
    }
    if (e.type === 'ObjectExpression') return e.properties.every((/** @type {Node} */ q) => q.type === 'SpreadElement' ? isP(q.argument) : !reads(q.value));
    return false;
  };
  if (f.body?.type !== 'BlockStatement') return ok(f.body);
  let all = true;
  walk(f.body, (u) => { if (u !== f.body && isFunction(u)) return false; if (u.type === 'ReturnStatement' && !ok(u.argument)) all = false; });
  return all;
}

/** The name a call's callee ends in: `setTimeout`, `window.setTimeout` → `setTimeout`. @param {Node} call */
function calleeName(call) {
  const c = unwrap(call.callee);
  return c?.type === 'Identifier' ? c.name : c?.type === 'MemberExpression' && !c.computed ? keyName(c.property) : null;
}

/**
 * @param {string} file @param {any} parsed @param {any[]} machines @param {any} facts
 * @returns {any[]} findings
 */
export function impureUpdater(file, parsed, machines, facts) {
  void machines; void facts;
  /** @type {any[]} */
  const out = [];
  if (!/\.[jt]sx?$/.test(file)) return out;
  for (const [name, fn] of topLevelFunctions(parsed.program)) {
    if (!/^([A-Z]|use[A-Z])/.test(name) || fn.body?.type !== 'BlockStatement') continue;
    // the component's own setters: `const [edges, setEdges] = useState(…)`
    /** @type {Set<string>} */
    const setters = new Set();
    /** a reducer's dispatch: an action dispatched twice is applied twice @type {Set<string>} */
    const dispatchers = new Set();
    walk(fn, (n) => {
      if (n.type !== 'VariableDeclarator' || n.id?.type !== 'ArrayPattern') return;
      const init = unwrap(n.init);
      if (init?.type !== 'CallExpression' || !/^(useState|useReducer)$/.test(calleeName(init) ?? '')) return;
      const s = n.id.elements[1];
      if (s?.type === 'Identifier') { setters.add(s.name); if (calleeName(init) === 'useReducer') dispatchers.add(s.name); }
    });
    if (!setters.size) continue;
    /** updaters whose only extra is a call outside the state @type {{ node: Node, setter: string, calls: string[] }[]} */
    const quiet = [];
    walk(fn, (n) => {
      if (n.type !== 'CallExpression') return;
      const setter = calleeName(n);
      if (!setter || !setters.has(setter) || unwrap(n.callee)?.type !== 'Identifier') return;
      const up = unwrap(n.arguments[0]);
      if (!up || !isFunction(up)) return;
      /** @type {{ node: Node, what: string, state: boolean }[]} */
      const effects = [];
      // what the updater itself calls; a function written inside it (a timer's callback) is not run by it
      // (`setOnDone(() => () => …)` keeps a function in state: the updater only returns it)
      walk(up.body, (m) => {
        if (isFunction(m)) return false;
        if (m.type !== 'CallExpression') return;
        const c = calleeName(m);
        if (!c) return;
        // a setter given a plain value does the same however often it runs; one given an updater applies it again
        // (`setEdges(e => [...e, x]`), and a dispatched action or a timer happens again
        const arg = unwrap(m.arguments[0]);
        const again = setters.has(c) && unwrap(m.callee)?.type === 'Identifier' && (dispatchers.has(c) || (isFunction(arg) && !sameTwice(arg)));
        // state that ends up different, or a timer that will change it again later: an error; a sound, a report or a
        // callback that happens twice: advice
        if (again || TIMERS.has(c) || /^(after|schedule)/.test(c)) effects.push({ node: m, what: `\`${c}\``, state: true });
        else if (!setters.has(c) && ACTS.test(c)) effects.push({ node: m, what: `\`${c}\``, state: false });
      });
      if (!effects.length) return;
      // only a sound, a report or a callback: told once for the component, below
      if (!effects.some(e => e.state)) { quiet.push({ node: n, setter, calls: [...new Set(effects.map(e => e.what))] }); return; }
      const names = [...new Set(effects.map(e => e.what))];
      const listed = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0];
      out.push(finding({
        rule: RULE, level: effects.some(e => e.state) ? 'error' : 'advice', file, lines: parsed.lines, node: n, machine: null, scope: name, detail: setter,
        message: `The updater passed to \`${setter}\` also calls ${listed}. React runs an updater twice in StrictMode during development, and may run it again when it redoes a render, so ${names.length > 1 ? 'these run' : 'this runs'} twice, and ${names.length > 1 ? 'they do' : 'it does'} not give the same result twice.`,
        fix: `Keep the updater to working out the next value of \`${setter.replace(/^set/, '').replace(/^./, c => c.toLowerCase())}\`. Decide the rest in the handler, from the state this render read (or a ref), and call ${listed} there.`,
      }));
    });
    if (quiet.length) {
      // a sound or a report that happens twice only while developing: one note for the component, not one per updater
      const calls = [...new Set(quiet.flatMap(q => q.calls))];
      const listed = calls.length > 1 ? `${calls.slice(0, -1).join(', ')} and ${calls[calls.length - 1]}` : calls[0];
      const lines = quiet.map(q => position(parsed.lines, q.node.start).line);
      out.push(finding({
        rule: RULE, level: 'advice', file, lines: parsed.lines, node: quiet[0].node, machine: null, scope: name, detail: 'outside',
        message: `${quiet.length === 1 ? 'An updater' : `${quiet.length} updaters`} in \`${name}\` ${quiet.length === 1 ? 'calls' : 'call'} ${listed} (line${lines.length > 1 ? 's' : ''} ${lines.join(', ')}). React runs an updater twice in StrictMode during development, so ${calls.length > 1 ? 'these happen' : 'this happens'} twice there; a production build runs it once.`,
        fix: `Call ${listed} from the handler, after the setter, instead of inside the updater.`,
      }));
    }
  }
  return out;
}
