// @ts-check
// Spec 25: tables drafted in memory. A value sm reports as a machine with no saved table (`sm/implicit-machine`) gets
// the table its code implies, drafted on each run and never written, so the checks that try every order of events
// (`sm/stale-answer`) run on it with nothing committed. A saved table is only for what a person adds: promises, links,
// a token, a hand edit. Drafts are cached by the file's text and its saved tables, so a run reads them again only when
// the code changed.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readSidecar, MACHINES_DIR } from './sidecar.mjs';
import { sha1 } from './cache.mjs';
import { cmp } from './findings.mjs';

/** @typedef {import('./machine.mjs').Machine} Machine */

const text = (/** @type {any} */ table) => JSON.stringify(table, null, 2) + '\n';

/**
 * The tables, drafted in memory, of the machines reported with none, in the files given. Each is a sidecar Machine read
 * from the table's text at the path it would have (`.state/machines/<id>.json`), marked `virtual`.
 * @param {{ root: string, config: { mode: string }, cache: import('./cache.mjs').Cache }} env
 * @param {any[]} findings the run's findings: its `sm/implicit-machine` ones say which values have no table
 * @param {Map<string, Machine[]>} codeMap the saved tables, by the code file they bind
 * @param {Iterable<string>} saved the ids already taken (saved tables and in-file machines)
 * @param {(f: string) => string | null} [read] the code's text (a ref's, for \`sm diff\`)
 * @param {{ flightsOnly?: boolean }} [opts] flightsOnly: only tables with a flight or a promise (what the model checks)
 * @returns {Promise<Machine[]>}
 */
export async function virtualTables(env, findings, codeMap, saved, read = (/** @type {string} */ f) => existsSync(join(env.root, f)) ? readFileSync(join(env.root, f), 'utf8') : null, opts = {}) {
  const reported = findings.filter(f => f.rule === 'sm/implicit-machine');
  if (!reported.length) return [];
  const { draftFile } = await import('./draft.mjs');
  const { answers } = await import('./sync.mjs');
  const taken = new Set(saved);
  /** @type {Map<string, any[]>} */
  const byFile = new Map();
  for (const f of reported) byFile.set(f.file, [...(byFile.get(f.file) ?? []), f]);
  /** @type {Machine[]} */
  const out = [];
  for (const file of [...byFile.keys()].sort(cmp)) {
    const code = read(file);
    if (code === null) continue;
    const bound = codeMap.get(file) ?? [];
    // drafted with no ids taken, so what is cached is the file's own (numbering across files is this run's, below)
    const drafts = await cachedDrafts(env, file, code, bound, () => draftFile(file, code, env.config.mode, new Set(), bound, { reported: true }));
    for (const d of drafts) {
      if (opts.flightsOnly && !Object.values(d.table.states ?? {}).some((/** @type {any} */ st) => st.flight) && !d.table.promises?.length) continue;
      const said = (/** @type {any[]} */ (byFile.get(file))).find(f => answers(d, f));
      if (!said) continue;
      let id = d.id;
      for (let n = 2; taken.has(id); n++) id = `${d.id}-${n}`;
      taken.add(id);
      const t = text({ ...d.table, id });
      const m = await readSidecar(`${MACHINES_DIR}/${id}.json`, t);
      m.text = t;
      if (!m.table || m.code !== file) continue;
      /** @type {any} */ (m).virtual = true;
      // where the value is in the code (the line sm reported it on), not a line of the table's text
      /** @type {any} */ (m).codeLine = said.line;
      out.push(m);
    }
  }
  return out;
}

/**
 * A file's drafts, from the cache when the file and its saved tables are as they were.
 * @param {{ cache: import('./cache.mjs').Cache }} env @param {string} file @param {string} code @param {Machine[]} bound
 * @param {() => Promise<{ drafts: any[] }>} make
 */
async function cachedDrafts(env, file, code, bound, make) {
  const cache = env.cache;
  if (!cache.on) return (await make()).drafts;
  const key = sha1(`drafts\0${cache.version}\0${cache.configHash}\0${file}\0${code}\0${bound.map(s => `${s.file}\0${s.text ?? ''}`).join('\0')}`);
  const dir = join(cache.dir, 'drafts');
  const path = join(dir, `${key}.json`);
  if (existsSync(path)) { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { /* draft again */ } }
  const drafts = (await make()).drafts.map(d => ({ id: d.id, file: d.file, table: d.table }));
  mkdirSync(dir, { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(drafts));
  renameSync(tmp, path);
  return drafts;
}

/**
 * The machines of those tables, bound to their code as a saved table would be (for the model; spec 25).
 * @param {{ root: string, config: { mode: string }, cache: import('./cache.mjs').Cache }} env
 * @param {any[]} findings @param {Map<string, Machine[]>} codeMap @param {Machine[]} saved
 * @returns {Promise<import('./cache.mjs').Slim[]>}
 */
export async function draftedMachines(env, findings, codeMap, saved, read = (/** @type {string} */ f) => readFileSync(join(env.root, f), 'utf8'), opts = {}) {
  const { analyzeCached } = await import('./cache.mjs');
  const drafted = await virtualTables(env, findings, codeMap, saved, read, opts);
  /** @type {import('./cache.mjs').Slim[]} */
  const out = [];
  for (const file of [...new Set(drafted.map(m => /** @type {string} */ (m.code)))].sort(cmp)) {
    const vs = drafted.filter(m => m.code === file);
    const r = await analyzeCached(env.cache, file, /** @type {string} */ (read(file)), false, { mode: env.config.mode, sidecars: [...(codeMap.get(file) ?? []), ...vs] });
    const lines = new Map(vs.map(v => [v.name, /** @type {any} */ (v).codeLine]));
    // placed at their code: they have no file of their own (what \`sm prove\` and a finding the model cannot place show)
    out.push(...r.machines.filter(m => m.canonical && lines.has(m.id)).map(m => ({ ...m, file: /** @type {string} */ (m.code), line: lines.get(m.id) ?? m.line })));
  }
  return out;
}

/**
 * Every drafted machine of the repo, for `sm prove` with nothing named: the code files are read (from the cache when
 * \`check\` read them already) for the values with no table.
 * @param {any} env @param {string[]} files @param {Map<string, Machine[]>} codeMap @param {Machine[]} saved
 */
export async function repoDrafts(env, files, codeMap, saved, opts = {}) {
  const { analyzeCached } = await import('./cache.mjs');
  const findings = [];
  for (const file of files) {
    const r = await analyzeCached(env.cache, file, readFileSync(join(env.root, file), 'utf8'), true, { mode: env.config.mode, sidecars: codeMap.get(file) ?? [] });
    findings.push(...r.findings.filter(f => f.rule === 'sm/implicit-machine'));
  }
  return draftedMachines(env, findings, codeMap, saved, undefined, opts);
}

/**
 * What a change did to the drafted machines (spec 25.5): for each code file that differs between \`ref\` and the working
 * tree (of \`files\`, when named), its drafted machines at the ref and now, matched by the value they bind (their ids are
 * the run's), in \`sm diff\`'s shape.
 * @param {any} env @param {string} ref @param {string[]} files @param {(f: string) => boolean} included
 * @param {Set<string>} savedIds ids a saved table already reports
 */
export async function draftedDiff(env, ref, files, included, savedIds, taken = []) {
  const { git, showMany, tableDiff, emptyDiff } = await import('./diff.mjs');
  const { analyzeCached } = await import('./cache.mjs');
  const { loadAll } = await import('./collect.mjs');
  const changed = git(env.root, ['diff', '--name-only', '--relative', ref, '--']).split('\n').filter(Boolean)
    .filter(f => included(f) && (!files.length || files.includes(f))).sort(cmp);
  if (!changed.length) return [];
  const { codeMap, sidecars } = await loadAll(env);
  // each side drafts beside the tables saved on that side: a table saved (or deleted) in the working tree binds its
  // value now, not at the ref
  const { sidecarsAt, byCode } = await import('./sidecar.mjs');
  const refSidecars = await sidecarsAt(env.root, ref, included, env.config.mode);
  const refMap = byCode(refSidecars);
  const atRef = showMany(env.root, ref, changed);
  /** @param {(f: string) => string | null} read @param {Map<string, any[]>} codeMap @param {any[]} sidecars */
  const side = async (read, codeMap, sidecars) => {
    const findings = [];
    for (const file of changed) {
      const text = read(file);
      if (text === null) continue;
      const r = await analyzeCached(env.cache, file, text, true, { mode: env.config.mode, sidecars: codeMap.get(file) ?? [] });
      findings.push(...r.findings.filter((/** @type {any} */ f) => f.rule === 'sm/implicit-machine'));
    }
    /** @type {Map<string, { id: string, c: any }>} */
    const out = new Map();
    // every id a saved table or an in-file one uses on either side is taken, so a draft never takes one of them
    for (const m of await draftedMachines(env, findings, codeMap, [...taken, ...savedIds, ...sidecars.map(x => x.name), ...refSidecars.map(x => x.name)], read)) {
      const c = /** @type {any} */ (m.canonical);
      const names = c.field ? [c.field] : (c.flags ?? []);
      const name = names.map((/** @type {string} */ n) => c.function ? `${c.function}().${n}` : c.owner === 'module' ? n : `${c.owner}.${n}`).join(', ');
      out.set(`${m.code}|${c.function ?? c.owner}|${names.join(',')}|${c.tag ?? ''}`, { id: m.id, c, name, code: m.code });
    }
    return out;
  };
  const before = await side(f => atRef.has(f) ? /** @type {string} */ (atRef.get(f)) : null, refMap, refSidecars);
  const after = await side(f => existsSync(join(env.root, f)) ? readFileSync(join(env.root, f), 'utf8') : null, codeMap, sidecars);
  // a value saved on one side and drafted on the other moved between a saved table and a draft: the saved table's own
  // diff says so (added or removed), and the draft is not reported again
  /** @param {any[]} list */
  const bound = (list) => new Set(list.filter(s => s.canonical && s.code).map(s => { const c = s.canonical; const names = c.field ? [c.field] : (c.flags ?? []); return `${s.code}|${c.function ?? c.owner}|${names.join(',')}|${c.tag ?? ''}`; }));
  const savedNow = bound(sidecars), savedThen = bound(refSidecars);
  const out = [];
  for (const k of [...new Set([...before.keys(), ...after.keys()])].sort(cmp)) {
    const a = before.get(k), b = after.get(k);
    if ((a && !b && savedNow.has(k)) || (b && !a && savedThen.has(k))) continue;
    const id = (b ?? a)?.id ?? k;
    if (savedIds.has(id)) continue;
    const strip = (/** @type {any} */ c) => JSON.stringify({ ...c, id: null });
    const where = { drafted: true, name: (b ?? a)?.name, code: (b ?? a)?.code };
    if (a && b) { if (strip(a.c) !== strip(b.c)) out.push({ change: 'changed', id, ...where, ...tableDiff(a.c, b.c) }); }
    else out.push({ change: a ? 'removed' : 'added', id, ...where, ...emptyDiff() });
  }
  return out;
}

/**
 * The stale-answer keys the drafted tables of one file had as committed (spec 25.1), so the edit hook does not blame an
 * edit for a race that was there before it. Drafted, proved and keyed as \`check\` keys them, from the committed text.
 * @param {any} env @param {string} rel @param {string} text the file at HEAD @param {Map<string, Machine[]>} codeMap
 * @param {Iterable<string>} taken
 * @param {{ prover?: string }} [opts]
 * @returns {Promise<{ stale: string[], kept: { lines: number[], names: string[] }[] }>} the stale-answer keys (without
 *   their ordinal), with the advice ones apart, and where the model proved no late answer lands (late-answers there
 *   step aside)
 */
export async function committedStale(env, rel, text, codeMap, taken, opts = {}) {
  const { analyzeCached } = await import('./cache.mjs');
  const { prove } = await import('./tla.mjs');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const read = (/** @type {string} */ f) => f === rel ? text : null;
  const r = await analyzeCached(env.cache, rel, text, true, { mode: env.config.mode, sidecars: codeMap.get(rel) ?? [] });
  const drafted = await draftedMachines(env, r.findings.filter((/** @type {any} */ f) => f.rule === 'sm/implicit-machine'), codeMap, taken, read, { flightsOnly: true });
  // the saved tables bound to the file at HEAD are proved too: their races were there before the edit (keyed by table)
  const saved = r.machines.filter((/** @type {any} */ m) => m.canonical && m.code === rel && m.file !== rel && m.canonical.states.some((/** @type {any} */ s) => s.flight));
  const savedIds = new Set(saved.map((/** @type {any} */ m) => m.id));
  const machines = [...drafted, ...saved];
  if (!machines.length) return { stale: [], kept: [] };
  const models = mkdtempSync(join(tmpdir(), 'sm-head-'));
  try {
    /** @type {string[]} */ const stale = [];
    /** @type {{ lines: number[], names: string[] }[]} */ const kept = [];
    for (const res of await prove(env.root, machines, machines.map(m => m.id), [], { prover: opts.prover ?? env.config.prover ?? 'everystate', cache: false, models, read })) {
      const c = /** @type {any} */ (machines.find(m => m.id === res.id)?.canonical);
      if (!c) continue;
      const names = c.field ? [c.field] : (c.flags ?? []);
      const builtin = (res.checks ?? []).find((/** @type {any} */ ch) => ch.kind === 'builtin');
      const m = machines.find(x => x.id === res.id);
      // a flags table's stale-answer is advice (check reports it so), so it was never an error before the edit
      if (savedIds.has(res.id)) { if (builtin?.status === 'broken' && c.field) stale.push(`sm/stale-answer|${res.file ?? m?.file}|machine:${res.id}|${res.id}`); else if (builtin?.status === 'kept' && res.answers && res.lands?.length) kept.push({ lines: res.lands, names }); continue; }
      if (builtin?.status === 'broken' && c.field) stale.push(`sm/stale-answer|${rel}|${c.function ?? c.owner ?? 'module'}|${c.tag ? `${names.join(',')}:${c.tag}` : names.join(',')}`);
      else if (builtin?.status === 'kept' && res.answers && res.lands?.length) kept.push({ lines: res.lands, names });
    }
    return { stale, kept };
  } finally { rmSync(models, { recursive: true, force: true }); }
}
