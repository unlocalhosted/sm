// @ts-check
// Spec 16.3, systems: `.state/systems/<id>.json` puts machines together, says how they move one another, and promises
// what holds across them. Read like a sidecar (JSON, then parsed with oxc so every finding has a position in the file)
// and checked against the machines it names: every machine, event, state and flight is looked up, and a name that is
// not there is a finding with the nearest ones.
//
//   {
//     "schema": 1,
//     "id": "fix-flow",
//     "about": "Blueprint, the fix panel in it, and the clean-up the panel hosts",
//     "machines": ["blueprint", "fix-panel", "cleanup"],
//     "links": [
//       { "when": "blueprint.leave", "then": ["fix-panel.close"] },        // the same step moves the others too
//       { "when": "cleanup.read", "only": ["fix-panel.resting"] },         // this event happens only while …
//       { "when": "changes.apply", "unless": ["cleanup.writing"] }         // … or never while
//     ],
//     "promises": { "oneWriterAtATime": { "never": ["fix-panel.writing", "cleanup.writing"] } },
//     "bound": 2                                                           // flights each machine starts, at most
//   }
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { lineTable, walk } from './parse.mjs';
import { fmt, entries, literal, newMachine, kindOf, position } from './machine.mjs';
import { readPromises } from './promises.mjs';
import { closest as nearest, listed, cmp, finish } from './findings.mjs';

/** @typedef {import('./parse.mjs').Node} Node */
/** @typedef {import('./machine.mjs').Canonical} Canonical */
/** @typedef {{ when: string, then: string[], only: string[], unless: string[], line: number }} Link */
/**
 * @typedef {{ id: string, file: string, line: number, about: string | null, machines: string[], links: Link[],
 *   promises: import('./promises.mjs').Promise_[], promiseLines: Record<string, number>, bound: number, findings: any[], valid: boolean }} System
 */

export const SYSTEMS_DIR = '.state/systems';
const KEYS = ['about', 'bound', 'id', 'links', 'machines', 'promises', 'schema'];
const LINK_KEYS = ['only', 'then', 'unless', 'when'];

/** @param {string} rel */
export function isSystem(rel) { return /^\.state\/systems\/[^/]+\.json$/.test(rel); }

/** Every system under `.state/systems/`, sorted, read against the repo's valid machines. @param {string} root @param {Canonical[]} machines */
export async function loadSystems(root, machines) {
  const dir = join(root, SYSTEMS_DIR);
  if (!existsSync(dir)) return [];
  const out = [];
  for (const n of readdirSync(dir).filter(n => n.endsWith('.json')).sort(cmp)) {
    const abs = join(dir, n);
    if (!statSync(abs, { throwIfNoEntry: false })?.isFile()) continue;
    out.push(await readSystem(`${SYSTEMS_DIR}/${n}`, readFileSync(abs, 'utf8'), machines));
  }
  return out;
}

/** @param {string} path @param {string} text @param {Canonical[]} machines @returns {Promise<System>} */
export async function readSystem(path, text, machines) {
  const name = path.slice(path.lastIndexOf('/') + 1).replace(/\.json$/, '');
  const lines = lineTable(text);
  const whole = { type: 'Program', start: 0, end: text.length };
  // a machine record carries the findings and spans (the table helpers write to it); its keys are re-scoped to the system
  const m = newMachine(path, lines, name, whole, whole, 'config');
  m.id = name;
  /** @type {System} */
  const sys = { id: name, file: path, line: 1, about: null, machines: [], links: [], promises: [], promiseLines: {}, bound: 2, findings: m.findings, valid: false };
  const done = () => {
    for (const f of m.findings) { f.key = f.key.replace(`|machine:${name}|`, `|system:${name}|`); f.machine = null; }
    sys.findings = finish(m.findings); // the keys get their ordinals, as a table's do (spec 6.2)
    return sys;
  };
  try { JSON.parse(text); } catch (error) {
    m.findings.push(fmt(m, { start: 0, end: 0 }, 'sm/parse', '', /** @type {Error} */ (error).message, 'Fix the JSON; nothing in this system was checked.'));
    return done();
  }
  const { parseSync } = await import('oxc-parser');
  const stmt = parseSync('system.js', `(${text})`).program.body[0];
  /** @type {any} */
  let init = stmt?.type === 'ExpressionStatement' ? stmt.expression : null;
  while (init?.type === 'ParenthesizedExpression') init = init.expression;
  if (!init || init.type !== 'ObjectExpression') {
    m.findings.push(fmt(m, { start: 0, end: 0 }, 'sm/system-shape', '', `A system is one object; this file holds ${init ? kindOf(init) : 'nothing'}.`, 'Write `{ "schema": 1, "id": …, "machines": […] }`.'));
    return done();
  }
  walk(init, n => { n.start -= 1; n.end -= 1; });
  const top = entries(m, init, KEYS);
  for (const k of ['id', 'machines']) if (!top.has(k)) {
    m.findings.push(fmt(m, init, 'sm/system-key-missing', k, `System \`${name}\` is missing \`${k}\`.`,
      k === 'id' ? `Add \`"id": "${name}"\` (the file's name).` : 'Add `"machines": ["<id>", "<id>"]`: the machines it puts together (`sm list` names them).'));
  }
  if (top.has('schema')) {
    const v = top.get('schema').value;
    if (!(v?.type === 'Literal' && v.value === 1)) m.findings.push(fmt(m, v, 'sm/system-shape', 'schema', `\`schema\` is ${v?.type === 'Literal' ? JSON.stringify(v.value) : kindOf(v)}; this format is schema 1.`, 'Set `schema` to 1.'));
  }
  const id = top.has('id') ? literal(m, 'id', top.get('id').value, 'string') : null;
  if (id && id.value !== name) {
    m.findings.push(fmt(m, id, 'sm/system-id-file', id.value, `\`${path}\` declares id \`${id.value}\`; a system is named after its file.`, `Rename the file to \`${id.value}.json\`, or set \`id\` to \`${name}\`.`));
  }
  if (top.has('about')) sys.about = literal(m, 'about', top.get('about').value, 'string')?.value ?? null;
  if (top.has('bound')) {
    const v = top.get('bound').value;
    if (v?.type === 'Literal' && Number.isInteger(v.value) && v.value >= 1 && v.value <= 4) sys.bound = v.value;
    else m.findings.push(fmt(m, v, 'sm/system-shape', 'bound', '`bound` is how many flights each machine may start in one run of the check: 1 to 4.', 'Set it to 2 (the default) or 3; more makes the check slower, rarely wiser.'));
  }
  const byId = new Map(machines.map(c => [c.id, c]));
  const ids = [...byId.keys()].sort(cmp);
  if (top.has('machines')) {
    const items = literal(m, 'machines', top.get('machines').value, 'array');
    for (const it of items ?? []) {
      if (sys.machines.includes(it.value)) { m.findings.push(fmt(m, it.node, 'sm/system-shape', it.value, `\`${it.value}\` is listed twice.`, 'Keep one.')); continue; }
      if (!byId.has(it.value)) {
        m.findings.push(fmt(m, it.node, 'sm/system-machine-unknown', it.value, `No machine has id \`${it.value}\`${ids.length ? '' : ' (this repo has none yet)'}.`,
          ids.length ? `Use ${listed(nearest(it.value, ids))}, or declare the machine first (\`sm list\` names every one).` : 'Declare the machine first.'));
        continue;
      }
      sys.machines.push(it.value);
    }
    if (items && items.length < 2) m.findings.push(fmt(m, top.get('machines').value, 'sm/system-shape', 'machines', 'A system puts two or more machines together.', "A machine's own promises go in its table, under `promises`."));
  }
  const known = sys.machines;
  const statesOf = (/** @type {string | null} */ mid) => mid && byId.has(mid) ? /** @type {Canonical} */ (byId.get(mid)).states.map(s => s.name) : null;
  const eventsOf = (/** @type {string} */ mid) => [...new Set(/** @type {Canonical} */ (byId.get(mid)).states.flatMap(s => [...s.on.map(o => o.event), ...s.ignores]))].sort(cmp);
  /** One `machine.name` reference: machine in this system, and the name one of its events or states. @param {{ value: string, node: Node }} it @param {'event' | 'state'} what @param {string} where */
  const ref = (it, what, where) => {
    const dot = it.value.indexOf('.');
    if (dot < 1) {
      m.findings.push(fmt(m, it.node, 'sm/system-ref', `${where}:${it.value}`, `\`${it.value}\` does not say whose ${what} it is.`, `Write \`<machine>.${it.value}\`, with one of ${listed(known)}.`));
      return null;
    }
    const mid = it.value.slice(0, dot), nm = it.value.slice(dot + 1);
    if (!known.includes(mid)) {
      m.findings.push(fmt(m, it.node, 'sm/system-ref', `${where}:${it.value}`, `\`${mid}\` is not one of this system's machines (${listed(known)}).`,
        `Use ${listed(nearest(mid, known))}, or add \`${mid}\` to \`machines\`.`));
      return null;
    }
    const names = what === 'event' ? eventsOf(mid) : /** @type {string[]} */ (statesOf(mid));
    if (!names.includes(nm)) {
      m.findings.push(fmt(m, it.node, 'sm/system-ref', `${where}:${it.value}`, `\`${mid}\` has no ${what} \`${nm}\` (${what}s: ${listed(names)}).`, `Use ${listed(nearest(nm, names).map(n => `${mid}.${n}`))}.`));
      return null;
    }
    return { machine: mid, name: nm };
  };
  if (top.has('links')) {
    const lv = top.get('links').value;
    /** @type {Node[]} */
    const arr = [];
    if (lv?.type !== 'ArrayExpression') m.findings.push(fmt(m, lv, 'sm/system-link', 'links', '`links` is a list of links.', 'Write `"links": [{ "when": "<machine>.<event>", "then": ["<machine>.<event>"] }]`.'));
    else for (const el of lv.elements) {
      if (el?.type === 'ObjectExpression') arr.push(el);
      else m.findings.push(fmt(m, el ?? lv, 'sm/system-link', 'links', `A link is an object; this is ${kindOf(el)}.`, 'Write `{ "when": "<machine>.<event>", "then": ["<machine>.<event>"] }`.'));
    }
    for (const [i, node] of arr.entries()) {
      const le = entries(m, node, LINK_KEYS);
      const where = `links[${i}]`;
      const when = le.has('when') ? literal(m, 'when', le.get('when').value, 'string') : null;
      if (!when) { if (!le.has('when')) m.findings.push(fmt(m, node, 'sm/system-link', where, 'A link says `when`: the event (`<machine>.<event>`) that sets it off.', 'Add `"when": "<machine>.<event>"`.')); continue; }
      const thenN = le.get('then'), onlyN = le.get('only'), unlessN = le.get('unless');
      const said = [thenN && 'then', onlyN && 'only', unlessN && 'unless'].filter(Boolean);
      if (said.length !== 1) {
        m.findings.push(fmt(m, node, 'sm/system-link', where, said.length ? `A link says one of \`then\`, \`only\` or \`unless\`; this says ${said.map(x => `\`${x}\``).join(' and ')}.`
          : 'A link says what `when` does: `then` (other machines move in the same step), `only` (it happens only while these states hold) or `unless` (never while they hold).',
          said.length ? 'Split it into one link each.' : 'Add `"then": ["<machine>.<event>"]`, `"only": ["<machine>.<state>"]` or `"unless": ["<machine>.<state>"]`.'));
        continue;
      }
      const w = ref({ value: when.value, node: when }, 'event', where);
      const kindN = /** @type {'then' | 'only' | 'unless'} */ (said[0]);
      const list = literal(m, kindN, /** @type {any} */ (le.get(kindN)).value, 'array');
      if (!w || !list) continue;
      /** @type {string[]} */
      const good = [];
      for (const it of list) {
        const r = ref(it, thenN ? 'event' : 'state', where);
        if (!r) continue;
        if (thenN && r.machine === w.machine) { m.findings.push(fmt(m, it.node, 'sm/system-link', `${where}:${it.value}`, `\`${it.value}\` is the same machine as \`when\`; a machine takes one event at a time.`, 'Link it to another machine.')); continue; }
        good.push(it.value);
      }
      if (good.length === list.length) sys.links.push({ when: when.value, then: kindN === 'then' ? good : [], only: kindN === 'only' ? good : [], unless: kindN === 'unless' ? good : [], line: position(lines, node.start) });
    }
  }
  if (top.has('promises')) {
    sys.promises = readPromises(m, top.get('promises').value, {
      system: true, machines: known,
      states: (mid) => statesOf(mid),
      flights: (mid) => mid && byId.has(mid) ? /** @type {Canonical} */ (byId.get(mid)).flights.map(f => f.name) : null,
      flightStates: (mid) => mid && byId.has(mid) ? /** @type {Canonical} */ (byId.get(mid)).states.filter(s => s.flight).map(s => s.name) : [],
    });
    for (const p of sys.promises) { const span = m.spans[`promises.${p.name}`]; if (span) sys.promiseLines[p.name] = position(lines, span.start); }
  }
  sys.valid = m.findings.length === 0 && sys.machines.length >= 2;
  return done();
}
