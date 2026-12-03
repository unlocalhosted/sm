// @ts-check
// Spec 18.2, `sm/stale-read`: a React state variable holds the value of the render that made the function reading it.
// After an await, after its own setter call, and inside a callback that runs later (a timer, a frame, a promise's
// then/catch/finally), a decision made on it is made on an old value. Read from the syntax alone, per React owner,
// whether or not a table binds the state.
import { finding } from './findings.mjs';
import { walk, unwrap, isFunction, isReference } from './parse.mjs';
import { findOwner, topLevelFunctions, reactFields } from './machine.mjs';
import { fieldOf, setterCall, ownerNames, scopeOf } from './lint.mjs';
import { deferred } from './writes.mjs';
import { shadowedIdentifiers } from './scope.mjs';

/** @typedef {import('./parse.mjs').Node} Node */

/** The statement lists a node sits in, with its index in each: `[list, i]`, innermost first. @param {Node[]} parents @param {Node} node */
function positions(parents, node) {
  /** @type {[Node[], number][]} */
  const out = [];
  const chain = [...parents, node];
  for (let i = chain.length - 1; i > 0; i--) {
    const p = chain[i - 1], c = chain[i];
    if (isFunction(c)) break;
    const list = p.type === 'BlockStatement' || p.type === 'Program' || p.type === 'StaticBlock' ? p.body : p.type === 'SwitchCase' ? p.consequent : null;
    if (list) out.push([list, list.indexOf(c)]);
  }
  return out;
}

const COMPARE = new Set(['===', '!==', '==', '!=', '<', '>', '<=', '>=']);
const DECIDES = new Set(['IfStatement', 'ConditionalExpression', 'WhileStatement', 'DoWhileStatement', 'SwitchStatement']);
const STOPS = new Set(['ReturnStatement', 'ThrowStatement', 'BreakStatement', 'ContinueStatement']);

/**
 * True when `read` can run after `event`, as far as statement order says: `read` sits in a statement after the one that
 * holds `event`, in a list both are in, or later in the same simple statement. A path that leaves its list (a `return`,
 * `throw`, `break` or `continue` after the event, or the event inside one) reaches nothing further out.
 * @param {{ node: Node, parents: Node[] }} event @param {{ node: Node, parents: Node[] }} read
 */
function after(event, read) {
  if (read.node.start < event.node.end) return false;
  const pe = positions(event.parents, event.node), pr = positions(read.parents, read.node);
  for (const [list, i] of pe) {
    const stop = list.findIndex((s, j) => j >= i && STOPS.has(s.type));
    const r = pr.find(([l]) => l === list);
    if (r) {
      if (r[1] > i) return stop === -1 || r[1] <= stop;
      // the same statement: only when neither sits in a branch the other skips
      const stmt = list[i];
      return r[1] === i && (stmt.type === 'ExpressionStatement' || stmt.type === 'VariableDeclaration');
    }
    if (stop !== -1) return false;
  }
  return false;
}

const EFFECTS = new Set(['useEffect', 'useLayoutEffect', 'useInsertionEffect']);
/** @param {Node} call */
function effectCall(call) {
  const c = call?.type === 'CallExpression' ? unwrap(call.callee) : null;
  const name = c?.type === 'Identifier' ? c.name : c?.type === 'MemberExpression' && !c.computed ? c.property?.name : null;
  return !!name && EFFECTS.has(name);
}
/** An effect around the node lists the state in its dependencies. @param {Node[]} parents @param {string} field */
function effectWatches(parents, field) {
  return parents.some(p => {
    if (!effectCall(p)) return false;
    const deps = unwrap(p.arguments[1]);
    return deps?.type === 'ArrayExpression' && deps.elements.some((/** @type {Node} */ e) => unwrap(e)?.type === 'Identifier' && unwrap(e).name === field);
  });
}

/** @param {string} file @param {{ program: Node, lines: number[] }} parsed */
export function reactFindings(file, parsed) {
  const out = [];
  for (const [name, fnNode] of topLevelFunctions(parsed.program)) {
    if (!reactFields(fnNode)) continue;
    const owner = /** @type {import('./machine.mjs').Owner} */ (findOwner(parsed.program, 'module', name));
    if (!owner?.react?.state.size) continue;
    const shadowed = shadowedIdentifiers(owner.node, ownerNames(owner));
    const ctx = { isClass: false, owner, shadowed };
    const state = owner.react.state;
    // Where each state is written, by the function directly inside the component that does it (a handler, an
    // effect's body). A read can only be old when something else can change the value while this work waits: a write
    // from another of those functions, outside an effect that runs once on mount (spec 18.2).
    const top = (/** @type {Node[]} */ ps) => ps.find(p => p !== owner.node && isFunction(p)) ?? null;
    /** @type {Map<string, Set<Node>>} */
    const writers = new Map();
    walk(owner.node, (n, ps) => {
      const sc = setterCall(ctx, n);
      if (!sc) return;
      const t = top(ps);
      // an effect's write follows what the effect depends on, not the person: it is no change made while the work waits
      if (!t || effectCall(ps[ps.indexOf(t) - 1])) return;
      writers.set(sc.field, (writers.get(sc.field) ?? new Set()).add(t));
    });
    // every function nested in the component, with what makes a state read stale in it
    walk(owner.node, (fn, fnParents) => {
      if (fn === owner.node || !isFunction(fn)) return;
      const later = fnParents.some((p, i) => isFunction(p) && p !== owner.node && deferred(p, fnParents.slice(0, i))) || deferred(fn, fnParents);
      /** @type {{ node: Node, parents: Node[], field: string | null }[]} */
      const events = [];
      /** @type {{ node: Node, parents: Node[], field: string }[]} */
      const reads = [];
      const seen = new Set();
      walk(fn, (n, ps) => {
        if (n !== fn && isFunction(n)) return false;
        const parents = [...fnParents, ...ps];
        if (n.type === 'AwaitExpression') events.push({ node: n, parents, field: null });
        const sc = setterCall(ctx, n);
        if (sc) events.push({ node: n, parents, field: sc.field });
        // a decision: the test of an `if`, `?:`, loop or `switch`, or a comparison anywhere; every state variable it reads
        // (outside nested functions and call arguments, which pass the value on)
        const decision = n.type === 'IfStatement' || n.type === 'ConditionalExpression' || n.type === 'WhileStatement' || n.type === 'DoWhileStatement' ? n.test
          : n.type === 'SwitchStatement' ? n.discriminant
          : n.type === 'BinaryExpression' && COMPARE.has(n.operator) && !ps.some(p => DECIDES.has(p.type)) ? n : null;
        if (decision) {
          walk(decision, (u, up) => {
            if (isFunction(u) || u.type === 'CallExpression' || u.type === 'NewExpression') return false;
            const f = u.type === 'Identifier' && isReference(u, up[up.length - 1] ?? n) ? fieldOf(ctx, u) : null;
            if (f && state.has(f) && !seen.has(u)) { seen.add(u); reads.push({ node: u, parents: [...parents, n, ...up], field: f }); }
          });
        }
      });
      for (const r of reads) {
        // a read after its own setter call is left alone: the old value is usually the one meant (`if (!x) setX(true);
        // if (y && x) setX(false)`), and nothing in the syntax says which was meant
        const by = later ? 'callback' : events.find(e => e.field === null && after(e, r));
        if (!by) continue;
        const mine = top([...fnParents, fn]);
        if (![...(writers.get(r.field) ?? [])].some(t => t !== mine)) continue;
        // a callback made in an effect that re-runs when the value changes sees each new value (its timer is remade)
        if (by === 'callback' && effectWatches(fnParents, r.field)) continue;
        const what = by === 'callback' ? 'callback' : 'work, after its await';
        const set = `set${r.field[0].toUpperCase()}${r.field.slice(1)}`;
        out.push(finding({
          rule: 'sm/stale-read', file, lines: parsed.lines, node: r.node, machine: null, scope: scopeOf(ctx, r.parents), detail: r.field,
          message: `\`${r.field}\` here is the value from the render that started this ${what}, not the current one: it cannot see a change made since.`,
          fix: `Keep the value in a ref as well (\`${r.field}Ref.current\`) and read that, or decide in an updater: \`${set}(prev => …)\`.`,
        }));
      }
    });
  }
  return out;
}
