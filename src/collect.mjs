// @ts-check
// Shared by `check` and the queries: the sidecars of the repo, the code files to analyse, and one pass over them that puts
// each code file together with the sidecars bound to it (spec 13.6). Orphan sidecars (no sound binding) add their own findings.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { includeMatcher, withMachines } from './config.mjs';
import { loadSidecars, byCode } from './sidecar.mjs';
import { analyzeCached, slim } from './cache.mjs';
import { finish } from './findings.mjs';

/** @typedef {import('./machine.mjs').Machine} Machine */
/** @typedef {{ root: string, config: { include: string[], exclude: string[], mode: string }, cache: import('./cache.mjs').Cache, log: import('./log.mjs').Log }} Env */

/** Every sidecar, grouped by the code file it binds; `orphans` have no sound binding. @param {Env} env */
export async function loadAll(env) {
  const included = await includeMatcher(env.config);
  const sidecars = await loadSidecars(env.root, env.config, included);
  return { included, sidecars, codeMap: byCode(sidecars), orphans: sidecars.filter(s => !s.code) };
}

/**
 * The code files a whole-repo run reads for machines: those whose text has `@machine`, plus those a sidecar binds.
 * @param {string} root @param {string[]} files every included file @param {Map<string, Machine[]>} codeMap
 */
export function filesWithMachines(root, files, codeMap) {
  const set = new Set(withMachines(root, files).map(f => f.file));
  for (const f of codeMap.keys()) if (files.includes(f)) set.add(f);
  return [...set].sort();
}

/**
 * @param {Env} env
 * @param {{ files: string[], lint: boolean, codeMap: Map<string, Machine[]>, orphans: Machine[] }} o
 * @returns {Promise<{ machines: import('./cache.mjs').Slim[], findings: any[], entries: Map<string, string | null>, covered: string[] }>}
 */
export async function collect(env, { files, lint, codeMap, orphans }) {
  /** @type {import('./cache.mjs').Slim[]} */
  const machines = [];
  /** @type {any[]} */
  const findings = [];
  /** @type {Map<string, string | null>} */
  const entries = new Map();
  /** @type {string[]} */
  const covered = [];
  for (const file of files) {
    const text = readFileSync(join(env.root, file), 'utf8');
    const sidecars = codeMap.get(file) ?? [];
    const result = await analyzeCached(env.cache, file, text, lint, { mode: env.config.mode, sidecars });
    machines.push(...result.machines);
    findings.push(...result.findings);
    entries.set(file, result.entry);
    covered.push(file, ...sidecars.map(s => s.file));
  }
  for (const m of orphans) {
    machines.push(slim(m));
    findings.push(...finish(m.findings));
    covered.push(m.file);
  }
  return { machines, findings, entries, covered: [...new Set(covered)] };
}
