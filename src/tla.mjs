// @ts-check
// Spec 15, `sm prove`: a declared machine as a TLA+ model, checked by everystate (a TLA+ model checker with no Java).
// The table says which event moves which state; the code says which events change the token. The model puts the two
// together with the one thing a table alone cannot show: answers still in the air. Every flight started leaves an answer
// that may land at any later moment; the code lets it through when its token is still the current one. The property:
// an answer whose state was left never moves the machine (`NoStaleMove`). A failure is a story in the table's words.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { parse, walk, unwrap, isFunction, keyName, thisMember, isStringLiteral } from './parse.mjs';
import { findOwner } from './machine.mjs';
import { camel, cmp } from './findings.mjs';

/** @typedef {import('./machine.mjs').Canonical} Canonical */
/** @typedef {import('./parse.mjs').Node} Node */

/**
 * What the code says about a machine (spec 15.2), per method of the owner: which events are sent by code that also changes
 * the token (`bumps`), and which are sent after an await, so may land late (`answers`). A call of another method counts
 * one level deep: `stop()` calling `#settle()` that does `#run++` bumps; `await read(); this.#landed()` answers with what
 * `#landed` sends. `answers` is null when the code cannot be read: the model then takes every non-cancel event out of a
 * flight state as its answer.
 * @param {string} root @param {Canonical} c @param {string | null} code @returns {Promise<{ bumps: string[], answers: string[] | null }>}
 */
export async function factsOf(root, c, code) {
  if (!code || !existsSync(join(root, code))) return { bumps: [], answers: null };
  const parsed = await parse(code, readFileSync(join(root, code), 'utf8'));
  const owner = findOwner(parsed.program, c.owner, c.function);
  if (!owner) return { bumps: [], answers: null };
  const isClass = owner.kind === 'class';
  const token = c.token;
  const send = c.send ?? (isClass ? '#send' : 'send');
  const field = (/** @type {Node} */ n) => (isClass ? thisMember(n) : unwrap(n)?.type === 'Identifier' ? unwrap(n).name : null);
  const callee = (/** @type {Node} */ n) => { const x = unwrap(n.callee); return isClass ? thisMember(x) : x?.type === 'Identifier' ? x.name : null; };
  const settles = (/** @type {Node[]} */ parents) => parents.some((p, i) => {
    if (!isFunction(p) || i === 0) return false;
    const call = parents[i - 1];
    const c2 = call?.type === 'CallExpression' ? unwrap(call.callee) : null;
    return c2?.type === 'MemberExpression' && ['then', 'catch', 'finally'].includes(keyName(c2.property) ?? '');
  });
  /** @param {Node} fn */
  const own = (fn) => {
    /** @type {Set<string>} */ const sends = new Set(); /** @type {Set<string>} */ const late = new Set();
    /** @type {Set<string>} */ const calls = new Set(); /** @type {Set<string>} */ const lateCalls = new Set();
    let bumps = false;
    /** @type {number[]} */ const awaits = [];
    walk(fn, (n) => { if (n !== fn && isFunction(n) && n.type !== 'ArrowFunctionExpression') return false; if (n.type === 'AwaitExpression') awaits.push(n.end); });
    walk(fn, (n, parents) => {
      if (n !== fn && isFunction(n) && n.type !== 'ArrowFunctionExpression') return false;
      if (token && ((n.type === 'UpdateExpression' && field(n.argument) === token) || (n.type === 'AssignmentExpression' && field(n.left) === token))) bumps = true;
      if (n.type !== 'CallExpression') return;
      const name = callee(n);
      if (!name) return;
      const after = awaits.some(a => a <= n.start) || settles(parents);
      const arg = unwrap(n.arguments[0]);
      if (name === send) for (const v of literalsOf(arg)) { sends.add(v); if (after) late.add(v); }
      else { calls.add(name); if (after) lateCalls.add(name); }
    });
    return { sends, late, calls, lateCalls, bumps };
  };
  /** @type {Map<string, ReturnType<typeof own>>} */
  const facts = new Map();
  for (const [name, fn] of owner.methods) facts.set(name, own(fn));
  const bumps = new Set(); const answers = new Set();
  for (const f of facts.values()) {
    if (f.bumps || [...f.calls].some(n => facts.get(n)?.bumps)) for (const e of f.sends) bumps.add(e);
    for (const e of f.late) answers.add(e);
    for (const n of f.lateCalls) for (const e of facts.get(n)?.sends ?? []) answers.add(e);
  }
  return { bumps: [...bumps].sort(cmp), answers: [...answers].sort(cmp) };
}

/** The string values an event argument can have: a literal, or either side of `a ? 'x' : 'y'` / `a || 'x'`. @param {Node} n @returns {string[]} */
function literalsOf(n) {
  const x = unwrap(n);
  if (!x) return [];
  if (isStringLiteral(x)) return [x.value];
  if (x.type === 'ConditionalExpression') return [...literalsOf(x.consequent), ...literalsOf(x.alternate)];
  if (x.type === 'LogicalExpression') return [...literalsOf(x.left), ...literalsOf(x.right)];
  return [];
}

/** TLA+ string literal. @param {string} s */
const q = (s) => JSON.stringify(s);
/** @param {string[]} xs */
const set = (xs) => `{${xs.map(q).join(', ')}}`;

/** The module and its configuration. @param {Canonical} c @param {{ bumps: string[], answers: string[] | null }} facts @param {number} [maxRun] */
export function toTla(c, { bumps, answers }, maxRun = 3) {
  const name = 'Sm' + camel(c.id).replace(/^./, ch => ch.toUpperCase());
  const flying = c.states.filter(s => s.flight);
  const edges = c.states.flatMap(s => s.on.map(o => `<<${q(s.name)}, ${q(o.event)}, ${q(o.to)}>>`));
  const hasToken = !!c.token;
  const module = `---- MODULE ${name} ----
\\* Generated by \`sm prove ${c.id}\` from the table of \`${c.id}\` (owner ${c.owner}, phase ${c.field ?? c.flags.join('+')}${hasToken ? `, token ${c.token}` : ', no token'}).
\\* Do not edit: run \`sm prove\` again. Promises of your own go in .state/promises/${name}.tla, which EXTENDS this module.
EXTENDS Naturals, FiniteSets
CONSTANT MaxRun
VARIABLES state, run, air, last
vars == <<state, run, air, last>>

States  == ${set(c.states.map(s => s.name))}
Edges   == {${edges.join(', ')}}
Flying  == {${flying.map(s => `<<${q(s.name)}, ${q(/** @type {string} */ (s.flight))}>>`).join(', ')}}   \\* <<state, flight it starts>>
Cancel  == ${set(c.cancel)}
\\* Events whose sending code also changes ${hasToken ? `the token ${c.token}` : 'a token (there is none)'}: read from the code.
Bumps   == ${set(bumps)}
HasToken == ${hasToken ? 'TRUE' : 'FALSE'}

Handles(s, e) == \\E t \\in States : <<s, e, t>> \\in Edges
Target(s, e)  == CHOOSE t \\in States : <<s, e, t>> \\in Edges
IsFlight(s)   == \\E p \\in Flying : p[1] = s
FlightAt(s)   == CHOOSE f \\in {p[2] : p \\in Flying} : <<s, f>> \\in Flying
HomeOf(f)     == CHOOSE s \\in States : <<s, f>> \\in Flying
\\* What an answer may say: the events out of its flight's state, but for the cancel events${answers ? ', that the code sends after an await' : ' (the code was not read)'}.
Late    == ${answers ? set(answers) : '{x[2] : x \\in Edges}'}
Answers(f)    == ({e[2] : e \\in {x \\in Edges : x[1] = HomeOf(f)}} \\ Cancel) \\cap Late
\\* What the person or the code may send at any moment: events out of a state with no flight, and the cancel events.
Pushed        == {e[2] : e \\in {x \\in Edges : ~IsFlight(x[1])}} \\cup Cancel

\\* Moving to t: a flight state starts its flight (a new token, an answer in the air).
Move(e, t, kind, f) ==
  LET start == IsFlight(t)
      bump  == HasToken /\\ (start \\/ e \\in Bumps)
      r     == IF bump THEN run + 1 ELSE run
  IN /\\ state' = t
     /\\ run' = r
     /\\ air' = IF start THEN air \\cup {<<FlightAt(t), r>>} ELSE air
     /\\ last' = [kind |-> kind, from |-> state, event |-> e, to |-> t, flight |-> f]

Init == state = ${q(c.initial)} /\\ run = 0 /\\ air = {} /\\ last = [kind |-> "init", from |-> "", event |-> "", to |-> ${q(c.initial)}, flight |-> ""]

Push(e) == /\\ e \\in Pushed /\\ Handles(state, e) /\\ Move(e, Target(state, e), "push", "")

\\* An answer lands. The code's guard lets it through when its token is the current one; the table then decides.
Land(p, e) ==
  /\\ p \\in air /\\ e \\in Answers(p[1])
  /\\ IF p[2] = run /\\ Handles(state, e)
     THEN /\\ LET t == Target(state, e) IN
             /\\ state' = t
             /\\ run' = IF HasToken /\\ IsFlight(t) THEN run + 1 ELSE run
             /\\ air' = (air \\ {p}) \\cup (IF IsFlight(t) THEN {<<FlightAt(t), IF HasToken THEN run + 1 ELSE run>>} ELSE {})
             /\\ last' = [kind |-> IF state = HomeOf(p[1]) THEN "landed" ELSE "stale", from |-> state, event |-> e, to |-> t, flight |-> p[1]]
     ELSE /\\ air' = air \\ {p} /\\ UNCHANGED <<state, run>>
          /\\ last' = [kind |-> "dropped", from |-> state, event |-> e, to |-> state, flight |-> p[1]]

Next == (\\E e \\in Pushed : Push(e)) \\/ (\\E p \\in air, e \\in UNION {Answers(f) : f \\in {x[2] : x \\in Flying}} : Land(p, e))
Spec == Init /\\ [][Next]_vars

TypeOK      == state \\in States /\\ run \\in Nat
\\* An answer from a state already left never moves the machine.
NoStaleMove == last.kind # "stale"
Bounded     == run <= MaxRun /\\ Cardinality(air) <= MaxRun
====
`;
  const cfg = `SPECIFICATION Spec
CONSTANT MaxRun = ${maxRun}
INVARIANT TypeOK
INVARIANT NoStaleMove
CONSTRAINT Bounded
CHECK_DEADLOCK FALSE
`;
  return { name, module, cfg };
}

/** The everystate launcher in sm's own dependencies. */
function everystate() {
  const require = createRequire(import.meta.url);
  return join(dirname(require.resolve('everystate')), '..', 'bin', 'everystate.mjs');
}

/** Runs one model; the JSON result. @param {string} dir @param {string} name @param {string} [cfg] */
export function runModel(dir, name, cfg) {
  const args = [everystate(), '-json', ...(cfg ? ['-config', cfg] : []), `${name}.tla`];
  const r = spawnSync(process.execPath, args, { cwd: dir, encoding: 'utf8' });
  const line = (r.stdout ?? '').trim().split('\n').filter(l => l.startsWith('{')).pop();
  if (!line) return { status: 'error', exit: r.status, message: (r.stderr || r.stdout || '').trim().split('\n').slice(-3).join(' ') };
  return { ...JSON.parse(line), exit: r.status };
}

/** The trace as a story in the table's words. @param {any[]} trace @param {Canonical} c */
export function story(trace, c) {
  const out = [];
  for (const step of trace ?? []) {
    const l = step.state?.last;
    if (!l) continue;
    const kind = /kind \|-> "(\w+)"/.exec(l)?.[1] ?? '';
    const get = (/** @type {string} */ k) => new RegExp(`${k} \\|-> "([^"]*)"`).exec(l)?.[1] ?? '';
    const [from, event, to, flight] = ['from', 'event', 'to', 'flight'].map(get);
    if (kind === 'init') out.push(`starts in \`${to}\``);
    else if (kind === 'push') out.push(`\`${event}\` in \`${from}\` → \`${to}\``);
    else if (kind === 'landed') out.push(`the ${flight} answer \`${event}\` lands in \`${from}\` → \`${to}\``);
    else if (kind === 'dropped') out.push(`a late ${flight} answer \`${event}\` is dropped in \`${from}\``);
    else if (kind === 'stale') out.push(from === to
      ? `the late ${flight} answer \`${event}\` lands in \`${from}\`, which it does not belong to, and is taken there as if it were new`
      : `the late ${flight} answer \`${event}\` lands in \`${from}\`, which it does not belong to, and moves it to \`${to}\``);
  }
  return out;
}

/**
 * `sm prove [ids…]`: every canonical machine with a flight (or the ones named), generated into `.state/models/`, checked;
 * then each promise module in `.state/promises/` (hand-written, EXTENDS a generated one).
 * @param {string} root @param {import('./cache.mjs').Slim[]} machines @param {string[]} ids
 */
export async function prove(root, machines, ids) {
  const dir = join(root, '.state', 'models');
  mkdirSync(dir, { recursive: true });
  const results = [];
  for (const m of machines.filter(m => m.canonical && (!ids.length || ids.includes(m.id))).sort((a, b) => cmp(a.id, b.id))) {
    const c = /** @type {Canonical} */ (m.canonical);
    if (!c.states.some(s => s.flight)) { results.push({ machine: c.id, status: 'skipped', reason: 'no flight: nothing lands late, and the graph checks cover the rest' }); continue; }
    const facts = await factsOf(root, c, m.code);
    const { bumps } = facts;
    const { name, module, cfg } = toTla(c, facts);
    writeFileSync(join(dir, `${name}.tla`), module);
    writeFileSync(join(dir, `${name}.cfg`), cfg);
    const r = runModel(dir, name);
    const entry = { machine: c.id, model: `.state/models/${name}.tla`, bumps, answers: facts.answers, status: r.status, distinct: r.distinct ?? null };
    if (r.status === 'invariant') {
      const steps = story(r.trace, c);
      const last = r.trace?.[r.trace.length - 1]?.state?.last ?? '';
      const flight = /flight \|-> "([^"]*)"/.exec(last)?.[1] ?? '';
      const home = c.states.find(s => s.flight === flight)?.name ?? '';
      const left = c.states.find(s => s.name === home)?.on.filter(o => c.cancel.includes(o.event) || !bumps.includes(o.event)).map(o => o.event) ?? [];
      results.push({ ...entry, property: r.name, story: steps,
        fix: c.token
          ? `Change \`${c.token}\` where the code sends what leaves \`${home}\` (${left.map(e => '`' + e + '`').join(', ') || 'its exits'}), so its answer no longer passes the guard; or stop the state it landed in from handling that event.`
          : `Give \`${c.id}\` a token (\`token\` in its table) captured before the await and checked after it, and change it when \`${home}\` is left.` });
    } else results.push(r.status === 'ok' ? entry : { ...entry, message: r.message ?? r.name ?? null });
  }
  const promises = join(root, '.state', 'promises');
  if (existsSync(promises)) {
    const { readdirSync, copyFileSync } = await import('node:fs');
    for (const f of readdirSync(promises).filter(f => f.endsWith('.tla')).sort(cmp)) {
      const name = f.slice(0, -4);
      if (ids.length && !ids.some(id => name.toLowerCase().includes(camel(id).toLowerCase()))) continue;
      copyFileSync(join(promises, f), join(dir, f));
      if (existsSync(join(promises, `${name}.cfg`))) copyFileSync(join(promises, `${name}.cfg`), join(dir, `${name}.cfg`));
      const r = runModel(dir, name);
      results.push({ promise: `.state/promises/${f}`, status: r.status, property: r.name ?? null, distinct: r.distinct ?? null, trace: r.status === 'ok' ? undefined : r.trace, message: r.message ?? undefined });
    }
  }
  return results;
}
