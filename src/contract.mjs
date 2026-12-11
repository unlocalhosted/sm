// @ts-check
// Spec 19.3: the contract before an edit, and the change in behaviour after it. An agent that opens a file holding a
// machine is told what that machine may do (its table, its promises, the links it is part of); an agent that edits a
// table is told what it changed, in states and events, before any finding.
import { cmp, listed } from './findings.mjs';

/** @typedef {{ id: string, file: string, code: string | null, form: string, owner: string | null, canonical: any }} Slim */
/** @typedef {{ id: string, file: string, machines: string[], links: { when: string, then: string[], only: string[], unless: string[] }[], promises: any[] }} System */

/** One state as a line: its moves, what it ignores, its flight. @param {any} s */
function stateLine(s) {
  const parts = [];
  if (s.on.length) parts.push(s.on.map((/** @type {any} */ o) => `${o.event} → ${o.to}`).join(', '));
  if (s.ignores.length) parts.push(`ignores ${s.ignores.join(', ')}`);
  if (s.flight) parts.push(`runs \`${s.flight}\``);
  if (s.final) parts.push('final');
  return `  ${s.name}: ${parts.join('; ') || 'no way out'}`;
}

/** A system link as words. @param {{ when: string, then: string[], only: string[], unless: string[] }} l */
function linkLine(l) {
  if (l.then.length) return `  ${l.when} also takes ${listed(l.then)}, in the same step`;
  if (l.only.length) return `  ${l.when} only while ${l.only.join(' or ')}`;
  return `  ${l.when} never while ${l.unless.join(' or ')}`;
}

/**
 * The machines a file holds (its code, or a sidecar or system file for it), their tables, promises and links.
 * @param {string} file repo-relative @param {Slim[]} machines @param {System[]} systems
 */
export function contractOf(file, machines, systems) {
  const mine = machines.filter(m => m.canonical && (m.file === file || m.code === file)).sort((a, b) => cmp(a.id, b.id));
  const sysHere = systems.filter(s => s.file === file);
  const ids = new Set([...mine.map(m => m.id), ...sysHere.flatMap(s => s.machines)]);
  if (!ids.size) return null;
  const all = machines.filter(m => m.canonical && ids.has(m.id)).sort((a, b) => cmp(a.id, b.id));
  const related = systems.filter(s => s.machines.some(id => ids.has(id))).sort((a, b) => cmp(a.id, b.id));
  const lines = [];
  for (const m of all) {
    const c = m.canonical;
    const where = c.function ? `${c.function}()` : c.owner;
    const field = c.field ?? `flags ${listed(c.flags)}`;
    // a drafted machine (spec 25) is what the code does now, read from it on each run: there is no table to keep to
    const drafted = !!(/** @type {any} */ (m).drafted);
    lines.push(`Machine \`${m.id}\` (${where}, ${field}${drafted ? ', drafted from the code as it is (no saved table)' : c.send ? `, written only through ${c.send}` : ', written where the code writes it, checked against this table'}${c.token ? `, token ${c.token}` : ''}), from ${c.initial}:`);
    for (const s of c.states) lines.push(stateLine(s));
    if (c.cancel.length) lines.push(`  every state decides ${listed(c.cancel)}`);
    for (const f of c.flights) lines.push(drafted
      ? `  flight \`${f.name}\`: an answer that comes after its state was left should do nothing (\`sm check\` says when the code lets it land)`
      : `  flight \`${f.name}\`: a late answer is ${f.ifLeft === 'drop' ? 'dropped' : 'handed off'}${f.timeout ? `; \`${f.timeout}\` if it never comes` : ''}`);
    for (const p of c.promises) lines.push(`  promise \`${p.name}\` (${p.kind}${p.refs.length ? ` ${p.refs.join(', ')}` : ''})${p.why ? `: ${p.why}` : ''}`);
  }
  for (const s of related) {
    lines.push(`System \`${s.id}\` (${s.file}):`);
    for (const l of s.links) lines.push(linkLine(l));
    for (const p of s.promises ?? []) lines.push(`  promise \`${p.name}\` (${p.kind}${p.refs?.length ? ` ${p.refs.join(', ')}` : ''})${p.why ? `: ${p.why}` : ''}`);
  }
  const saved = all.some(m => !(/** @type {any} */ (m).drafted));
  lines.push(saved
    ? 'Change these states only as the tables say; ask `sm on <machine> <state> <event>` or `sm paths` before writing async code, and edit the table first when the behaviour should change.'
    : 'Ask `sm on <machine> <state> <event>` or `sm paths` before writing async code; after the edit, sm says what changed and whether a late answer can now land where it should not.');
  return {
    machines: all.map(m => ({ id: m.id, file: m.file, code: m.code, form: m.form, ...(/** @type {any} */ (m).drafted ? { drafted: true } : {}) })),
    systems: related.map(s => ({ id: s.id, file: s.file })),
    text: `sm: ${file} holds state machines. What they may do:\n${lines.join('\n')}`,
  };
}

/**
 * What an edit changed in behaviour, in states and events (the diff against HEAD, spec 5.1), or null when nothing did.
 * @param {any[]} diffs `diffMachines` output
 */
export function behaviour(diffs) {
  if (!diffs.length) return null;
  const lines = [];
  for (const d of diffs) {
    // a drafted machine (spec 25) is named as the code names its value, in its file
    const name = d.name ? `\`${d.name}\` in ${d.code}` : `\`${d.id}\``;
    if (d.change !== 'changed') { lines.push(`${name} is ${d.change === 'added' ? 'a new machine' : 'gone'}.`); continue; }
    const out = [];
    for (const s of d.states.added) out.push(`adds state \`${s}\``);
    for (const s of d.states.removed) out.push(`removes state \`${s}\``);
    for (const t of d.transitions.added) out.push(`now lets \`${t.event}\` take \`${t.from}\` to \`${t.to}\``);
    for (const t of d.transitions.removed) out.push(`no longer lets \`${t.event}\` take \`${t.from}\` to \`${t.to}\``);
    for (const i of d.ignores.added) out.push(`makes \`${i.state}\` ignore \`${i.event}\``);
    for (const i of d.ignores.removed) out.push(`stops \`${i.state}\` ignoring \`${i.event}\``);
    for (const c of d.cancel.added) out.push(`makes every state decide \`${c}\``);
    for (const c of d.cancel.removed) out.push(`no longer requires every state to decide \`${c}\``);
    for (const f of d.flights.added) out.push(`adds flight \`${f}\``);
    for (const f of d.flights.removed) out.push(`removes flight \`${f}\``);
    for (const f of d.flights.changed) out.push(`makes flight \`${f.name}\`'s late answer ${f.to === 'drop' ? 'dropped' : 'handed off'} (was ${f.from === 'drop' ? 'dropped' : 'handed off'})`);
    if (out.length) lines.push(`This edit ${out.join('; ')} in ${name}.`);
  }
  return lines.length ? `sm: what this edit changed in behaviour, against HEAD:\n${lines.join('\n')}` : null;
}
