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
import { walk, unwrap, isFunction, isReference, position, thisMember, topLevelClass, keyName, isStringLiteral } from './parse.mjs';
import { findOwner, topLevelFunctions, reactFields } from './machine.mjs';
import { fieldOf, setterCall, ownerNames, scopeOf } from './lint.mjs';
import { deferred } from './writes.mjs';
import { guardedByRun } from './pins.mjs';
import { shadowedIdentifiers } from './scope.mjs';

/** @typedef {import('./parse.mjs').Node} Node */
/** @typedef {{ field: string, value: Node | null, node: Node, parents: Node[], fn: Node | null }} Write */

/** A wait for time, or one that has already caught its failure, cannot fail. */
const TIME = /^(wait|sleep|delay|tick|nextFrame|frame|raf|tween|animate|after|pause|settle|idle|timeout|yieldToMain|nextTick)$/i;
/** A name that says a run is no longer current, or that the component has gone. */
const EFFECTS = new Set(['useEffect', 'useLayoutEffect', 'useInsertionEffect']);

/**
 * @param {string} file @param {{ program: Node, lines: number[] }} parsed
 * @param {import('./machine.mjs').Machine[]} [machines] a late answer on state a table binds is the table's
 *   flight-check (stronger, it knows the flight); the other checks hold with a table or without one
 * @param {((wait: Node) => import('./facts.mjs').CallFact) | null} [facts] spec 21.2: what an awaited call does, read from
 *   the function it names (in this file or another), the project's `calls` list and the known clients; where it
 *   answers "unknown", the call's name decides as before
 */
export function bugFindings(file, parsed, machines = [], facts = null) {
  const out = [];
  PROGRAM = parsed.program;
  LOCAL = new Map();
  CLASS_PROPS = null;
  FACTS = facts;
  FACT = new WeakMap();
  for (const [name, fnNode] of topLevelFunctions(parsed.program)) {
    if (!reactFields(fnNode)) {
      doubleSubmit(file, parsed, fnNode, { isClass: false, owner: { react: { setters: new Map() }, lets: new Set() }, shadowed: new Set() }, out);
      continue;
    }
    const owner = /** @type {import('./machine.mjs').Owner} */ (findOwner(parsed.program, 'module', name));
    if (!owner?.react?.state.size) continue;
    const ctx = { isClass: false, owner, shadowed: shadowedIdentifiers(owner.node, ownerNames(owner)) };
    // a late answer on state a table binds is that table's flight-check, which runs only when the table names a token; a
    // generated table has none, so the check here stays on for it
    const bound = new Set(machines.filter(m => m.table?.function === name && m.table?.token).flatMap(m => [m.table?.field, ...(m.table?.flags ?? [])]).filter(Boolean));
    /** @type {Write[]} */
    const writes = [];
    /** @type {Map<string, number>} how often each state is read where it decides or shows something */
    const used = new Map();
    walk(owner.node, (n, parents) => {
      const sc = setterCall(ctx, n);
      if (sc) writes.push({ field: sc.field, value: sc.value ? unwrap(sc.value) : null, node: n, parents: [...parents], fn: hostFunction(parents, owner.node) });
      if (n.type === 'Identifier' && owner.react?.state.has(n.name) && isReference(n, parents[parents.length - 1]) && fieldOf(ctx, n) === n.name) used.set(n.name, (used.get(n.name) ?? 0) + 1);
    });
    const at = (/** @type {Node} */ n) => position(parsed.lines, n.start).line;
    const label = owner.label;
    const report = (/** @type {string} */ rule, /** @type {Write} */ w, /** @type {string} */ detail, /** @type {string} */ message, /** @type {string} */ fix, /** @type {import('./facts.mjs').Why[]} */ evidence = []) =>
      out.push(withEvidence(finding({ rule, file, lines: parsed.lines, node: w.node, machine: null, scope: scopeOf(ctx, w.parents), detail, message, fix }), evidence));

    /** @type {Set<Write>} writes already reported as a stuck wait */
    const waited = new Set();
    for (const w of writes) {
      if (!w.fn || !used.get(w.field)) continue;
      // ── stuck-wait and late-answer start from a write before an await in the same function
      const wait = awaitAfter(w.fn, w.node.end);
      // a `.then` with no `.catch` or `.finally`, and the value put back only in it
      const chain = isSet(w.value) ? thenOnly(w.fn, w, writes) : null;
      if (chain) {
        waited.add(w);
        const v = show(w.value);
        report('sm/stuck-wait', w, w.field,
          `\`${label.replace('()', '')}().${w.field}\` is set to ${v} before \`${callText(chain)}\` on line ${at(chain)} and put back only in its \`.then\`: if the call fails, nothing runs and \`${w.field}\` stays ${v} until the component remounts.`,
          `Put it back in a \`.finally(() => ${setterOf(w.field)}(…))\` on the chain, or in a \`.catch\` as well.`);
      }
      if (wait && isSet(w.value) && !chain && leadsTo(w, wait)) {
        // a release puts the value back to one of its states (a literal); a write of the answer's data is no release
        const releases = writes.filter(r => r.field === w.field && r !== w && r.node.start > wait.end && inFunction(r, w.fn) && literal(r.value) && !same(r.value, w.value));
        // the wait that can fail: the first await before the release that leaves the page (`await sleep(200)` first
        // cannot fail; the request after it can)
        const fn = /** @type {Node} */ (w.fn);
        const firstRelease = Math.min(...releases.map(r => r.node.start));
        const risky = releases.length ? awaitsIn(fn, w.node.end, firstRelease).find(a => canFail(fn, a, false, () => handlesOwn(owner.node, a))) : undefined;
        const anyWait = releases.length ? awaitsIn(fn, w.node.end, firstRelease)[0] : null;
        const holders = writes.filter(r => r.field === w.field && literal(r.value) && !same(r.value, w.value)).map(r => r.fn);
        const all = writes.filter(r => r.field === w.field && r !== w && r.node.start > w.node.end && inFunction(r, fn) && literal(r.value) && !same(r.value, w.value));
        const exit = anyWait ? earlyReturn(fn, anyWait, releases, holders, w.node.end, all) : null;
        if (exit) {
          waited.add(w);
          const v = show(w.value);
          report('sm/stuck-wait', w, w.field,
            `\`${label.replace('()', '')}().${w.field}\` is set to ${v} before the await on line ${at(anyWait)}, and the \`return\` on line ${at(exit)} leaves before it is put back: on that path \`${w.field}\` stays ${v} until the component remounts.`,
            `Put it back in a \`finally\` around the work, so every way out puts it back.`);
        } else if (risky && releases.length) {
          if (!releasedOnFailure(fn, risky, releases)) {
            waited.add(w);
            const v = show(w.value);
            const reason = reasonOf(file, risky);
            report('sm/stuck-wait', w, w.field,
              `\`${label.replace('()', '')}().${w.field}\` is set to ${v} before the await on line ${at(risky)} and put back only when it succeeds: if \`${callText(risky.argument)}\` fails${reason.text}, \`${w.field}\` stays ${v} until the component remounts.`,
              `Put it back in a \`finally\`: \`try { await … } finally { ${setterOf(w.field)}(${show(releases[0].value, true)}) }\`, or in the \`catch\` as well.`, reason.evidence);
          }
        }
        // the mirror: put back only in the `catch`, and the success path neither puts it back nor leaves
        if (!waited.has(w) && BUSY.test(w.field) && all.length && all.every(r => r.parents.some(p => p.type === 'CatchClause' && p.start > w.node.end)) && !staysOrLeaves(fn, w, writes, owner.node)) {
          waited.add(w);
          const v = show(w.value);
          report('sm/stuck-wait', w, w.field,
            `\`${label.replace('()', '')}().${w.field}\` is set to ${v} before the await on line ${at(wait)} and put back only in the \`catch\` on line ${at(all[0].node)}: when the work succeeds, \`${w.field}\` stays ${v}, and the next time this is shown it is still waiting.`,
            `Put it back in a \`finally\`, so success and failure both put it back.`);
        }
        // one arm of an `if`/`else` after the wait puts it back, and the other ends without it
        const arm = waited.has(w) ? null : bareArm(fn, wait, all, writes.filter(r => r.field === w.field));
        if (arm) {
          waited.add(w);
          const v = show(w.value);
          report('sm/stuck-wait', w, w.field,
            `\`${label.replace('()', '')}().${w.field}\` is set to ${v} before the await on line ${at(wait)} and put back on line ${at(arm.release.node)}, in one branch of the \`if\` on line ${at(arm.test)}: the other branch (line ${at(arm.bare)}) ends without putting it back, and \`${w.field}\` stays ${v} until the component remounts.`,
            `Put it back in a \`finally\` around the work, so every branch puts it back.`);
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
    doubleSubmit(file, parsed, owner.node, ctx, out);
  }
  // ── a class's fields (spec 21.1): the same stuck wait, on `this.running = true; await …; this.running = false`
  for (const stmt of parsed.program.body) {
    const cls = topLevelClass(stmt);
    if (!cls) continue;
    /** @type {Write[]} */
    const writes = [];
    /** @type {Map<string, number>} */
    const tested = new Map();
    walk(cls.node, (n, parents) => {
      if (n.type === 'AssignmentExpression' && n.operator === '=') {
        const f = thisMember(n.left);
        if (f) writes.push({ field: f, value: unwrap(n.right), node: n, parents: [...parents], fn: hostFunction(parents, null) });
      }
      // MobX's `set(this, 'loader', undefined)`
      if (n.type === 'CallExpression' && unwrap(n.callee)?.type === 'Identifier' && unwrap(n.callee).name === 'set' && unwrap(n.arguments[0])?.type === 'ThisExpression' && isStringLiteral(unwrap(n.arguments[1])) && n.arguments[2]) {
        writes.push({ field: unwrap(n.arguments[1]).value, value: unwrap(n.arguments[2]), node: n, parents: [...parents], fn: hostFunction(parents, null) });
      }
      // a React class's state: `this.setState({ loading: true })` writes each key it names
      if (n.type === 'CallExpression' && thisMember(n.callee) === 'setState') {
        for (const [key, value] of literalKeys(n.arguments[0])) writes.push({ field: key, value, node: n, parents: [...parents], fn: hostFunction(parents, null) });
      }
      const test = n.type === 'IfStatement' || n.type === 'ConditionalExpression' ? n.test : n.type === 'LogicalExpression' ? n : null;
      if (test) walk(test, (u) => {
        if (isFunction(u)) return false;
        const f = thisMember(u) ?? (u.type === 'MemberExpression' && !u.computed && thisMember(u.object) === 'state' ? u.property?.name : null);
        if (f) tested.set(f, (tested.get(f) ?? 0) + 1);
      });
    });
    const method = (/** @type {Write} */ w) => {
      const m = w.parents.find(p => p.type === 'MethodDefinition' || p.type === 'PropertyDefinition');
      const k = m ? keyName(m.key, m.computed) : null;
      return k ? `${cls.name}.${k}` : cls.name;
    };
    // a private field can be tested by its own class only: its name alone does not make it a wait someone shows
    const hidden = new Set(cls.node.body.body.filter((/** @type {Node} */ m) => m.type === 'PropertyDefinition' && (m.accessibility === 'private' || m.key?.type === 'PrivateIdentifier')).map((/** @type {Node} */ m) => keyName(m.key, m.computed)));
    promiseCache(file, parsed, out, cls);
    fieldWaits(file, parsed, out, { name: cls.name, root: cls.node, writes, tested, hidden, scope: method, life: 'for the life of the object, and every test of it after that takes the wrong branch',
      back: (f, v) => writes.some(w => w.field === f && w.node.type === 'CallExpression') ? `this.setState({ ${f}: ${v} })` : `this.${f} = ${v}` });
  }
  // ── a Zustand store: `create((set) => ({ load: async () => { set({ loading: true }); await …; set({ loading: false }) } }))`
  walk(parsed.program, (n, parents) => {
    if (!isFunction(n) || n.params?.[0]?.type !== 'Identifier' || n.params[0].name !== 'set') return;
    const made = unwrap(n.body);
    if (made?.type !== 'ObjectExpression' && !(n.body?.type === 'BlockStatement' && n.body.body.some((/** @type {Node} */ s) => s.type === 'ReturnStatement' && unwrap(s.argument)?.type === 'ObjectExpression'))) return;
    if (!parents.some(p => p.type === 'CallExpression')) return;
    const decl = [...parents].reverse().find(p => p.type === 'VariableDeclarator' && p.id?.type === 'Identifier');
    const name = decl?.id.name ?? 'store';
    /** @type {Write[]} */
    const writes = [];
    walk(n, (u, up) => {
      if (u.type !== 'CallExpression' || unwrap(u.callee)?.type !== 'Identifier' || unwrap(u.callee).name !== 'set') return;
      const chain = [...parents, ...up];
      for (const [key, value] of literalKeys(u.arguments[0])) writes.push({ field: key, value, node: u, parents: chain, fn: hostFunction(up, n) });
    });
    const method = (/** @type {Write} */ w) => {
      const m = w.parents.slice(parents.length).find(p => p.type === 'Property' && !p.computed && isFunction(unwrap(p.value)));
      const k = m ? keyName(m.key) : null;
      return k ? `${name}.${k}` : name;
    };
    fieldWaits(file, parsed, out, { name, root: n, writes, tested: new Map(), scope: method, life: 'in the store, and everything that shows it keeps waiting', back: (f, v) => `set({ ${f}: ${v} })` });
    return false;
  });
  return out;
}

/** A field that says by its name that something is being waited for: components test it even when its owner does not. */
const BUSY = /^_?(is)?(busy|loading|loader|pending|fetching|saving|submitting|deleting|uploading|refreshing)([A-Z_]\w*)?$|(Loading|Loader|Pending|Fetching|Saving|Submitting)$/;
/** A call that runs its callback now, in the same step: a write inside it belongs to the function around it. */
const SYNC = /^(runInAction|action|transaction|batch|batchedUpdates|unstable_batchedUpdates|startTransition|flushSync|untracked)$/;

/**
 * The function a write runs in, looking through callbacks that run at once (`runInAction(() => { this.loader = true })`).
 * @param {Node[]} parents @param {Node | null} stop the owner's own function, which is no handler @returns {Node | null}
 */
function hostFunction(parents, stop) {
  for (let i = parents.length - 1; i >= 0; i--) {
    const p = parents[i];
    if (p === stop) return null;
    if (!isFunction(p)) continue;
    const call = parents[i - 1];
    if (call?.type === 'CallExpression' && call.arguments.some((/** @type {Node} */ a) => unwrap(a) === p) && SYNC.test(calleeName(call) ?? '')) continue;
    return p;
  }
  return null;
}

/** The keys an object literal sets to a plain value: `{ loading: true, error: null }`. @param {Node | null | undefined} arg @returns {[string, Node][]} */
function literalKeys(arg) {
  const o = unwrap(arg);
  if (o?.type !== 'ObjectExpression') return [];
  /** @type {[string, Node][]} */
  const out = [];
  for (const p of o.properties) {
    if (p.type !== 'Property' || p.computed) continue;
    const k = keyName(p.key), v = unwrap(p.value);
    if (k && v && literal(v)) out.push([k, v]);
  }
  return out;
}

/**
 * The stuck wait on an owner's fields (a class's `this.x`, a React class's state, a Zustand store's keys): set before
 * an await and put back only when it succeeds, or left set by an early return. A field is read when its owner tests it,
 * or when its name says it is a wait (`loading`, `isSaving`): a store's flag is tested by the components that show it.
 * @param {string} file @param {{ program: Node, lines: number[] }} parsed @param {any[]} out
 * @param {{ name: string, root: Node, writes: Write[], tested: Map<string, number>, hidden?: Set<string | null>, scope: (w: Write) => string, life: string, back: (field: string, value: string) => string }} o
 */
function fieldWaits(file, parsed, out, o) {
  const { writes } = o;
  const at = (/** @type {Node} */ n) => position(parsed.lines, n.start).line;
  for (const w of writes) {
    // a table does not cover the failure path (spec 21.1): the check runs whether a table binds the field or not
    if (!w.fn || !(o.tested.get(w.field) || (BUSY.test(w.field) && !o.hidden?.has(w.field))) || !isSet(w.value)) continue;
    // a wait kept in `setState`: the component's props are bound actions
    const bound = w.node.type === 'CallExpression' && thisMember(w.node.callee) === 'setState';
    const chain = thenOnly(w.fn, w, writes);
    if (chain && !(bound && viaClassProps(chain))) {
      const v = show(w.value);
      out.push(finding({ rule: 'sm/stuck-wait', file, lines: parsed.lines, node: w.node, machine: null, scope: o.scope(w), detail: w.field,
        message: `\`${o.name}.${w.field}\` is set to ${v} before \`${callText(chain)}\` on line ${at(chain)} and put back only in its \`.then\`: if the call fails, nothing runs and \`${w.field}\` stays ${v} ${o.life}.`,
        fix: `Put it back in a \`.finally(() => { ${o.back(w.field, '…')} })\` on the chain, or in a \`.catch\` as well.` }));
      continue;
    }
    const releases = writes.filter(r => r.field === w.field && r !== w && r.node.start > w.node.end && inFunction(r, /** @type {Node} */ (w.fn)) && literal(r.value) && !same(r.value, w.value));
    if (!releases.length) continue;
    const fn = /** @type {Node} */ (w.fn);
    const firstRelease = Math.min(...releases.map(r => r.node.start));
    const risky = awaitsIn(fn, w.node.end, firstRelease).find(a => !(bound && viaClassProps(a.argument)) && canFail(fn, a, true, () => handlesOwnMethod(o.root, a)));
    const anyWait = awaitsIn(fn, w.node.end, firstRelease)[0];
    if (anyWait && !leadsTo(w, anyWait)) continue;
    // a method of the owner that puts the value back, called on the way to the return (`this.handleError(e); return;`)
    const handsTo = (/** @type {string} */ k) => writes.some(r => r.field === w.field && literal(r.value) && !same(r.value, w.value) && r.parents.some(p => (p.type === 'MethodDefinition' || p.type === 'PropertyDefinition' || p.type === 'Property') && keyName(p.key, p.computed) === k));
    const exit = anyWait ? earlyReturn(fn, anyWait, releases, undefined, w.node.end, releases, handsTo) : null;
    if (exit) {
      const v = show(w.value);
      out.push(finding({ rule: 'sm/stuck-wait', file, lines: parsed.lines, node: w.node, machine: null, scope: o.scope(w), detail: w.field,
        message: `\`${o.name}.${w.field}\` is set to ${v} before the await on line ${at(anyWait)}, and the \`return\` on line ${at(exit)} leaves before it is put back: on that path \`${w.field}\` stays ${v} ${o.life.split(',')[0]}.`,
        fix: `Put it back in a \`finally\` around the work, so every way out puts it back.` }));
      continue;
    }
    if (!risky || releasedOnFailure(fn, risky, releases)) continue;
    const v = show(w.value);
    const reason = reasonOf(file, risky);
    out.push(withEvidence(finding({ rule: 'sm/stuck-wait', file, lines: parsed.lines, node: w.node, machine: null, scope: o.scope(w), detail: w.field,
      message: `\`${o.name}.${w.field}\` is set to ${v} before the await on line ${at(risky)} and put back only when it succeeds: if \`${callText(risky.argument)}\` fails${reason.text}, \`${w.field}\` stays ${v} ${o.life}.`,
      fix: `Put it back in a \`finally\`: \`try { await … } finally { ${o.back(w.field, show(releases[0].value, true))} }\`.` }), reason.evidence));
  }
}

/**
 * A promise chain started after the write whose `.then` is the only place the value is put back: no `.catch`, no
 * `.finally`, no second argument to `.then`, and no other release in the function. The call the chain hangs on must be
 * one that leaves the page. A release counts when it is in the `.then` callback, or in a function of this file that the
 * callback calls (`.then((res) => uploadDone(res.url))`).
 * @param {Node | null} fn @param {Write} w @param {Write[]} writes @returns {Node | null} the call the chain hangs on
 */
function thenOnly(fn, w, writes) {
  if (!fn) return null;
  const backs = writes.filter(r => r.field === w.field && r !== w && literal(r.value) && !same(r.value, w.value));
  if (!backs.length) return null;
  const within = (/** @type {Node} */ node) => backs.filter(r => r.node.start >= node.start && r.node.end <= node.end);
  /** @type {Node | null} */
  let found = null;
  walk(fn, (n) => {
    if (found) return false;
    if (n !== fn && isFunction(n)) return false;
    if (n.type !== 'CallExpression' || n.start < w.node.end) return;
    /** @type {{ name: string, call: Node }[]} */
    const steps = [];
    let base = n;
    for (;;) {
      const c = base?.type === 'CallExpression' ? unwrap(base.callee) : null;
      if (c?.type !== 'MemberExpression' || c.computed || !['then', 'catch', 'finally'].includes(c.property?.name)) break;
      steps.push({ name: c.property.name, call: base });
      base = unwrap(c.object);
    }
    if (!steps.length) return;
    if (steps.some(s => s.name !== 'then' || s.call.arguments.length !== 1) || base?.type !== 'CallExpression' || !leavesPage(base)) return false;
    /** @type {Set<Write>} */
    const inThen = new Set();
    for (const s of steps) {
      const cb = unwrap(s.call.arguments[0]);
      const named = (/** @type {Node} */ id) => { const f = id?.type === 'Identifier' ? localFunction(id.name) : null; if (f) for (const r of within(f)) inThen.add(r); };
      if (cb && isFunction(cb)) {
        for (const r of within(cb)) inThen.add(r);
        walk(cb, (u) => { if (u.type === 'CallExpression') named(unwrap(u.callee)); });
      } else if (cb) named(cb);
    }
    // put back somewhere else in the function as well (a `catch` around an awaited chain, a timer): not this shape
    const others = backs.filter(r => !inThen.has(r) && r.node.start > w.node.end && inFunction(r, fn));
    if (inThen.size && !others.length) found = base;
    return false;
  });
  return found;
}

const GOES = /^(navigate\w*|push|replace|redirect\w*|assign|reload|back|goBack|go[A-Z]\w*|signIn|signOut|log(in|out)|open|unmount|remove|destroy)$/;
const CLOSES = /^(on[A-Z]\w*|close\w*|hide\w*|dismiss\w*|toggle\w*|handle(Close|Cancel|Done|Success)\w*|set(Is)?(Open|Visible|Show|Shown|Step|Stage|Page|View|Mode)\w*)$/;
/**
 * After the wait, on the success path, the value's being left set is meant or cannot be seen: the page is left
 * (`router.push`), the component is closed by whoever shows it (`onClose()`, `onSuccess()`), or other state takes over
 * (`setSent(true)`). A dialog that stays mounted while hidden (it takes `visible`/`open`) is not closed by `onClose`:
 * it comes back with the value still set.
 * @param {Node} fn @param {Write} w @param {Write[]} writes @param {Node} component
 */
function staysOrLeaves(fn, w, writes, component) {
  let kept = false;
  walk(component, (n, parents) => {
    if (kept) return false;
    const up = parents[parents.length - 1];
    if (n.type === 'Property' && up?.type === 'ObjectPattern' && /^(visible|isVisible|open|isOpen|opened|show|isShown)$/.test(keyName(n.key) ?? '')) kept = true;
  });
  if (!kept) return true;
  const inCatch = (/** @type {Node[]} */ parents) => parents.some(p => p.type === 'CatchClause');
  // other state set after the write, outside a catch: the screen moves on
  if (writes.some(r => r.field !== w.field && r.node.start > w.node.end && inFunction(r, fn) && !inCatch(r.parents))) return true;
  let out = false;
  walk(fn, (n, parents) => {
    if (out) return false;
    if (n.start < w.node.end || inCatch(parents)) return;
    if (n.type === 'AssignmentExpression' && /(location|href)$/.test(sourceName(n.left) ?? '')) out = true;
    if (n.type !== 'CallExpression') return;
    const name = calleeName(n) ?? '';
    if (GOES.test(name)) out = true;
    // a function of this file that puts the value back (`handleClose()` after the request)
    const callee = unwrap(n.callee);
    const local = callee?.type === 'Identifier' ? localFunction(callee.name) : null;
    if (local && writes.some(r => r.field === w.field && r.node.start >= local.start && r.node.end <= local.end)) out = true;
  });
  return out;
}

/**
 * A release after the wait that sits in one arm of an `if … else`, where the other arm has no release, does not leave
 * the function or the page, and nothing after the `if` (or a `finally` around it) puts the value back: the answer came,
 * and one of its two outcomes keeps the wait (`if (res.error) { notify(…) } else { setSubmitting(false) }`).
 * @param {Node} fn @param {Node} wait @param {Write[]} releases every release of the value in the function after the set
 * @param {Write[]} every every write of the value, whatever it writes
 * @returns {{ test: Node, bare: Node, release: Write } | null}
 */
function bareArm(fn, wait, releases, every) {
  const inside = (/** @type {Node | null | undefined} */ node, /** @type {Write} */ r) => !!node && r.node.start >= node.start && r.node.end <= node.end;
  for (const r of releases) {
    if (r.node.start < wait.end || r.parents.some(p => p.type === 'CatchClause')) continue;
    const k = r.parents.indexOf(fn);
    for (let i = r.parents.length - 1; i > k; i--) {
      const t = r.parents[i];
      if (isFunction(t)) break;
      if (t.type !== 'IfStatement' || !t.alternate || t.start < wait.end) continue;
      const bare = inside(t.consequent, r) ? t.alternate : inside(t.alternate, r) ? t.consequent : null;
      if (!bare || bare.type === 'IfStatement') continue;
      // a release in a `catch` further down is not on this branch's way: the branch does not throw
      if (every.some(o => inside(bare, o)) || releases.some(o => (o.node.start > t.end && !o.parents.some(p => p.type === 'CatchClause' && p.start > t.end)))) continue;
      // a `finally` around the `if` that releases
      if (r.parents.slice(k, i).some(p => p.type === 'TryStatement' && p.finalizer && releases.some(o => inside(p.finalizer, o)))) continue;
      let out = false;
      walk(bare, (n) => {
        if (out) return false;
        if (n.type === 'ReturnStatement' || n.type === 'ThrowStatement') out = true;
        if (n.type === 'AssignmentExpression' && /(location|href)$/.test(sourceName(n.left) ?? '')) out = true;
        if (n.type === 'CallExpression' && (GOES.test(calleeName(n) ?? '') || CLOSES.test(calleeName(n) ?? ''))) out = true;
      });
      if (!out) return { test: t, bare, release: r };
    }
  }
  return null;
}

/** A field that says by its name that it holds work in progress. */
const IN_PROGRESS = /^_?#?(loading|pending|fetching|inflight|inFlight|ongoing|running)[A-Z_]\w*$/;
/**
 * A promise kept in a field so that a second caller gets the same one (`if (this.loadingX) return this.loadingX; …
 * this.loadingX = request()`), and not cleared when it fails: every later call is handed the same failure. Reported
 * when the field is cleared, but nowhere a failure reaches (no `finally`, no `catch`); or never cleared at all while
 * its name says it holds work in progress (`loadingRelations`). A promise kept for good under a name like
 * `initPromise` is a choice, and left alone.
 * @param {string} file @param {{ program: Node, lines: number[] }} parsed @param {any[]} out @param {{ name: string, node: Node }} cls
 */
function promiseCache(file, parsed, out, cls) {
  const at = (/** @type {Node} */ n) => position(parsed.lines, n.start).line;
  /** @type {{ field: string, node: Node, parents: Node[], value: Node }[]} */
  const sets = [], clears = [];
  walk(cls.node, (n, parents) => {
    if (n.type !== 'AssignmentExpression' || n.operator !== '=') return;
    const f = thisMember(n.left), v = unwrap(n.right);
    if (!f || !v) return;
    if (v.type === 'CallExpression' || v.type === 'NewExpression') sets.push({ field: f, node: n, parents: [...parents], value: v });
    else if (literal(v)) clears.push({ field: f, node: n, parents: [...parents], value: v });
  });
  const done = new Set();
  for (const s of sets) {
    if (done.has(s.field)) continue;
    const fn = [...s.parents].reverse().find(p => isFunction(p));
    if (!fn) continue;
    // the guard that makes it a cache: `if (this.x) return this.x` before the assignment
    let guard = false;
    walk(fn, (n) => {
      if (guard) return false;
      if (n !== fn && isFunction(n)) return false;
      if (n.type !== 'IfStatement' || n.end > s.node.start) return;
      const ret = n.consequent.type === 'ReturnStatement' ? n.consequent : n.consequent.type === 'BlockStatement' ? n.consequent.body.find((/** @type {Node} */ x) => x.type === 'ReturnStatement') : null;
      const asked = unwrap(n.test);
      const asks = thisMember(asked) === s.field || (asked?.type === 'BinaryExpression' && (thisMember(asked.left) === s.field || thisMember(asked.right) === s.field));
      if (asks && ret?.argument && thisMember(ret.argument) === s.field) guard = true;
    });
    if (!guard) continue;
    const mine = clears.filter(c => c.field === s.field);
    const onFailure = mine.some(c => c.parents.some((p, i) => p.type === 'CatchClause' || (p.type === 'TryStatement' && c.parents[i + 1] === p.finalizer)
      || (isFunction(p) && c.parents[i - 1]?.type === 'CallExpression' && ['catch', 'finally'].includes(calleeName(c.parents[i - 1]) ?? '') )
      || (isFunction(p) && c.parents[i - 1]?.type === 'CallExpression' && calleeName(c.parents[i - 1]) === 'then' && c.parents[i - 1].arguments[1] && unwrap(c.parents[i - 1].arguments[1]) === p)));
    if (onFailure) continue;
    if (!mine.length && !IN_PROGRESS.test(s.field)) continue;
    done.add(s.field);
    const m = s.parents.find(p => p.type === 'MethodDefinition' || p.type === 'PropertyDefinition');
    const k = m ? keyName(m.key, m.computed) : null;
    out.push(finding({ rule: 'sm/stuck-wait', file, lines: parsed.lines, node: s.node, machine: null, scope: k ? `${cls.name}.${k}` : cls.name, detail: s.field,
      message: `\`${cls.name}.${s.field}\` keeps the promise of \`${callText(s.value)}\` and is handed to every caller while it is set; ${mine.length ? `it is cleared on line ${at(mine[0].node)}, which a failure never reaches` : 'nothing clears it'}: if the promise fails, every later call gets the same failure for the life of the object.`,
      fix: `Clear it in a \`finally\`: \`try { return await this.${s.field} } finally { this.${s.field} = undefined }\`.` }));
  }
}

/** Spec 21.2: what the calls of this file do, where it can be read. @type {((wait: Node) => import('./facts.mjs').CallFact) | null} */
let FACTS = null;
/** @type {WeakMap<Node, import('./facts.mjs').CallFact>} */
let FACT = new WeakMap();
/** @type {import('./facts.mjs').CallFact} */
const NO_FACT = { leaves: null, fails: null, changes: null, why: [] };
/** @param {Node} wait an AwaitExpression */
function factOf(wait) {
  if (!FACTS) return NO_FACT;
  let f = FACT.get(wait);
  if (!f) { f = FACTS(wait); FACT.set(wait, f); }
  return f;
}

/**
 * An await that leaves the page (or, for server code, the process) and can fail there. What the called function does
 * decides where that can be read (spec 21.2); the call's name and how its answer is used decide the rest.
 * @param {Node} fn @param {Node} wait @param {boolean} server @param {() => boolean} own the owner's function catches its own failures
 */
function canFail(fn, wait, server, own) {
  if (caught(wait.argument)) return false;
  const f = factOf(wait);
  if (f.leaves == null && viaStore(unwrap(wait.argument))) return false;
  if (!(f.leaves ?? (leavesPage(wait.argument) || (server && leavesProcess(wait.argument))))) return false;
  if (f.fails) return f.fails === 'throws';
  return !byValue(fn, wait) && !own();
}

/**
 * Why a call that lives in another file can fail, for the message and as `evidence` (spec 5.2): one line per function
 * on the way to the request. @param {string} file @param {Node} wait
 * @returns {{ text: string, evidence: import('./facts.mjs').Why[] }}
 */
function reasonOf(file, wait) {
  const why = factOf(wait).why;
  if (!why.some(w => w.file !== file)) return { text: '', evidence: [] };
  const last = why[why.length - 1];
  const m = /^`[^`]*` (awaits|returns) (`[^`]*`)(?: \([^)]*\))? and does not catch$/.exec(last.text);
  const where = `${last.file}:${last.line}`;
  const text = !m ? `it throws in ${where} after its request` : why.length === 1 ? `it ${m[1]} ${m[2]} in ${where} and does not catch` : `it reaches ${m[2]} in ${where}, and nothing on the way catches`;
  return { text: ` (${text})`, evidence: why.map(w => ({ file: w.file, line: w.line, text: w.text })) };
}
/** @param {ReturnType<typeof finding>} f @param {import('./facts.mjs').Why[]} evidence */
function withEvidence(f, evidence) {
  return evidence.length ? { ...f, evidence } : f;
}

/**
 * An await that leaves the page: the network, the disk, the clipboard, a module to load. Work done in the page (a
 * simulation, an animation, a local computation) does not fail for reasons outside the code, so a wait on it is left
 * out; a request can fail on any day (a dropped connection, a server error). Read from the call's name: `fetch`,
 * a mutation or query, and verbs that name a request (`save`, `delete…`, `create…`, `upload`, `send`, `checkout…`).
 * `Promise.all` leaves the page when one of its calls does.
 * @param {Node} arg
 */
function leavesPage(arg, depth = 0) {
  const u = unwrap(arg);
  if (u?.type === 'ImportExpression') return true;
  const name = calleeName(u);
  if (!name) return false;
  // a store's bound actions (`this.props.actions.patchScheme(…)`, `dispatch(load())`) report failure in their answer
  // more often than they throw; by name alone they are not a call that fails
  if (viaStore(u)) return false;
  if (name === 'all' || name === 'race' || name === 'any') {
    const list = unwrap(/** @type {Node} */ (u).arguments?.[0]);
    return list?.type === 'ArrayExpression' && list.elements.some((/** @type {Node} */ e) => e && leavesPage(e, depth));
  }
  if (OUT.test(name) || /Mutation|Query|Request|Api|Fetch|Upload|Download/.test(name)) return true;
  // a method of something named as a way out (`this.workspaceService.userWorkspaces()`, `api.members()`)
  const via = unwrap(/** @type {Node} */ (u).callee);
  if (via?.type === 'MemberExpression' && /(service|api|client|repository|sdk)$/i.test(sourceName(via.object)?.split('.').pop() ?? '')) return true;
  // a function of this file, whatever its name: it leaves the page when its body awaits or returns a call that does
  // (`const runCheck = () => fetch(…)`), two calls deep
  const c = unwrap(/** @type {Node} */ (u).callee);
  const fn = depth < 2 && c?.type === 'Identifier' ? localFunction(c.name) : null;
  if (!fn) return false;
  let out = false;
  const body = fn.body?.type === 'BlockStatement' ? fn.body : { type: 'ReturnStatement', argument: fn.body };
  walk(body, (n) => {
    if (out) return false;
    if (n !== fn && isFunction(n)) return false;
    if ((n.type === 'AwaitExpression' || n.type === 'ReturnStatement') && n.argument && leavesPage(n.argument, depth + 1)) out = true;
  });
  return out;
}

/** A call made through a store: `dispatch(…)`, or a method of something named `actions`. @param {Node | null | undefined} call */
function viaStore(call) {
  const c = call?.type === 'CallExpression' ? unwrap(call.callee) : null;
  if (c?.type === 'Identifier') return c.name === 'dispatch';
  return c?.type === 'MemberExpression' && /^(actions|dispatch)$/i.test(sourceName(c.object)?.split('.').pop() ?? '');
}
/**
 * A call of a function handed in as a class component's prop: `this.props.savePreferences(…)`, or a name taken out of
 * `this.props`. In a component that keeps its wait in `setState`, these are a store's actions bound by `connect` far
 * more often than not (Mattermost: 5 of 5 read), and such actions answer with their failure.
 * @param {Node | null | undefined} call
 */
function viaClassProps(call) {
  const u = unwrap(call);
  if (u?.type !== 'CallExpression') return false;
  if (['all', 'race', 'any'].includes(calleeName(u) ?? '')) { const list = unwrap(u.arguments[0]); return list?.type === 'ArrayExpression' && list.elements.every((/** @type {Node} */ e) => e && viaClassProps(e)); }
  const c = unwrap(u.callee);
  if (c?.type === 'MemberExpression') return (sourceName(c.object) ?? '').startsWith('this.props');
  if (c?.type !== 'Identifier' || !PROGRAM) return false;
  if (!CLASS_PROPS) {
    const names = CLASS_PROPS = new Set();
    const take = (/** @type {Node} */ pattern) => { for (const q of pattern.properties ?? []) { const v = q.value ?? q.argument; if (v?.type === 'Identifier') names.add(v.name); else if (v?.type === 'ObjectPattern') take(v); } };
    walk(PROGRAM, (n) => { if (n.type === 'VariableDeclarator' && n.id?.type === 'ObjectPattern' && (sourceName(n.init) ?? '').startsWith('this.props')) take(n.id); });
  }
  return CLASS_PROPS.has(c.name);
}
/** @type {Set<string> | null} names taken out of `this.props` anywhere in the file: `const { getMembers } = this.props` */
let CLASS_PROPS = null;

/** The file being read, so a call can be followed to the function it names. @type {Node | null} */
let PROGRAM = null;
/** @type {Map<string, Node | null>} */
let LOCAL = new Map();
/** A function this file declares under a name, at any depth (first one wins). @param {string} name @returns {Node | null} */
function localFunction(name) {
  if (!PROGRAM) return null;
  if (LOCAL.has(name)) return /** @type {Node | null} */ (LOCAL.get(name));
  /** @type {Node | null} */
  let found = null;
  walk(PROGRAM, (n) => {
    if (found) return false;
    if (n.type === 'FunctionDeclaration' && n.id?.name === name) found = n;
    if (n.type === 'VariableDeclarator' && n.id?.type === 'Identifier' && n.id.name === name) {
      let init = unwrap(n.init);
      if (init?.type === 'CallExpression' && init.arguments.length && isFunction(unwrap(init.arguments[0]))) init = unwrap(init.arguments[0]);
      if (init && isFunction(init)) found = init;
    }
  });
  LOCAL.set(name, found);
  return found;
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

// a change that is not the same when made twice: it creates, sends or charges. An update, a delete or a skip made twice
// ends where one would (Twenty's view settings, its aggregate menu), so a second press does no harm and is left out
const CHANGE = /^(create|submit|send|pay|charge|checkout|post|book|invite|register|sign[uU]p|add[A-Z]|duplicate|import|upload|generate|purchase|order|redeem|claim|transfer|publish|resend|request[A-Z]|insert|clone|fork|copy[A-Z])/;
// the same verbs after a handler's prefix (`handleCreate…`, `useAddItem`); a noun inside a name (`skipBookStep`) is not one
const CHANGE_IN = /^(handle|on|do|use|run|trigger|perform)(Create|Add|Send|Invite|Pay|Book|Insert|Duplicate|Charge|Purchase|Order|Publish|Upload|Import)/;
/** A call that changes something on the server: a mutation, a verb that names a change, or `fetch` with a method other than GET. @param {Node} arg @returns {boolean} */
function changes(arg, depth = 0, leaves = false) {
  const u = unwrap(arg);
  const name = calleeName(u);
  if (!name || !(leaves || leavesPage(u))) return false;
  if (name === 'fetch') {
    const opts = unwrap(/** @type {Node} */ (u).arguments?.[1]);
    const method = opts?.type === 'ObjectExpression' ? opts.properties.find((/** @type {Node} */ p) => p.type === 'Property' && p.key?.name === 'method') : null;
    const m = method && unwrap(method.value);
    return !!m && m.type === 'Literal' && typeof m.value === 'string' && m.value.toUpperCase() !== 'GET';
  }
  if (CHANGE.test(name) || CHANGE_IN.test(name)) return true;
  // a helper of this file that makes the change
  const c = unwrap(/** @type {Node} */ (u).callee);
  const fn = depth < 2 && c?.type === 'Identifier' ? localFunction(c.name) : null;
  if (!fn) return false;
  let out = false;
  const body = fn.body?.type === 'BlockStatement' ? fn.body : { type: 'ReturnStatement', argument: fn.body };
  walk(body, (n) => {
    if (out) return false;
    if (n !== fn && isFunction(n)) return false;
    if ((n.type === 'AwaitExpression' || n.type === 'ReturnStatement') && n.argument && changes(n.argument, depth + 1)) out = true;
  });
  return out;
}
/** Something on the element (or, for a form, inside it) that stops a second press: a `disabled` or loading prop. @param {Node} elem @param {boolean} form */
function stops(elem, form) {
  let found = false;
  walk(form ? elem : elem.openingElement ?? elem, (x) => {
    if (found) return false;
    if (x.type === 'JSXAttribute' && /^(disabled|isDisabled|loading|isLoading|aria-disabled|isSubmitting|pending|isPending|busy)$/.test(x.name?.name ?? '')) found = true;
  });
  return found;
}
/** A function the component declares under a name. @param {Node} root @param {string} name @returns {Node | null} */
function localIn(root, name) {
  /** @type {Node | null} */
  let found = null;
  walk(root, (n) => {
    if (found) return false;
    if (n.type === 'FunctionDeclaration' && n.id?.name === name) found = n;
    if (n.type === 'VariableDeclarator' && n.id?.type === 'Identifier' && n.id.name === name) {
      let init = unwrap(n.init);
      if (init?.type === 'CallExpression' && init.arguments.length && isFunction(unwrap(init.arguments[0]))) init = unwrap(init.arguments[0]);
      if (init && isFunction(init)) found = init;
    }
  });
  return found;
}

/**
 * `sm/double-submit` on one component, with or without state of its own.
 * @param {string} file @param {{ program: Node, lines: number[] }} parsed @param {Node} root @param {any} ctx @param {any[]} out
 */
function doubleSubmit(file, parsed, root, ctx, out) {
  const seen = new Set();
    // ── double-submit: a click or submit handler that sends a change, with nothing that stops a second press
    walk(root, (n, parents) => {
      if (n.type !== 'JSXAttribute' || !['onClick', 'onSubmit'].includes(n.name?.name)) return;
      const v = n.value?.type === 'JSXExpressionContainer' ? unwrap(n.value.expression) : null;
      if (!v) return;
      // the handler: inline, a name of the component, or a name called from an inline arrow (`() => save()`)
      let h = isFunction(v) ? v : v.type === 'Identifier' ? localIn(root, v.name) : null;
      if (h && isFunction(v) && v.body?.type === 'CallExpression' && unwrap(v.body.callee)?.type === 'Identifier') h = localIn(root, unwrap(v.body.callee).name) ?? h;
      if (!h) return;
      const first = awaitsIn(h, h.start, h.end)[0];
      if (!first || seen.has(first)) return;
      // spec 21.2: what the called function does decides where it can be read; else its name
      const fact = factOf(first);
      if (!(fact.changes ?? (fact.leaves !== false && changes(first.argument, 0, fact.leaves === true)))) return;
      seen.add(first);
      // anything before the request that a second press could see: a state or ref written, or an early return
      let held = false;
      walk(h, (x) => {
        if (held || x.start >= first.start) return false;
        if (x !== h && isFunction(x)) return false;
        if (setterCall(ctx, x) || (x.type === 'AssignmentExpression' && unwrap(x.left)?.type === 'MemberExpression') || x.type === 'ReturnStatement') held = true;
      });
      if (held) return;
      const el = parents[parents.length - 1];
      const tag = el?.type === 'JSXOpeningElement' ? el.name : null;
      const elem = parents[parents.length - 2];
      if (!elem || stops(elem, n.name.name === 'onSubmit')) return;
      const where = tag?.type === 'JSXIdentifier' ? `\`<${tag.name}>\`` : 'the element';
      out.push(finding({ rule: 'sm/double-submit', file, lines: parsed.lines, node: first, machine: null, scope: scopeOf(ctx, parents), detail: `${n.name.name}:${callText(first.argument)}`,
        message: `Pressing ${where} again before \`${callText(first.argument)}\` answers sends it again: nothing is set before the await, and ${where} is not disabled while it waits.`,
        fix: `Hold a busy state before the await and disable ${where} with it (\`disabled={saving}\`), or return early while a send is out.` }));
    });
}

/**
 * An await on the process's own input and output, as server code does: files, sockets, child processes, a database.
 * Read from the call's name, as `leavesPage` is. @param {Node} arg
 */
function leavesProcess(arg) {
  const name = calleeName(arg);
  return !!name && /^(write|read|open|close|flush|drain|listen|exec|spawn|stat|mkdir|rm|unlink|rename|copy|lookup|handshake|authenticate|dispose|shutdown|start|stop|restart|reload|initialize|init|bootstrap|register|resolve[A-Z]|install|compile|build|transform|bundle|download|upload|connect|send|request|invoke|call|run|exec[A-Z])/.test(name);
}
/** A call to the class's own method that catches its own failures (`await this.#tryRefresh()`). @param {Node} cls @param {Node} wait */
function handlesOwnMethod(cls, wait) {
  const call = unwrap(wait.argument);
  const c = call?.type === 'CallExpression' ? unwrap(call.callee) : null;
  const k = c ? thisMember(c) : null;
  if (!k) return handlesOwn(cls, wait);
  const m = cls.body.body.find((/** @type {Node} */ x) => (x.type === 'MethodDefinition' || x.type === 'PropertyDefinition') && keyName(x.key, x.computed) === k);
  const fn = m && unwrap(m.value);
  if (!fn || !isFunction(fn)) return false;
  let bare = false, any = false;
  walk(fn, (n, parents) => {
    if (bare) return false;
    if (n !== fn && isFunction(n)) return false;
    if (n.type !== 'AwaitExpression') return;
    any = true;
    if (!parents.some((t, i) => t.type === 'TryStatement' && parents[i + 1] === t.block && t.handler && !t.handler.body.body.some((/** @type {Node} */ x) => x.type === 'ThrowStatement'))) bare = true;
  });
  return any && !bare;
}

/**
 * A test that this run has been replaced: the current token compared with this run's own copy of it
 * (`this.#flight !== flight`, `run.current !== mine`). A newer run then owns the value and puts it back. A cancel flag
 * (`token.isCancellationRequested`) is not one: nothing takes over, and a return on it leaves the value set (VS Code's
 * tree find).
 * @param {Node} test
 */
function asksRun(test) {
  let hit = false;
  walk(test, (u) => {
    if (hit) return false;
    if (u.type !== 'BinaryExpression' || !['===', '!==', '==', '!='].includes(u.operator)) return;
    const sides = [unwrap(u.left), unwrap(u.right)];
    const held = sides.some(x => x?.type === 'MemberExpression' && !x.computed && (unwrap(x.object)?.type === 'ThisExpression' || x.property?.name === 'current'));
    const mine = sides.some(x => x?.type === 'Identifier');
    if (held && mine) hit = true;
  });
  return hit;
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

/** The wait is on the write's own way: in the write's block, or after a block that does not leave the function. @param {Write} w @param {Node} wait */
function leadsTo(w, wait) {
  for (let i = w.parents.length - 1; i >= 0; i--) {
    const block = w.parents[i];
    if (isFunction(block)) return true;
    if (block.type !== 'BlockStatement') continue;
    if (wait.start >= block.start && wait.end <= block.end) return true;
    // the write's branch leaves the function before the wait: `if (!valid) { setState('error'); return; }`
    const last = block.body[block.body.length - 1];
    if (last?.type === 'ReturnStatement' || last?.type === 'ThrowStatement') return false;
  }
  return true;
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
      if (init?.type === 'CallExpression' && init.arguments.length && isFunction(unwrap(init.arguments[0]))) init = unwrap(init.arguments[0]);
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
 * A `return` after the wait starts and before any release, outside a `try` whose `finally` releases: that path leaves the
 * value set (`if (token.isCancellationRequested) return;` between the await and the release).
 * @param {Node} fn @param {Node} after @param {Write[]} releases @returns {Node | null}
 */
function earlyReturn(fn, after, releases, holders = releases.map(r => r.fn), from = after.end, befores = releases, handsTo = null) {
  /** @type {Node[]} calls of the owner's own methods that put the value back */
  const handed = [];
  if (handsTo) walk(fn, (u) => { if (u.type === 'CallExpression' && u.start >= from) { const k = thisMember(u.callee); if (k && handsTo(k)) handed.push(u); } });
  const first = Math.min(...releases.map(r => r.node.start));
  /** @type {Node | null} */
  let found = null;
  walk(fn, (n, parents) => {
    if (found) return false;
    if (n !== fn && isFunction(n)) return false;
    if (n.type !== 'ReturnStatement' || n.start < from || n.start > first) return;
    if (handed.some(u => u.end <= n.end && parents.some(p => p.type === 'BlockStatement' && p.start <= u.start && p.end >= u.end && p !== fn.body))) return;
    // put back just before it, in the same block or one around it (`setSaving(false); return;` in a validation branch)
    if (befores.some(r => r.node.start >= from && r.node.end <= n.start && parents.includes([...r.parents].reverse().find(p => p.type === 'BlockStatement' || isFunction(p)) ?? fn) && !r.parents.some(p => isFunction(p) && p.start > fn.start))) return;
    // a `finally` around it (from the `try` block or its `catch`) that releases
    const covered = parents.some((t, i) => t.type === 'TryStatement' && (parents[i + 1] === t.block || parents[i + 1] === t.handler) && t.finalizer && releases.some(r => r.node.start >= t.finalizer.start && r.node.end <= t.finalizer.end));
    // a return because this run is no longer the current one (`if (this.#flight !== flight) return`): a newer run owns
    // the value and puts it back, so leaving it is right
    const superseded = parents.some(t => t.type === 'IfStatement' && t.end >= n.end && t.start <= n.start && asksRun(t.test));
    // the return hands on to a function that releases (`return cleanUp(result)`)
    const handsOn = !!n.argument && holders.some(holder => { let named = false; walk(/** @type {Node} */ (n.argument), (u) => { if (u.type === 'CallExpression' && unwrap(u.callee)?.type === 'Identifier' && holder && localFunction(unwrap(u.callee).name) === holder) named = true; }); return named; });
    // the page is left just before it (`navigate(…); return;`): the component goes with it
    const block = parents[parents.length - 1];
    const prev = block?.type === 'BlockStatement' ? block.body[block.body.indexOf(n) - 1] : null;
    const leaves = !!prev && prev.type === 'ExpressionStatement' && /^(navigate|navigateApp|navigateSettings|push|replace|redirect|assign|reload|close|onClose|closeModal|onSuccess|onDone)$/.test(calleeName(prev.expression) ?? '');
    if (!covered && !handsOn && !leaves && !superseded) found = n;
  });
  return found;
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
