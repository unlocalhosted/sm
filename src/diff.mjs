// @ts-check
// `sm diff <ref>` (spec 5.1) and the table-to-table comparison the log's `machine-changed` line summarises.
import { execFileSync } from 'node:child_process';
import { UsageError } from './config.mjs';
import { cmp } from './findings.mjs';

/** @typedef {import('./machine.mjs').Canonical} Canonical */

/** @param {string[]} a @param {string[]} b */
function setDiff(a, b) {
  const A = new Set(a), B = new Set(b);
  return { added: b.filter(x => !A.has(x)).sort(cmp), removed: a.filter(x => !B.has(x)).sort(cmp) };
}

/** @param {Canonical} c */
function transitions(c) {
  /** @type {Map<string, { event: string, from: string, to: string }>} */
  const out = new Map();
  for (const s of c.states) for (const t of s.on) out.set(`${s.name}\0${t.event}\0${t.to}`, { event: t.event, from: s.name, to: t.to });
  return out;
}

/** @param {Canonical} c */
function ignores(c) {
  /** @type {Map<string, { event: string, state: string }>} */
  const out = new Map();
  for (const s of c.states) for (const e of s.ignores) out.set(`${s.name}\0${e}`, { event: e, state: s.name });
  return out;
}

/** @template T @param {Map<string, T>} a @param {Map<string, T>} b @param {(x: T) => string} order */
function mapDiff(a, b, order) {
  const added = [...b].filter(([k]) => !a.has(k)).map(([, v]) => v).sort((x, y) => cmp(order(x), order(y)));
  const removed = [...a].filter(([k]) => !b.has(k)).map(([, v]) => v).sort((x, y) => cmp(order(x), order(y)));
  return { added, removed };
}

/** What changed from table `a` to table `b`. @param {Canonical} a @param {Canonical} b */
export function tableDiff(a, b) {
  const fa = new Map(a.flights.map(f => [f.name, f])), fb = new Map(b.flights.map(f => [f.name, f]));
  const flights = {
    added: [...fb.keys()].filter(k => !fa.has(k)).sort(cmp),
    removed: [...fa.keys()].filter(k => !fb.has(k)).sort(cmp),
    changed: [...fa.keys()].filter(k => fb.has(k) && /** @type {any} */ (fb.get(k)).ifLeft !== /** @type {any} */ (fa.get(k)).ifLeft).sort(cmp)
      .map(name => ({ from: /** @type {any} */ (fa.get(name)).ifLeft, name, to: /** @type {any} */ (fb.get(name)).ifLeft })),
  };
  return {
    cancel: setDiff(a.cancel, b.cancel),
    flights,
    ignores: mapDiff(ignores(a), ignores(b), x => `${x.state}\0${x.event}`),
    states: setDiff(a.states.map(s => s.name), b.states.map(s => s.name)),
    transitions: mapDiff(transitions(a), transitions(b), x => `${x.from}\0${x.event}\0${x.to}`),
  };
}

/** Empty detail, for machines added or removed whole. */
export function emptyDiff() {
  return { cancel: { added: [], removed: [] }, flights: { added: [], removed: [], changed: [] }, ignores: { added: [], removed: [] }, states: { added: [], removed: [] }, transitions: { added: [], removed: [] } };
}

/** One line of text for the log: states and transitions added and removed. @param {ReturnType<typeof tableDiff>} d */
export function summarize(d) {
  const parts = [];
  for (const s of d.states.added) parts.push(`+state ${s}`);
  for (const s of d.states.removed) parts.push(`-state ${s}`);
  for (const t of d.transitions.added) parts.push(`+transition ${t.from}.${t.event} → ${t.to}`);
  for (const t of d.transitions.removed) parts.push(`-transition ${t.from}.${t.event} → ${t.to}`);
  for (const i of d.ignores.added) parts.push(`+ignores ${i.state}.${i.event}`);
  for (const i of d.ignores.removed) parts.push(`-ignores ${i.state}.${i.event}`);
  for (const c of d.cancel.added) parts.push(`+cancel ${c}`);
  for (const c of d.cancel.removed) parts.push(`-cancel ${c}`);
  for (const f of d.flights.added) parts.push(`+flight ${f}`);
  for (const f of d.flights.removed) parts.push(`-flight ${f}`);
  for (const f of d.flights.changed) parts.push(`flight ${f.name} ${f.from} → ${f.to}`);
  return parts.join('; ') || 'table changed';
}

/** @param {string} root @param {string[]} args */
export function git(root, args) {
  try {
    return execFileSync('git', args, { cwd: root, env: { ...process.env, LC_ALL: 'C' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
  } catch (error) {
    throw new UsageError('bad-ref', `git ${args.join(' ')} failed: ${String(/** @type {any} */ (error).stderr ?? error).trim()}`);
  }
}

/** Many files at a ref through one `git cat-file --batch`. @param {string} root @param {string} ref @param {string[]} files */
export function showMany(root, ref, files) {
  /** @type {Map<string, string>} */
  const out = new Map();
  if (!files.length) return out;
  const raw = execFileSync('git', ['cat-file', '--batch'], { cwd: root, input: files.map(f => `${ref}:./${f}`).join('\n') + '\n', maxBuffer: 512 * 1024 * 1024 });
  let at = 0;
  for (const f of files) {
    const nl = raw.indexOf(10, at);
    const head = raw.subarray(at, nl).toString('utf8');
    at = nl + 1;
    if (head.endsWith(' missing')) continue;
    const size = Number(head.split(' ')[2]);
    out.set(f, raw.subarray(at, at + size).toString('utf8'));
    at += size + 1;
  }
  return out;
}

/**
 * The machines at `ref` and in the working tree, compared.
 * @param {object} o
 * @param {string} o.root @param {string} o.ref @param {string[]} o.files repo-relative, or empty for every included file
 * @param {(rel: string) => boolean} o.included
 * @param {() => Promise<import('./cache.mjs').Slim[]>} o.working the working-tree machines
 * @param {(file: string, text: string) => Promise<{ machines: import('./cache.mjs').Slim[] }>} o.analyze
 */
export async function diffMachines({ root, ref, files, included, working, analyze }) {
  const { isSidecar, readSidecar } = await import('./sidecar.mjs');
  const listed = git(root, ['ls-tree', '-r', '--name-only', ref]).split('\n').filter(Boolean);
  // a sidecar counts for the files it binds, not for its own path (the edit hook names a code file)
  const atRef = listed.filter(f => (included(f) || isSidecar(f)) && (!files.length || files.includes(f) || isSidecar(f))).sort(cmp);
  /** @type {Map<string, Canonical>} */
  const before = new Map();
  // every file at the ref in one git process (a hook on VS Code read 188 tables with 188 processes: 1.8 s)
  const texts = showMany(root, ref, atRef);
  for (const file of atRef) {
    const text = texts.get(file) ?? '';
    if (isSidecar(file)) {
      // A sidecar's table stands on its own (spec 13.6): read it as at the ref, binding aside.
      const m = await readSidecar(file, text);
      if (files.length && !files.includes(file) && !(m.code && files.includes(m.code))) continue;
      if (m.canonical && !before.has(m.id)) before.set(m.id, m.canonical);
      continue;
    }
    if (!text.includes('@machine')) continue;
    for (const m of (await analyze(`${file}`, text)).machines) if (m.canonical && m.form === 'file' && !before.has(m.id)) before.set(m.id, m.canonical);
  }
  /** @type {Map<string, Canonical>} */
  const after = new Map();
  for (const m of await working()) {
    if (!m.canonical || after.has(m.id)) continue;
    if (files.length && !files.includes(m.file) && !(m.code && files.includes(m.code))) continue;
    after.set(m.id, m.canonical);
  }
  const ids = [...new Set([...before.keys(), ...after.keys()])].sort(cmp);
  const out = [];
  for (const id of ids) {
    const a = before.get(id), b = after.get(id);
    if (a && b) {
      if (JSON.stringify(a) === JSON.stringify(b)) continue;
      out.push({ change: 'changed', id, ...tableDiff(a, b) });
    } else out.push({ change: a ? 'removed' : 'added', id, ...emptyDiff() });
  }
  return out;
}
