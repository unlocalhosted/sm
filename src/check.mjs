// @ts-check
// `sm check`: format, graph and lint findings for a set of files (spec 5.1, 5.2, 13.6), through the cache, into the log.
// A target is a code file in `include` or a sidecar under `.state/machines/`; a sidecar target covers the code file it binds.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { UsageError, BASELINE, discover, readBaseline } from './config.mjs';
import { sortFindings, cmp } from './findings.mjs';
import { checked } from './log.mjs';
import { collect, loadAll } from './collect.mjs';
import { isSidecar } from './sidecar.mjs';

/**
 * @param {object} o
 * @param {{ root: string, config: { include: string[], exclude: string[], mode: string }, cache: import('./cache.mjs').Cache, log: import('./log.mjs').Log }} o.env
 * @param {string} o.cwd @param {string[]} o.files @param {Record<string, string | boolean>} o.flags
 * @param {typeof import('./config.mjs').includeMatcher} o.includeMatcher @param {typeof import('./config.mjs').relPath} o.relPath
 * @param {typeof import('node:fs').statSync} o.statSync
 * @param {(env: any, machines: import('./cache.mjs').Slim[], entries: Map<string, string | null>, whole: boolean) => void} o.updateIndex
 */
export async function check({ env, cwd, files, flags, includeMatcher, relPath, statSync, updateIndex }) {
  const { root, config } = env;
  const { included, sidecars, codeMap, orphans } = await loadAll(env);
  /** @type {string[]} */
  let named = files.map(f => relPath(root, cwd, f));
  if (flags.staged || typeof flags['changed-since'] === 'string') {
    const args = flags.staged ? ['diff', '--name-only', '--cached'] : ['diff', '--name-only', String(flags['changed-since'])];
    let out;
    try {
      out = execFileSync('git', args, { cwd: root, env: { ...process.env, LC_ALL: 'C' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      throw new UsageError('bad-ref', `git ${args.join(' ')} failed: ${String(/** @type {any} */ (error).stderr ?? error).trim()}`);
    }
    named.push(...out.split('\n').filter(Boolean));
  }
  named = [...new Set(named)].sort(cmp);
  const isFile = (/** @type {string} */ f) => statSync(join(root, f), { throwIfNoEntry: false })?.isFile();
  const skipped = named.filter(f => !(isSidecar(f) ? sidecars.some(s => s.file === f) : included(f) && isFile(f)));
  const asked = named.filter(f => !skipped.includes(f));
  /** @type {Set<string>} */
  let codeFiles;
  /** @type {import('./machine.mjs').Machine[]} */
  let orphanSet;
  if (named.length) {
    codeFiles = new Set();
    orphanSet = [];
    for (const f of asked) {
      if (!isSidecar(f)) { codeFiles.add(f); continue; }
      const s = /** @type {import('./machine.mjs').Machine} */ (sidecars.find(s => s.file === f));
      if (s.code) codeFiles.add(s.code); else orphanSet.push(s);
    }
  } else {
    codeFiles = new Set(await discover(root, config));
    orphanSet = orphans;
  }
  const { machines, findings, entries, covered } = await collect(env, { files: [...codeFiles].sort(cmp), lint: true, codeMap, orphans: orphanSet });
  if (!named.length) {
    /** @type {Map<string, import('./cache.mjs').Slim[]>} */
    const groups = new Map();
    for (const m of machines) if (m.canonical) groups.set(m.id, [...(groups.get(m.id) ?? []), m]);
    for (const [id, list] of groups) {
      if (list.length < 2) continue;
      for (const m of list) {
        const other = list.find(o => o !== m) ?? m;
        findings.push({
          rule: 'sm/machine-id-duplicate', level: 'error', file: m.file, line: m.line, column: 1, endLine: m.line, endColumn: 1, machine: id,
          key: `sm/machine-id-duplicate|${m.file}|machine:${id}|${id}|1`, message: `Machine id \`${id}\` is also declared in ${other.file}.`, fix: 'Give one of them a new id.',
        });
        m.canonical = null;
      }
    }
  }
  updateIndex(env, machines, entries, !named.length);
  // Spec 15: the machines of the checked files that start flights are model-checked by everystate; a late answer that can
  // move a state it does not belong to is an error at the machine.
  if (!flags['no-prove']) {
    const { prove } = await import('./tla.mjs');
    const flying = machines.filter(m => m.canonical && m.code && codeFiles.has(m.code) && m.canonical.states.some(s => s.flight));
    if (flying.length) {
      for (const r of await prove(root, flying, flying.map(m => m.id))) {
        if (!r.machine || (r.status !== 'invariant' && r.status !== 'error')) continue;
        const m = /** @type {import('./cache.mjs').Slim} */ (flying.find(x => x.id === r.machine));
        const message = r.status === 'invariant'
          ? `A late answer can move \`${r.machine}\` from a state it does not belong to: ${r.story.join('; ')}.`
          : `everystate could not check \`${r.machine}\`: ${r.message ?? 'no result'}.`;
        findings.push({ rule: 'sm/stale-answer', level: 'error', file: m.file, line: m.line, column: 1, endLine: m.line, endColumn: 1, machine: r.machine,
          key: `sm/stale-answer|${m.file}|machine:${r.machine}|${r.machine}|1`, message, fix: r.fix ?? 'Run `sm prove ' + r.machine + '` and read its result.' });
      }
    }
  }
  // The baseline (spec 8.2): `--baseline <path>` names one; otherwise the committed `.state/baseline.json` applies when it
  // exists, so existing debt passes and only new findings fail; `--no-baseline` shows everything.
  let suppressed = 0;
  let kept = findings;
  /** @type {string | null} */
  let baseline = null;
  if (typeof flags.baseline === 'string') {
    if (!existsSync(join(root, flags.baseline))) throw new UsageError('bad-flag', `No baseline at ${flags.baseline}.`);
    baseline = flags.baseline;
  } else if (!flags['no-baseline'] && existsSync(join(root, BASELINE))) baseline = BASELINE;
  if (baseline) {
    const keys = new Set(readBaseline(join(root, baseline), baseline));
    kept = findings.filter(f => { if (keys.has(f.key)) { suppressed++; return false; } return true; });
  }
  if (!flags.advice && flags.advice !== undefined) kept = kept.filter(f => f.level !== 'advice');
  const sorted = sortFindings(kept);
  const targets = named.length ? asked : [...new Set([...codeFiles, ...sidecars.map(s => s.file)])].sort(cmp);
  checked(env.log, covered, sorted);
  const summary = { advice: sorted.filter(f => f.level === 'advice').length, error: sorted.filter(f => f.level === 'error').length };
  return {
    code: summary.error ? 1 : 0,
    answer: { baseline, command: 'check', files: targets, findings: sorted, schema: 1, skipped, suppressed, summary },
  };
}
