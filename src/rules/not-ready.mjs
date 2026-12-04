// @ts-check
// sm/not-ready: see docs/spec.md 21.3.3. Built from the mined order-race fixes in bench/recall.
// A function starts an async step of its own file, does not wait for it, and then reads the very value that step
// sets only after its own first await. The read gets the value from before the step.
import { appendFileSync } from 'node:fs';
import { finding } from '../findings.mjs';
import { walk, unwrap, isFunction, keyName, position } from '../parse.mjs';

/** @typedef {import('../parse.mjs').Node} Node */
/** @typedef {{ name: string, node: Node, cls: Node | null, home: Node }} Fn `home`: the node whose scope holds the name */

/** A method call that changes what it is called on. */
const MUTATES = new Set(['push', 'pop', 'shift', 'unshift', 'splice', 'set', 'add', 'delete', 'clear', 'replace', 'merge', 'sort', 'reverse', 'fill']);
/** A callback handed to one of these runs when the promise is done. (A timer is not a step anyone could wait for.) */
const LATER = new Set(['then', 'finally']);
/** An async callback handed to one of these is started once per item and never waited for. */
const EACH = new Set(['forEach', 'map']);

/** `this.x` or `name.x` (two parts), or a bare `name`; null for anything else. @param {Node} n @returns {string | null} */
function keyOf(n) {
  let u = unwrap(n);
  // the place a longer chain starts from: `this.items[id].list` is `this.items`
  while (u?.type === 'MemberExpression') {
    const o = unwrap(u.object);
    if (o?.type === 'ThisExpression' || o?.type === 'Identifier') break;
    u = o;
  }
  if (!u) return null;
  if (u.type === 'Identifier') return u.name;
  if (u.type !== 'MemberExpression' || u.computed) return null;
  const o = unwrap(u.object), k = keyName(u.property);
  if (!k) return null;
  if (o.type === 'ThisExpression') return `this.${k}`;
  return o.type === 'Identifier' ? `${o.name}.${k}` : null;
}

/** `this.a.b` or `name.a.b` as written, for a chain of plain names; else null. @param {Node} n @returns {string | null} */
function dotted(n) {
  const u = unwrap(n);
  if (u?.type === 'Identifier') return u.name;
  if (u?.type === 'ThisExpression') return 'this';
  if (u?.type !== 'MemberExpression' || u.computed) return null;
  const o = dotted(u.object), k = keyName(u.property);
  return o && k ? `${o}.${k}` : null;
}

/** The fields a late `this.setState({ a, b })` sets, as `this.state.a`. @param {Node} n @returns {string[]} */
function stateKeys(n) {
  if (n.type !== 'CallExpression' || dotted(n.callee) !== 'this.setState') return [];
  const arg = n.arguments[0] && unwrap(n.arguments[0]);
  if (arg?.type !== 'ObjectExpression') return [];
  return arg.properties.map((/** @type {Node} */ p) => (p.type === 'Property' && !p.computed ? keyName(p.key) : null)).filter(Boolean).map((/** @type {string} */ k) => `this.state.${k}`);
}

/** Every name a function declares: its parameters and the variables of its own body. @param {Node} fn */
function declared(fn) {
  const names = new Set();
  const bind = (/** @type {Node | null} */ p) => {
    if (!p) return;
    if (p.type === 'Identifier') names.add(p.name);
    else if (p.type === 'ObjectPattern') for (const q of p.properties) bind(q.type === 'RestElement' ? q.argument : q.value);
    else if (p.type === 'ArrayPattern') for (const q of p.elements) bind(q);
    else if (p.type === 'AssignmentPattern') bind(p.left);
    else if (p.type === 'RestElement') bind(p.argument);
    else if (p.type === 'TSParameterProperty') bind(p.parameter);
  };
  for (const p of fn.params ?? []) bind(p);
  walk(fn.body, (n) => {
    if (n.type === 'VariableDeclarator') bind(n.id);
    else if (n.type === 'FunctionDeclaration' && n.id) names.add(n.id.name);
    else if (n.type === 'CatchClause') bind(n.param);
    else if (isFunction(n)) for (const p of n.params ?? []) bind(p);
  });
  return names;
}

/** What a node writes: an assignment, `x++`, or a call that changes a collection. @param {Node} n @returns {Node[]} */
function targets(n) {
  if (n.type === 'AssignmentExpression') {
    const left = unwrap(n.left);
    return left?.type === 'ObjectPattern' || left?.type === 'ArrayPattern' ? [] : [left];
  }
  if (n.type === 'UpdateExpression') return [unwrap(n.argument)];
  if (n.type === 'CallExpression') {
    const c = unwrap(n.callee);
    // `this.items.push(…)` changes `this.items`; `this.props.history.push(…)` is somebody else's method
    if (c?.type === 'MemberExpression' && !c.computed && MUTATES.has(keyName(c.property) ?? '') && dotted(c.object) === keyOf(c.object)) return [unwrap(c.object)];
  }
  return [];
}

/**
 * What an async step sets early (before its first await: done by the time the call returns) and late (after it, or
 * in a `.then` or a timer: not done when the call returns).
 * @param {Node} fn
 */
function writesOf(fn) {
  /** @type {Node | null} */
  let first = null;
  walk(fn.body, (n) => {
    if (n !== fn.body && isFunction(n)) return false;
    if (!first && (n.type === 'AwaitExpression' || (n.type === 'ForOfStatement' && n.await))) first = n;
  });
  const early = new Set(), late = new Set();
  walk(fn.body, (n, parents) => {
    const hit = targets(n), state = stateKeys(n);
    if (!hit.length && !state.length) return;
    const later = parents.some((cb, i) => {
      if (!isFunction(cb)) return false;
      const call = parents[i - 1];
      if (call?.type !== 'CallExpression' || !call.arguments.includes(cb)) return false;
      const c = unwrap(call.callee);
      return LATER.has(c?.type === 'MemberExpression' ? (keyName(c.property) ?? '') : c?.name ?? '');
    });
    const isLate = later || (first != null && n.start > /** @type {Node} */ (first).end);
    for (const t of hit) { const k = t && keyOf(t); if (k && !NOT_OURS.test(k)) (isLate ? late : early).add(k); }
    for (const k of state) (isLate ? late : early).add(k);
  });
  return { early, late };
}

/** The statement a call stands alone in (`x()`, `void x()`), or null when its promise is used. @param {Node[]} parents */
function statementOf(parents) {
  let i = parents.length - 1;
  let voided = false;
  for (;; i--) {
    const p = parents[i];
    if (p?.type === 'UnaryExpression' && p.operator === 'void') voided = true;
    else if (!(p?.type === 'ChainExpression' || p?.type === 'TSNonNullExpression' || p?.type === 'ParenthesizedExpression')) break;
  }
  return parents[i]?.type === 'ExpressionStatement' ? { stmt: parents[i], index: i, voided } : null;
}

/** Not values a step makes ready: props, React's own state object, the page, a router (`router.push('/x')` goes somewhere). */
const NOT_OURS = /^(this\.props|this\.state|window|document|globalThis|router|history|navigation|navigate)(\.|$)/;

/** Advice until it has shown on real apps that three in four of its findings are real (spec 21.3.3). */
const LEVEL = 'advice';

/** @param {Node} s */
const leaves = (s) => s.type === 'ReturnStatement' || s.type === 'ThrowStatement' || s.type === 'BreakStatement' || s.type === 'ContinueStatement';

/** @param {Node} inner @param {Node} outer */
const inside = (inner, outer) => inner.start >= outer.start && inner.end <= outer.end;

/** @param {string} file @param {any} parsed @param {any[]} machines @param {any} facts @returns {any[]} findings */
export function notReady(file, parsed, machines, facts) {
  /** @type {any[]} */
  const out = [];
  /** @type {Fn[]} every named function of the file */
  const fns = [];
  /** The function a value holds: itself, or the first argument of a wrapper (`action(fn)`, `useCallback(fn)`). */
  const held = (/** @type {Node | null} */ v) => {
    let n = v && unwrap(v);
    if (n?.type === 'CallExpression' && n.arguments.length && isFunction(unwrap(n.arguments[0]))) n = unwrap(n.arguments[0]);
    return n && isFunction(n) ? n : null;
  };
  walk(parsed.program, (n, parents) => {
    const parent = parents[parents.length - 1];
    if (n.type === 'FunctionDeclaration' && n.id) fns.push({ name: n.id.name, node: n, cls: null, home: parent });
    else if (n.type === 'VariableDeclarator' && n.id?.type === 'Identifier') {
      const fn = held(n.init);
      if (fn) fns.push({ name: n.id.name, node: fn, cls: null, home: parents[parents.length - 2] });
    } else if ((n.type === 'MethodDefinition' || n.type === 'PropertyDefinition') && !n.computed && !n.static && n.kind !== 'get' && n.kind !== 'set' && n.kind !== 'constructor') {
      const name = keyName(n.key), fn = held(n.value);
      if (name && fn) fns.push({ name: `this.${name}`, node: fn, cls: parent, home: parent });
    } else if (n.type === 'Property' && !n.computed && n.kind === 'init' && parent?.type === 'ObjectExpression') {
      // a method of an object (a store's actions): `this.load()` in one is its neighbour
      const name = keyName(n.key), fn = n.value && isFunction(n.value) && n.value.type !== 'ArrowFunctionExpression' ? n.value : null;
      if (name && fn) fns.push({ name: `this.${name}`, node: fn, cls: parent, home: parent });
    }
  });
  const lineOf = (/** @type {number} */ offset) => position(parsed.lines, offset).line;
  /** @type {Map<Node, ReturnType<typeof writesOf>>} */
  const known = new Map();
  /** @type {Map<Node, Set<string>>} */
  const locals = new Map();
  const localsOf = (/** @type {Node} */ fn) => { let s = locals.get(fn); if (!s) locals.set(fn, s = declared(fn)); return s; };

  /**
   * The step is another object's method, or one this class takes from the class it extends: `this.library.load()`,
   * `stores.auth.fetch()`, `collection.refetch()`. The summaries say what it sets late (spec 21.2, 21.3.3); the caller
   * reads that field of the same object before the step has set it.
   * @param {Node} call @param {Node[]} parents @param {{ stmt: Node, index: number, voided: boolean }} at
   * @param {number} callerIndex @param {Node} c the callee @param {string} name the callee as written
   */
  const elsewhere = (call, parents, at, callerIndex, c, name) => {
    if (!facts?.step || c.type !== 'MemberExpression') return;
    const obj = dotted(c.object);
    if (!obj || NOT_OURS.test(obj)) return;
    const after = afterOf(parents, at, callerIndex);
    // SM_STEPS=<file>: one line per call nobody waits for that the summaries can follow, for measuring what a wider
    // shape would report (bench/precision)
    if (process.env.SM_STEPS) {
      const far = facts.step(call, parents);
      if (far) appendFileSync(process.env.SM_STEPS, JSON.stringify({ file, line: lineOf(call.start), call: name, step: `${far.file}:${far.line}`, late: far.late, asyncCaller: !!parents[callerIndex].async, last: !after.length || leaves(after[0]), mentions: mentions(after, obj) }) + '\n');
    }
    if (!after.length) return;
    // asked only when the caller goes on to touch the same object: the question opens other files
    if (!mentions(after, obj)) return;
    const far = facts.step(call, parents);
    if (!far) return;
    const callLine = lineOf(at.stmt.start);
    if (at.voided && (parsed.comments ?? []).some((/** @type {Node} */ cm) => { const l = lineOf(cm.end); return l === callLine || l === callLine - 1; })) return;
    for (const field of far.late) {
      const key = `${obj}.${field}`;
      if (NOT_OURS.test(key)) continue;
      const read = firstRead(after, key);
      if (!read) continue;
      const where = far.file === file ? `line ${far.line}` : `${far.file}:${far.line}`;
      out.push(finding({
        rule: 'sm/not-ready', level: LEVEL, file, lines: parsed.lines, node: call, machine: null,
        scope: scopeName(parents, callerIndex), detail: `${name}:${key}`,
        message: `\`${name}(…)\` is started here and not waited for. It sets its \`${field}\` only after its own await (\`${far.name}\`, ${where}), and line ${lineOf(read.start)} reads \`${key}\` before that has happened: this code goes on with the value from before the step, and the person sees the old state until the answer lands.`,
        fix: `\`await ${name}(…)\` before line ${lineOf(read.start)}, or move the step that reads \`${key}\` into its \`.then\`.`,
      }));
      if (far.file !== file) out[out.length - 1].evidence = [{ file: far.file, line: far.line, text: `\`${far.name}\` sets \`${field}\` only after its first await` }];
      return;
    }
  };

  walk(parsed.program, (call, parents) => {
    if (call.type !== 'CallExpression') return;
    const at = statementOf(parents);
    if (!at) return;
    const callerIndex = parents.findLastIndex(p => isFunction(p));
    if (callerIndex < 0) return;
    const caller = parents[callerIndex];
    // ── the step that was started: a method of this class, or a function this scope can see
    const c = unwrap(call.callee);
    let name = null;
    /** @type {Fn | undefined} */
    let step;
    const each = c?.type === 'MemberExpression' && !c.computed && EACH.has(keyName(c.property) ?? '') ? call.arguments[0] && unwrap(call.arguments[0]) : null;
    if (each && isFunction(each) && each.async) {
      // `items.forEach(async item => …)`: one step per item, none waited for
      name = `${dotted(c.object) ?? 'list'}.${keyName(c.property)}`;
      step = { name, node: each, cls: each.type === 'ArrowFunctionExpression' ? caller : null, home: caller };
    } else {
      if (c?.type === 'Identifier') name = c.name;
      else if (c?.type === 'MemberExpression' && !c.computed && unwrap(c.object)?.type === 'ThisExpression') name = `this.${keyName(c.property)}`;
      else if (c?.type === 'MemberExpression' && !c.computed) name = dotted(c);
      if (!name) return;
      // whose `this`: the class, or the object whose method this is
      const cls = parents.findLast((p, i) => p.type === 'ClassBody' || (p.type === 'ObjectExpression' && parents[i + 1]?.type === 'Property' && isFunction(parents[i + 2] ?? call) && parents[i + 2]?.type !== 'ArrowFunctionExpression')) ?? null;
      step = fns.find(f => f.name === name && f.node !== caller && (f.cls ? f.cls === cls : parents.includes(f.home)));
    }
    if (!step) { if (name && !each) elsewhere(call, parents, at, callerIndex, c, name); return; }
    if (!each && inside(call, step.node)) return;
    let w = known.get(step.node);
    if (!w) known.set(step.node, w = writesOf(step.node));
    if (!w.late.size) return;
    const mine = localsOf(step.node), theirs = localsOf(caller);
    const early = w.early;
    const keys = [...w.late].filter(k => {
      // a value the step also sets before its first await is a flag the caller reads on purpose (`this.loading`)
      if (early.has(k)) return false;
      const head = k.split('.')[0];
      if (head === 'this') return !!step.cls;
      if (mine.has(head)) return false;                       // the step's own variable
      // one variable seen by both: the caller does not declare it, or the step is written inside the caller
      return !theirs.has(head) || inside(step.node, caller);
    });
    if (!keys.length) return;
    // `void x(); // why` on the same line or the line above: the caller chose not to wait and said so
    const callLine = lineOf(at.stmt.start);
    if (at.voided && (parsed.comments ?? []).some((/** @type {Node} */ cm) => { const l = lineOf(cm.end); return l === callLine || l === callLine - 1; })) return;
    const after = afterOf(parents, at, callerIndex);
    for (const key of keys) {
      const read = firstRead(after, key);
      if (!read) continue;
      if (each) {
        out.push(finding({
          rule: 'sm/not-ready', level: LEVEL, file, lines: parsed.lines, node: call, machine: null,
          scope: scopeName(parents, callerIndex), detail: `${name}:${key}`,
          message: `\`${name}(…)\` starts an async callback for each item and waits for none of them. Each sets \`${key}\` only after its own await, and line ${lineOf(read.start)} reads \`${key}\` before any of them has got that far: this code goes on with \`${key}\` as it was, and the person sees a result with the items missing.`,
          fix: `Wait for them before line ${lineOf(read.start)}: \`for (const item of …) { await … }\` to run them in turn, or \`await Promise.all(….map(async …))\` to run them together.`,
        }));
        break;
      }
      out.push(finding({
        rule: 'sm/not-ready', level: LEVEL, file, lines: parsed.lines, node: call, machine: null,
        scope: scopeName(parents, callerIndex), detail: `${name}:${key}`,
        message: `\`${name}(…)\` is started here and not waited for. It sets \`${key}\` only after its own await (it starts on line ${lineOf(step.node.start)}), and line ${lineOf(read.start)} reads \`${key}\` before that has happened: this code goes on with the value from before the step, and the person sees the old state until the answer lands.`,
        fix: `\`await ${name}(…)\` before line ${lineOf(read.start)}, or move the step that reads \`${key}\` into its \`.then\`.`,
      }));
      break;
    }
  });
  return out;
}

/** True when these statements touch a field of `obj` outside callbacks. @param {Node[]} stmts @param {string} obj */
function mentions(stmts, obj) {
  let found = false;
  for (const s of stmts) walk(s, (n) => {
    if (found || isFunction(n)) return false;
    if (n.type === 'MemberExpression' && dotted(n)?.startsWith(`${obj}.`)) { found = true; return false; }
  });
  return found;
}

/**
 * What runs after a call in its caller: the rest of each block on the way up, until one always leaves.
 * @param {Node[]} parents @param {{ stmt: Node, index: number }} at @param {number} callerIndex @returns {Node[]}
 */
function afterOf(parents, at, callerIndex) {
  /** @type {Node[]} */
  const after = [];
  let child = at.stmt;
  for (let i = at.index - 1; i > callerIndex; i--) {
    const p = parents[i];
    const list = p.type === 'BlockStatement' ? p.body : p.type === 'SwitchCase' ? p.consequent : null;
    if (list) {
      const rest = list.slice(list.indexOf(child) + 1);
      after.push(...rest);
      if (rest.some(leaves)) break;
    }
    if (/^(For|While|DoWhile)/.test(p.type)) break;        // a loop runs its body again: not followed
    child = p;
  }
  return after;
}

/**
 * The first read of `key` in these statements, outside callbacks (they run later). Null when the caller sets the
 * value itself first. Waiting for something else in between does not make the step done, so a read after it counts.
 * @param {Node[]} stmts @param {string} key @returns {Node | null}
 */
function firstRead(stmts, key) {
  /** @type {Node | null} */
  let read = null;
  let stop = false;
  for (const s of stmts) {
    walk(s, (n, parents) => {
      if (stop || read || isFunction(n)) return false;
      if (targets(n).some(t => t && (keyOf(t) === key || dotted(t) === key))) {
        // `this.x.push(…)` and `this.x += 1` read it too; a plain `this.x = …` makes the value the caller's own
        if (n.type === 'AssignmentExpression' && n.operator === '=') stop = true; else read = n;
        return false;
      }
      const parent = parents[parents.length - 1];
      if (key.includes('.')) {
        if (n.type !== 'MemberExpression') return;
        const d = dotted(n);
        if (d === key || d?.startsWith(key + '.')) { read = n; return false; }
      } else if (n.type === 'Identifier' && n.name === key) {
        if (parent?.type === 'MemberExpression' && parent.property === n && !parent.computed) return;
        if (parent?.type === 'Property' && parent.key === n && !parent.shorthand && !parent.computed) return;
        read = n; return false;
      }
    });
    if (stop || read) break;
  }
  return read;
}

/** `Class.method`, or the function's name, for the finding's key. @param {Node[]} parents @param {number} callerIndex */
function scopeName(parents, callerIndex) {
  const holder = parents[callerIndex - 1];
  const cls = parents.findLast((p, i) => i < callerIndex && (p.type === 'ClassDeclaration' || p.type === 'ClassExpression'));
  const own = holder?.type === 'MethodDefinition' || holder?.type === 'PropertyDefinition' || holder?.type === 'Property' ? keyName(holder.key)
    : holder?.type === 'VariableDeclarator' && holder.id?.type === 'Identifier' ? holder.id.name : parents[callerIndex].id?.name;
  return [cls?.id?.name, own ?? 'function'].filter(Boolean).join('.');
}
