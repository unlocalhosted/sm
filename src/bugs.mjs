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
import { walk, unwrap, isFunction, isReference, position, thisMember, topLevelClass, keyName } from './parse.mjs';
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
      if (sc) writes.push({ field: sc.field, value: sc.value ? unwrap(sc.value) : null, node: n, parents: [...parents], fn: [...parents].reverse().find(p => isFunction(p) && p !== owner.node) ?? null });
      if (n.type === 'Identifier' && owner.react?.state.has(n.name) && isReference(n, parents[parents.length - 1]) && fieldOf(ctx, n) === n.name) used.set(n.name, (used.get(n.name) ?? 0) + 1);
    });
    const at = (/** @type {Node} */ n) => position(parsed.lines, n.start).line;
    const label = owner.label;
    const report = (/** @type {string} */ rule, /** @type {Write} */ w, /** @type {string} */ detail, /** @type {string} */ message, /** @type {string} */ fix, /** @type {import('./facts.mjs').Why[]} */ evidence = []) =>
      out.push(withEvidence(finding({ rule, file, lines: parsed.lines, node: w.node, machine: null, scope: scopeOf(ctx, w.parents), detail, message, fix }), evidence));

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
        const risky = releases.length ? awaitsIn(fn, w.node.end, firstRelease).find(a => canFail(fn, a, false, () => handlesOwn(owner.node, a))) : undefined;
        const anyWait = releases.length ? awaitsIn(fn, w.node.end, firstRelease)[0] : null;
        const holders = writes.filter(r => r.field === w.field && literal(r.value) && !same(r.value, w.value)).map(r => r.fn);
        const exit = anyWait ? earlyReturn(fn, anyWait, releases, holders) : null;
        if (exit) {
          const v = show(w.value);
          report('sm/stuck-wait', w, w.field,
            `\`${label.replace('()', '')}().${w.field}\` is set to ${v} before the await on line ${at(anyWait)}, and the \`return\` on line ${at(exit)} leaves before it is put back: on that path \`${w.field}\` stays ${v} until the component remounts.`,
            `Put it back in a \`finally\` around the work, so every way out puts it back.`);
        } else if (risky && releases.length) {
          if (!releasedOnFailure(fn, risky, releases)) {
            const v = show(w.value);
            const reason = reasonOf(file, risky);
            report('sm/stuck-wait', w, w.field,
              `\`${label.replace('()', '')}().${w.field}\` is set to ${v} before the await on line ${at(risky)} and put back only when it succeeds: if \`${callText(risky.argument)}\` fails${reason.text}, \`${w.field}\` stays ${v} until the component remounts.`,
              `Put it back in a \`finally\`: \`try { await … } finally { ${setterOf(w.field)}(${show(releases[0].value, true)}) }\`, or in the \`catch\` as well.`, reason.evidence);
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
        if (f) writes.push({ field: f, value: unwrap(n.right), node: n, parents: [...parents], fn: [...parents].reverse().find(p => isFunction(p)) ?? null });
      }
      const test = n.type === 'IfStatement' || n.type === 'ConditionalExpression' ? n.test : n.type === 'LogicalExpression' ? n : null;
      if (test) walk(test, (u) => { if (isFunction(u)) return false; const f = thisMember(u); if (f) tested.set(f, (tested.get(f) ?? 0) + 1); });
    });
    const at = (/** @type {Node} */ n) => position(parsed.lines, n.start).line;
    const method = (/** @type {Write} */ w) => {
      const m = w.parents.find(p => p.type === 'MethodDefinition' || p.type === 'PropertyDefinition');
      const k = m ? keyName(m.key, m.computed) : null;
      return k ? `${cls.name}.${k}` : cls.name;
    };
    for (const w of writes) {
      // a table does not cover the failure path (spec 21.1): the check runs whether a table binds the field or not
      if (!w.fn || !tested.get(w.field) || !isSet(w.value)) continue;
      const releases = writes.filter(r => r.field === w.field && r !== w && r.node.start > w.node.end && inFunction(r, /** @type {Node} */ (w.fn)) && literal(r.value) && !same(r.value, w.value));
      if (!releases.length) continue;
      const fn = /** @type {Node} */ (w.fn);
      const firstRelease = Math.min(...releases.map(r => r.node.start));
      const risky = awaitsIn(fn, w.node.end, firstRelease).find(a => canFail(fn, a, true, () => handlesOwnMethod(cls.node, a)));
      const anyWait = awaitsIn(fn, w.node.end, firstRelease)[0];
      const exit = anyWait ? earlyReturn(fn, anyWait, releases) : null;
      if (exit) {
        const v = show(w.value);
        out.push(finding({ rule: 'sm/stuck-wait', file, lines: parsed.lines, node: w.node, machine: null, scope: method(w), detail: w.field,
          message: `\`${cls.name}.${w.field}\` is set to ${v} before the await on line ${at(anyWait)}, and the \`return\` on line ${at(exit)} leaves before it is put back: on that path \`${w.field}\` stays ${v} for the life of the object.`,
          fix: `Put it back in a \`finally\` around the work, so every way out puts it back.` }));
        continue;
      }
      if (!risky || releasedOnFailure(fn, risky, releases)) continue;
      const v = show(w.value);
      const reason = reasonOf(file, risky);
      out.push(withEvidence(finding({ rule: 'sm/stuck-wait', file, lines: parsed.lines, node: w.node, machine: null, scope: method(w), detail: w.field,
        message: `\`${cls.name}.${w.field}\` is set to ${v} before the await on line ${at(risky)} and put back only when it succeeds: if \`${callText(risky.argument)}\` fails${reason.text}, \`${w.field}\` stays ${v} for the life of the object, and every test of it after that takes the wrong branch.`,
        fix: `Put it back in a \`finally\`: \`try { await … } finally { this.${w.field} = ${show(releases[0].value, true)} }\`.` }), reason.evidence));
    }
  }
  return out;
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
  if (name === 'all' || name === 'race' || name === 'any') {
    const list = unwrap(/** @type {Node} */ (u).arguments?.[0]);
    return list?.type === 'ArrayExpression' && list.elements.some((/** @type {Node} */ e) => e && leavesPage(e, depth));
  }
  if (OUT.test(name) || /Mutation|Query|Request|Api|Fetch|Upload|Download/.test(name)) return true;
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
const BUSY = /(ing|pending|busy|disabled|progress|locked|status|state)$|^(can|allow|enabled?|ready|should|may)([A-Z]|$)/i;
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
      if ([...names].some(n => busy.has(n) || BUSY.test(n))) found = true;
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
      if (x.type === 'Identifier' && (sets.has(x.name) || BUSY.test(x.name))) yes = true;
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
      // own busy state while the promise is out (Outline's does); one handed `m.mutate(…)` gets nothing to wait on
      const custom = /^[A-Z]/.test(tagName) && !/form$/i.test(tagName) && ['onSubmit', 'onConfirm', 'onAction'].includes(n.name.name);
      const handsOver = custom;
      // ── a mutation hook fired from the control, whose "one is out" flag the control never asks for
      const fire = mutations.length ? firstFire(h) : null;
      if (fire && fire.m.twice && !seen.has(fire.call)) {
        const { m, call, path } = fire;
        if (handsOver && fire.waited) return;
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
        // a dialog from another file that holds its own busy state once its confirm is pressed
        if (custom && FACTS?.holds && PROGRAM) {
          const from = PROGRAM.body.find((/** @type {Node} */ s) => s.type === 'ImportDeclaration' && s.specifiers.some((/** @type {Node} */ sp) => sp.local?.name === tagName));
          if (from && FACTS.holds(from.source.value, n.name.name) === true) return;
        }
        const flagName = m.name ? `${m.name}.isPending` : [...m.flags][0] ?? 'isPending';
        out.push(finding({ rule: 'sm/double-submit', file, lines: parsed.lines, node: call, machine: null, scope: scope(parents), detail: `${n.name.name}:${callText(call)}`,
          message: `Pressing ${where} again before \`${callText(call)}\` answers sends it again: the mutation's pending flag is not used to stop it, and nothing is set before the call.`,
          fix: `Disable ${where} while the mutation is out (\`disabled={${flagName}}\`, \`isLoading\` before TanStack Query 5), or return early while it is.` }));
        return;
      }
      const first = awaitsIn(h, h.start, h.end)[0];
      if (!first || seen.has(first) || handsOver) return;
      // spec 21.2: what the called function does decides where it can be read; else its name
      const fact = factOf(first);
      if (!(fact.changes ?? (fact.leaves !== false && changes(first.argument, 0, fact.leaves === true)))) return;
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
function earlyReturn(fn, after, releases, holders = releases.map(r => r.fn)) {
  const first = Math.min(...releases.map(r => r.node.start));
  /** @type {Node | null} */
  let found = null;
  walk(fn, (n, parents) => {
    if (found) return false;
    if (n !== fn && isFunction(n)) return false;
    if (n.type !== 'ReturnStatement' || n.start < after.end || n.start > first) return;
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
