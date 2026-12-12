// @ts-check
// Spec 17.2, `sm conform`: is a recorded run (spec 17.1) a behaviour of the tables? Each run is checked against the model
// `sm prove` builds (spec 16.4) by everystate's trace conformance: every system that one of its machines took a step in,
// and every machine that took a step and belongs to no system checked here.
//
// A step is one observation: the states of the model's machines after it, and the step itself (`last`: the machine, the
// state left, the event, the state entered). Steps a link says happen together (`then`) are one observation when the code
// took them in the same task; a step the link sets off that the code took later is a step of its own, which the model
// does not allow: the run does not conform, and that is the finding. Answers the code drops (a stale one at the guard)
// are not recorded, and need not be: in the model such an answer simply has not landed yet. So no step goes unrecorded,
// and the checker is given none to guess (an unrecorded step could go out of a state and back, and hide a broken link).
//
// An owner made again starts its machines over: the model gets a `Renew` step for each machine (for a run only), and the
// step is recorded when a new copy takes its first step. Two copies of one owner taking steps in turns is a run the
// model cannot follow (it holds one copy); that run is reported as not checked for that model, with the reason.
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { buildModel, field } from './model.mjs';
import { factsOf } from './tla.mjs';
import { cmp } from './findings.mjs';

/** @typedef {import('./cache.mjs').Slim} Slim */
/** @typedef {import('./systems.mjs').System} System */
/** @typedef {import('./machine.mjs').Canonical} Canonical */
/** @typedef {{ run: string, seq: number, tick: number, t: number, m: string, inst: number, from: string, ev: string, to: string }} Step */

const HIDDEN = 0;

/**
 * Steps from JSON Lines files (a line is one step or an array of them), grouped by run, in order. A saved table's code has
 * no send, so its recorder logs **writes** (`w: 1`: the value written, spec 17.1). Given the tables (`machines`), each
 * write becomes the table's move between the state its copy was in and the one written (spec 27.2):
 *
 * - a copy is one object (a class's `this`); its history starts in the table's `initial` and lasts the run. A component
 *   or a module has no object to tell its copies apart, so each test starts them over, and a write goes to the copy that
 *   can make that move (the latest such); when none can, a copy that is already there makes no move, and otherwise a new
 *   copy starts in `initial` when it can make the move from there. Each such copy gets an id of its own, so `conform` sees
 *   two copies taking turns and says so, rather than reading their moves as one history;
 * - the one event that fits is the move; when several fit, the first, with `events` listing them; when none fits, the
 *   move `(no move)`: the code went where the table does not go. A write of the state it is in is a move only when the
 *   table has that self-loop.
 *
 * A value that is no state of the table (compared as text, so `1` and `null` match states named so), and every write of a
 * table of flags, is counted in `unmapped` and left out. Without tables, writes are left out.
 * @param {string[]} texts @param {{ id: string, canonical: any }[] | null} [machines]
 */
export function readRuns(texts, machines = null) {
  /** @type {Map<string, Step[]>} */
  const runs = new Map();
  /** @type {Map<string, number>} */
  const unmapped = new Map();
  let bad = 0, writes = 0;
  const byId = new Map((machines ?? []).filter(m => m.canonical).map(m => [m.id, m.canonical]));
  for (const text of texts) for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let v;
    try { v = JSON.parse(line); } catch { bad++; continue; }
    for (const s of Array.isArray(v) ? v : [v]) {
      if (s && typeof s.file === 'string' && typeof s.test === 'string' && s.m === undefined) continue;   // a load record (19.2)
      if (s && s.w === 1 && !byId.has(s.m)) continue;   // a write with no table to read it by (17.1, 20)
      if (!s || typeof s.run !== 'string' || typeof s.m !== 'string' || typeof s.seq !== 'number') { bad++; continue; }
      runs.set(s.run, [...(runs.get(s.run) ?? []), s]);
    }
  }
  let loose = 1000000;
  for (const [run, steps] of runs) {
    steps.sort((a, b) => a.seq - b.seq);
    if (!steps.some(s => /** @type {any} */ (s).w)) continue;
    /** @type {Map<string, string>} the state each object's copy is in */
    const at = new Map();
    /** @type {Map<string, { id: number, state: string }[]>} the copies of a machine with no object, per test */
    const copies = new Map();
    const out = [];
    for (const s of steps) {
      if (!/** @type {any} */ (s).w) { out.push(s); continue; }
      writes++;
      const c = byId.get(s.m);
      const to = String(s.to);
      if (c.flags?.length || !c.states.some((/** @type {any} */ x) => x.name === to)) { unmapped.set(s.m, (unmapped.get(s.m) ?? 0) + 1); continue; }
      const fits = (/** @type {string} */ from) => (c.states.find((/** @type {any} */ x) => x.name === from)?.on ?? []).filter((/** @type {any} */ e) => e.to === to).map((/** @type {any} */ e) => e.event);
      let from, inst = s.inst;
      if (s.inst) {
        const key = `${s.m}\0${s.inst}`;
        from = at.get(key) ?? c.initial;
        at.set(key, to);
      } else {
        const key = `${s.m}\0${/** @type {any} */ (s).test ?? ''}`;
        const list = copies.get(key) ?? [];
        copies.set(key, list);
        let copy = [...list].reverse().find(x => fits(x.state).length);
        if (!copy && list.some(x => x.state === to)) continue;
        if (!copy && (!list.length || fits(c.initial).length)) { copy = { id: loose++, state: c.initial }; list.push(copy); }
        if (!copy) copy = list[list.length - 1];
        from = copy.state; copy.state = to; inst = copy.id;
      }
      const events = fits(from);
      if (from === to && !events.length) continue;
      const { w, ...rest } = /** @type {any} */ (s);
      out.push({ ...rest, inst, from, ev: events[0] ?? '(no move)', to, inferred: true, ...(events.length > 1 ? { events } : {}) });
    }
    runs.set(run, out);
    if (!out.length) runs.delete(run);
  }
  return { runs, bad, writes, unmapped };
}

function everystate() {
  const require = createRequire(import.meta.url);
  return join(dirname(require.resolve('everystate')), '..', 'bin', 'everystate.mjs');
}

/** A step as a person reads it. @param {Step} s */
const said = (s) => `${s.m}: ${s.from} --${s.ev}--> ${s.to}`;

/**
 * The observations for one model, or why the run cannot be followed. Steps of machines outside the model are left out.
 * @param {Step[]} steps @param {{ id: string, c: Canonical }[]} members @param {{ when: string, then: string[] }[]} links
 */
export function observe(steps, members, links) {
  const ids = new Set(members.map(m => m.id));
  const st = Object.fromEntries(members.map(m => [m.id, m.c.initial]));
  /** @type {Map<string, number>} */
  const copyOf = new Map();
  /** @type {Map<string, Set<number>>} */
  const seen = new Map();
  const record = () => Object.fromEntries(Object.entries(st).map(([k, v]) => [field(k), v]));
  /** @type {{ obs: any, steps: Step[] }[]} */
  const out = [{ obs: { state: { st: record(), run: Object.fromEntries(members.map(m => [field(m.id), 0])) } }, steps: [] }];
  // what a step sets off in the same model step: (machine.event) → the steps of other machines it moves
  const thenOf = (/** @type {string} */ key) => links.filter(l => l.when === key).flatMap(l => l.then);
  const mine = steps.filter(s => ids.has(s.m));
  /** @type {Set<Step>} */
  const used = new Set();
  for (let i = 0; i < mine.length; i++) {
    const s = mine[i];
    if (used.has(s)) continue;
    // a new copy of the owner starts its machine over
    const was = copyOf.get(s.m);
    if (s.inst && was !== undefined && was !== s.inst) {
      if (seen.get(s.m)?.has(s.inst)) return { obs: null, why: `two copies of \`${s.m}\`'s owner take steps in turns (copy ${was}, then ${s.inst} again at step ${s.seq}); the model holds one` };
      st[s.m] = /** @type {Canonical} */ (members.find(m => m.id === s.m)?.c).initial;
      out.push({ obs: { action: `Renew_${field(s.m)}`, state: { st: record() } }, steps: [] });
    }
    if (s.inst) { copyOf.set(s.m, s.inst); seen.set(s.m, new Set([...(seen.get(s.m) ?? []), s.inst])); }
    // the steps this one sets off by a link, taken by the code in the same task (before or after it)
    const group = [s];
    const want = new Set(thenOf(`${s.m}.${s.ev}`));
    for (const o of mine) {
      if (o === s || used.has(o) || o.tick !== s.tick || !want.has(`${o.m}.${o.ev}`)) continue;
      group.push(o); used.add(o);
      for (const w of thenOf(`${o.m}.${o.ev}`)) want.add(w);
    }
    for (const g of group) st[g.m] = g.to;
    used.add(s);
    out.push({ obs: { state: { st: record(), last: { m: field(s.m), from: s.from, event: s.ev, to: s.to, '...': 0 } } }, steps: group });
  }
  return { obs: out, why: null };
}

/**
 * Checks every run against every model it touches. `machines` and `systems` as `sm prove` takes them.
 * @param {string} root @param {Slim[]} machines @param {System[]} systems @param {Map<string, Step[]>} runs
 */
export async function conform(root, machines, systems, runs) {
  const dir = join(root, '.state', 'models', 'runs');
  mkdirSync(dir, { recursive: true });
  const byId = new Map(machines.filter(m => m.canonical).map(m => [m.id, m]));
  /** @type {Map<string, any>} */
  const facts = new Map();
  const factsFor = async (/** @type {Slim} */ m) => {
    if (!facts.has(m.id)) facts.set(m.id, await factsOf(root, /** @type {Canonical} */ (m.canonical), m.code));
    return facts.get(m.id);
  };
  const results = [];
  for (const [run, steps] of [...runs].sort((a, b) => cmp(a[0], b[0]))) {
    const touched = new Set(steps.map(s => s.m));
    const unknown = [...touched].filter(id => !byId.has(id)).sort(cmp);
    /** @type {{ kind: string, id: string, members: string[], links: any[], file: string }[]} */
    const models = [];
    const covered = new Set();
    for (const sys of systems.filter(s => s.valid && s.machines.some(m => touched.has(m))).sort((a, b) => cmp(a.id, b.id))) {
      models.push({ kind: 'system', id: sys.id, members: sys.machines, links: sys.links, file: sys.file });
      for (const m of sys.machines) covered.add(m);
    }
    for (const id of [...touched].filter(id => byId.has(id) && !covered.has(id)).sort(cmp)) {
      models.push({ kind: 'machine', id, members: [id], links: [], file: /** @type {Slim} */ (byId.get(id)).file });
    }
    const checks = [];
    for (const md of models) {
      const members = [];
      for (const mid of md.members) { const m = /** @type {Slim} */ (byId.get(mid)); members.push({ id: mid, c: /** @type {Canonical} */ (m.canonical), facts: await factsFor(m) }); }
      const taken = steps.filter(s => md.members.includes(s.m)).length;
      // a machine in no system: each copy of its owner is a run of the table on its own (two mounted components, two
      // stores), so copies that take steps in turns are checked one by one; in a system the copies' order matters
      const parts = md.kind === 'machine' ? [...new Set(steps.filter(s => s.m === md.id).map(s => s.inst))].map(i => steps.filter(s => s.m === md.id && s.inst === i)) : [steps];
      let { obs, why } = observe(parts[0], members, md.links);
      for (const part of parts.slice(1)) {
        if (!obs) break;
        const more = observe(part, members, md.links);
        if (!more.obs) { obs = null; why = more.why; break; }
        // the next copy starts over: a Renew step, then its own moves
        obs = [...obs, { obs: { action: `Renew_${field(md.id)}`, state: { st: more.obs[0].obs.state.st } }, steps: [] }, ...more.obs.slice(1)];
      }
      if (!obs) { checks.push({ kind: md.kind, id: md.id, file: md.file, status: 'unchecked', reason: why, steps: taken }); continue; }
      const name = `SmRun${md.kind === 'system' ? 'Sys' : ''}${md.id.replace(/(^|-)(.)/g, (_, __, ch) => ch.toUpperCase())}`;
      const { module } = buildModel(name, members, md.links, [], 1000000, { renew: true });
      writeFileSync(join(dir, `${name}.tla`), module);
      writeFileSync(join(dir, `${name}.cfg`), 'SPECIFICATION Spec\n');
      const traceFile = join(dir, `${name}.${run.slice(0, 8)}.json`);
      writeFileSync(traceFile, JSON.stringify(obs.map(o => o.obs)));
      const r = spawnSync(process.execPath, [everystate(), 'conform', '-json', '-hidden', String(HIDDEN), '-trace', traceFile, `${name}.tla`], { cwd: dir, encoding: 'utf8' });
      const line = (r.stdout ?? '').trim().split('\n').filter(l => l.startsWith('{')).pop();
      const res = line ? JSON.parse(line) : null;
      if (r.status === 0) { checks.push({ kind: md.kind, id: md.id, file: md.file, status: 'conforms', steps: taken, observations: obs.length }); continue; }
      if (r.status !== 20) { checks.push({ kind: md.kind, id: md.id, file: md.file, status: 'error', exit: r.status, message: res?.message ?? res?.error ?? (r.stderr || r.stdout || '').trim().split('\n').slice(-3).join(' ') }); continue; }
      // the first observation no behaviour of the model reaches
      const at = typeof res?.matched === 'number' ? res.matched : typeof res?.index === 'number' ? res.index : null;
      const o = at !== null ? obs[at] : null;
      const before = at !== null ? obs.slice(Math.max(1, at - 5), at).flatMap(x => x.steps) : [];
      checks.push({ kind: md.kind, id: md.id, file: md.file, status: 'differs', steps: taken, observations: obs.length, at,
        step: o?.steps.length ? o.steps.map(said) : o ? [`${o.obs.action ?? 'start'}`] : null, before: before.map(said),
        ...(o ? explain(o, res, md.links, members) : {}) });
    }
    results.push({ run, steps: steps.length, unknown, checks });
  }
  return results;
}

/**
 * Why the model does not take the step, in the tables' words: what the model's own step would also have moved (a `then`
 * link the code did not follow in the same task), or what kept it from taking the step at all (no edge, or an `only` or
 * `unless` link), and the one thing to change.
 * @param {{ obs: any, steps: Step[] }} o @param {any} res @param {{ when: string, then: string[], only?: string[], unless?: string[] }[]} links
 * @param {{ id: string, c: Canonical }[]} members
 */
function explain(o, res, links, members) {
  const want = o.obs.state?.st ?? {};
  const last = o.obs.state?.last;
  const before = res?.before?.[0]?.st ?? {};
  const unfield = (/** @type {string} */ f) => members.find(m => field(m.id) === f)?.id ?? f;
  if (!last) return { why: `the model has no step to \`${o.obs.action ?? 'its start'}\`` };
  const id = unfield(last.m), key = `${id}.${last.event}`;
  const same = (res?.enabled ?? []).filter((/** @type {any} */ a) => a.produces?.last && a.produces.last.m === last.m && a.produces.last.event === last.event && a.produces.last.from === last.from);
  for (const a of same) {
    const moved = Object.keys(a.produces.st).filter(k => a.produces.st[k] !== want[k]);
    if (!moved.length) continue;
    const said = moved.map(k => `\`${unfield(k)}\` to \`${a.produces.st[k]}\` (the run left it in \`${want[k]}\`)`);
    const ls = links.filter(l => l.then?.some(t => moved.some(k => t.startsWith(unfield(k) + '.'))));
    return {
      why: `in the model, \`${key}\` also moves ${said.join(' and ')}${ls.length ? `, by the link${ls.length > 1 ? 's' : ''} ${ls.map(l => `\`${l.when}\` → ${l.then.map(t => `\`${t}\``).join(', ')}`).join('; ')}` : ''}; the code did not take that step in the same task`,
      fix: 'Take the linked step in the same task as this one (no await or timer between them), or, if the code means them to be apart, change the link to say so.',
    };
  }
  const guard = links.find(l => l.when === key && (l.only?.length || l.unless?.length));
  if (guard) {
    const refs = /** @type {string[]} */ (guard.only?.length ? guard.only : guard.unless);
    const held = [...new Set(refs.map(r => r.slice(0, r.indexOf('.'))))].map(mid => `\`${mid}\` was \`${before[field(mid)]}\``);
    return {
      why: `the link says \`${key}\` happens ${guard.only?.length ? 'only while' : 'unless'} ${refs.map(r => `\`${r}\``).join(guard.only?.length ? ' or ' : ', ')}; ${held.join(', ')}`,
      fix: `Make the code wait (or refuse) as the link says, or, if this step is right, change the link in the system.`,
    };
  }
  const m = members.find(x => x.id === id)?.c;
  const from = m?.states.find(x => x.name === last.from);
  if (last.event === '(no move)') return {
    why: `the code changed \`${id}\` from \`${last.from}\` to \`${last.to}\`, and the table has no move between them`,
    fix: 'If users can go that way, add the move to the table; if not, the code has a path it should not: find the write that goes there.',
  };
  if (from && !from.on.some(e => e.event === last.event)) return {
    why: `\`${last.from}\` has no \`${last.event}\` in \`${id}\`'s table, yet the run took it`,
    fix: 'The table and the code differ: add the edge to the table, or find the send that bypasses it.',
  };
  if (from?.flight) return {
    why: `\`${last.event}\` out of \`${last.from}\` is an answer to its flight in the model, and no answer of that flight was in the air (the code sent it without the await the model reads, or twice)`,
    fix: 'Send it after the flight\'s await, as the model reads answers, or give the table the step that sends it.',
  };
  return { why: `no step of the model goes from what the run held before to what it holds after \`${key}\``, fix: 'Read `before` and `step` against the table.' };
}
