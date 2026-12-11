// @ts-check
// `sm sync` (spec 22): the side-loaded tables kept in step with the code, without touching the code. A team that may not
// edit its source keeps every table in `.state/machines/` and lets sync maintain the ones it generated:
//   drafted   a machine `check` reports with no table gets a generated sidecar
//   moved     a sidecar whose owner or field was renamed, or whose file moved, is bound again to where its code went
//   updated   a generated sidecar no person has edited follows the code's table as the code changes
//   removed   a generated, unedited sidecar whose code is gone is deleted
//   orphaned  an edited sidecar whose code is gone is left, and said (a person decided it; sync never throws that away)
// `.state/generated.json` records each generated sidecar's text hash: a sidecar whose text still has that hash is sync's,
// one whose text changed is a person's.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, readdirSync, mkdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { cmp } from './findings.mjs';
import { discover } from './config.mjs';

export const GENERATED = '.state/generated.json';
const DIR = '.state/machines';
const BROKEN = new Set(['sm/machine-owner-missing', 'sm/machine-field-missing', 'sm/machine-file-missing']);

/** @param {string} text */
export const hashOf = (text) => createHash('sha256').update(text).digest('hex').slice(0, 16);

/** @param {string} root @returns {{ schema: 1, tables: Record<string, string> }} */
export function readManifest(root) {
  const p = join(root, GENERATED);
  if (!existsSync(p)) return { schema: 1, tables: {} };
  try { const j = JSON.parse(readFileSync(p, 'utf8')); return { schema: 1, tables: j.tables ?? {} }; } catch { return { schema: 1, tables: {} }; }
}

/** The ids of generated sidecars no person has edited: their text still has the hash sync wrote. @param {string} root */
export function untouched(root) {
  const { tables } = readManifest(root);
  const out = new Set();
  for (const [id, h] of Object.entries(tables)) {
    const p = join(root, DIR, `${id}.json`);
    if (existsSync(p) && hashOf(readFileSync(p, 'utf8')) === h) out.add(id);
  }
  return out;
}

/** A table as sync writes it: two-space JSON and a newline. @param {any} table */
const text = (table) => JSON.stringify(table, null, 2) + '\n';

/**
 * @param {object} o
 * @param {any} o.env @param {string} o.cwd @param {string[]} o.files code files to sync (empty: the whole repo)
 * @param {Record<string, string | boolean>} o.flags `check` (write nothing, exit 1 when something would change), `stage`
 * @param {(o: any) => Promise<{ answer: any }>} o.check @param {any} o.helpers what `check` needs from the CLI
 */
export async function sync({ env, cwd, files, flags, check, helpers }) {
  const { root, config } = env;
  const { draftFile } = await import('./draft.mjs');
  const { loadAll } = await import('./collect.mjs');
  const manifest = readManifest(root);
  const mine = untouched(root);
  const dir = join(root, DIR);
  /** @type {Map<string, { path: string, text: string, table: any }>} */
  const sidecars = new Map();
  if (existsSync(dir)) for (const f of readdirSync(dir).filter(f => f.endsWith('.json')).sort(cmp)) {
    const t = readFileSync(join(dir, f), 'utf8');
    try { sidecars.set(f.slice(0, -5), { path: `${DIR}/${f}`, text: t, table: JSON.parse(t) }); } catch { /* a broken sidecar is check's to report */ }
  }
  // the code files in scope, and the sidecars bound to them (or to a file that is gone)
  const all = await discover(root, config);
  const scope = files.length ? files : all;
  const inScope = new Set(scope);
  const bound = [...sidecars.entries()].filter(([, s]) => inScope.has(s.table?.binding?.file) || (s.table?.binding?.file && !existsSync(join(root, s.table.binding.file))));
  const { answer } = await check({ env: { ...env, raw: true }, cwd, files: [...new Set([...scope, ...bound.map(([, s]) => s.table.binding.file).filter(f => existsSync(join(root, f)))])], flags: { 'no-baseline': true, 'no-prove': true }, ...helpers });
  const findings = answer.findings;
  const broken = new Set(findings.filter((/** @type {any} */ f) => BROKEN.has(f.rule) && f.machine).map((/** @type {any} */ f) => f.machine));
  for (const [id, s] of bound) if (!existsSync(join(root, s.table.binding.file))) broken.add(id);
  // what the code says now: every reported machine with no table, drafted in its file
  const reported = findings.filter((/** @type {any} */ f) => f.rule === 'sm/implicit-machine');
  const taken = new Set(sidecars.keys());
  const { codeMap } = await loadAll(env);
  /** @type {Map<string, any[]>} */
  const draftsByFile = new Map();
  const draftsOf = async (/** @type {string} */ file) => {
    if (!draftsByFile.has(file)) {
      const r = existsSync(join(root, file)) ? await draftFile(file, readFileSync(join(root, file), 'utf8'), config.mode, new Set(taken), codeMap.get(file) ?? [], { reported: true }) : { drafts: [] };
      draftsByFile.set(file, r.drafts);
    }
    return /** @type {any[]} */ (draftsByFile.get(file));
  };
  /** @type {{ id: string, action: string, file?: string, from?: any, to?: any, why?: string }[]} */
  const actions = [];
  /** @type {Map<string, string | null>} path → new text (null: delete) */
  const writes = new Map();
  // the code's table for a machine a sidecar already binds: drafted as if it had none, so a generated table can follow it
  /** @type {Map<string, any[]>} */
  const redraftsByFile = new Map();
  const redraftsOf = async (/** @type {string} */ file) => {
    if (!redraftsByFile.has(file)) {
      const r = existsSync(join(root, file)) ? await draftFile(file, readFileSync(join(root, file), 'utf8'), config.mode, new Set(), [], { reported: true }) : { drafts: [] };
      redraftsByFile.set(file, r.drafts);
    }
    return /** @type {any[]} */ (redraftsByFile.get(file));
  };
  // the drafts for reported machines, with the finding each answers
  /** @type {any[]} */
  const fresh = [];
  for (const f of reported) for (const d of await draftsOf(f.file)) if (answers(d, f) && !fresh.includes(d)) fresh.push(d);
  // 1. a broken sidecar is bound again to the fresh draft that is the same machine moved or renamed
  for (const id of [...broken].sort(cmp)) {
    const s = sidecars.get(id);
    if (!s) continue;
    const b = s.table.binding ?? {};
    const scored = fresh.map(d => ({ d, score: likeness(b, s.table, d.table) })).filter(x => x.score >= 3).sort((x, y) => y.score - x.score);
    const best = scored[0];
    if (best && (scored.length === 1 || scored[1].score < best.score)) {
      fresh.splice(fresh.indexOf(best.d), 1);
      const next = mine.has(id) ? { ...best.d.table, id } : { ...s.table, binding: best.d.table.binding };
      writes.set(s.path, text(next));
      actions.push({ id, action: 'moved', from: b, to: best.d.table.binding });
    } else if (mine.has(id)) {
      writes.set(s.path, null);
      actions.push({ id, action: 'removed', from: b, why: 'its code is gone, and no person had edited the table' });
    } else {
      actions.push({ id, action: 'orphaned', from: b, why: 'its code is gone; the table was edited by a person, so it is left for them to move or delete' });
    }
  }
  // 2. a generated, unedited sidecar follows the code's table
  for (const [id, s] of sidecars) {
    if (!mine.has(id) || broken.has(id) || !inScope.has(s.table?.binding?.file)) continue;
    const d = (await redraftsOf(s.table.binding.file)).find(x => sameBinding(x.table.binding, s.table.binding));
    if (!d) continue;
    const next = text({ ...d.table, id });
    if (next !== s.text) {
      writes.set(s.path, next);
      actions.push({ id, action: 'updated', file: s.table.binding.file, why: changeOf(s.table, d.table) });
    }
    const at = fresh.indexOf(d);
    if (at !== -1) fresh.splice(at, 1);
  }
  // 3. every reported machine still with no table gets a generated one, where the project keeps generated tables (spec
  // 25: otherwise sm drafts them in memory on each run, and a table is saved only by \`sm draft --write\` or \`init --tables\`)
  if (existsSync(join(root, GENERATED)) || flags.tables) for (const d of fresh) {
    if ([...sidecars.values()].some(s => sameBinding(s.table?.binding, d.table.binding))) continue;
    let id = d.id;
    for (let n = 2; sidecars.has(id) || writes.has(`${DIR}/${id}.json`); n++) id = `${d.id}-${n}`;
    writes.set(`${DIR}/${id}.json`, text({ ...d.table, id }));
    actions.push({ id, action: 'drafted', file: d.file });
  }
  actions.sort((a, b) => cmp(a.action, b.action) || cmp(a.id, b.id));
  // spec 25.2: generated.json marks a project that keeps generated tables; only such a project (or \`--tables\`) writes it,
  // so re-binding one hand-saved table never turns the project into one
  const keeps = existsSync(join(root, GENERATED)) || !!flags.tables;
  if (!flags.check && (writes.size || (flags.tables && !existsSync(join(root, GENERATED))))) {
    mkdirSync(dir, { recursive: true });
    const tables = { ...manifest.tables };
    for (const [path, t] of writes) {
      const id = path.slice(DIR.length + 1, -5);
      if (t === null) { if (existsSync(join(root, path))) unlinkSync(join(root, path)); delete tables[id]; continue; }
      writeFileSync(join(root, path), t);
      // a sidecar sync wrote is sync's; an edited one it only re-bound stays the person's
      if (mine.has(id) || !sidecars.has(id)) tables[id] = hashOf(t);
    }
    if (keeps) writeFileSync(join(root, GENERATED), text({ schema: 1, tables: Object.fromEntries(Object.entries(tables).sort(([a], [b]) => cmp(a, b))) }));
    if (flags.stage) {
      const paths = [...writes.keys(), ...(keeps ? [GENERATED] : [])];
      try { execFileSync('git', ['add', '--all', '--', ...paths], { cwd: root, stdio: 'ignore' }); } catch { /* not a repository */ }
    }
  }
  return { actions, changed: writes.size > 0 };
}

/** The draft answers the reported finding: same owner, same field or flags. @param {any} d @param {any} f */
export function answers(d, f) {
  if (d.file !== f.file) return false;
  const [, , scope, detail] = f.key.split('|');
  const b = d.table.binding;
  const owner = b.function ?? b.owner;
  if (owner !== scope) return false;
  const [shape, rest] = [detail.slice(0, detail.indexOf(':')), detail.slice(detail.indexOf(':') + 1)];
  if (shape === 'phase') return b.field === rest && !b.tag;
  // `tagged:<field>:<tag>`
  if (shape === 'tagged') { const at = rest.lastIndexOf(':'); return b.field === rest.slice(0, at) && b.tag === rest.slice(at + 1); }
  if (shape === 'flags' || shape === 'latch') return JSON.stringify([...(b.flags ?? [])].sort()) === JSON.stringify(rest.split(',').sort());
  return false;
}

/** @param {any} a @param {any} b */
function sameBinding(a, b) {
  if (!a || !b) return false;
  return a.file === b.file && a.owner === b.owner && (a.function ?? null) === (b.function ?? null) && (a.field ?? null) === (b.field ?? null) && (a.tag ?? null) === (b.tag ?? null)
    && JSON.stringify([...(a.flags ?? [])].sort()) === JSON.stringify([...(b.flags ?? [])].sort());
}

/**
 * How alike a broken sidecar is to a fresh draft: the same field or flags (3), the same owner (2), the same file (1), and
 * the states they share (up to 3). A rename keeps the field and the states; a move keeps the owner, the field and the
 * states. Below 3, nothing is the same machine.
 * @param {any} b the old binding @param {any} old the old table @param {any} t the draft's table
 */
function likeness(b, old, t) {
  const nb = t.binding;
  let score = 0;
  if ((b.field && b.field === nb.field) || (b.flags && JSON.stringify([...b.flags].sort()) === JSON.stringify([...(nb.flags ?? [])].sort()))) score += 3;
  if ((b.function ?? b.owner) === (nb.function ?? nb.owner)) score += 2;
  if (b.file === nb.file) score += 1;
  const a = new Set(Object.keys(old.states ?? {})), c = Object.keys(t.states ?? {});
  const shared = c.filter(s => a.has(s)).length;
  const share = shared / Math.max(1, Math.max(a.size, c.length));
  score += Math.round(share * 3);
  return share === 0 ? Math.min(score, 2) : score;
}

/** What changed between two tables, in a line: states added and removed, moves added and removed. @param {any} a @param {any} b */
function changeOf(a, b) {
  const sa = new Set(Object.keys(a.states ?? {})), sb = new Set(Object.keys(b.states ?? {}));
  const moves = (/** @type {any} */ t) => new Set(Object.entries(t.states ?? {}).flatMap(([s, v]) => Object.entries(/** @type {any} */ (v).on ?? {}).map(([e, to]) => `${s} --${e}--> ${to}`)));
  const ma = moves(a), mb = moves(b);
  const parts = [];
  const added = [...sb].filter(s => !sa.has(s)), gone = [...sa].filter(s => !sb.has(s));
  if (added.length) parts.push(`new state${added.length > 1 ? 's' : ''} ${added.map(s => `\`${s}\``).join(', ')}`);
  if (gone.length) parts.push(`state${gone.length > 1 ? 's' : ''} ${gone.map(s => `\`${s}\``).join(', ')} gone`);
  const am = [...mb].filter(m => !ma.has(m)), gm = [...ma].filter(m => !mb.has(m));
  if (am.length) parts.push(`now lets ${am.slice(0, 3).map(m => `\`${m}\``).join(', ')}${am.length > 3 ? ` and ${am.length - 3} more` : ''}`);
  if (gm.length) parts.push(`no longer lets ${gm.slice(0, 3).map(m => `\`${m}\``).join(', ')}${gm.length > 3 ? ` and ${gm.length - 3} more` : ''}`);
  if (a.initial !== b.initial) parts.push(`starts in \`${b.initial}\``);
  return parts.join('; ') || 'its binding details changed';
}
