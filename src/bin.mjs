#!/usr/bin/env node
// @ts-check
// `sm`: the state oracle's command line (spec section 5). All answers are sorted JSON on stdout.
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { UsageError, findRoot, loadConfig, discover, withMachines, includeMatcher, relPath } from './config.mjs';
import { sortFindings, cmp } from './findings.mjs';
import { openCache, analyzeCached, readIndex, writeIndex, cachedTable, clearCache } from './cache.mjs';
import { openLog, asked, machineChanged, flush } from './log.mjs';
import { tableDiff, summarize } from './diff.mjs';

const VALUE_FLAGS = new Set(['--root', '--baseline', '--changed-since']);
const BOOL_FLAGS = new Set(['--no-cache', '--no-log', '--advice', '--staged', '--allow-growth']);
const COMMANDS = ['list', 'show', 'on', 'paths', 'gaps', 'check', 'diff', 'cache'];

/** @param {string[]} argv */
function parseArgs(argv) {
  /** @type {string[]} */
  const positional = [];
  /** @type {Record<string, string | boolean>} */
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { positional.push(a); continue; }
    const eq = a.indexOf('=');
    const name = eq === -1 ? a : a.slice(0, eq);
    if (VALUE_FLAGS.has(name)) {
      const value = eq === -1 ? argv[++i] : a.slice(eq + 1);
      if (value === undefined) throw new UsageError('bad-flag', `${name} needs a value.`);
      flags[name.slice(2)] = value;
    } else if (BOOL_FLAGS.has(name) && eq === -1) flags[name.slice(2)] = true;
    else throw new UsageError('bad-flag', `Unknown flag ${a}.`);
  }
  return { positional, flags };
}

/** JSON with keys sorted at every level, 2-space indented, trailing newline. @param {unknown} value */
export function render(value) {
  return JSON.stringify(value, (_, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort(cmp).map(k => [k, v[k]])) : v), 2) + '\n';
}

/** @param {unknown} value */
function emit(value) {
  process.stdout.write(render(value));
}

/** @typedef {import('./cache.mjs').Slim} Slim */
/** @typedef {{ root: string, config: { include: string[], exclude: string[] }, cache: import('./cache.mjs').Cache, log: import('./log.mjs').Log }} Env */

/**
 * Every machine in `include`, with the per-file findings (format, graph; lint too when a cached `check` served the file).
 * @param {Env} env
 */
async function loadMachines(env) {
  const files = await discover(env.root, env.config);
  /** @type {Slim[]} */
  const machines = [];
  /** @type {Map<string, any[]>} */
  const invalid = new Map();
  /** @type {any[]} */
  const findings = [];
  /** @type {Map<string, string | null>} */
  const entries = new Map();
  for (const { file, text } of withMachines(env.root, files)) {
    const result = await analyzeCached(env.cache, file, text, false);
    machines.push(...result.machines);
    findings.push(...result.findings);
    entries.set(file, result.entry);
    const format = result.findings.filter(f => f.rule.startsWith('sm/machine-') || f.rule === 'sm/parse');
    if (format.length) invalid.set(file, sortFindings(format));
  }
  duplicateIds(machines, invalid);
  machines.sort((a, b) => cmp(a.id, b.id) || cmp(a.file, b.file) || a.line - b.line);
  return { machines, invalid, findings, entries };
}

/** `sm/machine-id-duplicate` across files (whole-repo runs only). @param {Slim[]} machines @param {Map<string, any[]>} invalid */
export function duplicateIds(machines, invalid) {
  /** @type {Map<string, Slim[]>} */
  const groups = new Map();
  for (const m of machines) if (m.canonical) groups.set(m.id, [...(groups.get(m.id) ?? []), m]);
  for (const [id, list] of groups) {
    if (list.length < 2) continue;
    for (const m of list) {
      const other = list.find(o => o !== m) ?? m;
      const f = {
        rule: 'sm/machine-id-duplicate', level: 'error', file: m.file, line: m.line, column: 1, endLine: m.line, endColumn: 1, machine: id,
        key: `sm/machine-id-duplicate|${m.file}|machine:${id}|${id}|1`, message: `Machine id \`${id}\` is also declared in ${other.file}.`, fix: 'Give one of them a new id.',
      };
      invalid.set(m.file, sortFindings([...(invalid.get(m.file) ?? []), f]));
      m.canonical = null;
    }
  }
}

/**
 * Brings the index up to date with the machines seen and logs `machine-changed` for a table whose hash moved (spec 6.1, 7.3).
 * Whole-repo runs replace the index; a partial run touches only the files it read.
 * @param {Env} env @param {Slim[]} machines @param {Map<string, string | null>} entries file → cache entry @param {boolean} whole
 */
export function updateIndex(env, machines, entries, whole) {
  if (!env.cache.on) return;
  const old = readIndex(env.cache);
  /** @type {Record<string, { entry: string, file: string, hash: string }>} */
  const next = whole ? {} : { ...old };
  if (!whole) for (const [id, e] of Object.entries(old)) if (entries.has(e.file)) delete next[id];
  for (const m of [...machines].sort((a, b) => cmp(a.id, b.id))) {
    if (!m.canonical || !m.hash) continue;
    const entry = entries.get(m.file);
    if (!entry) continue;
    const was = old[m.id];
    if (was && was.hash !== m.hash) {
      const table = cachedTable(env.cache, was, m.id);
      machineChanged(env.log, m, table ? summarize(tableDiff(table, m.canonical)) : `table changed (${was.hash.slice(0, 8)} → ${m.hash.slice(0, 8)})`);
    }
    next[m.id] = { entry, file: m.file, hash: m.hash };
  }
  writeIndex(env.cache, next);
}

/** @param {Slim[]} machines @param {string} id */
function machineById(machines, id) {
  const valid = machines.filter(m => m.canonical);
  const m = valid.find(m => m.id === id);
  if (!m) throw new UsageError('unknown-machine', `No machine \`${id}\`. Machines: ${valid.map(m => m.id).join(', ') || '(none)'}.`);
  return m;
}

/** @param {import('./machine.mjs').Canonical} c @param {string} state */
function requireState(c, state) {
  if (!c.states.some(s => s.name === state)) throw new UsageError('unknown-state', `\`${c.id}\` has no state \`${state}\`. States: ${c.states.map(s => s.name).join(', ')}.`);
}

/**
 * `show`/`on`/`paths` open one file when the index knows where the machine lives (spec 7.3); otherwise the include is scanned.
 * @param {Env} env @param {string} id
 */
async function oneMachine(env, id) {
  const hit = readIndex(env.cache)[id];
  if (hit) {
    const abs = join(env.root, hit.file);
    const included = await includeMatcher(env.config);
    if (included(hit.file) && statSync(abs, { throwIfNoEntry: false })?.isFile()) {
      const result = await analyzeCached(env.cache, hit.file, readFileSync(abs, 'utf8'), false);
      const m = result.machines.find(x => x.id === id && x.canonical);
      if (m) {
        updateIndex(env, result.machines, new Map([[hit.file, result.entry]]), false);
        return m;
      }
    }
  }
  const { machines, entries } = await loadMachines(env);
  updateIndex(env, machines, entries, true);
  return machineById(machines, id);
}

/** @param {string[]} argv */
async function main(argv) {
  const { positional, flags } = parseArgs(argv);
  const [command, ...args] = positional;
  if (!command || !COMMANDS.includes(command)) throw new UsageError('unknown-command', `Unknown command \`${command ?? ''}\`. Commands: ${COMMANDS.join(', ')}.`);
  const cwd = process.cwd();
  const root = findRoot(cwd, typeof flags.root === 'string' ? flags.root : undefined);
  if (command === 'cache') {
    if (args[0] !== 'clear') throw new UsageError('unknown-command', 'Unknown cache command. Commands: cache clear.');
    clearCache(root);
    emit({ command: 'cache', cleared: true, schema: 1 });
    return 0;
  }
  const config = loadConfig(root);
  /** @type {Env} */
  const env = { root, config, cache: openCache(root, config, !flags['no-cache']), log: openLog(root, !flags['no-log']) };
  try {
    return await run(env, command, args, flags, cwd, argv);
  } finally {
    flush(env.log);
  }
}

/** @param {Env} env @param {string} command @param {string[]} args @param {Record<string, string | boolean>} flags @param {string} cwd @param {string[]} argv */
async function run(env, command, args, flags, cwd, argv) {
  const { summary, on, paths } = await import('./graph.mjs');
  const { root, config } = env;
  if (command === 'list') {
    asked(env.log, argv, null);
    const { machines, invalid, entries } = await loadMachines(env);
    updateIndex(env, machines, entries, true);
    emit({
      command, schema: 1,
      machines: machines.filter(m => m.canonical).map(m => ({ ...summary(/** @type {any} */ (m.canonical)), file: m.file, line: m.line })),
      invalid: [...invalid].sort((a, b) => cmp(a[0], b[0])).map(([file, findings]) => ({ file, findings })),
    });
    return 0;
  }
  if (command === 'gaps') {
    asked(env.log, argv, args[0] ?? null);
    const { machines, findings, entries } = await loadMachines(env);
    updateIndex(env, machines, entries, true);
    let ids = machines.filter(m => m.canonical).map(m => m.id);
    if (args[0]) ids = [machineById(machines, args[0]).id];
    const graph = sortFindings(findings.filter(f => f.rule.startsWith('sm/graph-') && ids.includes(f.machine)));
    emit({ command, findings: graph, schema: 1 });
    return graph.length ? 1 : 0;
  }
  if (command === 'show' || command === 'on' || command === 'paths') {
    asked(env.log, argv, args[0] ?? null);
    if (!args[0]) {
      const { machines } = await loadMachines(env);
      throw new UsageError('unknown-machine', `\`${command}\` needs a machine id. Machines: ${machines.filter(m => m.canonical).map(m => m.id).join(', ') || '(none)'}.`);
    }
    const m = await oneMachine(env, args[0]);
    const c = /** @type {import('./machine.mjs').Canonical} */ (m.canonical);
    if (command === 'show') { emit({ command, machine: { ...c, file: m.file, line: m.line }, schema: 1 }); return 0; }
    if (!args[1]) throw new UsageError('unknown-state', `\`${command}\` needs a state. States: ${c.states.map(s => s.name).join(', ')}.`);
    requireState(c, args[1]);
    if (command === 'on') {
      if (args[2] === undefined) throw new UsageError('bad-flag', '`on` needs an event: sm on <id> <state> <event>.');
      const answer = /** @type {{ result: string, to: string | null }} */ (on(c, args[1], args[2]));
      emit({ command, event: args[2], machine: c.id, result: answer.result, state: args[1], to: answer.to, schema: 1 });
      return 0;
    }
    const path = paths(c, args[1]);
    emit({ command, machine: c.id, path, reachable: path !== null, state: args[1], schema: 1 });
    return 0;
  }
  if (command === 'check') {
    const { check } = await import('./check.mjs');
    const { code, answer } = await check({ env, cwd, files: args, flags, includeMatcher, relPath, statSync, updateIndex });
    emit(answer);
    return code;
  }
  if (command === 'diff') {
    asked(env.log, argv, null);
    if (!args[0]) throw new UsageError('bad-ref', '`diff` needs a git ref: sm diff <ref> [files…].');
    const { diffMachines } = await import('./diff.mjs');
    const included = await includeMatcher(config);
    const files = [...new Set(args.slice(1).map(f => relPath(root, cwd, f)))].sort(cmp);
    const machines = await diffMachines({
      root, ref: args[0], files, included,
      working: async () => { const r = await loadMachines(env); updateIndex(env, r.machines, r.entries, true); return r.machines; },
      analyze: (file, text) => analyzeCached(env.cache, file, text, false),
    });
    emit({ command, machines, ref: args[0], schema: 1 });
    return 0;
  }
  return 0;
}

main(process.argv.slice(2)).then(
  code => { process.exitCode = code; },
  error => {
    if (error instanceof UsageError) {
      emit({ error: { code: error.code, message: error.message, ...error.extra }, schema: 1 });
      process.exitCode = 2;
    } else {
      emit({ error: { code: 'internal', message: error?.stack ?? String(error) }, schema: 1 });
      process.exitCode = 3;
    }
  },
);
