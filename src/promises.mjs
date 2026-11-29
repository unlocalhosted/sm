// @ts-check
// Spec 16.1, promises: what a table (or a system of tables) says must always hold, checked over every order of events by
// everystate. A promise is plain data, named, with one kind and an optional `why`:
//
//   answered:   '<flight>'          an answer of this flight that is still current is always taken where it lands
//   oneAtATime: '<flight>'          at most one answer of this flight that can still land is in the air
//   settles:    '<state>' | [...]   every visit to these states ends (when its answer comes; with the flight's
//                                   `timeout`, also when it never does)
//   never:      ['m.s', 'n.t', …]   these states are never held at once (a system's promise: several machines)
//   tla:        '<expression>'      any TLA+ invariant over st, run, air, last (spec 16.4)
//
// In a machine's table the names are its own (`writing`, `write`); in a system they are `machine.state` and
// `machine.flight`. Every mistake is a finding at its key, with the nearest names and the one edit that fixes it.
import { fmt, entries, literal, kindOf } from './machine.mjs';
import { closest as nearest, listed, cmp, finish } from './findings.mjs';

/** @typedef {import('./parse.mjs').Node} Node */
/** @typedef {import('./machine.mjs').Machine} Machine */
/**
 * @typedef {{ name: string, kind: 'answered' | 'oneAtATime' | 'settles' | 'never' | 'tla', refs: string[], expr: string | null, why: string | null }} Promise_
 * refs: flights (answered, oneAtATime) or states (settles, never), as written: plain names in a machine, `m.x` in a system
 */

export const KINDS = ['answered', 'never', 'oneAtATime', 'settles', 'tla'];
const WHAT = {
  answered: "a flight: `answered: 'write'` (an answer still current is always taken where it lands)",
  oneAtATime: "a flight: `oneAtATime: 'write'` (at most one answer that can still land is in the air)",
  settles: "a state or a list of them: `settles: ['writing']` (every visit ends)",
  never: "two or more states of different machines: `never: ['fix-panel.writing', 'cleanup.writing']` (never held at once)",
  tla: "a TLA+ expression over st, run, air and last: `tla: 'st[\"a\"] = \"on\" => st[\"b\"] /= \"off\"'`",
};

/**
 * @typedef {{
 *   system: boolean,
 *   states: (machine: string | null) => string[] | null,      // null: no such machine
 *   flights: (machine: string | null) => string[] | null,
 *   flightStates: (machine: string | null, flight: string) => string[],
 *   machines: string[],
 * }} Scope
 */

/**
 * Reads `promises` (an object literal) into a list, with a finding for every mistake. `m` collects findings and spans
 * (`promises.<name>`), as a table or a system does.
 * @param {Machine} m @param {Node} value @param {Scope} scope @returns {Promise_[]}
 */
export function readPromises(m, value, scope) {
  const obj = literal(m, 'promises', value, 'object');
  if (!obj) return [];
  /** @type {Promise_[]} */
  const out = [];
  for (const [name, pe] of entries(m, obj, null)) {
    m.spans[`promises.${name}`] = pe.key;
    if (!/^[a-z][a-zA-Z0-9]*$/.test(name)) {
      m.findings.push(fmt(m, pe.key, 'sm/promise-name-shape', name, `Promise \`${name}\` is not a lower-camel name.`, 'Name it the way you would say it: `oneWriterAtATime`, `undoKept`.'));
      continue;
    }
    const pobj = literal(m, name, pe.value, 'object');
    if (!pobj) continue;
    const pp = entries(m, pobj, [...KINDS, 'why']);
    const kinds = KINDS.filter(k => pp.has(k));
    if (kinds.length !== 1) {
      m.findings.push(fmt(m, pe.key, 'sm/promise-kind', name, kinds.length
        ? `Promise \`${name}\` says ${listed(kinds)}; a promise says one thing.`
        : `Promise \`${name}\` says nothing it can be checked on.`,
      kinds.length ? 'Split it into one promise per kind.' : `Give it one of: ${KINDS.map(k => `\`${k}\` (${WHAT[/** @type {'tla'} */ (k)]})`).join('; ')}.`));
      continue;
    }
    const kind = /** @type {Promise_['kind']} */ (kinds[0]);
    const why = pp.has('why') ? literal(m, 'why', pp.get('why').value, 'string')?.value ?? null : null;
    const v = pp.get(kind).value;
    if (kind === 'tla') {
      const s = literal(m, 'tla', v, 'string');
      if (s) out.push({ name, kind, refs: [], expr: s.value, why });
      continue;
    }
    // the references: one string, or an array of them (never and settles take lists)
    /** @type {{ value: string, node: Node }[]} */
    let items;
    const u = v?.type === 'ArrayExpression' ? literal(m, kind, v, 'array') : literal(m, kind, v, 'string');
    if (!u) continue;
    items = Array.isArray(u) ? u : [{ value: u.value, node: u }];
    if ((kind === 'answered' || kind === 'oneAtATime') && items.length !== 1) {
      m.findings.push(fmt(m, v, 'sm/promise-shape', name, `\`${kind}\` names one flight; this names ${items.length}.`, 'Write one promise per flight.'));
      continue;
    }
    if (kind === 'never' && !scope.system) {
      m.findings.push(fmt(m, pp.get(kind).key, 'sm/promise-shape', name, '`never` compares the states of several machines, so it belongs to a system.',
        `Move it to a system in \`.state/systems/<id>.json\` with \`machines\` naming this one and the others, as \`never: ['${m.id || 'this'}.<state>', '<other>.<state>']\`.`));
      continue;
    }
    if (kind === 'never' && items.length < 2) {
      m.findings.push(fmt(m, v, 'sm/promise-shape', name, '`never` needs two or more states to say they are never held at once.', "List them: `never: ['a.writing', 'b.writing']`."));
      continue;
    }
    let ok = true;
    for (const it of items) if (!checkRef(m, name, kind, it, scope)) ok = false;
    if (ok && kind === 'never') {
      const ms = items.map(i => i.value.split('.')[0]);
      if (new Set(ms).size !== ms.length) {
        m.findings.push(fmt(m, v, 'sm/promise-shape', name, '`never` names two states of one machine, which are never held at once anyway.', 'Name one state per machine.'));
        ok = false;
      }
    }
    if (ok) out.push({ name, kind, refs: items.map(i => i.value), expr: null, why });
  }
  return out.sort((a, b) => cmp(a.name, b.name));
}

/** @param {Machine} m @param {string} name @param {string} kind @param {{ value: string, node: Node }} it @param {Scope} scope */
function checkRef(m, name, kind, it, scope) {
  const flight = kind === 'answered' || kind === 'oneAtATime';
  let machine = null, ref = it.value;
  if (scope.system) {
    const dot = it.value.indexOf('.');
    if (dot < 1) {
      m.findings.push(fmt(m, it.node, 'sm/promise-ref', `${name}:${it.value}`, `\`${it.value}\` does not say whose ${flight ? 'flight' : 'state'} it is.`,
        `Write it as \`<machine>.${it.value}\`, with one of ${listed(scope.machines)}.`));
      return false;
    }
    machine = it.value.slice(0, dot); ref = it.value.slice(dot + 1);
    if (!scope.machines.includes(machine)) {
      m.findings.push(fmt(m, it.node, 'sm/promise-ref', `${name}:${it.value}`, `\`${machine}\` is not one of this system's machines (${listed(scope.machines)}).`,
        `Use one of ${listed(nearest(machine, scope.machines))}, or add \`${machine}\` to \`machines\`.`));
      return false;
    }
  }
  const names = (flight ? scope.flights(machine) : scope.states(machine)) ?? [];
  const whose = machine ? `\`${machine}\`` : 'this machine';
  if (!names.includes(ref)) {
    m.findings.push(fmt(m, it.node, 'sm/promise-ref', `${name}:${it.value}`,
      `${whose} has no ${flight ? 'flight' : 'state'} \`${ref}\`${names.length ? ` (${flight ? 'flights' : 'states'}: ${listed(names)})` : flight ? ' (it has no flights)' : ''}.`,
      names.length ? `Use ${listed(nearest(ref, names))}.` : flight ? 'Declare the flight in its table, or promise something else.' : 'Check the name.'));
    return false;
  }
  if (kind === 'settles' && !scope.flightStates(machine, '').includes(ref)) {
    m.findings.push(fmt(m, it.node, 'sm/promise-shape', `${name}:${it.value}`,
      `\`${it.value}\` waits on no answer, so only the person can leave it: \`settles\` is for states that wait on a flight.`,
      `Promise it for a state with a flight (${listed(scope.flightStates(machine, '')) || 'none here'}), or give \`${ref}\` a flight.`));
    return false;
  }
  return true;
}

/** The canonical form (spec 1.6): sorted, positions dropped. @param {Promise_[]} list */
export function canonicalPromises(list) {
  return [...list].sort((a, b) => cmp(a.name, b.name)).map(p => ({ name: p.name, kind: p.kind, refs: [...p.refs], expr: p.expr, why: p.why }));
}

export { kindOf };
