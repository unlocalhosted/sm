// @ts-check
// Spec 20, `sm reach <machine>`: the way into every state of a machine, as things a driver can do in the running app.
// The table gives each state's shortest path from the start (`paths`); the code gives, for each step, the write that
// makes it, the handler that write runs in, the JSX attribute that calls that handler (where its element is written,
// the place a stamp names), what the write waits for (an await, and whether it is the answer or the failure), and a
// timer it sits in. A step the code does not tie to an element (an effect, an answer from elsewhere) says so: the driver
// cannot do it, and the state it leads to is listed as not reached, never guessed.
import { parse, walk, unwrap, isFunction, keyName, isStringLiteral } from './parse.mjs';
import { findOwner } from './machine.mjs';
import { fieldOf, setterCall, ownerNames } from './lint.mjs';
import { shadowedIdentifiers } from './scope.mjs';
import { paths } from './graph.mjs';
import { cmp } from './findings.mjs';
import { lineTable, position } from './parse.mjs';

/** @typedef {import('./parse.mjs').Node} Node */
/** @typedef {{ file: string, line: number, column: number }} Place */
/** @typedef {{ attribute: string, element: Place, tag: string }} Trigger */
/** @typedef {{ targets: string[], handler: string | null, triggers: Trigger[], wait: { await: string, outcome: 'answer' | 'failure' } | null, timer: number | null, effect: boolean }} Write */

/** @param {string} text @param {Node} node */
const textOf = (text, node) => text.slice(node.start, node.end);

/** The JSX element name, as written. @param {Node} n */
function tagName(n) {
  if (!n) return '';
  if (n.type === 'JSXIdentifier') return n.name;
  if (n.type === 'JSXMemberExpression') return `${tagName(n.object)}.${tagName(n.property)}`;
  return '';
}

/**
 * The machine's writes, each with how it is set off.
 * @param {string} file @param {string} text @param {any} parsed @param {any} owner @param {string} field
 */
function writesOf(file, text, parsed, owner, field) {
  const shadowed = owner.kind === 'class' ? new Set() : shadowedIdentifiers(owner.node, ownerNames(owner));
  const ctx = { isClass: owner.kind === 'class', owner, shadowed };
  const lines = parsed.lines;
  const place = (/** @type {Node} */ n) => ({ file, ...position(lines, n.start) });
  /** @type {Map<string, Trigger[]>} handler name → the JSX attributes that call it */
  const callers = new Map();
  /** @type {Map<Node, Trigger>} an inline handler (the arrow in the attribute) → its attribute */
  const inline = new Map();
  walk(owner.node, (n, parents) => {
    if (n.type !== 'JSXAttribute' || n.value?.type !== 'JSXExpressionContainer') return;
    const opening = parents[parents.length - 1];
    if (opening?.type !== 'JSXOpeningElement') return;
    const trigger = { attribute: keyName(n.name) ?? n.name?.name ?? '', element: place(opening), tag: tagName(opening.name) };
    const e = unwrap(n.value.expression);
    if (e?.type === 'Identifier') callers.set(e.name, [...(callers.get(e.name) ?? []), trigger]);
    else if (e && isFunction(e)) {
      inline.set(e, trigger);
      // `onClick={() => copy()}` calls `copy`
      walk(e, (c) => { if (c.type === 'CallExpression' && unwrap(c.callee)?.type === 'Identifier') { const name = unwrap(c.callee).name; if (owner.methods.has(name)) callers.set(name, [...(callers.get(name) ?? []), trigger]); } });
    }
  });
  /** @type {Write[]} */
  const out = [];
  walk(owner.node, (n, parents) => {
    let value = null, hit = false;
    const sc = owner.react ? setterCall(ctx, n) : null;
    if (sc?.field === field) { value = sc.value; hit = true; }
    else if (n.type === 'AssignmentExpression' && n.operator === '=' && fieldOf(ctx, n.left) === field) { value = unwrap(n.right); hit = true; }
    if (!hit) return;
    const lits = (/** @type {Node | null} */ v) => { const u = unwrap(v); return isStringLiteral(u) ? [u.value] : u?.type === 'ConditionalExpression' ? [...lits(u.consequent), ...lits(u.alternate)] : []; };
    const targets = lits(value);
    if (!targets.length) return;
    let handler = null, timer = null, effect = false, wait = null;
    /** @type {Trigger[]} */
    let triggers = [];
    const chain = [...parents, n];
    for (let i = chain.length - 1; i > 0; i--) {
      const p = chain[i], parent = chain[i - 1];
      if (p === owner.node) break;
      if (!isFunction(p)) continue;
      // a timer: setTimeout(fn, ms)
      if (parent?.type === 'CallExpression' && parent.arguments[0] === p) {
        const c = unwrap(parent.callee);
        const callee = c?.type === 'Identifier' ? c.name : keyName(c?.property);
        if (callee === 'setTimeout') { const ms = unwrap(parent.arguments[1]); timer = ms?.type === 'Literal' && typeof ms.value === 'number' ? ms.value : 0; continue; }
        if (callee && /^use(Layout)?Effect$/.test(callee)) { effect = true; break; }
      }
      // the await before the write in this function, and which side of a try the write is on
      if (!wait && !timer) {
        const body = p.body;
        let last = null;
        walk(body, (x) => { if (x !== body && isFunction(x)) return false; if (x.type === 'AwaitExpression' && x.end <= n.start) last = x; });
        if (last) {
          const inCatch = chain.slice(i).some((x, k, arr) => x.type === 'CatchClause' && arr.includes(n));
          wait = { await: textOf(text, /** @type {any} */ (last).argument).replace(/\s+/g, ' ').slice(0, 80), outcome: inCatch ? 'failure' : 'answer' };
        }
      }
      const trig = inline.get(p);
      if (trig) { triggers = [trig]; handler = trig.attribute; break; }
      const name = parent?.type === 'VariableDeclarator' && parent.id?.type === 'Identifier' ? parent.id.name : p.type === 'FunctionDeclaration' ? p.id?.name : null;
      if (name) { handler = name; triggers = callers.get(name) ?? []; break; }
    }
    out.push({ targets, handler, triggers, wait, timer, effect });
  });
  return out;
}

/** The component's root element: the first JSX element it returns. @param {string} file @param {any} parsed @param {any} owner */
function rootOf(file, parsed, owner) {
  /** @type {Node | null} */
  let found = null;
  walk(owner.node, (n) => {
    if (found) return false;
    if (n !== owner.node && isFunction(n)) return false;
    if (n.type === 'ReturnStatement' && n.argument) walk(n.argument, (x) => { if (!found && x.type === 'JSXOpeningElement' && /^[a-z]/.test(tagName(x.name))) found = x; });
  });
  if (!found && owner.node.body?.type?.startsWith('JSX')) walk(owner.node.body, (x) => { if (!found && x.type === 'JSXOpeningElement') found = x; });
  return found ? { file, ...position(parsed.lines, /** @type {Node} */ (found).start), tag: tagName(/** @type {any} */ (found).name) } : null;
}

/**
 * Every state's way in, for one machine bound in `text` (its code file).
 * @param {any} c the machine's canonical table @param {string} file @param {string} text
 */
export async function reach(c, file, text) {
  const parsed = await parse(file, text);
  const owner = findOwner(parsed.program, c.owner, c.function);
  if (!owner || !c.field) return { machine: c.id, error: !owner ? 'owner not found' : 'only a phase field is reached for now (flags are not)' };
  parsed.lines = parsed.lines ?? lineTable(text);
  const writes = writesOf(file, text, parsed, owner, c.field);
  /** The write that makes a step: its target, named after its handler when the table's event is (draft names them so). */
  const how = (/** @type {{ event: string, from: string, to: string }} */ step) => {
    const cands = writes.filter(w => w.targets.includes(step.to));
    const named = cands.filter(w => w.handler && step.event.toLowerCase().startsWith(w.handler.replace(/^on/, '').toLowerCase()));
    const timed = /Timeout$/.test(step.event) ? cands.filter(w => w.timer !== null) : cands.filter(w => w.timer === null);
    const pick = [...named.filter(w => timed.includes(w)), ...named, ...timed, ...cands][0];
    if (!pick) return null;
    return { handler: pick.handler, triggers: pick.triggers, wait: pick.wait, timer: pick.timer, effect: pick.effect };
  };
  const states = c.states.map((/** @type {any} */ s) => {
    const path = s.name === c.initial ? [] : paths(c, s.name);
    if (!path) return { state: s.name, reachable: false };
    const steps = path.map(step => ({ ...step, how: how(step) }));
    const blocked = steps.find(st => !st.how || (!st.how.triggers.length && st.how.timer === null && !st.how.effect && !(st.how.wait && steps.indexOf(st) > 0)));
    return { state: s.name, reachable: true, drivable: !blocked, path: steps, ...(blocked ? { why: `\`${blocked.event}\` (${blocked.from} → ${blocked.to}) is not tied to an element the driver can use` } : {}) };
  });
  return { machine: c.id, file, function: c.function, owner: c.owner, initial: c.initial, root: rootOf(file, parsed, owner), states: states.sort((/** @type {any} */ a, /** @type {any} */ b) => cmp(a.state, b.state)) };
}
