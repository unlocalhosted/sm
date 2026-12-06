// @ts-check
// The per-file cache and the machine index (spec 7.3, 13.6). Nothing here is needed for correctness: a miss re-analyses the file.
// A code file's entry is keyed by its contents, the mode, and the texts of the sidecars bound to it, so editing a table misses.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { analyzeFile } from './analyze.mjs';
import { cmp } from './findings.mjs';

// the usage index serves only prop findings, which are off unless asked for (spec 21.4)
const PROPS = (process.env.SM_EXPERIMENTAL ?? '').split(',').includes('props');
import { position } from './machine.mjs';

/**
 * @typedef {{ id: string, file: string, line: number, code: string | null, form: 'file' | 'config', canonical: import('./machine.mjs').Canonical | null,
 *   hash: string | null, owner: string | null, promiseLines?: Record<string, number> }} Slim
 */
/**
 * @typedef {{ root: string, on: boolean, version: string, configHash: string, dir: string, mode: string,
 *   calls: import('./facts.mjs').Calls, facts: Awaited<ReturnType<typeof import('./facts.mjs').openFacts>> | null,
 *   usages?: Awaited<ReturnType<typeof import('./usages.mjs').openUsages>> | null,
 *   hashes: Map<string, string | null> }} Cache `facts` answers what a call into another file does; `hashes` are the
 *   files those answers stood on, read once a run
 */
/** @typedef {{ mode?: string, sidecars?: import('./machine.mjs').Machine[] }} Extra */

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

/** @param {string} root @param {{ include: string[], exclude: string[], mode?: string, calls?: import('./facts.mjs').Calls }} config @param {boolean} on */
export function openCache(root, config, on) {
  const mode = config.mode ?? 'both';
  const calls = config.calls ?? {};
  // `calls` joins the hash only when it says something, so a config without it keeps the entries it had
  // the experimental switch changes which findings a file gives, so a cached answer from the other setting can't be reused
  const experimental = (process.env.SM_EXPERIMENTAL ?? '').split(',').filter(Boolean).sort();
  const parts = Object.keys(calls).length ? [config.include, config.exclude, mode, calls] : [config.include, config.exclude, mode];
  const configHash = sha1(JSON.stringify(experimental.length ? [...parts, experimental] : parts));
  return /** @type {Cache} */ ({ root, on, version: VERSION, configHash, dir: join(root, '.state', 'cache'), mode, calls, facts: null, hashes: new Map() });
}

/** The provider of facts about calls (spec 21.2), opened on first need. @param {Cache} cache */
async function factsOf(cache) {
  if (!cache.facts) {
    const { openFacts } = await import('./facts.mjs');
    cache.facts = await openFacts({ root: cache.root, dir: cache.dir, on: cache.on, version: cache.version, calls: cache.calls });
  }
  return cache.facts;
}

/** How the files that render a component use it (spec 21.4), opened on first need. @param {Cache} cache */
async function usagesOf(cache) {
  if (!cache.usages) {
    const { openUsages } = await import('./usages.mjs');
    cache.usages = await openUsages({ root: cache.root, dir: cache.dir, on: cache.on, version: cache.version });
  }
  return cache.usages;
}

/** The hash of a file's text now, or null when it is not there. @param {Cache} cache @param {string} rel */
function hashNow(cache, rel) {
  if (!cache.hashes.has(rel)) {
    let h = null;
    try { h = sha1(readFileSync(join(cache.root, rel), 'utf8')); } catch { h = null; }
    cache.hashes.set(rel, h);
  }
  return cache.hashes.get(rel) ?? null;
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
  /** @type {{ lint: boolean, mode: string, sidecars: import('./machine.mjs').Machine[], facts?: any, usages?: any, deps?: string[] }} */
  const options = { lint, mode: extra.mode ?? cache.mode, sidecars: extra.sidecars ?? [] };
  if (!cache.on) {
    if (lint) { options.facts = await factsOf(cache); if (PROPS) options.usages = await usagesOf(cache); }
    const r = await analyzeFile(file, text, options);
    return { machines: r.machines.map(slim), findings: finish(r.findings), entry: null };
  }
  const bound = options.sidecars.map(s => `${s.file}\0${s.text ?? ''}`).join('\0');
  const key = sha1(`${cache.version}\0${cache.configHash}\0${file}\0${text}\0${bound}`);
  const path = join(cache.dir, `${key}.json`);
  if (existsSync(path)) {
    let hit = null;
    try { hit = JSON.parse(readFileSync(path, 'utf8')); } catch { hit = null; }
    // spec 21.2: a finding may stand on other files (an imported helper, a tsconfig); when one of them changed, read again
    const fresh = !hit?.deps || Object.entries(hit.deps).every(([rel, h]) => hashNow(cache, rel) === h);
    if (hit && hit.hash === key && (hit.lint || !lint) && fresh) return { machines: hit.machines, findings: hit.findings, entry: key };
  }
  if (lint) { options.facts = await factsOf(cache); if (PROPS) options.usages = await usagesOf(cache); }
  const r = await analyzeFile(file, text, options);
  /** @type {{ findings: any[], hash: string, lint: boolean, machines: Slim[], deps?: Record<string, string | null> }} */
  const value = { findings: finish(r.findings), hash: key, lint, machines: r.machines.map(slim) };
  if (r.deps?.length) value.deps = Object.fromEntries(r.deps.map(rel => [rel, hashNow(cache, rel)]));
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
