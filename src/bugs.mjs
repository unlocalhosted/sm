// @ts-check
// Spec 21 (21.5 for one handler run twice): bugs a React component's state can have, read from the code with no table. Each check names an order of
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
import { serverChanges } from './server.mjs';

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
      doubleSubmit(file, parsed, fnNode, { isClass: false, owner: { react: { setters: new Map() }, lets: new Set(), label: name }, shadowed: new Set() }, out);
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
            // a request that changed the server answers with news: keep the person waiting rather than drop it
            const change = serverChanges(/** @type {Node} */ (w.fn), owner.node);
            report('sm/late-answer', answer, w.field,
              `If ${by} moves \`${w.field}\` to ${show(away.value)} while the await on line ${at(wait)} is out, the answer still lands and moves it to ${show(answer.value)}: the move is undone.`,
              change
                ? `Do not drop this answer: \`${change}\` changes something on the server, so its answer says the change was made. Turn off ${by} while the await on line ${at(wait)} is out, so the person waits for it; if they must be able to leave, still take the answer and show its result where they are.`
                : `Ignore an answer that is no longer current: keep a run number in a ref, take one before the await, and set \`${w.field}\` only when it is still the latest (\`if (run.current !== mine) return\`), or abort the request when ${by} runs.`);
          }
        }
      }
    }

    // ── late-answer in one handler (spec 21.5): the same search or load run twice, and nothing tells the answers apart
    const overlapped = new Set();
    for (const w of writes) {
      const h = w.fn;
      if (!h || overlapped.has(h) || inEffect(w)) continue;
      overlapped.add(h);
      const chain = w.parents.slice(0, w.parents.indexOf(h));
      const labels = handlerLabels(h, chain, owner.node);
      const open = openRequest(h, depsOf(h, chain), labels);
      if (!open || !open.asked) continue;
      if (!(SEARCHY.test(labels.join(' ')) || ASKED.test(open.asked))) continue;
      const mine = writes.filter(r => inFunction(r, h) && r.node.start > open.wait.end && used.get(r.field) && !bound.has(r.field) && !r.parents.some(p => p.type === 'CatchClause'));
      const data = mine.find(r => !literal(r.value) && !!r.value && mentions(r.value, open.answer) && !keyed(r.value, open.varies) && !guardedByRun(r, h));
      // a busy value the handler sets before the request and puts back after it, whichever answer that is
      const busy = data ? null : mine.find(r => BUSY.test(r.field) && literal(r.value) && !isSet(r.value) && !guardedByRun(r, h)
        && writes.some(b => b.fn === h && b.field === r.field && isSet(b.value) && b.node.end <= open.wait.start));
      const late = data ?? busy;
      if (!late || disabledBy(owner.node, late.field, writes, h, open.wait)) continue;
      const by = handlerName(late) ?? 'this handler';
      out.push(finding({ rule: 'sm/late-answer', level: OVERLAP_LEVEL, file, lines: parsed.lines, node: late.node, machine: null, scope: scopeOf(ctx, late.parents), detail: `${late.field}:overlap`,
        message: data
          ? `Running ${by} again while its request on line ${at(open.wait)} is out leaves two answers on the way, and nothing tells them apart (no run number, no abort, no busy check): the older one can land last, and \`${late.field}\` then shows the answer for the old \`${open.asked}\`.`
          : `Running ${by} again while its request on line ${at(open.wait)} is out leaves two answers on the way: the first to land puts \`${late.field}\` back to ${show(late.value)} while the request for the newer \`${open.asked}\` is still out.`,
        fix: `Take a run number before the await and ignore an answer that is no longer the latest (\`const mine = ++run.current; … if (mine !== run.current) return\`), or abort the earlier request with an \`AbortController\`.` }));
    }

    // ── stuck-wait, never put back: a busy value a handler sets before a request, that nothing in the component sets back
    for (const w of writes) {
      if (!w.fn || waited.has(w) || !BUSY.test(w.field) || !(w.value?.type === 'Literal' && w.value.value === true) || inEffect(w)) continue;
      if (writes.some(r => r.field === w.field && !same(r.value, w.value))) continue;
      if (!shownInRender(owner.node, w.field, ctx) || handedOn(owner.node, w.field, owner)) continue;
      const call = requestAfter(w.fn, w.node.end);
      if (!call || leavesAfter(w.fn, w.node.end)) continue;
      waited.add(w);
      for (const r of writes) if (r.field === w.field) waited.add(r);
      out.push(finding({ rule: 'sm/stuck-wait', level: NEVER_BACK_LEVEL, file, lines: parsed.lines, node: w.node, machine: null, scope: scopeOf(ctx, w.parents), detail: w.field,
        message: `\`${label.replace('()', '')}().${w.field}\` is set to \`true\` before \`${callText(call)}\` on line ${at(call)} and nothing in the component sets it back: once the call answers, or fails, \`${w.field}\` stays \`true\` until the component remounts.`,
        fix: `Await the call and put it back in a \`finally\`: \`try { await … } finally { ${setterOf(w.field)}(false) }\`.` }));
    }

    // ── effect-race: per effect that re-runs on a change
    walk(owner.node, (n, parents) => {
      if (n.type !== 'CallExpression' || !EFFECTS.has(calleeName(n) ?? '')) return;
      const [cb, deps] = n.arguments.map(a => unwrap(a));
      if (!cb || !isFunction(cb) || deps?.type !== 'ArrayExpression' || !deps.elements.length) return;
      const cleanup = cleansUp(cb);
      if (cleanup === 'stops') return;
      // only a value taken from the answer can be the old one; `setReady(true)` is the same from every run
      const late = writes.find(w => w.parents.includes(cb) && used.get(w.field) && !literal(w.value) && afterAnswer(w, cb) && !guardedByRun(w, cb));
      if (!late) return;
      // the request must be made from what the effect depends on: an answer that ignores the dependency is the same
      // answer from every run (`fetchToken()` re-run when the translation changes)
      const names = /** @type {string[]} */ (deps.elements.map(e => e && sourceName(e)).filter(Boolean));
      const asked = askedWith(cb, names.map(n => n.split('.')[0]));
      if (!asked) return;
      const dep = `\`${asked}\``;
      // a cleanup that only takes down a timer or a listener does not stop the answer: reported as advice until it has
      // held on more real code (3 findings in 7 apps, spec 21.5)
      out.push(finding({ rule: 'sm/effect-race', level: cleanup === 'other' ? 'advice' : 'error', file, lines: parsed.lines, node: late.node, machine: null, scope: scopeOf(ctx, late.parents), detail: late.field, message:
        `When ${dep} changes while this effect's request is out, the effect runs again and both answers land; the older one can land last, and \`${late.field}\` then shows the answer for the old ${dep}.${cleanup === 'other' ? ' The cleanup this effect returns takes down something else, and leaves the request to answer.' : ''}`,
        fix: `Ignore the answer once the effect has re-run: \`let ignore = false; … if (!ignore) ${setterOf(late.field)}(…); return () => { ignore = true }\` (or abort the request in the cleanup).` }));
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
    classOverlap(file, parsed, out, cls, writes, method);
    fieldWaits(file, parsed, out, { name: cls.name, root: cls.node, live: true, writes, tested, hidden, scope: method, life: 'for the life of the object, and every test of it after that takes the wrong branch',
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
    storeLate(file, parsed, out, writes, method, n);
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
    // a live field (\`this.status\`, not a component's render value) read as moved on from the value set
    const set = literal(w.value) ? unwrap(w.value)?.value : undefined;
    const isField = (/** @type {Node} */ a) => { const u = unwrap(a); return u?.type === 'MemberExpression' && !u.computed && keyName(u.property) === w.field && unwrap(u.object)?.type === 'ThisExpression'; };
    /** the test, when it is \`want\`, says the field no longer holds the value set @type {((t: Node, want: boolean) => boolean) | null} */
    const movedOn = o.live && (typeof set === 'string' || typeof set === 'boolean') ? (t, want) => {
      const x = unwrap(t);
      if (!x) return false;
      // \`a && b\` true: both true; \`a || b\` false: both false
      if (x.type === 'LogicalExpression') return (want && x.operator === '&&') || (!want && x.operator === '||') ? movedOn(x.left, want) || movedOn(x.right, want) : false;
      if (x.type === 'UnaryExpression' && x.operator === '!') return movedOn(x.argument, !want);
      // a flag read as itself: \`this.loading\` true, while it was set to false (or the other way)
      if (isField(x) && typeof set === 'boolean') return want !== set;
      if (x.type !== 'BinaryExpression') return false;
      const eq = x.operator === '===' || x.operator === '==', ne = x.operator === '!==' || x.operator === '!=';
      if (!eq && !ne) return false;
      for (const [a, b] of [[x.left, x.right], [x.right, x.left]]) {
        const lit = unwrap(b);
        if (!isField(a) || lit?.type !== 'Literal' || (typeof lit.value !== 'string' && typeof lit.value !== 'boolean')) continue;
        // true when the field is something else than the value set
        const differs = (eq && want) || (ne && !want) ? lit.value !== set : (ne && want) || (eq && !want) ? lit.value === set : false;
        if (differs) return true;
      }
      return false;
    } : null;
    const exit = anyWait ? earlyReturn(fn, anyWait, releases, undefined, w.node.end, releases, handsTo, movedOn) : null;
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
// a submit handed down as a prop (`await onSubmit(value)`, `await handleFormSubmit(data)`): the parent's send
const SUBMIT_PROP = /^(handle|on)([A-Z][a-z]*)?Submit$/;
/** A call that changes something on the server: a mutation, a verb that names a change, or `fetch` with a method other than GET. @param {Node} arg @returns {boolean} */
function changes(arg, depth = 0, leaves = false) {
  const u = unwrap(arg);
  const name = calleeName(u);
  if (!name) return false;
  const callee = unwrap(/** @type {Node} */ (u).callee);
  if (SUBMIT_PROP.test(name) && callee?.type === 'Identifier' && !localFunction(name)) return true;
  if (!(leaves || leavesPage(u))) return false;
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
/** A prop that can stop a second press when what it is given says something is out. */
const STOP_ATTR = /disabled|loading|pending|submitting|saving|busy|^inert$/i; // `isSaveDisabled`, `confirmLoading` too
// a name that can say "a send is out" (`saving`, `isPending`, `disabled`), or one that may fold it in (`canSubmit`)
const GUARD = /(ing|pending|busy|disabled|progress|locked|status|state)$|^(can|allow|enabled?|ready|should|may)([A-Z]|$)/i;
// a field that takes typed input: disabling it does not stop the submit button beside it
const INPUT = /^(input|textarea|select|option)$|(Input|Field|Textarea|TextArea|Select|Checkbox|Switch|Radio|Slider|Picker|Editor|Combobox)$/;
/** Every plain name an expression reads: identifiers and the properties taken from them. @param {Node} expr @returns {Set<string>} */
function namesIn(expr) {
  /** @type {Set<string>} */
  const out = new Set();
  walk(expr, (x) => {
    if (x.type === 'Identifier') out.add(x.name);
    if (x.type === 'JSXIdentifier') return;
  });
  return out;
}
/**
 * Something on the element (or, for a form, on a control inside it that is not a field) that stops a second press: a
 * `disabled` or loading prop whose value can say a send is out. `disabled={!name}` is validation and stops nothing.
 * A form's submit button can sit outside it (`<Button form="add" type="submit">` in a dialog's footer): those count too.
 * @param {Node} elem @param {boolean} form @param {Set<string>} busy names known to say a send is out (state the handler sets, a mutation's flag)
 * @param {Node} root the component
 */
function stops(elem, form, busy, root) {
  let found = false;
  const own = elem.openingElement ?? elem;
  const check = (/** @type {Node} */ open) => {
    for (const a of open.attributes ?? []) {
      if (found || a.type !== 'JSXAttribute' || !STOP_ATTR.test(a.name?.name ?? '')) continue;
      const v = a.value?.type === 'JSXExpressionContainer' ? unwrap(a.value.expression) : null;
      if (!a.value) { found = true; continue; }
      if (!v || v.type === 'Literal') continue;
      const names = namesIn(v);
      if ([...names].some(n => busy.has(n) || GUARD.test(n))) found = true;
    }
  };
  if (!form) { check(own); return found; }
  walk(elem, (x) => {
    if (found) return false;
    if (x.type !== 'JSXOpeningElement') return;
    const tag = x.name?.type === 'JSXIdentifier' ? x.name.name : x.name?.type === 'JSXMemberExpression' ? x.name.property?.name : '';
    if (x === own || !INPUT.test(tag ?? '')) check(x);
  });
  walk(root, (x) => {
    if (found) return false;
    if (x.type !== 'JSXOpeningElement' || (x.start >= elem.start && x.end <= elem.end)) return;
    const submit = (x.attributes ?? []).some((/** @type {Node} */ a) => a.type === 'JSXAttribute' && (a.name?.name === 'form' || (a.name?.name === 'type' && a.value?.value === 'submit') || a.name?.name === 'htmlType'));
    if (submit) check(x);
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

/** The props a press, a submit or a confirm arrives through. `handleSubmit` is the form wrapper's (`<Form handleSubmit={…}>`). */
const ACTS = new Set(['onClick', 'onSubmit', 'onConfirm', 'onAction', 'onPress', 'handleSubmit']);
/** What a mutation hook's answer is asked for that does not say "one is out". */
const QUIET = new Set(['mutate', 'mutateAsync', 'trigger', 'isError', 'error', 'data', 'reset', 'isSuccess', 'variables', 'failureReason']);
const FLAGS = new Set(['isPending', 'isLoading', 'isMutating', 'loading', 'status', 'isSubmitting', 'fetching', 'isIdle']);
// the first verb in a mutation's names decides: one that makes or removes something differs when made twice (a second
// delete answers 404 or 500: cal.com 7151c65); an update ends where one would
const VERB_TWICE = new Set(['create', 'add', 'send', 'invite', 'pay', 'charge', 'book', 'insert', 'duplicate', 'purchase', 'publish', 'submit', 'register', 'signup', 'clone', 'fork', 'resend', 'checkout', 'redeem', 'claim', 'transfer', 'delete', 'destroy', 'disband']);
const VERB_SAME = new Set(['update', 'set', 'edit', 'save', 'toggle', 'upsert', 'rename', 'move', 'change', 'patch', 'mark', 'enable', 'disable', 'archive', 'restore', 'get', 'fetch', 'load', 'read', 'list', 'search', 'refresh', 'sync', 'validate', 'verify', 'check', 'remove', 'cancel', 'reset', 'clear', 'select', 'sort', 'reorder', 'link', 'unlink', 'connect', 'disconnect', 'approve', 'reject', 'accept', 'decline', 'login', 'logout', 'sign', 'put', 'replace', 'assign', 'unassign', 'pin', 'unpin', 'hide', 'show', 'open', 'close', 'join', 'leave', 'follow', 'unfollow', 'subscribe', 'unsubscribe', 'export', 'download', 'test', 'debug', 'run', 'execute', 'generate']);
/** @param {(string | null | undefined)[]} names @returns {boolean} the first verb among the names is one that differs when made twice */
function twice(names) {
  for (const name of names) {
    if (!name) continue;
    for (const w of name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z]+/)) {
      if (VERB_TWICE.has(w)) return true;
      if (VERB_SAME.has(w)) return false;
    }
  }
  return false;
}
/** @typedef {{ name: string | null, fires: Set<string>, flags: Set<string>, decl: Node, twice: boolean }} Mutation */
/**
 * The mutation hooks a component calls (`useMutation` of TanStack Query, tRPC, Apollo; `useSWRMutation`; a generated
 * `useCreateThingMutation`), with the names that fire each one and the names that say one is out.
 * @param {Node} root @returns {Mutation[]}
 */
function mutationsIn(root) {
  /** @type {Mutation[]} */
  const out = [];
  walk(root, (n) => {
    if (n.type !== 'VariableDeclarator') return;
    const call = unwrap(n.init);
    const hook = calleeName(call);
    if (!hook || !/^use[A-Z]?\w*Mutation$/.test(hook)) return;
    const arg = unwrap(call.arguments?.[0]);
    /** @type {(string | null | undefined)[]} */
    const about = [];
    if (arg?.type === 'Literal' && typeof arg.value === 'string') about.push(arg.value);
    else if (arg?.type === 'ObjectExpression') {
      const fn = unwrap(arg.properties.find((/** @type {Node} */ p) => p.type === 'Property' && p.key?.name === 'mutationFn')?.value);
      if (fn && isFunction(fn)) walk(fn, (x) => { if (x.type === 'CallExpression' && about.length < 2) about.push(sourceName(x.callee)); });
      else if (fn) about.push(sourceName(fn));
    } else if (arg && isFunction(arg)) walk(arg, (x) => { if (x.type === 'CallExpression' && about.length < 2) about.push(sourceName(x.callee)); });
    else if (arg) about.push(sourceName(arg));
    about.push(sourceName(call.callee));
    /** @type {Mutation} */
    const m = { name: null, fires: new Set(), flags: new Set(), decl: n, twice: false };
    const fromObject = (/** @type {Node} */ pat) => {
      for (const p of pat.properties ?? []) {
        if (p.type !== 'Property' || p.value?.type !== 'Identifier') { if (p.type === 'RestElement' && p.argument?.type === 'Identifier') m.name = p.argument.name; continue; }
        const key = p.key?.name;
        if (key === 'mutate' || key === 'mutateAsync' || key === 'trigger') m.fires.add(p.value.name);
        else if (FLAGS.has(key)) m.flags.add(p.value.name);
      }
    };
    if (n.id?.type === 'Identifier') m.name = n.id.name;
    else if (n.id?.type === 'ObjectPattern') fromObject(n.id);
    else if (n.id?.type === 'ArrayPattern') {
      const [fire, rest] = n.id.elements;
      if (fire?.type === 'Identifier') m.fires.add(fire.name);
      if (rest?.type === 'Identifier') m.name = rest.name;
      else if (rest?.type === 'ObjectPattern') fromObject(rest);
    } else return;
    if (!m.name && !m.fires.size) return;
    m.twice = twice([...m.fires, m.name, ...about]);
    out.push(m);
  });
  return out;
}
/** The mutation a call fires (`m.mutate(…)`, `m.mutateAsync(…)`, a name taken from it), or null. @param {Mutation[]} ms @param {Node} call */
function fired(ms, call) {
  if (call.type !== 'CallExpression') return null;
  const c = unwrap(call.callee);
  if (c?.type === 'Identifier') return ms.find(m => m.fires.has(c.name)) ?? null;
  if (c?.type === 'MemberExpression' && !c.computed && ['mutate', 'mutateAsync', 'trigger'].includes(c.property?.name)) {
    const o = unwrap(c.object);
    return o?.type === 'Identifier' ? ms.find(m => m.name === o.name) ?? null : null;
  }
  return null;
}
/**
 * Something before `at` in the handler that a second press would meet: a busy value set, a ref written, or an early
 * return on one. A validation return (`if (!name) return;`), what its branch sets, and clearing an error
 * (`setError(null)`) hold nothing. @param {Node} h @param {number} at @param {any} ctx @param {Set<string>} busy
 */
function heldBefore(h, at, ctx, busy) {
  /** @type {Set<string>} state this handler sets, which a test at its top can be asking about */
  const sets = new Set(busy);
  walk(h, (x) => { if (x.start >= at) return false; const sc = setterCall(ctx, x); if (sc && isSet(sc.value)) sets.add(sc.field); });
  const guard = (/** @type {Node} */ test) => {
    let yes = false;
    walk(test, (x) => {
      if (x.type === 'Identifier' && (sets.has(x.name) || GUARD.test(x.name))) yes = true;
      if (x.type === 'MemberExpression' && !x.computed && x.property?.name === 'current') yes = true;
    });
    return yes;
  };
  const returns = (/** @type {Node} */ s) => s.type === 'ReturnStatement' || s.type === 'ThrowStatement' || (s.type === 'BlockStatement' && s.body.some((/** @type {Node} */ y) => y.type === 'ReturnStatement' || y.type === 'ThrowStatement'));
  let held = false;
  walk(h, (x, parents) => {
    if (held || x.start >= at) return false;
    if (x !== h && isFunction(x)) return false;
    const from = parents.lastIndexOf(h);
    const ifs = parents.slice(from + 1).filter((/** @type {Node} */ p) => p.type === 'IfStatement' && returns(p.consequent) && x.start >= p.consequent.start && x.end <= p.consequent.end);
    if (x.type === 'ReturnStatement') { if (!ifs.length || ifs.some((/** @type {Node} */ p) => guard(p.test))) held = true; return; }
    if (ifs.length) return;
    const sc = setterCall(ctx, x);
    if (sc) {
      const v = sc.value;
      const empty = !v ? false : (v.type === 'Literal' && (v.value === null || v.value === '')) || (v.type === 'Identifier' && v.name === 'undefined');
      if (!empty && !/error|message|touched|dirty|warning/i.test(sc.field)) held = true;
      return;
    }
    if (x.type === 'AssignmentExpression' && unwrap(x.left)?.type === 'MemberExpression') held = true;
  });
  return held;
}

/**
 * `sm/double-submit` on one component, with or without state of its own.
 * @param {string} file @param {{ program: Node, lines: number[] }} parsed @param {Node} root @param {any} ctx @param {any[]} out
 */
function doubleSubmit(file, parsed, root, ctx, out) {
  const seen = new Set();
  const mutations = mutationsIn(root);
  // a component with no state of its own that is an arrow has no name on the way down: the name it was declared under
  const scope = (/** @type {Node[]} */ parents) => { const sc = scopeOf(ctx, parents); return sc === 'module' && ctx.owner.label ? `module.${ctx.owner.label}` : sc; };
  /** The handler a prop names: inline, a name of the component, `form.handleSubmit(onSave)`, or a name called from an inline arrow. @param {Node | null} v @returns {Node | null} */
  const handlerOf = (v) => {
    if (!v) return null;
    if (v.type === 'CallExpression' && calleeName(v) === 'handleSubmit' && v.arguments.length) return handlerOf(unwrap(v.arguments[0]));
    let h = isFunction(v) ? v : v.type === 'Identifier' ? localIn(root, v.name) : null;
    if (h && isFunction(v) && v.body?.type === 'CallExpression' && unwrap(v.body.callee)?.type === 'Identifier') h = localIn(root, unwrap(v.body.callee).name) ?? h;
    return h;
  };
  /** The first mutation fired in a function or, two calls deep, in a function of the component it calls. @param {Node} fn @returns {{ m: Mutation, call: Node, waited: boolean, path: [Node, number][] } | null} */
  const firstFire = (fn, depth = 0) => {
    /** @type {{ m: Mutation, call: Node, waited: boolean, path: [Node, number][] } | null} */
    let hit = null;
    walk(fn, (x, ps) => {
      if (hit) return false;
      if (x !== fn && isFunction(x)) return false;
      if (x.type !== 'CallExpression') return;
      const m = fired(mutations, x);
      const up = ps[ps.length - 1];
      if (m) { hit = { m, call: x, waited: up?.type === 'AwaitExpression' || up?.type === 'ReturnStatement', path: [[fn, x.start]] }; return; }
      const c = unwrap(x.callee);
      const inner = depth < 2 && c?.type === 'Identifier' ? localIn(root, c.name) : null;
      const deep = inner && inner !== fn ? firstFire(inner, depth + 1) : null;
      if (deep) hit = { ...deep, path: [[fn, x.start], ...deep.path] };
    });
    return hit;
  };
    walk(root, (n, parents) => {
      if (n.type !== 'JSXAttribute' || !ACTS.has(n.name?.name)) return;
      const el = parents[parents.length - 1];
      const tag = el?.type === 'JSXOpeningElement' ? el.name : null;
      const tagName = tag?.type === 'JSXIdentifier' ? tag.name : '';
      if (n.name.name === 'handleSubmit' && tagName !== 'Form') return;
      const elem = parents[parents.length - 2];
      const v = n.value?.type === 'JSXExpressionContainer' ? unwrap(n.value.expression) : null;
      const h = handlerOf(v);
      if (!h || !elem) return;
      const form = n.name.name === 'onSubmit' || n.name.name === 'handleSubmit';
      const where = tagName ? `\`<${tagName}>\`` : 'the element';
      // a component handed a handler that waits for the send (`<ConfirmationDialog onSubmit={async …}>`) can hold its
      // own busy state while the promise is out (Outline's does), so that is left alone. One handed `m.mutate(…)` gets
      // nothing to wait on, unless it sets its own busy state when pressed (Supabase's ConfirmationModal): read there
      const custom = /^[A-Z]/.test(tagName) && !/form$/i.test(tagName) && ['onSubmit', 'onConfirm', 'onAction'].includes(n.name.name);
      const from = custom && FACTS?.holds && PROGRAM ? PROGRAM.body.find((/** @type {Node} */ s) => s.type === 'ImportDeclaration' && s.specifiers.some((/** @type {Node} */ sp) => sp.local?.name === tagName)) : null;
      const holdsOwn = !!from && FACTS.holds(from.source.value, n.name.name) === true;
      // ── a mutation hook fired from the control, whose "one is out" flag the control never asks for
      const fire = mutations.length ? firstFire(h) : null;
      if (fire && fire.m.twice && !seen.has(fire.call)) {
        const { m, call, path } = fire;
        if (custom && (fire.waited || holdsOwn)) return;
        seen.add(call);
        if (path.some(([fn, at]) => heldBefore(fn, at, ctx, m.flags))) return;
        // the flag read anywhere but as a picture inside the control itself (a label, a spinner) may be what stops the
        // press: an early return, an overlay, a parent told to wait
        let asked = false;
        walk(root, (x, ps) => {
          if (asked) return false;
          if (x === m.decl) return false;
          const flag = x.type === 'Identifier' && isReference(x, ps[ps.length - 1]) && (m.flags.has(x.name)
            || (x.name === m.name && !(ps[ps.length - 1]?.type === 'MemberExpression' && ps[ps.length - 1].object === x && !ps[ps.length - 1].computed && QUIET.has(ps[ps.length - 1].property?.name))));
          if (!flag) return;
          const shown = x.start >= elem.start && x.end <= elem.end && !path.some(([fn]) => x.start >= fn.start && x.end <= fn.end);
          if (!shown) asked = true;
        });
        if (asked || stops(elem, form, m.flags, root)) return;
        const flagName = m.name ? `${m.name}.isPending` : [...m.flags][0] ?? 'isPending';
        out.push(finding({ rule: 'sm/double-submit', file, lines: parsed.lines, node: call, machine: null, scope: scope(parents), detail: `${n.name.name}:${callText(call)}`,
          message: `Pressing ${where} again before \`${callText(call)}\` answers sends it again: the mutation's pending flag is not used to stop it, and nothing is set before the call.`,
          fix: `Disable ${where} while the mutation is out (\`disabled={${flagName}}\`, \`isLoading\` before TanStack Query 5), or return early while it is.` }));
        return;
      }
      const first = awaitsIn(h, h.start, h.end)[0];
      if (!first || seen.has(first) || custom) return;
      // spec 21.2: what the called function does decides where it can be read; else its name
      const fact = factOf(first);
      // where the called function could not be read, its name alone is not enough: `generateAppleSecretKey()` and
      // `getCroppedImg()` are work done in the page. The callee must look like a request (spec 21.5)
      if (!(fact.changes ?? (fact.leaves !== false && changes(first.argument, 0, fact.leaves === true) && (fact.leaves === true || requestLike(first.argument, root))))) return;
      seen.add(first);
      // anything before the request that a second press could meet: a busy state or ref written, or an early return on one
      if (heldBefore(h, first.start, ctx, new Set())) return;
      /** @type {Set<string>} */
      const sets = new Set();
      walk(h, (x) => { const sc = setterCall(ctx, x); if (sc) sets.add(sc.field); });
      if (stops(elem, form, sets, root)) return;
      out.push(finding({ rule: 'sm/double-submit', file, lines: parsed.lines, node: first, machine: null, scope: scope(parents), detail: `${n.name.name}:${callText(first.argument)}`,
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
function earlyReturn(fn, after, releases, holders = releases.map(r => r.fn), from = after.end, befores = releases, handsTo = null, movedOn = null) {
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
    // a return because the value is no longer the one set (\`if (this.status !== 'loading') return\`): something else moved
    // it, and that something owns it now
    // (a test after the wait only: one before it, around the whole method, says nothing of where the value went)
    const moved = !!movedOn && parents.some(t => t.type === 'IfStatement' && t.start >= after.end && ((t.consequent.start <= n.start && t.consequent.end >= n.end && movedOn(t.test, true)) || (!!t.alternate && t.alternate.start <= n.start && t.alternate.end >= n.end && movedOn(t.test, false))));
    if (!covered && !handsOn && !leaves && !superseded && !moved) found = n;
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

/**
 * An effect cleanup that stops old work: it sets a flag, aborts, unsubscribes. A cleanup that can be read and only takes
 * down something else (`clearTimeout`, `removeEventListener`) leaves the request's answer free to land, and does not
 * count; one that cannot be read (`return stop`, `return subscribe(…)`) is taken at its word.
 * @param {Node} cb @returns {'stops' | 'other' | null} `other`: a cleanup that takes down something else
 */
function cleansUp(cb) {
  /** @type {'stops' | 'other' | null} */
  let found = null;
  const body = cb.body;
  const returns = body?.type === 'BlockStatement' ? body.body.filter((/** @type {Node} */ s) => s.type === 'ReturnStatement' && s.argument) : [];
  for (const r of returns) {
    const f = unwrap(r.argument);
    /** @type {Node | null} */
    let fn = f && isFunction(f) ? f : null;
    if (!fn && f?.type === 'Identifier') walk(cb, (n) => {
      if (fn) return false;
      if (n.type === 'FunctionDeclaration' && n.id?.name === f.name) fn = n;
      if (n.type === 'VariableDeclarator' && n.id?.type === 'Identifier' && n.id.name === f.name && n.init && isFunction(unwrap(n.init))) fn = unwrap(n.init);
    });
    if (fn) { if (stopsWork(fn)) found = 'stops'; else found ??= 'other'; }
    else if (f?.type === 'Identifier' || f?.type === 'CallExpression') found = 'stops';
  }
  return found;
}
/** Calls that take down something other than a request. */
const UNRELATED = /^(clearTimeout|clearInterval|cancelAnimationFrame|cancelIdleCallback|removeEventListener|removeListener|off|log|debug|warn)$/;
/** A cleanup that does more than take down a timer or a listener: it writes something (a flag) or calls something else (an abort, an unsubscribe). @param {Node} fn */
function stopsWork(fn) {
  let stops = false, any = false;
  walk(fn, (n) => {
    if (stops) return false;
    if (n.type === 'AssignmentExpression' || n.type === 'UpdateExpression') stops = true;
    if (n.type === 'CallExpression') { any = true; if (!UNRELATED.test(calleeName(n) ?? '')) stops = true; }
  });
  void any;
  return stops;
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

// ── spec 21.5: one handler run twice, a request by its callee, a wait never put back ─────────────────────────────

/** The level the one-handler late answer is reported at: `error` only once it held on real apps (spec 21.5). @type {'error' | 'advice'} */
const OVERLAP_LEVEL = 'advice';
/** The level of a busy value never put back: 1 finding in 7 apps, so advice (spec 21.5). @type {'error' | 'advice'} */
const NEVER_BACK_LEVEL = 'advice';
/** A name that tells one run from another, or stops the older one. */
const TELLS = /abort|signal|cancel|controller|latest|stale|ignore|outdated|superseded|(request|req|fetch|call|run|query|search)(Id|Count|Counter|Seq|Number|Token|Ref|Key)$|^(seq|token|counter|generation|epoch|version|nonce|takeLatest|switchMap)$/i;
/** A handler that is run again as its input changes: a search, a load, a field's change, a tab. */
const SEARCHY = /search|fetch|load|query|suggest|lookup|filter|autocomplete|typeahead|debounce|throttle|change|input|select|tab|refresh/i;
/** What a request is asked with when it is a search. */
const ASKED = /search|query|term|keyword|filter|^q$|^text$/i;
/** A request that makes a change: a second one is `sm/double-submit`'s, not an answer to tell apart. */
const SENDS = /^(create|delete|remove|add|send|post|put|patch|upload|insert|invite|register|pay|submit|save|update|sign|log(in|out)|verify|confirm|import|export|publish|archive|restore|duplicate|mutate)/i;
/** A name that says work is out. */
const BUSYISH = /^_?(is)?(loading|busy|pending|fetching|searching|saving|submitting|refreshing)|(Loading|Pending|Fetching|Searching|InProgress|InFlight|Busy)$/;

/** Every identifier a pattern binds. @param {Node | null | undefined} pat @param {Set<string>} out */
function bindings(pat, out) {
  if (!pat) return;
  walk(pat, (n, parents) => {
    const up = parents[parents.length - 1];
    if (n.type === 'Identifier' && !(up?.type === 'Property' && up.key === n && up.value !== n && !up.shorthand) && !(up?.type === 'AssignmentPattern' && up.right === n)) out.add(n.name);
    if (up?.type === 'AssignmentPattern' && up.right === n) return false;
  });
}
/** @param {Node} expr @param {Set<string>} names @returns {string | null} the first of the names the expression reads */
function mentioned(expr, names) {
  /** @type {string | null} */
  let found = null;
  walk(expr, (n, parents) => {
    if (found) return false;
    const up = parents[parents.length - 1];
    if (n.type === 'Identifier' && names.has(n.name) && !(up?.type === 'MemberExpression' && up.property === n && !up.computed) && !(up?.type === 'Property' && up.key === n && !up.shorthand && !up.computed)) found = n.name;
  });
  return found;
}
/** The value is kept under what was asked (`{ ...this.details, [issueId]: … }`): each answer has its own place, and none replaces another. @param {Node} value @param {Set<string>} asked */
function keyed(value, asked) {
  let yes = false;
  walk(value, (n) => {
    if (yes) return false;
    if (n.type === 'Property' && n.computed && mentions(n.key, asked)) yes = true;
  });
  return yes;
}
/** @param {Node} expr @param {Set<string>} names */
function mentions(expr, names) { return mentioned(expr, names) != null; }

/** The names a handler goes by: what it is declared as, what wraps it (`debounce(…)`), and the props it is given to. @param {Node} h @param {Node[]} chain the nodes above it @param {Node} root */
function handlerLabels(h, chain, root) {
  /** @type {string[]} */
  const out = [];
  if (h.type === 'FunctionDeclaration' && h.id) out.push(h.id.name);
  let i = chain.length - 1;
  while (i >= 0 && chain[i].type === 'CallExpression') { out.push(calleeName(chain[i]) ?? ''); i--; }
  const up = chain[i];
  /** @type {string | null} */
  let name = h.type === 'FunctionDeclaration' && h.id ? h.id.name : null;
  if (up?.type === 'VariableDeclarator' && up.id?.type === 'Identifier') name = up.id.name;
  if ((up?.type === 'Property' || up?.type === 'MethodDefinition' || up?.type === 'PropertyDefinition') && !up.computed) name = keyName(up.key);
  if (up?.type === 'JSXExpressionContainer' && chain[i - 1]?.type === 'JSXAttribute') out.push(String(chain[i - 1].name?.name ?? ''));
  if (name) {
    out.push(name);
    walk(root, (n) => {
      if (n.type !== 'JSXAttribute' || n.value?.type !== 'JSXExpressionContainer') return;
      const v = unwrap(n.value.expression);
      if (v?.type === 'Identifier' && v.name === name) out.push(String(n.name?.name ?? ''));
    });
  }
  return out.filter(Boolean);
}
/** What a `useCallback(fn, [deps])` around the handler says it is made from. @param {Node} h @param {Node[]} chain @returns {string[]} */
function depsOf(h, chain) {
  const call = chain[chain.length - 1];
  if (call?.type !== 'CallExpression' || unwrap(call.arguments[0]) !== h) return [];
  const deps = unwrap(call.arguments[1]);
  if (deps?.type !== 'ArrayExpression') return [];
  return deps.elements.map((/** @type {Node} */ e) => e && sourceName(e)?.split('.')[0]).filter(Boolean);
}

/**
 * The request a handler waits for, when a second run of the handler would have nothing to tell its answer from the
 * first's: no name that tells runs apart (`requestId`, `latest…`, an abort, a cancel), no test of the current run, and
 * no return on a busy value before the request. `asked` is what the request is asked with that differs from run to run
 * (a parameter, or what `useCallback` says the handler is made from); `answer` is every name the answer is kept under.
 * @param {Node} h @param {string[]} made @param {string[]} labels
 * @returns {{ wait: Node, asked: string | null, answer: Set<string>, varies: Set<string> } | null}
 */
function openRequest(h, made, labels) {
  if (labels.some(l => SENDS.test(l.replace(/^(handle|on|do)(?=[A-Z])/, '')))) return null;
  const wait = awaitsIn(h, h.start, h.end).find(a => !TIME.test(calleeName(a.argument) ?? '') && (factOf(a).leaves ?? leavesPage(a.argument)));
  // `post` alone says nothing: a search is often a POST (Outline's `client.post('/suggestions.mention')`)
  if (!wait || (SENDS.test(calleeName(wait.argument) ?? '') && !/^(post|put)$/.test(calleeName(wait.argument) ?? ''))) return null;
  let told = asksRun(h);
  walk(h, (n) => {
    if (told) return false;
    if (n.type === 'Identifier' && TELLS.test(n.name)) told = true;
    if (n.type === 'NewExpression' && unwrap(n.callee)?.name === 'AbortController') told = true;
    // a return on a busy value before the request: the second run never asks
    if (n.type === 'IfStatement' && n.end <= wait.start) {
      const c = n.consequent;
      const leaves = c.type === 'ReturnStatement' || (c.type === 'BlockStatement' && c.body.some((/** @type {Node} */ s) => s.type === 'ReturnStatement'));
      if (leaves) walk(n.test, (u) => {
        if (u.type === 'Identifier' && BUSYISH.test(u.name)) told = true;
        if (u.type === 'MemberExpression' && !u.computed && u.property?.name === 'current') told = true;
      });
    }
  });
  if (told) return null;
  /** @type {Set<string>} */
  const varies = new Set(made);
  for (const p of h.params ?? []) {
    // a switch with a default (`bustCache = false`) asks for the same thing either way
    const q = p.type === 'TSParameterProperty' ? p.parameter : p;
    if (q.type === 'AssignmentPattern' && unwrap(q.right)?.type === 'Literal' && typeof unwrap(q.right).value === 'boolean') continue;
    bindings(q, varies);
  }
  /** @type {Set<string>} */
  const answer = new Set();
  walk(h, (n) => {
    if (n !== h && isFunction(n)) return false;
    if (n.type !== 'VariableDeclarator' || !n.init) return;
    if (n.end <= wait.start && mentions(n.init, varies)) bindings(n.id, varies);
    if (n.start > wait.end && mentions(n.init, answer)) bindings(n.id, answer);
    if (n.init.start <= wait.start && n.init.end >= wait.end) bindings(n.id, answer);
  });
  const call = unwrap(wait.argument);
  const asked = call?.type === 'CallExpression' ? call.arguments.map((/** @type {Node} */ a) => mentioned(a, varies)).find(Boolean) ?? (unwrap(call.callee)?.type === 'MemberExpression' ? mentioned(unwrap(call.callee).object, varies) : null) : null;
  // an answer that is compared with what was asked after it lands is told apart (`if (query !== latestQuery) return`)
  let compared = false;
  walk(h, (n) => {
    if (compared) return false;
    if (n.type === 'IfStatement' && n.start > wait.end && mentions(n.test, varies) && !mentions(n.test, answer)) {
      walk(n.test, (u) => { if (u.type === 'BinaryExpression' && ['===', '!==', '==', '!='].includes(u.operator)) compared = true; });
    }
  });
  if (compared) return null;
  return { wait, asked: asked ?? null, answer, varies };
}

/**
 * The value is what stops the control while a run is out: the handler sets it before the request, and some element is
 * disabled by it. A second run cannot start, so there is no second answer.
 * @param {Node} root @param {string} field @param {Write[]} writes @param {Node} h @param {Node} wait
 */
function disabledBy(root, field, writes, h, wait) {
  const held = new Set(writes.filter(w => w.fn === h && isSet(w.value) && w.node.end <= wait.start).map(w => w.field));
  held.delete('');
  void field;
  if (!held.size) return false;
  let found = false;
  walk(root, (n) => {
    if (found) return false;
    if (n.type !== 'JSXAttribute' || !/^(disabled|isDisabled|readOnly|aria-disabled)$/.test(String(n.name?.name ?? '')) || n.value?.type !== 'JSXExpressionContainer') return;
    if (mentions(n.value.expression, held)) found = true;
  });
  return found;
}

/**
 * The same on a class's fields (a MobX store, a class component): a method named as a search or a load, with nothing
 * to tell two runs apart, that after its request either puts a busy field back whichever answer that is (and is called
 * from more than one place, or when props change), or keeps the answer in a field while the request was asked with the
 * method's own argument.
 * @param {string} file @param {{ program: Node, lines: number[] }} parsed @param {any[]} out @param {{ name: string, node: Node }} cls
 * @param {Write[]} writes @param {(w: Write) => string} scope
 */
function classOverlap(file, parsed, out, cls, writes, scope) {
  const at = (/** @type {Node} */ n) => position(parsed.lines, n.start).line;
  for (const m of cls.node.body.body) {
    if (m.type !== 'MethodDefinition' && m.type !== 'PropertyDefinition') continue;
    const k = keyName(m.key, m.computed);
    const h = unwrap(m.value);
    if (!k || !h || !isFunction(h) || !/^(search|fetch|load|query|filter|suggest|lookup)/i.test(k)) continue;
    const open = openRequest(h, [], [k]);
    if (!open) continue;
    const mine = writes.filter(r => inFunction(r, h) && r.node.start > open.wait.end && !r.parents.some(p => p.type === 'CatchClause'));
    const data = open.asked ? mine.find(r => !literal(r.value) && !!r.value && mentions(r.value, open.answer) && !keyed(r.value, open.varies) && r.node.type === 'AssignmentExpression' && r.node.operator === '=') : undefined;
    // the answer handed to the class's own method, which keeps it (`this.onfetchIssues(response, …)`, plane 060fe8e)
    /** @type {Node | null} */
    let handed = null;
    if (open.asked && !data) walk(h, (n, parents) => {
      if (handed) return false;
      // only a method named as the answer's landing, called for what it does: `this.parseTitle(page)` computes, and
      // `this.addLinks(issueId, response)` keeps each answer in its own place (2 of 10 such calls read were real)
      if (n.type !== 'CallExpression' || n.start < open.wait.end || parents.some(p => p.type === 'CatchClause') || parents[parents.length - 1]?.type !== 'ExpressionStatement') return;
      if (!/^(on[A-Za-z]*(fetch|load|search|result|response)|(set|replace)[A-Z])/i.test(thisMember(n.callee) ?? '')) return;
      if (n.arguments.some((/** @type {Node} */ a) => unwrap(a)?.type === 'Identifier' && open.answer.has(unwrap(a).name))) handed = n;
    });
    let callers = 0, onUpdate = false;
    walk(cls.node, (n, parents) => {
      if (n.type !== 'CallExpression' || thisMember(n.callee) !== k) return;
      callers++;
      if (parents.some(p => p.type === 'MethodDefinition' && /^(componentDidUpdate|componentWillReceiveProps|UNSAFE_componentWillReceiveProps)$/.test(keyName(p.key, p.computed) ?? ''))) onUpdate = true;
    });
    const busy = data || !(onUpdate || callers >= 2) ? undefined : mine.find(r => BUSY.test(r.field) && literal(r.value) && !isSet(r.value)
      && writes.some(b => inFunction(b, h) && b.field === r.field && isSet(b.value) && b.node.end <= open.wait.start));
    if (handed && !busy) {
      const to = thisMember(/** @type {Node} */ (handed).callee);
      out.push(finding({ rule: 'sm/late-answer', level: OVERLAP_LEVEL, file, lines: parsed.lines, node: handed, machine: null, scope: `${cls.name}.${k}`, detail: `${to}:overlap`,
        message: `Running \`${cls.name}.${k}\` again while its request on line ${at(open.wait)} is out leaves two answers on the way, and nothing tells them apart (no run number, no abort, no busy check): the older one can land last, and \`this.${to}(…)\` then keeps the answer for the old \`${open.asked}\`.`,
        fix: `Count the runs and let only the latest one write: \`const mine = ++this.runs; … if (mine !== this.runs) return\`, or abort the earlier request with an \`AbortController\`.` }));
      continue;
    }
    const late = data ?? busy;
    if (!late) continue;
    out.push(finding({ rule: 'sm/late-answer', level: OVERLAP_LEVEL, file, lines: parsed.lines, node: late.node, machine: null, scope: scope(late), detail: `${late.field}:overlap`,
      message: data
        ? `Running \`${cls.name}.${k}\` again while its request on line ${at(open.wait)} is out leaves two answers on the way, and nothing tells them apart (no run number, no abort, no busy check): the older one can land last, and \`${late.field}\` then holds the answer for the old \`${open.asked}\`.`
        : `Running \`${cls.name}.${k}\` again while its request on line ${at(open.wait)} is out leaves two answers on the way: the first to land puts \`${late.field}\` back to ${show(late.value)} while the newer request is still out.`,
      fix: `Count the runs and let only the latest one write: \`const mine = ++this.runs; … if (mine !== this.runs) return\`, or abort the earlier request with an \`AbortController\`.` }));
  }
}

/** Things a request is not made through, whatever the method is called. */
const LOCAL_OBJECT = /^(crypto|subtle|canvas|ctx|context|window|document|navigator|JSON|Math|Promise|Object|Array|console|localStorage|sessionStorage|URL|Intl|Date|form|methods|ref)$/;
const REQUEST_OBJECT = /(service|api|client|repository|repo|sdk|http|axios|trpc|supabase|db|store|stores|actions|mutation|ky|graphql|apollo|queryClient|auth|storage|functions|rest|rpc|backend|server|gateway)s?$/i;
const REQUEST_METHOD = /^(mutate|mutateAsync|trigger|post|put|patch|delete|request|insert|upsert|rpc|invoke|execute|send|submit|fetch)$/;
/**
 * A call that looks like a request by what is called, for when the called function cannot be read (spec 21.5): `fetch`
 * or a client, a method of something named as a way out (`api.…`, `…Service.…`), a mutation's `mutate`, a function
 * handed in by props or taken from a hook's answer, or a function of this file that makes such a call. A bare imported
 * name (`generateAppleSecretKey`, `getCroppedImg`) is not one.
 * @param {Node} arg @param {Node} root the component @returns {boolean}
 */
function requestLike(arg, root, depth = 0) {
  const u = unwrap(arg);
  if (u?.type !== 'CallExpression') return false;
  const name = calleeName(u) ?? '';
  if (['all', 'race', 'any', 'allSettled'].includes(name)) { const list = unwrap(u.arguments[0]); return list?.type === 'ArrayExpression' && list.elements.some((/** @type {Node} */ e) => e && requestLike(e, root, depth)); }
  if (SUBMIT_PROP.test(name) || /Mutation|Request|Api|Fetch|Endpoint/.test(name) || /^(fetch|axios|ky|request|mutate|mutateAsync|trigger|\$fetch|ofetch)$/.test(name)) return true;
  const c = unwrap(u.callee);
  if (c?.type === 'MemberExpression') {
    const path = (sourceName(c.object) ?? '').split('.');
    if (path.some(p => LOCAL_OBJECT.test(p))) return false;
    return path[0] === 'props' || path.includes('props') || REQUEST_METHOD.test(name) || path.some(p => REQUEST_OBJECT.test(p));
  }
  if (c?.type !== 'Identifier') return false;
  const local = localIn(root, c.name) ?? localFunction(c.name);
  if (local) {
    if (depth >= 2) return false;
    let out = false;
    walk(local, (n) => {
      if (out) return false;
      if (n.type === 'CallExpression' && n !== u && requestLike(n, root, depth + 1)) out = true;
    });
    return out;
  }
  // handed in: a prop of the component, or a name taken from what a hook answers (`const { createTeam } = useTeams()`)
  let handed = false;
  /** @type {Set<string>} */
  const names = new Set();
  for (const p of root.params ?? []) bindings(p, names);
  if (names.has(c.name)) return true;
  walk(root, (n) => {
    if (handed) return false;
    if (n.type !== 'VariableDeclarator' || n.id?.type === 'Identifier' || !n.init) return;
    const init = unwrap(n.init);
    const from = init?.type === 'CallExpression' ? /^use[A-Z]/.test(calleeName(init) ?? '') : /^props\b/.test(sourceName(init) ?? '');
    if (!from) return;
    /** @type {Set<string>} */
    const got = new Set();
    bindings(n.id, got);
    if (got.has(c.name)) handed = true;
  });
  return handed;
}

/** The value is read where the component draws: in its JSX, or in its own body outside any handler. @param {Node} root @param {string} field @param {any} ctx */
function shownInRender(root, field, ctx) {
  let shown = false;
  walk(root, (n, parents) => {
    if (shown) return false;
    if (n.type !== 'Identifier' || n.name !== field || !isReference(n, parents[parents.length - 1]) || fieldOf(ctx, n) !== field) return;
    const from = parents.lastIndexOf(root);
    const inner = parents.slice(from + 1);
    if (inner.some(p => p.type === 'JSXExpressionContainer' || p.type === 'JSXAttribute') || !inner.some(p => isFunction(p))) shown = true;
  });
  return shown;
}
/** The value's setter is handed to something else (`onDone={setLoading}`, `run(setLoading)`), which may put it back. @param {Node} root @param {string} field @param {any} owner */
function handedOn(root, field, owner) {
  const setters = new Set([...(owner.react?.setters ?? [])].filter(([, f]) => f === field).map(([s]) => s));
  let handed = false;
  walk(root, (n, parents) => {
    if (handed) return false;
    if (n.type !== 'Identifier' || !setters.has(n.name)) return;
    const up = parents[parents.length - 1];
    if (up?.type === 'CallExpression' && unwrap(up.callee) === n) return;
    if (up?.type === 'ArrayPattern' || up?.type === 'VariableDeclarator') return;
    handed = true;
  });
  return handed;
}
/** The first call after an offset in the handler (not in a nested function) that leaves the page. @param {Node} fn @param {number} from @returns {Node | null} */
function requestAfter(fn, from) {
  /** @type {Node | null} */
  let found = null;
  walk(fn, (n) => {
    if (found) return false;
    if (n !== fn && isFunction(n)) return false;
    if (n.type === 'CallExpression' && n.start >= from && !viaStore(n) && !['then', 'catch', 'finally'].includes(calleeName(n) ?? '') && leavesPage(n)) found = n;
  });
  return found;
}
/** After the offset the handler leaves the page or closes what shows the value: it is not seen again. @param {Node} fn @param {number} from */
function leavesAfter(fn, from) {
  let out = false;
  walk(fn, (n) => {
    if (out) return false;
    if (n.start < from && n.end < from) return;
    if (n.type === 'AssignmentExpression' && /(location|href)$/.test(sourceName(n.left) ?? '')) out = true;
    if (n.type === 'CallExpression' && (GOES.test(calleeName(n) ?? '') || CLOSES.test(calleeName(n) ?? ''))) out = true;
  });
  return out;
}

/**
 * sm/late-answer in a store (spec 21.6): an action moves a field to a waiting value, awaits, and moves it on; another
 * action moves the same field elsewhere. Run the second while the first waits, and the answer lands and undoes it. The
 * components watching the store are in other files, so nothing here has to read the field.
 * @param {string} file @param {{ program: Node, lines: number[] }} parsed @param {any[]} out @param {Write[]} writes
 * @param {(w: Write) => string} method
 */
function storeLate(file, parsed, out, writes, method, store) {
  const at = (/** @type {Node} */ n) => position(parsed.lines, n.start).line;
  const done = new Set();
  for (const w of writes) {
    if (!w.fn || !literal(w.value) || !isStringLiteral(w.value)) continue;
    const wait = awaitAfter(w.fn, w.node.end);
    // the write must reach the await (\`if (cached) { set({ status: 'cached' }); return }\` before it does not)
    if (!wait || !leadsTo(w, wait)) continue;
    // the answer's move: a later string the same action writes after the await, not under a test of whether it is current
    const answer = writes.find(r => r.field === w.field && r.fn === w.fn && r.node.start > wait.end && isStringLiteral(r.value) && !same(r.value, w.value)
      && !r.parents.some(p => p.type === 'CatchClause') && !guardedByRun(r, /** @type {Node} */ (w.fn)) && !checksField(r, /** @type {Node} */ (w.fn), w.field, wait, store));
    if (!answer) continue;
    const away = writes.find(o => o.field === w.field && o.fn && o.fn !== w.fn && !inFunction(o, /** @type {Node} */ (w.fn)) && !inFunction(w, /** @type {Node} */ (o.fn))
      && isStringLiteral(o.value) && !same(o.value, w.value) && !same(o.value, answer.value));
    // one finding per action and field: a second action with the same race is its own finding
    const mark = `${w.field}|${w.fn.start}`;
    if (!away || done.has(mark)) continue;
    done.add(mark);
    // a request that changed the server answers with news: keep the person waiting rather than drop it (as in a component)
    const change = serverChanges(/** @type {Node} */ (w.fn), store);
    out.push(finding({ rule: 'sm/late-answer', file, lines: parsed.lines, node: answer.node, machine: null, scope: method(answer), detail: w.field,
      message: `If \`${method(away)}\` moves \`${w.field}\` to ${show(away.value)} while the await on line ${at(wait)} is out, the answer still lands and moves it to ${show(answer.value)}: the move is undone.`,
      fix: change
        ? `Do not drop this answer: \`${change}\` changes something on the server, so its answer says the change was made. Keep \`${method(away)}\` from moving \`${w.field}\` while it is ${show(w.value)} (\`if (get().${w.field} === ${show(w.value, true)}) return\`), so the person waits for it.`
        : `Take the answer only while it is still wanted: check \`get().${w.field} === ${show(w.value, true)}\` before the \`set\` on line ${at(answer.node)}, or keep a run number and ignore an answer that is no longer the latest.` }));
  }
}

/**
 * Between the await and the write, a test of the store's own field that stops the write: \`get().status\`, or a name read
 * from \`get()\` after the await (\`const { status } = get()\`, \`const cur = get().status\`, \`const s = get()\` then
 * \`s.status\`), in an \`if\` that holds the write or that leaves the block the write is in before it.
 * @param {Write} r @param {Node} fn @param {string} field @param {Node} wait @param {Node} store the store's creator
 */
function checksField(r, fn, field, wait, store) {
  const creator = /** @type {any} */ (unwrap(store));
  const getName = isFunction(creator) && creator.params?.[1]?.type === 'Identifier' ? creator.params[1].name : 'get';
  const fromGet = (/** @type {Node} */ o) => { const u = /** @type {any} */ (unwrap(o)); return u?.type === 'CallExpression' && unwrap(u.callee)?.type === 'Identifier' && unwrap(u.callee).name === getName; };
  /** names bound to the field, and names bound to the whole state, read from \`get()\` after the await @type {Set<string>} */
  const names = new Set(), states = new Set();
  walk(fn, (n) => {
    if (n !== fn && isFunction(n)) return false;
    // a read before the await is the value from before: it says nothing about now
    if (n.type !== 'VariableDeclarator' || n.start < wait.end) return;
    const init = unwrap(n.init);
    if (n.id?.type === 'ObjectPattern' && init && fromGet(init)) for (const p of n.id.properties) {
      if (p.type !== 'Property' || keyName(p.key) !== field) continue;
      const v = p.value?.type === 'AssignmentPattern' ? p.value.left : p.value;
      if (v?.type === 'Identifier') names.add(v.name);
    }
    if (n.id?.type === 'Identifier' && init?.type === 'MemberExpression' && !init.computed && init.property?.name === field && fromGet(init.object)) names.add(n.id.name);
    if (n.id?.type === 'Identifier' && init && fromGet(init)) states.add(n.id.name);
  });
  const reads = (/** @type {Node} */ t) => {
    let hit = false;
    walk(t, (u, up) => {
      if (u.type === 'MemberExpression' && !u.computed && u.property?.name === field) {
        const o = unwrap(u.object);
        if (fromGet(o) || (o?.type === 'Identifier' && states.has(o.name))) hit = true;
      }
      if (u.type === 'Identifier' && names.has(u.name) && isReference(u, up[up.length - 1])) hit = true;
    });
    return hit;
  };
  const leaves = (/** @type {Node} */ st) => { const x = st.type === 'BlockStatement' ? st.body[st.body.length - 1] : st; return x?.type === 'ReturnStatement' || x?.type === 'ThrowStatement'; };
  const inside = r.parents.slice(r.parents.indexOf(fn) + 1);
  // the write is inside an \`if\` or \`?:\` that tests the field
  if (inside.some(p => (p.type === 'IfStatement' || p.type === 'ConditionalExpression') && p.start > wait.end && reads(p.test))) return true;
  // an \`if (…) return\` that tests it, earlier in a block the write is in
  for (let i = 0; i < inside.length; i++) {
    const b = inside[i];
    if (b.type !== 'BlockStatement') continue;
    for (const st of b.body) {
      if (st === inside[i + 1] || st.start >= r.node.start) break;
      if (st.type === 'IfStatement' && st.start > wait.end && !st.alternate && leaves(st.consequent) && reads(st.test)) return true;
    }
  }
  return false;
}
