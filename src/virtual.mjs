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
 * @param {Machine[]} saved every saved table (their ids are taken)
 * @returns {Promise<Machine[]>}
 */
export async function virtualTables(env, findings, codeMap, saved) {
  const reported = findings.filter(f => f.rule === 'sm/implicit-machine');
  if (!reported.length) return [];
  const { draftFile } = await import('./draft.mjs');
  const { answers } = await import('./sync.mjs');
  const taken = new Set(saved.map(s => s.name));
  /** @type {Map<string, any[]>} */
  const byFile = new Map();
  for (const f of reported) byFile.set(f.file, [...(byFile.get(f.file) ?? []), f]);
  /** @type {Machine[]} */
  const out = [];
  for (const file of [...byFile.keys()].sort(cmp)) {
    const abs = join(env.root, file);
    if (!existsSync(abs)) continue;
    const code = readFileSync(abs, 'utf8');
    const bound = codeMap.get(file) ?? [];
    const drafts = await cachedDrafts(env, file, code, bound, () => draftFile(file, code, env.config.mode, new Set(taken), bound, { reported: true }));
    for (const d of drafts) {
      if (!(/** @type {any[]} */ (byFile.get(file))).some(f => answers(d, f))) continue;
      let id = d.id;
      for (let n = 2; taken.has(id); n++) id = `${d.id}-${n}`;
      taken.add(id);
      const t = text({ ...d.table, id });
      const m = await readSidecar(`${MACHINES_DIR}/${id}.json`, t);
      m.text = t;
      if (!m.table || m.code !== file) continue;
      /** @type {any} */ (m).virtual = true;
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
export async function draftedMachines(env, findings, codeMap, saved) {
  const { analyzeCached } = await import('./cache.mjs');
  const drafted = await virtualTables(env, findings, codeMap, saved);
  /** @type {import('./cache.mjs').Slim[]} */
  const out = [];
  for (const file of [...new Set(drafted.map(m => /** @type {string} */ (m.code)))].sort(cmp)) {
    const vs = drafted.filter(m => m.code === file);
    const r = await analyzeCached(env.cache, file, readFileSync(join(env.root, file), 'utf8'), false, { mode: env.config.mode, sidecars: [...(codeMap.get(file) ?? []), ...vs] });
    const ids = new Set(vs.map(v => v.name));
    out.push(...r.machines.filter(m => m.canonical && ids.has(m.id)));
  }
  return out;
}

/**
 * Every drafted machine of the repo, for `sm prove` with nothing named: the code files are read (from the cache when
 * \`check\` read them already) for the values with no table.
 * @param {any} env @param {string[]} files @param {Map<string, Machine[]>} codeMap @param {Machine[]} saved
 */
export async function repoDrafts(env, files, codeMap, saved) {
  const { analyzeCached } = await import('./cache.mjs');
  const findings = [];
  for (const file of files) {
    const r = await analyzeCached(env.cache, file, readFileSync(join(env.root, file), 'utf8'), true, { mode: env.config.mode, sidecars: codeMap.get(file) ?? [] });
    findings.push(...r.findings.filter(f => f.rule === 'sm/implicit-machine'));
  }
  return draftedMachines(env, findings, codeMap, saved);
}
