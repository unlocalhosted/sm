// @ts-check
// Spec 21: bugs a React component's state can have, read from the code with no table. Each check names an order of
// events a person can cause (a request that fails, a second click, a cancel while waiting, a prop that changes while an
// answer is out) and what the state does wrong in it. Each was kept only where it held on real apps (bench/precision).
//   sm/stuck-wait    a value set before an await and put back only when the await succeeds: a failure leaves it set
//   sm/late-answer   a wait left by another handler (a cancel) while the answer is out: the answer still lands
//   sm/effect-race   an effect that re-runs on a change and sets state from an answer it never ignores: an old answer
//                    can land last
//   sm/timer-overlap a handler that sets a value and a timer to put it back, with no clear: a second click is cut short
import { finding } from './findings.mjs';
import { walk, unwrap, isFunction, isReference, position } from './parse.mjs';
import { findOwner, topLevelFunctions, reactFields } from './machine.mjs';
import { fieldOf, setterCall, ownerNames, scopeOf } from './lint.mjs';
import { deferred } from './writes.mjs';
import { shadowedIdentifiers } from './scope.mjs';

/** @typedef {import('./parse.mjs').Node} Node */
/** @typedef {{ field: string, value: Node | null, node: Node, parents: Node[], fn: Node | null }} Write */

/** A wait for time, or one that has already caught its failure, cannot fail. */
const TIME = /^(wait|sleep|delay|tick|nextFrame|frame|raf|tween|animate|after|pause|settle|idle|timeout|yieldToMain|nextTick)$/i;
/** A name that says a run is no longer current, or that the component has gone. */
const STALE = /cancel|ignore|stale|abort|active|mounted|alive|current|latest|unmount|disposed|valid|live|run|token|seq|generation|request/i;
const EFFECTS = new Set(['useEffect', 'useLayoutEffect', 'useInsertionEffect']);

/**
 * @param {string} file @param {{ program: Node, lines: number[] }} parsed
 * @param {import('./machine.mjs').Machine[]} [machines] a late answer on state a table binds is the table's
 *   flight-check (stronger, it knows the flight); the other checks hold with a table or without one
 */
export function bugFindings(file, parsed, machines = []) {
  const out = [];
  for (const [name, fnNode] of topLevelFunctions(parsed.program)) {
    if (!reactFields(fnNode)) continue;
    const owner = /** @type {import('./machine.mjs').Owner} */ (findOwner(parsed.program, 'module', name));
    if (!owner?.react?.state.size) continue;
    const ctx = { isClass: false, owner, shadowed: shadowedIdentifiers(owner.node, ownerNames(owner)) };
    const bound = new Set(machines.filter(m => m.table?.function === name).flatMap(m => [m.table?.field, ...(m.table?.flags ?? [])]).filter(Boolean));
    /** @type {Write[]} */
    const writes = [];
    /** @type {Map<string, number>} how often each state is read where it decides or shows something */
    const used = new Map();
    walk(owner.node, (n, parents) => {
      const sc = setterCall(ctx, n);
      if (sc) writes.push({ field: sc.field, value: sc.value ? unwrap(sc.value) : null, node: n, parents: [...parents], fn: [...parents].reverse().find(p => isFunction(p) && p !== owner.node) ?? null });
      if (n.type === 'Identifier' && owner.react?.state.has(n.name) && isReference(n, parents[parents.length - 1]) && fieldOf(ctx, n) === n.name) used.set(n.name, (used.get(n.name) ?? 0) + 1);
    });
    const at = (/** @type {Node} */ n) => position(parsed.lines, n.start).line;
    const label = owner.label;
    const report = (/** @type {string} */ rule, /** @type {Write} */ w, /** @type {string} */ detail, /** @type {string} */ message, /** @type {string} */ fix) =>
      out.push(finding({ rule, file, lines: parsed.lines, node: w.node, machine: null, scope: scopeOf(ctx, w.parents), detail, message, fix }));

    for (const w of writes) {
      if (!w.fn || !used.get(w.field)) continue;
      // ── stuck-wait and late-answer start from a write before an await in the same function
      const wait = awaitAfter(w.fn, w.node.end);
      if (wait && isSet(w.value)) {
        // a release puts the value back to one of its states (a literal); a write of the answer's data is no release
        const releases = writes.filter(r => r.field === w.field && r !== w && r.node.start > wait.end && inFunction(r, w.fn) && literal(r.value) && !same(r.value, w.value));
        // the wait that can fail: the first await before the release that leaves the page (`await sleep(200)` first
        // cannot fail; the request after it can)
        const fn = /** @type {Node} */ (w.fn);
        const firstRelease = Math.min(...releases.map(r => r.node.start));
        const risky = awaitsIn(fn, w.node.end, firstRelease).find(a => leavesPage(a.argument) && !caught(a.argument) && !byValue(fn, a) && !handlesOwn(owner.node, a));
        if (risky && releases.length) {
          if (!releasedOnFailure(fn, risky, releases)) {
            const v = show(w.value);
            report('sm/stuck-wait', w, w.field,
              `\`${label.replace('()', '')}().${w.field}\` is set to ${v} before the await on line ${at(risky)} and put back only when it succeeds: if \`${callText(risky.argument)}\` fails, \`${w.field}\` stays ${v} until the component remounts.`,
              `Put it back in a \`finally\`: \`try { await … } finally { ${setterOf(w.field)}(${show(releases[0].value, true)}) }\`, or in the \`catch\` as well.`);
          }
        }
        if (releases.length) {
          // late-answer: another handler moves the value out of its wait while the answer is out
          const answer = bound.has(w.field) ? undefined : releases.find(r => !guardedByRun(r, w.fn));
          const away = answer && writes.find(o => o.field === w.field && o.fn && !inFunction(o, w.fn) && !inFunction(w, /** @type {Node} */ (o.fn))
            && !same(o.value, w.value) && !same(o.value, answer.value) && !mountOnly(o) && literal(o.value));
          if (answer && away && !answer.parents.some(p => p.type === 'CatchClause') && !answer.parents.some(p => p.type === 'TryStatement' && p.finalizer && answer.parents.includes(p.finalizer))) {
            const by = handlerName(away) ?? `the handler on line ${at(away.node)}`;
            report('sm/late-answer', answer, w.field,
              `If ${by} moves \`${w.field}\` to ${show(away.value)} while the await on line ${at(wait)} is out, the answer still lands and moves it to ${show(answer.value)}: the move is undone.`,
              `Ignore an answer that is no longer current: keep a run number in a ref, take one before the await, and set \`${w.field}\` only when it is still the latest (\`if (run.current !== mine) return\`), or abort the request when ${by} runs.`);
          }
        }
      }
    }

    // ── effect-race: per effect that re-runs on a change
    walk(owner.node, (n, parents) => {
      if (n.type !== 'CallExpression' || !EFFECTS.has(calleeName(n) ?? '')) return;
      const [cb, deps] = n.arguments.map(a => unwrap(a));
      if (!cb || !isFunction(cb) || deps?.type !== 'ArrayExpression' || !deps.elements.length) return;
      if (cleansUp(cb)) return;
      // only a value taken from the answer can be the old one; `setReady(true)` is the same from every run
      const late = writes.find(w => w.parents.includes(cb) && used.get(w.field) && !literal(w.value) && afterAnswer(w, cb) && !guardedByRun(w, cb));
      if (!late) return;
      // the request must be made from what the effect depends on: an answer that ignores the dependency is the same
      // answer from every run (`fetchToken()` re-run when the translation changes)
      const names = /** @type {string[]} */ (deps.elements.map(e => e && sourceName(e)).filter(Boolean));
      const asked = askedWith(cb, names.map(n => n.split('.')[0]));
      if (!asked) return;
      const dep = `\`${asked}\``;
      report('sm/effect-race', late, late.field,
        `When ${dep} changes while this effect's request is out, the effect runs again and both answers land; the older one can land last, and \`${late.field}\` then shows the answer for the old ${dep}.`,
        `Ignore the answer once the effect has re-run: \`let ignore = false; … if (!ignore) ${setterOf(late.field)}(…); return () => { ignore = true }\` (or abort the request in the cleanup).`);
      void parents;
    });

    // ── timer-overlap: a handler sets a value and a native timer to put it back, and never clears the timer
    const timed = new Set();
    for (const w of writes) {
      const h = w.fn;
      if (!h || !isSet(w.value) || inEffect(w) || !used.get(w.field)) continue;
      const timer = timerIn(h, w.node.end);
      if (!timer || timed.has(timer.cb)) continue;
      const back = writes.find(r => r.field === w.field && r.parents.includes(timer.cb) && !same(r.value, w.value));
      // the timer only puts values back (how long a label shows); a timer that finishes work (removes the dialog it
      // was closing) ends the same way from either click
      if (!back || !onlyPutsBack(timer.cb, writes) || clears(h) || guardedBy(w, w.field, ctx) || reentryGuarded(h, w)) continue;
      timed.add(timer.cb);
      const ms = timer.ms != null ? `${timer.ms} ms` : 'the delay';
      report('sm/timer-overlap', w, w.field,
        `Running this again within ${ms} starts a second timer while the first is still set: the first puts \`${w.field}\` back to ${show(back.value)} early, cutting the second ${show(w.value)} short.`,
        `Keep the timer in a ref and clear it before starting the next: \`clearTimeout(timer.current); timer.current = setTimeout(…)\`.`);
    }
  }
  return out;
}

/**
 * An await that leaves the page: the network, the disk, the clipboard, a module to load. Work done in the page (a
 * simulation, an animation, a local computation) does not fail for reasons outside the code, so a wait on it is left
 * out; a request can fail on any day (a dropped connection, a server error). Read from the call's name: `fetch`,
 * a mutation or query, and verbs that name a request (`save`, `delete…`, `create…`, `upload`, `send`, `checkout…`).
 * `Promise.all` leaves the page when one of its calls does.
 * @param {Node} arg
 */
function leavesPage(arg) {
  const u = unwrap(arg);
  if (u?.type === 'ImportExpression') return true;
  const name = calleeName(u);
  if (!name) return false;
  if (name === 'all' || name === 'race' || name === 'any') {
    const list = unwrap(/** @type {Node} */ (u).arguments?.[0]);
    return list?.type === 'ArrayExpression' && list.elements.some((/** @type {Node} */ e) => e && leavesPage(e));
  }
  return OUT.test(name) || /Mutation|Query|Request|Api|Fetch|Upload|Download/.test(name);
}
const OUT = /^(fetch|axios|request|mutate|query|refetch|post|put|patch|get[A-Z]|delete|del[A-Z]|upload|download|send|submit|save|load|create|update|remove|insert|upsert|find|sign|log(in|out)|register|verify|invite|subscribe|unsubscribe|checkout|pay|charge|cancel|confirm|transfer|sync|connect|disconnect|resend|writeText|readText|read[A-Z]|requestPermission|share|publish|archive|restore|import|export|install|validate[A-Z]|test[A-Z]|enable|disable|activate|deactivate|refresh|revoke|generate|execute|run[A-Z]*(Query|Mutation|Request))/;

/** A timer callback that only puts values back: every statement in it is a setter call with a literal. @param {Node} cb @param {Write[]} writes */
function onlyPutsBack(cb, writes) {
  const body = cb.body?.type === 'BlockStatement' ? cb.body.body : [{ type: 'ExpressionStatement', expression: cb.body }];
  return body.every((/** @type {Node} */ s) => s.type === 'ExpressionStatement' && writes.some(w => w.node === unwrap(s.expression) && literal(w.value)));
}

/** The handler returns early on a busy test before the write (`if (loadingRef.current) return`). @param {Node} h @param {Write} w */
function reentryGuarded(h, w) {
  const body = h.body?.type === 'BlockStatement' ? h.body.body : [];
  return body.some((/** @type {Node} */ s) => s.type === 'IfStatement' && s.end <= w.node.start
    && (s.consequent.type === 'ReturnStatement' || (s.consequent.type === 'BlockStatement' && s.consequent.body.some((/** @type {Node} */ x) => x.type === 'ReturnStatement'))));
}

// ── helpers ──────────────────────────────────────────────────────────────────────────────────────────────

/** The first await in the function body (not in a nested function) after an offset. @param {Node} fn @param {number} from @returns {Node | null} */
function awaitAfter(fn, from) {
  /** @type {Node | null} */
  let found = null;
  walk(fn, (n) => {
    if (found) return false;
    if (n !== fn && isFunction(n)) return false;
    if (n.type === 'AwaitExpression' && n.start >= from) found = n;
  });
  return found;
}

/** Every await in the function body (not in a nested function) between two offsets. @param {Node} fn @param {number} from @param {number} to */
function awaitsIn(fn, from, to) {
  /** @type {Node[]} */
  const out = [];
  walk(fn, (n) => {
    if (n !== fn && isFunction(n)) return false;
    if (n.type === 'AwaitExpression' && n.start >= from && n.end <= to) out.push(n);
  });
  return out;
}

/** A value that starts a wait: `true`, or a string state. @param {Node | null} v */
function isSet(v) {
  return !!v && v.type === 'Literal' && (v.value === true || (typeof v.value === 'string' && v.value !== ''));
}
/** @param {Node | null} v */
function literal(v) {
  return !!v && ((v.type === 'Literal') || (v.type === 'Identifier' && v.name === 'undefined'));
}
/** @param {Node | null} a @param {Node | null} b */
function same(a, b) {
  return !!a && !!b && a.type === 'Literal' && b.type === 'Literal' && a.value === b.value;
}
/** @param {Node | null} v @param {boolean} [bare] */
function show(v, bare = false) {
  if (!v) return bare ? '…' : 'a new value';
  if (v.type === 'Literal') return bare ? JSON.stringify(v.value).replace(/"/g, "'") : `\`${typeof v.value === 'string' ? `'${v.value}'` : String(v.value)}\``;
  if (v.type === 'Identifier') return bare ? v.name : `\`${v.name}\``;
  return bare ? '…' : 'a new value';
}
/** @param {string} field */
function setterOf(field) { return `set${field[0].toUpperCase()}${field.slice(1)}`; }

/** True when the write runs inside the function (directly or in a callback made there). @param {Write} w @param {Node} fn */
function inFunction(w, fn) { return w.fn === fn || w.parents.includes(fn); }

/** @param {Node | null | undefined} call */
function calleeName(call) {
  const n = call && unwrap(call);
  if (!n) return null;
  if (n.type === 'NewExpression') return 'Promise';
  if (n.type !== 'CallExpression') return null;
  const c = unwrap(n.callee);
  return c?.type === 'Identifier' ? c.name : c?.type === 'MemberExpression' && !c.computed ? c.property?.name ?? null : null;
}
/** The awaited call as a short text. @param {Node} n */
function callText(n) {
  const u = unwrap(n);
  if (u?.type === 'CallExpression') {
    const c = unwrap(u.callee);
    if (c?.type === 'Identifier') return `${c.name}(…)`;
    if (c?.type === 'MemberExpression' && !c.computed) return `${sourceName(c.object) ?? '…'}.${c.property.name}(…)`;
  }
  return 'it';
}
/** @param {Node} n */
function sourceName(n) {
  const u = unwrap(n);
  if (u?.type === 'Identifier') return u.name;
  if (u?.type === 'MemberExpression' && !u.computed) { const o = sourceName(u.object); return o ? `${o}.${u.property.name}` : u.property.name; }
  if (u?.type === 'ThisExpression') return 'this';
  return null;
}
/** An awaited promise that already catches its failure (`await x().catch(…)`, `Promise.allSettled`). @param {Node} arg */
function caught(arg) {
  const name = calleeName(arg);
  return name === 'catch' || name === 'allSettled';
}

const VERDICT = new Set(['status', 'success', 'ok', 'error', 'errors', 'failed', 'isSuccess', 'isError']);
/**
 * A call that reports failure as a value: its answer is asked whether it worked (`result.status === 'successful'`,
 * `const { error } = await …`). Such an API catches its own failures, so the await does not throw.
 * @param {Node} fn @param {Node} wait
 */
function byValue(fn, wait) {
  // `fetch` answers an HTTP error with a status, but a dropped connection with a throw
  if (calleeName(wait.argument) === 'fetch') return false;
  /** @type {Node | null} */
  let decl = null;
  walk(fn, (n) => { if (decl) return false; if (n.type === 'VariableDeclarator' && n.init && unwrap(n.init) === wait) decl = n; });
  if (!decl) return false;
  const id = /** @type {Node} */ (decl).id;
  if (id.type === 'ObjectPattern') return id.properties.some((/** @type {Node} */ p) => p.type === 'Property' && VERDICT.has(p.key?.name));
  if (id.type !== 'Identifier') return false;
  let asked = false;
  walk(fn, (n) => {
    if (asked) return false;
    if (n.type === 'MemberExpression' && !n.computed && unwrap(n.object)?.type === 'Identifier' && unwrap(n.object).name === id.name && VERDICT.has(n.property?.name)) asked = true;
  });
  return asked;
}

/**
 * A call to the component's own function that catches its failures: every await in it sits in a `try` whose `catch`
 * does not throw again (an import step's `handleContinue` that reports the error through `onError`).
 * @param {Node} root @param {Node} wait
 */
function handlesOwn(root, wait) {
  const call = unwrap(wait.argument);
  const c = call?.type === 'CallExpression' ? unwrap(call.callee) : null;
  if (c?.type !== 'Identifier') return false;
  /** @type {Node | null} */
  let target = null;
  walk(root, (n) => {
    if (target) return false;
    if (n.type === 'FunctionDeclaration' && n.id?.name === c.name) target = n;
    if (n.type === 'VariableDeclarator' && n.id?.type === 'Identifier' && n.id.name === c.name) {
      let init = unwrap(n.init);
      if (init?.type === 'CallExpression' && isFunction(unwrap(init.arguments[0]))) init = unwrap(init.arguments[0]);
      if (init && isFunction(init)) target = init;
    }
  });
  if (!target) return false;
  const fn = /** @type {Node} */ (target);
  let bare = false, any = false;
  walk(fn, (n, parents) => {
    if (bare) return false;
    if (n !== fn && isFunction(n)) return false;
    if (n.type !== 'AwaitExpression') return;
    any = true;
    const guarded = parents.some((t, i) => t.type === 'TryStatement' && parents[i + 1] === t.block && t.handler
      && !t.handler.body.body.some((/** @type {Node} */ s) => s.type === 'ThrowStatement'));
    if (!guarded) bare = true;
  });
  return any && !bare;
}

/**
 * True when every way the await can fail still reaches a release: a `finally` around it that releases, or a `catch`
 * that releases or swallows the failure and lets the function reach a release after the `try`.
 * @param {Node} fn @param {Node} wait @param {Write[]} releases
 */
function releasedOnFailure(fn, wait, releases) {
  /** @type {Node[]} */
  let chain = [];
  walk(fn, (n, parents) => {
    if (chain.length) return false;
    if (n === wait) chain = [...parents];
  });
  const has = (/** @type {Node | null | undefined} */ node) => !!node && releases.some(r => r.node.start >= node.start && r.node.end <= node.end);
  for (let i = chain.length - 1; i >= 0; i--) {
    const t = chain[i];
    if (t === fn) break;
    if (t.type !== 'TryStatement' || chain[i + 1] !== t.block) continue;
    if (has(t.finalizer)) return true;
    if (!t.handler) continue;
    if (has(t.handler.body)) return true;
    const leaves = t.handler.body.body.some((/** @type {Node} */ s) => s.type === 'ThrowStatement' || s.type === 'ReturnStatement');
    if (leaves) { if (t.handler.body.body.some((/** @type {Node} */ s) => s.type === 'ThrowStatement')) continue; return false; }
    // the failure is swallowed: a release after the try runs
    return releases.some(r => r.node.start > t.end && r.parents.includes(fn));
  }
  return false;
}

/** A write under a test that asks whether this run is still the current one (a token, a cancel flag, a ref). @param {Write} w @param {Node} fn */
function guardedByRun(w, fn) {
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

/** A write in an effect that runs once, on mount (`useEffect(…, [])`): it cannot run while a later wait is out. @param {Write} w */
function mountOnly(w) {
  return w.parents.some((p, i) => {
    const call = w.parents[i - 1];
    return isFunction(p) && call?.type === 'CallExpression' && EFFECTS.has(calleeName(call) ?? '') && unwrap(call.arguments[1])?.type === 'ArrayExpression' && unwrap(call.arguments[1]).elements.length === 0;
  });
}
/** @param {Write} w */
function inEffect(w) {
  return w.parents.some((p, i) => isFunction(p) && w.parents[i - 1]?.type === 'CallExpression' && EFFECTS.has(calleeName(w.parents[i - 1]) ?? ''));
}

/** The name a handler is held by, as the message names it. @param {Write} w */
function handlerName(w) {
  for (let i = w.parents.length - 1; i > 0; i--) {
    const p = w.parents[i];
    if (!isFunction(p)) continue;
    if (p.type === 'FunctionDeclaration' && p.id) return `\`${p.id.name}\``;
    let up = w.parents[i - 1];
    if (up?.type === 'CallExpression') up = w.parents[i - 2];
    if (up?.type === 'VariableDeclarator' && up.id?.type === 'Identifier') return `\`${up.id.name}\``;
    if (up?.type === 'JSXExpressionContainer') { const attr = w.parents[i - 2]; if (attr?.type === 'JSXAttribute') return `the \`${attr.name?.name}\` handler`; }
  }
  return null;
}

/** An effect cleanup that stops old work: it sets a flag, aborts, unsubscribes or clears. @param {Node} cb */
function cleansUp(cb) {
  let found = false;
  const body = cb.body;
  const returns = body?.type === 'BlockStatement' ? body.body.filter((/** @type {Node} */ s) => s.type === 'ReturnStatement' && s.argument) : [];
  for (const r of returns) {
    const f = unwrap(r.argument);
    if (isFunction(f) || f?.type === 'Identifier' || f?.type === 'CallExpression') found = true;
  }
  return found;
}

/**
 * The dependency the effect's request is made from: one named inside an awaited expression, in the call a `.then` hangs
 * on, or in the arguments of a call that starts the effect's own async function (`check(debouncedName)`).
 * @param {Node} cb @param {string[]} deps @returns {string | null}
 */
function askedWith(cb, deps) {
  /** @type {string | null} */
  let found = null;
  const names = (/** @type {Node} */ n) => {
    walk(n, (u) => { if (found) return false; if (u.type === 'Identifier' && deps.includes(u.name)) found = u.name; });
  };
  // what a request is asked with: a call's arguments (the function called is no data), or any other expression
  const asks = (/** @type {Node} */ e) => { const u = unwrap(e); if (u?.type === 'CallExpression') u.arguments.forEach(names); else if (u) names(u); };
  /** @type {Set<string>} the effect's own functions */
  const own = new Set();
  walk(cb, (n, parents) => {
    if (n !== cb && isFunction(n)) {
      const up = parents[parents.length - 1];
      if (n.type === 'FunctionDeclaration' && n.id) own.add(n.id.name);
      if (up?.type === 'VariableDeclarator' && up.id?.type === 'Identifier') own.add(up.id.name);
    }
  });
  walk(cb, (n) => {
    if (found) return false;
    if (n.type === 'AwaitExpression') asks(n.argument);
    if (n.type === 'CallExpression') {
      const c = unwrap(n.callee);
      if (c?.type === 'MemberExpression' && !c.computed && c.property?.name === 'then') asks(c.object);
      if (c?.type === 'Identifier' && own.has(c.name)) n.arguments.forEach(names);
    }
  });
  return found;
}

/** True when the write in the effect runs after an answer: past an await, or in a then/catch callback, in the effect. @param {Write} w @param {Node} cb */
function afterAnswer(w, cb) {
  const i = w.parents.indexOf(cb);
  for (let j = i + 1; j < w.parents.length; j++) {
    const p = w.parents[j];
    if (isFunction(p) && deferred(p, w.parents.slice(0, j)) && calleeName(w.parents[j - 1]) !== 'setTimeout' && calleeName(w.parents[j - 1]) !== 'setInterval' && calleeName(w.parents[j - 1]) !== 'requestIdleCallback') return true;
  }
  const fn = w.fn ?? cb;
  let waited = false;
  walk(fn, (n) => {
    if (waited) return false;
    if (n !== fn && isFunction(n)) return false;
    if (n.type === 'AwaitExpression' && n.end <= w.node.start && !TIME.test(calleeName(n.argument) ?? '')) waited = true;
  });
  return waited;
}

/** A native timer started in the function after an offset, with its callback and delay. @param {Node} fn @param {number} from */
function timerIn(fn, from) {
  /** @type {{ cb: Node, ms: number | null } | null} */
  let found = null;
  walk(fn, (n) => {
    if (found) return false;
    if (n !== fn && isFunction(n) && !(n.start > from)) return false;
    if (n.type === 'CallExpression' && n.start >= from && calleeName(n) === 'setTimeout') {
      const cb = unwrap(n.arguments[0]);
      const ms = unwrap(n.arguments[1]);
      if (cb && isFunction(cb)) found = { cb, ms: ms?.type === 'Literal' && typeof ms.value === 'number' ? ms.value : null };
    }
  });
  return found;
}
/** The handler clears a timer or keeps the one it starts. @param {Node} fn */
function clears(fn) {
  let found = false;
  walk(fn, (n, parents) => {
    if (found) return false;
    if (n.type === 'CallExpression' && calleeName(n) === 'clearTimeout') found = true;
    // the timer's id is kept: `t.current = setTimeout(…)`, `const id = setTimeout(…)` handed on
    if (n.type === 'CallExpression' && calleeName(n) === 'setTimeout') {
      const up = parents[parents.length - 1];
      if (up?.type === 'AssignmentExpression' || up?.type === 'VariableDeclarator' || up?.type === 'ReturnStatement') found = true;
    }
  });
  return found;
}
/** The write runs only while the value passed a test of itself (`if (copied) return` before it, or under `!copied &&`). @param {Write} w @param {string} field @param {any} ctx */
function guardedBy(w, field, ctx) {
  const reads = (/** @type {Node} */ test) => {
    let hit = false;
    walk(test, (u, up) => { if (hit || isFunction(u)) return false; if (u.type === 'Identifier' && isReference(u, up[up.length - 1] ?? test) && fieldOf(ctx, u) === field) hit = true; });
    return hit;
  };
  for (let i = w.parents.length - 1; i >= 0; i--) {
    const p = w.parents[i], c = w.parents[i + 1] ?? w.node;
    if ((p.type === 'IfStatement' || p.type === 'ConditionalExpression') && c !== p.test && reads(p.test)) return true;
    if (p.type === 'LogicalExpression' && c === p.right && reads(p.left)) return true;
    if (p.type === 'BlockStatement') {
      const k = p.body.indexOf(c);
      if (p.body.slice(0, k).some((/** @type {Node} */ s) => s.type === 'IfStatement' && reads(s.test))) return true;
    }
    if (p.type === 'JSXElement') {
      // the trigger is disabled while the value is set: `<button disabled={copied} onClick={copy}>`
      const attrs = p.openingElement?.attributes ?? [];
      if (attrs.some((/** @type {Node} */ a) => a.type === 'JSXAttribute' && /^(disabled|aria-disabled|loading|isDisabled|isLoading)$/.test(a.name?.name ?? '') && a.value && reads(a.value))) return true;
    }
  }
  return false;
}
