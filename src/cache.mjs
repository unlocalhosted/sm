// @ts-check
// The per-file cache and the machine index (spec 7.3, 13.6). Nothing here is needed for correctness: a miss re-analyses the file.
// A code file's entry is keyed by its contents, the mode, and the texts of the sidecars bound to it, so editing a table misses.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { analyzeFile } from './analyze.mjs';
import { cmp } from './findings.mjs';
import { position } from './machine.mjs';

/**
 * @typedef {{ id: string, file: string, line: number, code: string | null, form: 'file' | 'config', canonical: import('./machine.mjs').Canonical | null,
 *   hash: string | null, owner: string | null, promiseLines?: Record<string, number> }} Slim
 */
/** @typedef {{ root: string, on: boolean, version: string, configHash: string, dir: string, mode: string }} Cache */
/** @typedef {{ mode?: string, sidecars?: import('./machine.mjs').Machine[] }} Extra */

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

/** @param {string} root @param {{ include: string[], exclude: string[], mode?: string }} config @param {boolean} on */
export function openCache(root, config, on) {
  const mode = config.mode ?? 'both';
  const configHash = sha1(JSON.stringify([config.include, config.exclude, mode]));
  return /** @type {Cache} */ ({ root, on, version: VERSION, configHash, dir: join(root, '.state', 'cache'), mode });
}

/** @param {string} text */
export function sha1(text) {
  return createHash('sha1').update(text).digest('hex');
}

/** The AST-free part of a machine, the shape the cache stores. @param {import('./machine.mjs').Machine} m @returns {Slim} */
export function slim(m) {
  // where each promise is written, so a broken one is reported at its own line (spec 16.5)
  const promiseLines = Object.fromEntries(Object.entries(m.spans ?? {}).filter(([k]) => /^promises\.[^.]+$/.test(k)).map(([k, n]) => [k.slice(9), position(m.lines, n.start)]));
  return { id: m.id, file: m.file, line: m.line, code: m.code, form: m.form, canonical: m.canonical, hash: m.hash, owner: m.table?.owner ?? null, promiseLines };
}

/**
 * One file's machines and findings, from the cache when its contents (and its sidecars') match, else analysed and stored.
 * A lint entry serves queries too (callers filter by rule); a query entry is a miss for `check`.
 * @param {Cache} cache @param {string} file @param {string} text @param {boolean} lint @param {Extra} [extra]
 * @returns {Promise<{ machines: Slim[], findings: any[], entry: string | null }>}
 */
export async function analyzeCached(cache, file, text, lint, extra = {}) {
  const { finish } = await import('./findings.mjs');
  const options = { lint, mode: extra.mode ?? cache.mode, sidecars: extra.sidecars ?? [] };
  if (!cache.on) {
    const r = await analyzeFile(file, text, options);
    return { machines: r.machines.map(slim), findings: finish(r.findings), entry: null };
  }
  const bound = options.sidecars.map(s => `${s.file}\0${s.text ?? ''}`).join('\0');
  const key = sha1(`${cache.version}\0${cache.configHash}\0${file}\0${text}\0${bound}`);
  const path = join(cache.dir, `${key}.json`);
  if (existsSync(path)) {
    let hit = null;
    try { hit = JSON.parse(readFileSync(path, 'utf8')); } catch { hit = null; }
    if (hit && hit.hash === key && (hit.lint || !lint)) return { machines: hit.machines, findings: hit.findings, entry: key };
  }
  const r = await analyzeFile(file, text, options);
  const value = { findings: finish(r.findings), hash: key, lint, machines: r.machines.map(slim) };
  writeJson(cache, path, value);
  return { machines: value.machines, findings: value.findings, entry: key };
}

/** @param {Cache} cache @param {string} path @param {unknown} value */
function writeJson(cache, path, value) {
  mkdirSync(cache.dir, { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value));
  renameSync(tmp, path);
}

/** @param {Cache} cache @returns {Record<string, { entry: string, file: string, hash: string }>} */
export function readIndex(cache) {
  if (!cache.on) return {};
  try { return JSON.parse(readFileSync(join(cache.dir, 'index.json'), 'utf8')); } catch { return {}; }
}

/** @param {Cache} cache @param {Record<string, { entry: string, file: string, hash: string }>} index */
export function writeIndex(cache, index) {
  if (!cache.on) return;
  const sorted = Object.fromEntries(Object.keys(index).sort(cmp).map(k => [k, index[k]]));
  writeJson(cache, join(cache.dir, 'index.json'), sorted);
}

/** The canonical table an index entry pointed at, when its cache file is still there. @param {Cache} cache @param {{ entry: string } | undefined} entry @param {string} id */
export function cachedTable(cache, entry, id) {
  if (!cache.on || !entry) return null;
  try {
    const hit = JSON.parse(readFileSync(join(cache.dir, `${entry.entry}.json`), 'utf8'));
    return hit.machines.find((/** @type {Slim} */ m) => m.id === id && m.canonical)?.canonical ?? null;
  } catch { return null; }
}

/** @param {string} root */
export function clearCache(root) {
  rmSync(join(root, '.state', 'cache'), { recursive: true, force: true });
}
