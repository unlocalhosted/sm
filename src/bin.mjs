#!/usr/bin/env node
// @ts-check
// `sm`: the state oracle's command line (spec section 5). All answers are sorted JSON on stdout.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { UsageError, BASELINE, IGNORED, findRoot, loadConfig, discover, includeMatcher, relPath, readBaseline, readIgnored } from './config.mjs';
import { sortFindings, cmp } from './findings.mjs';
import { openCache, analyzeCached, readIndex, writeIndex, cachedTable, clearCache } from './cache.mjs';
import { openLog, asked, machineChanged, flush } from './log.mjs';
import { tableDiff, summarize } from './diff.mjs';
import { collect, loadAll, filesWithMachines } from './collect.mjs';
import { textOf, github, sarif } from './format.mjs';

const VALUE_FLAGS = new Set(['--why', '--root', '--baseline', '--changed-since', '--format', '--plan', '--dir', '--url', '--only', '--out', '--prover', '--done', '--skip', '--note', '--known', '--asked', '--answer', '--reviewed', '--timeout']);
// `sm record -- <command…>`: what follows `--` is the test command, read as it is
const BOOL_FLAGS = new Set(['--tables', '--no-cache', '--no-log', '--advice', '--staged', '--allow-growth', '--hook', '--no-baseline', '--no-prove', '--write', '--check', '--stage', '--claude', '--git', '--ci', '--text', '--headed', '--trace', '--remove', '--keep']);
const COMMANDS = ['list', 'show', 'on', 'paths', 'gaps', 'check', 'diff', 'baseline', 'cache', 'prove', 'conform', 'draft', 'coverage', 'affected', 'contract', 'reach', 'sync', 'init', 'fault', 'ignore', 'onboard', 'record'];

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

const HELP = `sm finds the state machines in your code and the state bugs in them.

Start:
  sm onboard                 the setup as steps for your coding agent: where it stands, what to do and judge next,
                             and the only questions to ask you (tell your agent: "run npx sm onboard and follow it")
  sm init [--claude] [--git] [--ci]   write .state/: the config, the baseline, the hooks (--tables: a saved table
                                      per machine too; without it sm drafts them in memory on every run)

Check:
  sm check [files…]          the bugs, with a fix (--text to read, --advice for advice, --no-baseline for all);
                             works before init too: sm's defaults, nothing written
  sm sync [files…]           bring the tables in .state/machines/ up to date with the code
  sm draft <file>            the table a file's code implies (--write to save it)
  sm prove [machine…]        try every order of events against the tables
  sm fault run               run the built page with each request failed, slowed or doubled

Read the tables:
  sm list                    every machine
  sm show <id>               one machine's table
  sm on <id> <state> <event> where an event takes a state
  sm paths <id> <state>      the shortest way to a state
  sm gaps [id]               what a table leaves open
  sm contract <file>         what the machines in a file may do, before an edit
  sm reach <id…>             the way into every state, and how the code takes each step
  sm diff <ref> [files…]     machines changed since a commit
  sm coverage                which edges no test takes
  sm affected                which tests a change needs
  sm conform                 a recorded run checked against the tables
  sm record [-- <command>]   run the tests once with every table recorded (in a copy; your files are not changed)

Keep:
  sm baseline write|show     today's findings as known debt
  sm ignore <key> --why <r>  dismiss one finding, with the reason (no key: the list; --remove to take one back)
  sm cache clear             forget what was read

Every command answers in JSON. sm --version prints the version.
`;

const FORMATS = ['text', 'github', 'sarif', 'json'];

/** The output form a run asked for; `--text` is the older spelling of `--format text`. @param {Record<string, string | boolean>} flags */
function formatOf(flags) {
  const format = typeof flags.format === 'string' ? flags.format : flags.text ? 'text' : 'json';
  if (!FORMATS.includes(format)) throw new UsageError('bad-flag', `--format is one of ${FORMATS.join(', ')}, not \`${format}\`.`);
  return format;
}

/** Where sm's root sits inside its git repository ("" at the top, "packages/app/" below it), so annotations name repository paths. @param {string} root */
function repoPrefix(root) {
  try { return execFileSync('git', ['rev-parse', '--show-prefix'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; }
}

/** @typedef {import('./cache.mjs').Slim} Slim */
/** @typedef {{ root: string, config: { include: string[], exclude: string[], mode: string }, cache: import('./cache.mjs').Cache, log: import('./log.mjs').Log }} Env */

/**
 * Every machine in `include` and in `.state/machines/`, with the per-file findings (format, graph; lint too when a cached
 * `check` served the file). `invalid` groups the format findings by the file they are in (a code file or a sidecar).
 * @param {Env} env
 */
async function loadMachines(env, opts = {}) {
  const files = await discover(env.root, env.config);
  const { codeMap, orphans, sidecars } = await loadAll(env);
  const { machines, findings, entries } = await collect(env, { files: filesWithMachines(env.root, files, codeMap), lint: false, codeMap, orphans });
  /** @type {Map<string, any[]>} */
  const invalid = new Map();
  // Error-level format findings only: a config-bound machine's advisory token note (13.3) does not make its sidecar invalid.
  for (const f of findings) if ((f.rule.startsWith('sm/machine-') || f.rule === 'sm/parse') && f.level === 'error') invalid.set(f.file, [...(invalid.get(f.file) ?? []), f]);
  for (const [file, list] of invalid) invalid.set(file, sortFindings(list));
  duplicateIds(machines, invalid);
  // spec 25: the machines with no saved table, drafted as \`check\` drafts them, for the commands that read machines; marked
  // \`drafted\` and placed at their code (they have no file of their own), and never put in the index
  if (opts.drafts) {
    const { repoDrafts } = await import('./virtual.mjs');
    // \`drafts\` may name the files to draft in (one file's contract), or be \`true\` for all of them
    for (const m of await repoDrafts(env, Array.isArray(opts.drafts) ? files.filter(f => /** @type {string[]} */ (opts.drafts).includes(f)) : files, codeMap, [...machines.map(x => x.id), ...sidecars.map(x => x.name)])) machines.push(/** @type {any} */ ({ ...m, file: m.code, drafted: true }));
  }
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
    if (!m.canonical || !m.hash || !m.code) continue;
    const entry = entries.get(m.code);   // the index names the code file: analysing it (with its sidecars) yields the machine
    if (!entry) continue;
    const was = old[m.id];
    if (was && was.hash !== m.hash) {
      const table = cachedTable(env.cache, was, m.id);
      machineChanged(env.log, m, table ? summarize(tableDiff(table, m.canonical)) : `table changed (${was.hash.slice(0, 8)} → ${m.hash.slice(0, 8)})`);
    }
    next[m.id] = { entry, file: m.code, hash: m.hash };
  }
  writeIndex(env.cache, next);
}

/** @param {Slim[]} machines @param {string} id */
function machineById(machines, id) {
  const valid = machines.filter(m => m.canonical);
  const m = valid.find(m => m.id === id);
  if (!m) {
    // a codebase can have hundreds once tables are drafted (spec 25): the nearest names, then the count
    const near = valid.map(x => x.id).filter(x => x.includes(id) || id.includes(x) || x.split('-')[0] === id.split('-')[0]).slice(0, 10);
    const ids = valid.length <= 30 ? valid.map(x => x.id).join(', ') : `${(near.length ? near : valid.slice(0, 10).map(x => x.id)).join(', ')} and ${valid.length - (near.length || 10)} more (\`sm list\` shows them all)`;
    throw new UsageError('unknown-machine', `No machine \`${id}\`. Machines: ${ids || '(none)'}.`);
  }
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
      const { codeMap } = await loadAll(env);   // a handful of small files; the machine may be declared in one of them
      const result = await analyzeCached(env.cache, hit.file, readFileSync(abs, 'utf8'), false, { mode: env.config.mode, sidecars: codeMap.get(hit.file) ?? [] });
      const m = result.machines.find(x => x.id === id && x.canonical);
      if (m) {
        updateIndex(env, result.machines, new Map([[hit.file, result.entry]]), false);
        return m;
      }
    }
  }
  const { machines, entries } = await loadMachines(env);
  updateIndex(env, machines, entries, true);
  if (machines.some(m => m.canonical && m.id === id)) return machineById(machines, id);
  // not a saved table: one drafted in memory (spec 25)
  const all = await loadMachines(env, { drafts: true });
  return machineById(all.machines, id);
}

/**
 * `sm check --hook` (spec 8.1): Claude Code's PostToolUse JSON arrives on stdin; the edited file is checked alone, with the
 * baseline. Error-level findings go to stderr with exit 2 (the hook contract: Claude sees stderr after a tool ran); a clean
 * file, a file outside `include`, or input that names no file is silence and exit 0. Stdout stays empty.
 * @param {Env} env @param {string} cwd @param {Record<string, string | boolean>} flags @param {typeof import('./check.mjs').check} check
 */
async function hook(env, cwd, flags, check) {
  /** @type {any} */
  let input = null;
  try { input = JSON.parse(readFileSync(0, 'utf8')); } catch { /* not JSON: nothing to check */ }
  const file = input?.tool_input?.file_path;
  if (typeof file !== 'string' || !file) return 0;
  // a hook never stands in the way because sm itself failed: it says so in a line and lets the edit stand
  try {
    const rel = relPath(env.root, cwd, file);
    // an edit outside this project is not sm's to check: silence, as for any file outside \`include\`
    if (rel === '..' || rel.startsWith('../') || /^([a-zA-Z]:)?\//.test(rel)) return 0;
    const { staged, 'changed-since': since, ...own } = flags;   // the hook names its one file; git selection does not apply
    // spec 22: where sync keeps the tables, an edit's tables follow it before it is checked
    let kept = '';
    const { GENERATED, sync } = await import('./sync.mjs');
    if (existsSync(join(env.root, GENERATED)) && (await includeMatcher(env.config))(rel)) {
      const { actions } = await sync({ env, cwd, files: [rel], flags: {}, check, helpers: { includeMatcher, relPath, statSync, updateIndex } });
      if (actions.length) kept = syncText(actions);
    }
    const { answer, replaced } = await check({ env, cwd, files: [file], flags: own, includeMatcher, relPath, statSync, updateIndex });
    // spec 19.3: what the edit changed in behaviour, said before any finding
    const changed = await behaviourOf(env, cwd, file);
    // spec 22.3: the findings this edit brought, against the file as committed; the ones that were there before are
    // counted, not listed, so an agent fixes what it did and is not sent after old debt
    const before = await committedKeys(env, rel, own);
    const errors = answer.findings.filter((/** @type {any} */ f) => f.level === 'error');
    // a stale-answer stands for the late-answer the committed file already had (spec 22.5): it was there before
    const mine = before ? errors.filter((/** @type {any} */ f) => !takeKey(before, f.key) && !(replaced?.get(f.key) ?? []).some((/** @type {string} */ k) => takeKey(before, k))) : errors;
    const old = errors.length - mine.length;
    const context = [changed, kept, old ? `${old} finding${old > 1 ? 's were' : ' was'} already in ${rel} before this edit (not yours; \`sm check ${rel}\` lists them).` : ''].filter(Boolean).join('\n\n');
    if (!mine.length) {
      if (context) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: context } }) + '\n');
      return 0;
    }
    process.stderr.write((context ? context + '\n\n' : '') + textOf(mine, `Your edit to ${rel} brought ${mine.length} finding${mine.length > 1 ? 's' : ''}:`));
    return 2;
  } catch (error) {
    process.stderr.write(`sm could not check this edit (${String(/** @type {any} */ (error)?.message ?? error).split('\n')[0]}); the edit stands.\n`);
    return 0;
  }
}

/** The error keys of the file as committed, analysed alone, as a multiset (key without its ordinal → count), or null with no HEAD. @param {Env} env @param {string} rel */
async function committedKeys(env, rel, flags = {}) {
  let text;
  try { text = execFileSync('git', ['show', `HEAD:./${rel}`], { cwd: env.root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 << 20 }); } catch { return existsSyncHead(env.root) ? new Map() : null; }
  // the file as committed is read beside the tables committed with it (their own findings were there before the edit)
  const { sidecarsAt, byCode } = await import('./sidecar.mjs');
  const headSidecars = await sidecarsAt(env.root, 'HEAD', await includeMatcher(env.config), env.config.mode);
  let { findings } = await analyzeCached(env.cache, rel, text, true, { mode: env.config.mode, sidecars: byCode(headSidecars).get(rel) ?? [] });
  /** @type {Map<string, number>} */
  const out = new Map();
  // at the project's own levels (spec 24.2), as the check of the edit is
  const levels = /** @type {Record<string, string>} */ ({ 'sm/implicit-machine': 'off', ...(env.config.rules ?? {}) });
  // spec 25: the committed file's drafted tables, proved as a check proves them: their races were there before the edit,
  // and a late-answer the model cleared there was not
  // (with \`--no-prove\` the check of the edit proves nothing, so neither does this)
  const { committedStale } = await import('./virtual.mjs');
  // the file as committed is read beside the tables committed with it: a table saved since (\`sm draft --write\`) does not
  // hide the race the committed code had
  const { sidecars } = await loadAll(env);
  // a table committed and since deleted (or renamed) is drafted at HEAD too: its race is then keyed as the draft that
  // reports it now
  const kept = headSidecars.filter(h => sidecars.some(s => s.name === h.name));
  const head = flags['no-prove'] ? { stale: [], kept: [] }
    : await committedStale(env, rel, text, byCode(kept), [...(await loadMachines(env)).machines.map(m => m.id), ...sidecars.map(s => s.name), ...headSidecars.map(s => s.name)], typeof flags.prover === 'string' ? { prover: flags.prover } : {});
  // a value whose table was saved since: its committed race is now the saved table's (keyed by the table)
  for (const s of sidecars) {
    const c = /** @type {any} */ (s.canonical);
    if (!c || s.code !== rel || headSidecars.some(h => h.name === s.name)) continue;
    const names = c.field ? [c.field] : (c.flags ?? []);
    const drafted = `sm/stale-answer|${rel}|${c.function ?? c.owner ?? 'module'}|${c.tag ? `${names.join(',')}:${c.tag}` : names.join(',')}`;
    if (head.stale.includes(drafted)) head.stale.push(`sm/stale-answer|${s.file}|machine:${s.name}|${s.name}`);
  }
  findings = findings.filter((/** @type {any} */ f) => f.rule !== 'sm/late-answer' || !head.kept.some(k => k.lines.includes(f.line) && k.names.includes(f.key.split('|')[3])));
  for (const f of findings) if ((levels[f.rule] ?? f.level) === 'error') { const k = f.key.replace(/\|\d+$/, ''); out.set(k, (out.get(k) ?? 0) + 1); }
  if ((levels['sm/stale-answer'] ?? 'error') === 'error') for (const k of head.stale) out.set(k, (out.get(k) ?? 0) + 1);
  return out;
}
/** A repository with a HEAD: a file missing from it is new, so all its findings are the edit's. @param {string} root */
function existsSyncHead(root) {
  try { execFileSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: root, stdio: 'ignore' }); return true; } catch { return false; }
}
/** Takes one of a key from the multiset; false when none was left. @param {Map<string, number>} keys @param {string} key */
function takeKey(keys, key) {
  const k = key.replace(/\|\d+$/, '');
  const n = keys.get(k) ?? 0;
  if (!n) return false;
  keys.set(k, n - 1);
  return true;
}

/** The change in behaviour an edit made to the tables of one file, against HEAD (spec 19.3), or null. @param {Env} env @param {string} cwd @param {string} file */
async function behaviourOf(env, cwd, file) {
  try {
    const { diffMachines } = await import('./diff.mjs');
    const { behaviour } = await import('./contract.mjs');
    const rel = relPath(env.root, cwd, file);
    const diffs = await diffMachines({
      root: env.root, ref: 'HEAD', files: [rel], included: await includeMatcher(env.config),
      working: async () => { const r = await loadMachines(env); return r.machines; },
      analyze: (f, text) => analyzeCached(env.cache, f, text, false),
    });
    // spec 25.5: what the edit did to the file's drafted machines too
    const { draftedDiff } = await import('./virtual.mjs');
    diffs.push(...await draftedDiff(env, 'HEAD', [rel], await includeMatcher(env.config), new Set(diffs.map(d => d.id))));
    return behaviour(diffs);
  } catch { return null; }   // no git, no HEAD: the findings still stand on their own
}

/**
 * `sm contract <file>` and `sm contract --hook` (spec 19.3): the machines a file holds, their tables, promises and links,
 * for an agent about to edit it. The hook form reads Claude Code's PostToolUse JSON (after a Read) and answers with the
 * contract as context, or silence for a file with no machine.
 * @param {Env} env @param {string} cwd @param {string[]} args @param {Record<string, string | boolean>} flags
 */
async function contract(env, cwd, args, flags) {
  let target = args[0];
  if (flags.hook) {
    /** @type {any} */
    let input = null;
    try { input = JSON.parse(readFileSync(0, 'utf8')); } catch { /* not JSON */ }
    target = input?.tool_input?.file_path;
    if (typeof target !== 'string' || !target) return 0;
  }
  if (!target) throw new UsageError('bad-args', '`contract` needs a file: sm contract <file> (spec 19.3).');
  const rel = relPath(env.root, cwd, target);
  // spec 25: the file's drafted machines too, so an agent reads what its code already does before editing it
  let { machines } = await loadMachines(env, { drafts: [rel] });
  // a drafted id is numbered across the repo: when the file has one, draft them all so the ids are the ones \`sm on\`
  // and \`sm show\` use (drafts are cached per file, so this reads, but rarely drafts)
  if (machines.some(m => /** @type {any} */ (m).drafted)) machines = (await loadMachines(env, { drafts: true })).machines;
  const systems = await systemsOf(env, machines);
  const { contractOf } = await import('./contract.mjs');
  const c = contractOf(rel, /** @type {any} */ (machines), /** @type {any} */ (systems));
  if (flags.hook) {
    if (c) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: c.text } }) + '\n');
    return 0;
  }
  emit({ command: 'contract', file: rel, machines: c?.machines ?? [], schema: 1, systems: c?.systems ?? [], text: c?.text ?? null });
  return 0;
}

/**
 * `sm baseline write [--allow-growth]` and `sm baseline show` (spec 5.1, 8.2). `write` runs a full `check` with no baseline
 * and no log (bookkeeping, not a check), keeps the error-level keys, and refuses to grow an existing file unless told to.
 * @param {Env} env @param {string} cwd @param {string[]} args @param {Record<string, string | boolean>} flags
 */
async function baseline(env, cwd, args, flags) {
  const path = join(env.root, BASELINE);
  const old = existsSync(path) ? readBaseline(path) : null;
  if (args[0] === 'show') {
    if (!old) throw new UsageError('no-baseline', `No ${BASELINE}. Write it with \`sm baseline write\`.`);
    emit({ command: 'baseline', keys: old, path: BASELINE, schema: 1 });
    return 0;
  }
  if (args[0] !== 'write') throw new UsageError('unknown-command', 'Unknown baseline command. Commands: baseline write, baseline show.');
  const { check } = await import('./check.mjs');
  const quiet = { ...env, log: openLog(env.root, false) };
  const { answer } = await check({ env: quiet, cwd, files: [], flags: { 'no-baseline': true, 'no-cache': flags['no-cache'] ?? false, ...(typeof flags.prover === 'string' ? { prover: flags.prover } : {}) }, includeMatcher, relPath, statSync, updateIndex });
  const keys = [...new Set(answer.findings.filter(f => f.level === 'error').map(f => f.key))].sort(cmp);
  const added = old ? keys.filter(k => !old.includes(k)) : keys;
  const removed = old ? old.filter(k => !keys.includes(k)) : [];
  if (old && added.length && !flags['allow-growth']) {
    emit({ error: { code: 'baseline-growth', message: `${BASELINE} would grow by ${added.length} key(s); fix them, or pass --allow-growth to accept them as debt.`, new: added }, schema: 1 });
    return 1;
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, render({ keys, schema: 1 }));
  emit({ action: 'write', added, command: 'baseline', count: keys.length, path: BASELINE, removed, schema: 1 });
  return 0;
}

/**
 * `sm draft [files…] [--write]` (spec 18.5): the sidecar each machine with no table already implies. Without files, every
 * included file. `--write` writes them under `.state/machines/`, never over an existing file.
 * @param {any} env @param {string} cwd @param {string[]} args @param {Record<string, string | boolean>} flags
 */
async function draft(env, cwd, args, flags) {
  const { draftFile } = await import('./draft.mjs');
  const files = args.length ? args.map(a => relPath(env.root, cwd, a)).sort(cmp) : await discover(env.root, env.config);
  const dir = join(env.root, '.state/machines');
  const { readdirSync } = await import('node:fs');
  const existing = existsSync(dir) ? readdirSync(dir).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)) : [];
  const taken = new Set(existing);
  const { codeMap } = await loadAll(env);
  const drafts = [];
  const skipped = [];
  for (const file of files) {
    const path = join(env.root, file);
    if (!existsSync(path)) throw new UsageError('no-such-file', `\`${file}\` does not exist.`);
    const r = await draftFile(file, readFileSync(path, 'utf8'), env.config.mode, taken, codeMap.get(file) ?? []);
    drafts.push(...r.drafts);
    skipped.push(...r.skipped);
  }
  const written = [];
  if (flags.write) {
    mkdirSync(dir, { recursive: true });
    for (const d of drafts) {
      const target = join(env.root, d.sidecar);
      if (existsSync(target)) { skipped.push({ file: d.file, machine: d.id, reason: `${d.sidecar} exists; it is never overwritten.` }); continue; }
      writeFileSync(target, JSON.stringify(d.table, null, 2) + '\n');
      written.push(d.sidecar);
    }
  }
  emit({ command: 'draft', drafts, schema: 1, skipped, written });
  return 0;
}

/** The code files a git selection names: staged (`--staged`) or changed since a ref. @param {string} root @param {Record<string, string | boolean>} flags */
function gitFiles(root, flags) {
  if (!flags.staged && typeof flags['changed-since'] !== 'string') return [];
  const args = flags.staged ? ['diff', '--name-only', '--cached', '--diff-filter=d'] : ['diff', '--name-only', String(flags['changed-since'])];
  try { return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\n').filter(Boolean); } catch { return []; }
}

/**
 * `sm sync [files…] [--staged] [--check] [--stage] [--hook]` (spec 22): keep the side-loaded tables in step with the code.
 * `--check` writes nothing and exits 1 when something would change (for CI); `--stage` adds what it wrote to git's index
 * (for a pre-commit hook); `--hook` reads Claude Code's PostToolUse JSON and syncs the edited file, saying what it did.
 * @param {Env} env @param {string} cwd @param {string[]} args @param {Record<string, string | boolean>} flags
 */
async function syncCommand(env, cwd, args, flags) {
  const { sync } = await import('./sync.mjs');
  const { check } = await import('./check.mjs');
  let files = args.map(a => relPath(env.root, cwd, a));
  if (flags.hook) {
    /** @type {any} */
    let input = null;
    try { input = JSON.parse(readFileSync(0, 'utf8')); } catch { /* not JSON */ }
    const f = input?.tool_input?.file_path;
    if (typeof f !== 'string' || !f) return 0;
    files = [relPath(env.root, cwd, f)];
  }
  files.push(...gitFiles(env.root, flags));
  const included = await includeMatcher(env.config);
  files = [...new Set(files)].filter(f => included(f)).sort(cmp);
  if ((flags.hook || flags.staged) && !files.length) { if (!flags.hook) emit({ actions: [], command: 'sync', schema: 1 }); return 0; }
  const { actions, changed } = await sync({ env, cwd, files, flags, check, helpers: { includeMatcher, relPath, statSync, updateIndex } });
  if (flags.hook) {
    if (actions.length) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: syncText(actions) } }) + '\n');
    return 0;
  }
  const failed = Boolean(flags.check && changed);
  const github_ = formatOf(flags) === 'github';
  if (!github_) emit({ actions, command: 'sync', schema: 1 });
  if (failed) {
    // the JSON is for tools; this is for the person whose CI just went red
    const n = actions.length;
    const say = `${n} state table${n === 1 ? ' is' : 's are'} behind the code. Run \`sm sync\` and commit .state/. (A new sm version can redraft every generated table once.)`;
    if (github_) process.stdout.write(`::error::${say.replace(/%/g, '%25').replace(/\n/g, '%0A')}\n${syncText(actions)}\n`);
    else process.stderr.write(`sm: ${say}\n`);
  }
  return failed ? 1 : 0;
}

/** What sync did, in lines an agent reads. @param {{ id: string, action: string, file?: string, from?: any, to?: any, why?: string }[]} actions */
export function syncText(actions) {
  const said = (/** @type {any} */ b) => b ? `${b.file} ${b.function ? `${b.function}()` : b.owner}` : '';
  return ['sm kept the state tables (.state/machines) in step with your edit; commit them with it:',
    ...actions.map(a => a.action === 'moved' ? `- ${a.id}: moved, now bound to ${said(a.to)}`
      : a.action === 'updated' ? `- ${a.id}: updated to follow the code`
      : a.action === 'drafted' ? `- ${a.id}: drafted for a new machine in ${a.file}`
      : a.action === 'removed' ? `- ${a.id}: removed, ${a.why}`
      : `- ${a.id}: orphaned, ${a.why}`)].join('\n');
}

// the repository's own sm, never a package named `sm` from the registry (`npx sm` would fetch someone else's tool)
const RUN = './node_modules/.bin/sm';
const SOURCES = ['src', 'app', 'apps', 'lib', 'packages', 'pages', 'components', 'client', 'server'];
const EXCLUDE = ['**/*.d.ts', '**/node_modules/**', '**/dist/**', '**/build/**', '**/.next/**', '**/coverage/**', '**/*.test.*', '**/*.spec.*',
  '**/*.stories.*', '**/__tests__/**', '**/__mocks__/**', '**/test/**', '**/tests/**', '**/fixtures/**', '**/generated/**', '**/*.min.js'];

/**
 * The top-level folders of `root`, other than the chosen source folders, that hold TS or JS files (searched to any depth,
 * skipping dot-folders and what `EXCLUDE` leaves out), sorted. @param {string} root @param {string[]} chosen
 * @returns {Promise<string[]>}
 */
async function codeFolders(root, chosen) {
  const { readdirSync } = await import('node:fs');
  const skip = new Set(['node_modules', 'dist', 'build', 'coverage', 'test', 'tests', 'fixtures', 'generated', '__tests__', '__mocks__', ...chosen]);
  const hasCode = (/** @type {string} */ dir, /** @type {number} */ depth) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return false; }
    for (const e of entries) {
      if (e.isDirectory()) { if (!e.name.startsWith('.') && !skip.has(e.name) && depth < 6 && hasCode(join(dir, e.name), depth + 1)) return true; }
      else if (/\.(tsx?|jsx?|mjs|cjs)$/.test(e.name) && !/\.d\.ts$|\.(test|spec|stories|min)\./.test(e.name)) return true;
    }
    return false;
  };
  return readdirSync(root, { withFileTypes: true })
    .filter(e => e.isDirectory() && !e.name.startsWith('.') && !skip.has(e.name) && hasCode(join(root, e.name), 0))
    .map(e => e.name).sort(cmp);
}

/**
 * `sm init [--claude] [--git] [--ci]` (spec 22.1): onboard a codebase without editing a line of its code. Writes
 * `.state/config.json` (the source folders it finds), generates a table for every machine `check` reports (`sync`),
 * records today's findings as the baseline so only new ones fail, and writes the hook scripts under `.state/hooks/`.
 * Each flag wires one of them where it runs, never over a file that is there: `--claude` merges the edit hook into
 * `.claude/settings.json`, `--git` installs the pre-commit hook (or says the line to add to husky or lefthook), `--ci`
 * writes a GitHub workflow.
 * @param {string} cwd @param {Record<string, string | boolean>} flags
 */
async function initCommand(cwd, flags) {
  // a folder named with --root is the root as given; without one, the repository's top (or this folder)
  let root = typeof flags.root === 'string' ? resolve(cwd, flags.root) : cwd;
  if (!existsSync(root) || !statSync(root).isDirectory()) throw new UsageError('bad-root', `No folder at ${root}.`);
  if (typeof flags.root !== 'string') try { root = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { /* not a repository */ }
  const steps = [];
  /** @type {string[]} */
  let skipped = [];
  const configPath = join(root, '.state/config.json');
  if (!existsSync(configPath)) {
    const dirs = SOURCES.filter(d => existsSync(join(root, d)));
    const include = dirs.length ? dirs.map(d => `${d}/**/*.{ts,tsx,js,jsx,mjs,cjs}`) : ['**/*.{ts,tsx,js,jsx,mjs,cjs}'];
    // with a list of source folders chosen, name the other folders that hold code: they are not read
    skipped = dirs.length ? await codeFolders(root, dirs) : [];
    mkdirSync(join(root, '.state'), { recursive: true });
    writeFileSync(configPath, render({ exclude: EXCLUDE, include, mode: 'config', schema: 1 }));
    steps.push({ step: 'config', path: '.state/config.json', include, skipped });
  } else steps.push({ step: 'config', path: '.state/config.json', kept: true });
  const config = loadConfig(root);
  /** @type {Env} */
  const env = { root, config, cache: openCache(root, config, !flags['no-cache']), log: openLog(root, false) };
  const started = Date.now();
  const { sync } = await import('./sync.mjs');
  const { check } = await import('./check.mjs');
  const helpers = { includeMatcher, relPath, statSync, updateIndex };
  // spec 25: sm drafts each machine's table in memory on every run; saved tables are written only when asked (--tables)
  if (flags.tables) {
    const { actions } = await sync({ env, cwd: root, files: [], flags: { tables: true }, check, helpers });
    steps.push({ step: 'tables', generated: actions.filter(a => a.action === 'drafted').length, path: '.state/machines/', ms: Date.now() - started });
  } else steps.push({ step: 'tables', generated: 0, inMemory: true });
  // today's findings are the baseline: a team starts from where it is, and only what is new fails
  const t1 = Date.now();
  const base = join(root, BASELINE);
  /** @type {{ key: string, rule: string, file: string, line: number, message: string }[]} */
  let found = [];
  if (!existsSync(base)) {
    const { answer } = await check({ env, cwd: root, files: [], flags: { 'no-baseline': true }, ...helpers });
    const errors = answer.findings.filter((/** @type {any} */ f) => f.level === 'error');
    const keys = [...new Set(errors.map((/** @type {any} */ f) => f.key))].sort(cmp);
    writeFileSync(base, render({ keys, schema: 1 }));
    // spec 24.1: what was found is shown before it is filed as known, so the first run is a list of bugs, not a count
    /** @type {Record<string, number>} */
    const byRule = {};
    for (const f of errors) byRule[f.rule] = (byRule[f.rule] ?? 0) + 1;
    // a value with no table yet is news, not a bug: listed after the bugs
    const late = (/** @type {any} */ f) => Number(f.rule === 'sm/implicit-machine');
    found = [...errors].sort((a, b) => late(a) - late(b)).map((/** @type {any} */ f) => ({ key: f.key, rule: f.rule, file: f.file, line: f.line, message: f.message }));
    steps.push({ step: 'baseline', path: BASELINE, known: keys.length, byRule, ms: Date.now() - t1 });
  } else steps.push({ step: 'baseline', path: BASELINE, kept: true });
  // the hook scripts, in sm's own folder
  const hooks = join(root, '.state/hooks');
  mkdirSync(hooks, { recursive: true });
  const preCommit = `#!/bin/sh
# sm (spec 22.2): keep the state tables in step with the staged code, add them to the commit, then check what is staged.
# A failure of sm itself never blocks the commit; findings that are new do.
cd "$(git rev-parse --show-toplevel)" || exit 0
if [ ! -x ${RUN} ]; then echo "sm: not installed here (npm i -D @unlocalhosted/sm); the commit goes ahead" >&2; exit 0; fi
${RUN} sync --staged --stage > /dev/null 2>&1 || echo "sm: sync could not run; the commit goes ahead" >&2
out=$(${RUN} check --staged --text --no-log 2>&1)
status=$?
if [ $status -eq 1 ]; then printf '%s\\n' "$out" >&2; exit 1; fi
[ $status -ne 0 ] && echo "sm: check could not run; the commit goes ahead" >&2
exit 0
`;
  writeFileSync(join(hooks, 'pre-commit'), preCommit, { mode: 0o755 });
  const claudeHooks = { hooks: { PostToolUse: [
    { matcher: 'Edit|Write|MultiEdit', hooks: [{ type: 'command', command: `${RUN} check --hook` }] },
    { matcher: 'Read', hooks: [{ type: 'command', command: `${RUN} contract --hook` }] },
  ] } };
  writeFileSync(join(hooks, 'claude-settings.json'), render(claudeHooks));
  const workflow = `name: sm
on: [pull_request]
jobs:
  state:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0   # the diff step below needs the base branch
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npm ci
      # the tables must be in step with the code (an edit made without the hooks shows here)
      - run: ${RUN} sync --check --format github
      # new findings fail, and show on the changed lines of the pull request; the ones in .state/baseline.json do not
      - run: ${RUN} check --format github --no-log
      # what the change did to each state table, in words, on the run's summary page
      - run: ${RUN} diff origin/\${{ github.base_ref }} --text >> "$GITHUB_STEP_SUMMARY"
        if: always()
`;
  writeFileSync(join(hooks, 'github-workflow.yml'), workflow);
  steps.push({ step: 'hooks', path: '.state/hooks/', files: ['pre-commit', 'claude-settings.json', 'github-workflow.yml'] });
  // the cache and the log are this machine's, never the repository's
  const ignore = join(root, '.state/.gitignore');
  if (!existsSync(ignore)) writeFileSync(ignore, 'cache/\nmodels/\nlog.jsonl*\nopen.json\nfault/last.json\nfault/runs/\n');
  // wiring, only where asked and never over what is there
  if (flags.claude) steps.push(wireClaude(root, claudeHooks));
  if (flags.git) steps.push(wireGit(root));
  if (flags.ci) {
    const wf = join(root, '.github/workflows/sm.yml');
    if (existsSync(wf)) steps.push({ step: 'ci', path: '.github/workflows/sm.yml', kept: true });
    else { mkdirSync(dirname(wf), { recursive: true }); writeFileSync(wf, workflow); steps.push({ step: 'ci', path: '.github/workflows/sm.yml', written: true }); }
  }
  const next = [
    ...(found.length ? [`${found.length} finding${found.length > 1 ? 's' : ''} (${found.length > 50 ? 'the first 50 are' : found.length > 1 ? 'all are' : 'it is'} in \`found\`, with its key) ${found.length > 1 ? 'are' : 'is'} filed in ${BASELINE} as known, so only new ones fail. Read them with \`sm check --no-baseline --text\`; fix one, or dismiss it with \`sm ignore <key> --why "<reason>"\`.`] : []),
    'For a coding agent: `npx sm onboard --text` lists the setup steps that need judgement (deciding each finding, saving and judging tables, trying failures in a browser) and what to ask the person.',
    ...(flags.claude ? [] : ['Agents: merge .state/hooks/claude-settings.json into .claude/settings.json, or run `sm init --claude`.']),
    ...(flags.git ? [] : ['Commits: run `sm init --git`, or add `sh .state/hooks/pre-commit` to your husky or lefthook pre-commit.']),
    ...(flags.ci ? [] : ['CI: copy .state/hooks/github-workflow.yml to .github/workflows/, or run `sm init --ci`.']),
    ...(skipped.length ? [`Not read: ${skipped.map(d => `${d}/`).join(', ')}. Add them to \`include\` in .state/config.json if they hold source.`] : []),
    `Commit .state/: the config, the baseline and the hooks${flags.tables ? ', the tables and generated.json' : ''} (its cache, models and log are ignored).`,
  ];
  emit({ command: 'init', found: found.slice(0, 50), next, root, schema: 1, steps });
  return 0;
}

/**
 * `sm onboard` (spec 26): where the setup stands and the next step, for the agent doing it. Works before `init`.
 * @param {string} cwd @param {Record<string, string | boolean>} flags
 */
async function onboardCommand(cwd, flags) {
  const { onboard, onboardText } = await import('./onboard.mjs');
  let root = typeof flags.root === 'string' ? resolve(cwd, flags.root) : cwd;
  if (typeof flags.root !== 'string') try { root = findRoot(cwd); } catch {
    try { root = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { /* not a repository */ }
  }
  const initialised = existsSync(join(root, '.state/config.json'));
  /** @type {Env | null} */
  let env = null;
  const envOf = () => {
    if (env) return env;
    const config = loadConfig(root);
    env = { root, config, cache: openCache(root, config, !flags['no-cache']), log: openLog(root, false) };
    return env;
  };
  const helpers = { includeMatcher, relPath, statSync, updateIndex };
  const a = await onboard({
    root, initialised, flags,
    findings: async () => {
      const { check } = await import('./check.mjs');
      const { answer } = await check({ env: envOf(), cwd: root, files: [], flags: { 'no-baseline': true, advice: true }, ...helpers });
      return answer.findings;
    },
    skippedFolders: async () => {
      const tops = [...new Set(envOf().config.include.map((/** @type {string} */ g) => g.split('/')[0]).filter((/** @type {string} */ d) => !/[*{]/.test(d)))];
      return tops.length ? codeFolders(root, tops) : [];
    },
    machines: async () => (await loadMachines(envOf(), { drafts: true })).machines.filter(m => m.canonical).map(m => {
      const c = /** @type {any} */ (m.canonical);
      return { id: m.id, code: m.code, file: m.file, line: m.line, drafted: !!(/** @type {any} */ (m).drafted), states: c.states.map((/** @type {any} */ s) => s.name), flights: [...new Set(c.states.map((/** @type {any} */ s) => s.flight).filter(Boolean))] };
    }),
  });
  if (formatOf(flags) === 'text') process.stdout.write(onboardText(a)); else emit(a);
  return 0;
}

/** Merges sm's hooks into `.claude/settings.json`, keeping every hook that is there. @param {string} root @param {any} ours */
function wireClaude(root, ours) {
  const path = join(root, '.claude/settings.json');
  /** @type {any} */
  let settings = {};
  if (existsSync(path)) {
    try { settings = JSON.parse(readFileSync(path, 'utf8')); } catch { return { step: 'claude', path: '.claude/settings.json', kept: true, why: 'it is not JSON; merge .state/hooks/claude-settings.json by hand' }; }
  }
  settings.hooks ??= {};
  settings.hooks.PostToolUse ??= [];
  let added = 0;
  for (const h of ours.hooks.PostToolUse) {
    const there = settings.hooks.PostToolUse.some((/** @type {any} */ x) => (x.hooks ?? []).some((/** @type {any} */ y) => y.command === h.hooks[0].command));
    if (!there) { settings.hooks.PostToolUse.push(h); added++; }
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(settings, null, 2) + '\n');
  return { step: 'claude', path: '.claude/settings.json', added };
}

/** Installs the pre-commit hook where git runs it, unless a hook manager or an existing hook owns it. @param {string} root */
function wireGit(root) {
  let hooksPath = '';
  try { hooksPath = execFileSync('git', ['config', 'core.hooksPath'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { /* unset */ }
  const line = 'sh .state/hooks/pre-commit';
  if (hooksPath || existsSync(join(root, '.husky')) || existsSync(join(root, 'lefthook.yml'))) {
    return { step: 'git', kept: true, why: `a hook manager runs this repository's hooks (${hooksPath || (existsSync(join(root, '.husky')) ? '.husky' : 'lefthook.yml')}); add \`${line}\` to its pre-commit` };
  }
  let gitDir = '';
  try { gitDir = execFileSync('git', ['rev-parse', '--git-path', 'hooks'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return { step: 'git', kept: true, why: 'not a git repository' }; }
  const target = join(root, gitDir, 'pre-commit');
  if (existsSync(target)) {
    if (readFileSync(target, 'utf8').includes(line)) return { step: 'git', path: target, kept: true, why: 'already installed' };
    return { step: 'git', path: target, kept: true, why: `a pre-commit hook is there; add \`${line}\` to it` };
  }
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, `#!/bin/sh\n${line}\n`, { mode: 0o755 });
  return { step: 'git', path: target, written: true };
}

/**
 * `sm fault run|replay` (spec 23). It needs no `.state/config.json`, and its modules (and Playwright) load only here.
 * @param {string[]} args @param {Record<string, string | boolean>} flags @param {string} cwd
 */
async function faultCommand(args, flags, cwd) {
  const format = formatOf(flags);
  const { fault } = await import('./fault/index.mjs');
  const { code, answer } = await fault(args, flags, cwd);
  if (answer.command === 'fault scrub') { if (format === 'text') process.stdout.write(`sm fault scrub: ${answer.said}${answer.leaks.length ? `\n  Still there: ${answer.leaks.join('; ')}` : ''}\n`); else emit(answer); return code; }
  const findings = answer.findings;
  if (format === 'text') {
    const shown = findings.map((/** @type {any} */ f) => ({ ...f, fix: `${f.fix}\n  Replay: ${f.runtime.replay}` }));
    const idle = answer.probes.filter((/** @type {any} */ p) => p.status === 'not-run'), ran = answer.probes.length - idle.length;
    if (idle.length) process.stdout.write(`sm fault: ${idle.length} of ${answer.probes.length} probe${answer.probes.length > 1 ? 's' : ''} did not run, so ${idle.length > 1 ? 'they were' : 'it was'} not checked:\n${idle.map((/** @type {any} */ p) => `  not-run  ${p.name}: ${p.reason}\n`).join('')}\n`);
    process.stdout.write(shown.length ? textOf(shown, `sm fault: ${shown.length} finding${shown.length > 1 ? 's' : ''} from ${answer.probes.length} probe${answer.probes.length > 1 ? 's' : ''}:`) : ran ? `sm fault: no findings from ${ran} probe${ran === 1 ? '' : 's'}${idle.length ? ' that ran' : ''}.\n` : '');
  } else if (format === 'github') {
    for (const p of answer.probes) if (p.status === 'not-run') process.stdout.write(`::error title=sm fault: a probe did not run::${String(`${p.name}: ${p.reason}`).replace(/%/g, '%25').replace(/\r?\n/g, '%0A')}\n`);
    process.stdout.write(github(findings, { prefix: repoPrefix(cwd), list: `${RUN} fault run --format text` }));
  }
  else if (format === 'sarif') emit(sarif(findings, JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version, { prefix: repoPrefix(cwd) }));
  else emit(answer);
  return code;
}

/** @param {string[]} argv */
async function main(argv) {
  // for a person at a prompt: plain text, not JSON (every command still answers in JSON)
  if (['--version', '-v', 'version'].includes(argv[0] ?? '')) {
    process.stdout.write(`${JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version}\n`);
    return 0;
  }
  if (!argv.length || ['--help', '-h', 'help'].includes(argv[0])) { process.stdout.write(HELP); return 0; }
  const dd = argv.indexOf('--');
  const { positional, flags } = parseArgs(dd === -1 ? argv : argv.slice(0, dd));
  const [command, ...args] = positional;
  if (!command || !COMMANDS.includes(command)) throw new UsageError('unknown-command', `Unknown command \`${command ?? ''}\`. Commands: ${COMMANDS.join(', ')}.`);
  const cwd = process.cwd();
  if (command === 'init') return initCommand(cwd, flags);
  if (command === 'fault') return faultCommand(args, flags, cwd);
  if (command === 'onboard') return onboardCommand(cwd, flags);
  let root;
  try { root = findRoot(cwd, typeof flags.root === 'string' ? flags.root : undefined); } catch (error) {
    // spec 24.1: a check before \`sm init\` runs on sm's defaults and writes nothing, so the first run shows bugs
    if (command !== 'check' || /** @type {any} */ (error).code !== 'no-config' || flags.hook) throw error;
    return setupless(cwd, args, flags, argv);
  }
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

/**
 * Spec 24.1: \`sm check\` where there is no .state/config.json. The root is the repository (or the folder named with
 * --root, or this one); the files read are its source folders, as \`init\` would choose them, or every code file when
 * files are named. Nothing is written: no cache, no log, no index, and models go to the system's temporary folder.
 * @param {string} cwd @param {string[]} args @param {Record<string, string | boolean>} flags @param {string[]} argv
 */
async function setupless(cwd, args, flags, argv) {
  let root = typeof flags.root === 'string' ? resolve(cwd, flags.root) : cwd;
  if (!existsSync(root) || !statSync(root).isDirectory()) throw new UsageError('bad-root', `No folder at ${root}.`);
  if (typeof flags.root !== 'string') try { root = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { /* not a repository */ }
  const dirs = SOURCES.filter(d => existsSync(join(root, d)));
  const all = ['**/*.{ts,tsx,js,jsx,mjs,cjs}'];
  const include = args.length || flags.staged || flags['changed-since'] || !dirs.length ? all : dirs.map(d => `${d}/**/*.{ts,tsx,js,jsx,mjs,cjs}`);
  const config = { include, exclude: EXCLUDE, mode: /** @type {'both'} */ ('both'), calls: {}, prover: 'everystate', rules: {} };
  /** @type {Env} */
  // models and their verdicts go to a folder of this run's own, removed after it: two runs never share one
  const scratch = mkdtempSync(join(tmpdir(), 'sm-'));
  const env = /** @type {any} */ ({ root, config, cache: openCache(root, config, false), log: openLog(root, false), setupless: true, models: join(scratch, 'models') });
  try { return await run(env, 'check', args, flags, cwd, argv); } finally { rmSync(scratch, { recursive: true, force: true }); }
}

/**
 * \`sm ignore\` (spec 24.3): dismiss one finding with its reason, in .state/ignored.json. With no key, the list; with
 * --remove, the finding comes back. A key must be one \`sm check\` reports today, so a typo never hides nothing.
 * @param {Env} env @param {string} cwd @param {string[]} args @param {Record<string, string | boolean>} flags
 */
async function ignore(env, cwd, args, flags) {
  const path = join(env.root, IGNORED);
  const list = readIgnored(env.root);
  const write = (/** @type {typeof list} */ next) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, render({ ignored: [...next].sort((a, b) => cmp(a.key, b.key)), schema: 1 }));
  };
  if (!args.length) {
    if (flags.remove || typeof flags.why === 'string') throw new UsageError('bad-args', `\`sm ignore${flags.remove ? ' --remove' : ''}\` needs the key of a finding.`);
    emit({ command: 'ignore', ignored: [...list].sort((a, b) => cmp(a.key, b.key)), path: IGNORED, schema: 1 });
    return 0;
  }
  args = [...new Set(args)];
  if (flags.remove) {
    const gone = list.filter(x => !args.includes(x.key));
    const missing = args.filter(k => !list.some(x => x.key === k));
    if (missing.length) throw new UsageError('unknown-finding', `Not in ${IGNORED}: ${missing.join(', ')}.`);
    write(gone);
    emit({ command: 'ignore', path: IGNORED, removed: args, schema: 1 });
    return 0;
  }
  if (typeof flags.why !== 'string' || !flags.why.trim()) throw new UsageError('bad-flag', '`sm ignore` needs the reason: --why "<why this is not a bug>". It stays beside the key for the next reader.');
  const { check } = await import('./check.mjs');
  const quiet = { ...env, log: openLog(env.root, false) };
  // the run that reports the key: the same checker and settings the person ran, every finding, the list not applied
  const pass = Object.fromEntries(['prover', 'no-prove', 'no-cache'].filter(k => flags[k] !== undefined).map(k => [k, flags[k]]));
  const { answer, replaced } = await check({ env: { ...quiet, raw: true }, cwd, files: [], flags: { ...pass, 'no-baseline': true, advice: true }, includeMatcher, relPath, statSync, updateIndex });
  const known = new Set([...answer.findings.map((/** @type {any} */ f) => f.key), ...[...replaced.values()].flat(), ...list.map(x => x.key)]);
  const unknown = args.filter(k => !known.has(k));
  if (unknown.length) throw new UsageError('unknown-finding', `\`sm check\` reports no finding with the key ${unknown.map(k => `\`${k}\``).join(', ')}. Copy the key from \`sm check --no-baseline --advice\`.`);
  const at = new Date().toISOString().slice(0, 10);
  // a stale-answer dismissed takes the late-answer it stands for with it, so a run without the model keeps it dismissed
  const keys = [...new Set([...args, ...args.flatMap(k => replaced.get(k) ?? [])])];
  // the line of code each one is about, so the dismissal follows it and never lands on another finding of its kind
  const byKey = new Map(answer.findings.map((/** @type {any} */ f) => [f.key, f]));
  // (a late-answer a stale-answer stands for is not in this run's list: it keeps its exact key)
  const codeOf = (/** @type {string} */ k) => { const f = byKey.get(k); if (!f) return {}; try { return { code: (readFileSync(join(env.root, f.file), 'utf8').split('\n')[f.line - 1] ?? '').trim() }; } catch { return {}; } };
  write([...list.filter(x => !keys.includes(x.key)), ...keys.map(key => ({ key, why: String(flags.why).trim(), at, ...codeOf(key) }))]);
  emit({ command: 'ignore', added: args, path: IGNORED, schema: 1 });
  return 0;
}

/**
 * Spec 27: the tests run once, every table recorded; then what they took is read against the tables (coverage) and
 * checked step by step (conform), and the gist is kept in `.state/runs/last.json` for `sm onboard`.
 * @param {Env} env @param {string} cwd @param {string[]} argv @param {Record<string, string | boolean>} flags
 */
async function recordCommand(env, cwd, argv, flags) {
  const { root } = env;
  const { record, defaultCommand, tablesId, inside, RUNS, LAST } = await import('./record.mjs');
  const dd = argv.indexOf('--');
  const tests = dd === -1 ? defaultCommand(root) : argv.slice(dd + 1);
  if (!tests?.length) throw new UsageError('no-tests', 'No test command: package.json has no `test` script. Name it after `--`: sm record -- npx vitest run');
  if (!inside(root, cwd)) throw new UsageError('bad-root', 'Run `sm record` from inside the project.');
  const { machines, entries } = await loadMachines(env);
  updateIndex(env, machines, entries, true);
  const valid = machines.filter(m => m.canonical);
  if (!valid.length) throw new UsageError('no-tables', 'There is no table to record: save one first (`sm draft <file> --write`).');
  const { codeMap } = await loadAll(env);
  /** @type {Map<string, any[]>} */
  const files = new Map();
  for (const m of valid) if (m.code) files.set(m.code, codeMap.get(m.code) ?? []);
  const minutes = typeof flags.timeout === 'string' ? Number(flags.timeout) : 30;
  if (!(minutes > 0)) throw new UsageError('bad-flag', '`--timeout` is a number of minutes.');
  const r = await record({ root, cwd, command: tests, files, keep: !!flags.keep, minutes });
  const { readRuns, conform } = await import('./conform.mjs');
  const { coverage } = await import('./coverage.mjs');
  const { runs, bad, writes, unmapped } = readRuns([readFileSync(join(root, RUNS), 'utf8')], valid);
  const systems = await systemsOf(env, machines);
  const cov = coverage(/** @type {any} */ (valid), systems, runs);
  // runs that took the same steps are checked once (a suite reloads the same page many times)
  /** @type {Map<string, any[]>} */
  const same = new Map();
  for (const [run, steps] of runs) { const sig = steps.map(s => `${s.m}|${s.inst}|${s.from}|${s.ev}|${s.to}|${s.tick}`).join(';'); same.set(sig, [...(same.get(sig) ?? []), run]); }
  const once = new Map([...same.values()].map(list => [list[0], /** @type {any[]} */ (runs.get(list[0]))]));
  const repeats = new Map([...same.values()].map(list => [list[0], list.length]));
  const checked = once.size ? await conform(root, machines, systems, once) : [];
  // one entry per way a run and a table disagree, however many runs took it
  /** @type {Map<string, any>} */
  const differs = new Map();
  for (const x of checked) for (const c of x.checks) {
    if (c.status !== 'differs' && c.status !== 'error') continue;
    // a key a shell takes unquoted: the machine, then each step as state.event.state
    const said = (/** @type {string} */ x) => { const m = /^(.*?): (.*) --(.*)--> (.*)$/.exec(x); return m ? `${m[2]}.${m[3] === '(no move)' ? 'none' : m[3]}.${m[4]}` : 'start'; };
    const key = `conform:${c.id}:${c.step ? c.step.map(said).join(',') : c.status}`.replace(/[^\w.:,@/-]/g, '_');
    const n = repeats.get(x.run) ?? 1;
    const had = differs.get(key);
    if (had) { had.runs += n; continue; }
    differs.set(key, { key, id: c.id, file: c.file, step: c.step, before: c.before?.slice(-3), why: c.why ?? c.message, fix: c.fix, runs: n });
  }
  const machinesOut = cov.machines.map(m => ({ id: m.id, file: m.file, recorded: r.recorded.includes(m.id), edges: m.edges, taken: m.taken,
    untaken: m.untaken.map((/** @type {any} */ e) => `${e.from} --${e.event}--> ${e.to}`), offTable: m.offTable.length,
    ...(unmapped.get(m.id) ? { unmapped: unmapped.get(m.id) } : {}) }));
  // a table of flags is wrapped, but its writes are not read as moves yet (27.2)
  const flagged = new Set(valid.filter(m => /** @type {any} */ (m.canonical).flags?.length).map(m => m.id));
  r.recorded = r.recorded.filter(id => !flagged.has(id));
  const recordedIds = new Set(r.recorded);
  const last = {
    at: new Date().toISOString(), tests: tests.join(' '), exit: r.exit, ...(r.timedOut ? { timedOut: true } : {}), seconds: r.seconds,
    tables: tablesId(root, valid), steps: [...runs.values()].reduce((n, s) => n + s.length, 0), runs: runs.size, writes,
    recorded: r.recorded, notRecorded: valid.map(m => m.id).filter(id => !recordedIds.has(id)).sort(cmp),
    machines: machinesOut, differs: [...differs.values()],
  };
  writeFileSync(join(root, LAST), JSON.stringify(last, null, 2) + '\n');
  emit({ command: 'record', ...last, schema: 1, unreadable: bad, files: r.files, out: RUNS, log: '.state/runs/last.log',
    ...(r.exit ? { testOutput: r.tail } : {}),
    summary: { tables: valid.length, recorded: r.recorded.length, edges: cov.summary.edges, taken: cov.summary.taken, differs: differs.size, testsPassed: r.exit === 0 } });
  return differs.size || r.exit ? 1 : 0;
}

/** The repo's systems, read against its valid machines (spec 16.3). @param {Env} env @param {any[]} machines */
async function systemsOf(env, machines) {
  const { loadSystems } = await import('./systems.mjs');
  // spec 25.1: systems name saved tables only (a drafted id is the run's choice)
  return loadSystems(env.root, machines.filter(m => m.canonical && !m.drafted && !m.virtual).map(m => m.canonical));
}

/** @param {Env} env @param {string} command @param {string[]} args @param {Record<string, string | boolean>} flags @param {string} cwd @param {string[]} argv */
async function run(env, command, args, flags, cwd, argv) {
  const { summary, on, paths } = await import('./graph.mjs');
  const { root, config } = env;
  if (command === 'list') {
    asked(env.log, argv, null);
    const { machines, invalid, entries } = await loadMachines(env, { drafts: true });
    updateIndex(env, machines.filter(m => !(/** @type {any} */ (m).drafted)), entries, true);
    emit({
      command, schema: 1,
      machines: machines.filter(m => m.canonical).map(m => ({ ...summary(/** @type {any} */ (m.canonical)), code: m.code, file: m.file, form: m.form, line: m.line, promises: (m.canonical?.promises ?? []).map(p => p.name), ...(/** @type {any} */ (m).drafted ? { drafted: true } : {}) })),
      systems: (await systemsOf(env, machines)).map(s => ({ id: s.id, file: s.file, about: s.about, machines: s.machines, links: s.links.length, promises: s.promises.map(p => p.name), valid: s.valid, findings: s.findings.length })),
      invalid: [...invalid].sort((a, b) => cmp(a[0], b[0])).map(([file, findings]) => ({ file, findings })),
    });
    return 0;
  }
  if (command === 'gaps') {
    asked(env.log, argv, args[0] ?? null);
    const { machines, findings, entries } = await loadMachines(env);
    updateIndex(env, machines, entries, true);
    let ids = machines.filter(m => m.canonical).map(m => m.id);
    if (args[0] && !machines.some(m => m.canonical && m.id === args[0])) {
      // a drafted machine (spec 25) has no gaps of its own to report: what its draft leaves open is \`sm draft\`'s to say
      const drafted = (await loadMachines(env, { drafts: true })).machines.find(m => m.canonical && m.id === args[0]);
      if (drafted) throw new UsageError('unknown-machine', `\`${args[0]}\` has no saved table: sm drafts it from ${drafted.code} on each run. \`sm draft ${drafted.code}\` says what that draft leaves open, and \`--write\` saves it.`);
    }
    if (args[0]) ids = [machineById(machines, args[0]).id];
    const graph = sortFindings(findings.filter(f => f.rule.startsWith('sm/graph-') && ids.includes(f.machine)));
    emit({ command, findings: graph, schema: 1 });
    return graph.length ? 1 : 0;
  }
  if (command === 'show' && args[0]) {
    // a system by its id (spec 16.3): what it puts together, how, and what it promises
    const { machines } = await loadMachines(env);
    const sys = (await systemsOf(env, machines)).find(s => s.id === args[0]);
    if (sys && !machines.some(m => m.canonical && m.id === args[0])) {
      asked(env.log, argv, args[0]);
      emit({ command, schema: 1, system: { id: sys.id, file: sys.file, about: sys.about, bound: sys.bound, machines: sys.machines, links: sys.links.map(({ line, ...l }) => l), promises: sys.promises, valid: sys.valid, findings: sys.findings } });
      return 0;
    }
  }
  if (command === 'show' || command === 'on' || command === 'paths') {
    asked(env.log, argv, args[0] ?? null);
    if (!args[0]) {
      const { machines } = await loadMachines(env, { drafts: true });
      throw new UsageError('unknown-machine', `\`${command}\` needs a machine id. Machines: ${machines.filter(m => m.canonical).map(m => m.id).join(', ') || '(none)'}.`);
    }
    const m = await oneMachine(env, args[0]);
    const c = /** @type {import('./machine.mjs').Canonical} */ (m.canonical);
    if (command === 'show') { emit({ command, machine: { ...c, code: m.code, file: m.file, line: m.line, ...(/** @type {any} */ (m).drafted ? { drafted: true } : {}) }, schema: 1 }); return 0; }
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
    if (flags.hook) return hook(env, cwd, flags, check);
    const { code, answer } = await check({ env, cwd, files: args, flags, includeMatcher, relPath, statSync, updateIndex });
    const format = formatOf(flags);
    // advice is listed when it was asked for; when it was not, the count still says it is there ("no findings" over
    // advice the JSON carried read as a clean file)
    const shown = answer.findings.filter((/** @type {any} */ f) => f.level === 'error' || (flags.advice && f.level === 'advice'));
    const advice = flags.advice ? 0 : answer.findings.filter((/** @type {any} */ f) => f.level === 'advice').length;
    const notes = [answer.suppressed ? `${answer.suppressed} known, in the baseline` : '', answer.ignored ? `${answer.ignored} dismissed, in ${IGNORED}` : '', advice ? `${advice} advice, listed with --advice` : ''].filter(Boolean);
    const known = notes.length ? ` (${notes.join('; ')})` : '';
    const first = env.setupless ? 'sm: no .state/ here, so this ran on sm\'s defaults and wrote nothing. `sm init` keeps a baseline and the hooks.\n' : '';
    if (format === 'text') {
      process.stdout.write(first + (shown.length ? textOf(shown, `sm: ${shown.length} finding${shown.length > 1 ? 's' : ''}${known}:`) : `sm: no findings${known}.\n`));
      return code;
    }
    if (format === 'github') {
      process.stdout.write(github(answer.findings, { prefix: repoPrefix(env.root), list: `${RUN} check --text --no-log`, suppressed: answer.suppressed }));
      return code;
    }
    if (format === 'sarif') {
      const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
      emit(sarif(answer.findings, version, { prefix: repoPrefix(env.root) }));
      return code;
    }
    // spec 24.4: an agent reads the errors; advice is counted (summary.advice) and listed only when asked for
    emit(flags.advice ? answer : { ...answer, findings: shown, adviceHidden: advice });
    return code;
  }
  if (command === 'baseline') return baseline(env, cwd, args, flags);
  if (command === 'ignore') return ignore(env, cwd, args, flags);
  if (command === 'prove') {
    asked(env.log, argv, args[0] ?? null);
    const { machines: saved, entries } = await loadMachines(env);
    updateIndex(env, saved, entries, true);
    // spec 25: the machines with no saved table too, drafted in memory as \`check\` drafts them
    const { repoDrafts } = await import('./virtual.mjs');
    const { codeMap, sidecars } = await loadAll(env);
    // only when asked for every machine, or for one no saved table has
    const savedSystems = args.length ? await systemsOf(env, saved) : [];
    const want = !args.length || args.some(id => !saved.some(m => m.canonical && m.id === id) && !savedSystems.some(s => s.id === id));
    const machines = want ? [...saved, ...await repoDrafts(env, await discover(root, env.config), codeMap, [...saved.map(m => m.id), ...sidecars.map(x => x.name)], { flightsOnly: !args.length })] : saved;
    const systems = await systemsOf(env, machines);
    for (const id of args) if (!machines.some(m => m.canonical && m.id === id) && !systems.some(s => s.id === id)) {
      throw new UsageError('unknown-machine', `No machine or system \`${id}\`. Machines: ${machines.filter(m => m.canonical).map(m => m.id).join(', ') || '(none)'}. Systems: ${systems.map(s => s.id).join(', ') || '(none)'}.`);
    }
    const { prove } = await import('./tla.mjs');
    const results = await prove(root, machines, args, systems, { prover: typeof flags.prover === 'string' ? flags.prover : env.config.prover, cache: !flags['no-cache'] });
    const count = (/** @type {string} */ st) => results.flatMap(r => r.checks ?? []).filter(c => c.status === st).length;
    const failed = results.filter(r => r.status === 'broken' || r.status === 'error' || r.status === 'invalid');
    emit({ command, prover: typeof flags.prover === 'string' ? flags.prover : env.config.prover, results, schema: 1, summary: { checked: results.filter(r => r.status !== 'skipped').length, kept: count('kept'), broken: count('broken'), errors: count('error'), invalid: results.filter(r => r.status === 'invalid').length } });
    return failed.length ? 1 : 0;
  }
  if (command === 'draft') return draft(env, cwd, args, flags);
  if (command === 'sync') return syncCommand(env, cwd, args, flags);
  if (command === 'contract') return contract(env, cwd, args, flags);
  if (command === 'reach') {
    asked(env.log, argv, null);
    if (!args.length) throw new UsageError('bad-args', '`reach` needs machines: sm reach <machine…> (spec 20).');
    const { machines } = await loadMachines(env, { drafts: true });
    const { reach } = await import('./reach.mjs');
    const out = [];
    for (const id of args) {
      const m = machines.find(x => x.id === id && x.canonical);
      if (!m) throw new UsageError('unknown-machine', `No machine \`${id}\`.`);
      const code = /** @type {string} */ (m.code);
      const read = (/** @type {string} */ f) => { try { return readFileSync(join(root, f), 'utf8'); } catch { return null; } };
      out.push(await reach(m.canonical, code, readFileSync(join(root, code), 'utf8'), read));
    }
    emit({ command, machines: out, schema: 1 });
    return 0;
  }
  if (command === 'affected') {
    asked(env.log, argv, null);
    if (args.length < 2) throw new UsageError('bad-args', '`affected` needs a ref and the recorded runs: sm affected <ref> <runs.jsonl…> (spec 19.2).');
    const [ref, ...files] = args;
    const texts = files.map(f => { try { return readFileSync(f, 'utf8'); } catch { throw new UsageError('bad-args', `Cannot read ${f}.`); } });
    const { git } = await import('./diff.mjs');
    const lines = (/** @type {string} */ t) => t.split('\n').map(x => x.trim()).filter(Boolean);
    // tracked files only: a run is of a commit, and an untracked file is in none (it is never in a bundle or CI checkout)
    const changed = lines(git(root, ['diff', '--name-only', ref, '--'])).sort(cmp);
    const { machines, entries } = await loadMachines(env);
    updateIndex(env, machines, entries, true);
    const systems = await systemsOf(env, machines);
    const { readRuns } = await import('./conform.mjs');
    const { affected, readLoads } = await import('./coverage.mjs');
    const { runs, bad } = readRuns(texts);
    const isTest = (/** @type {string} */ f) => /(^|\/)[^/]+\.(test|spec)\.[cm]?[jt]sx?$/.test(f);
    const result = affected(changed, machines.filter(m => m.canonical), systems, runs, isTest, readLoads(texts));
    emit({ command, ref, changed, ...result, schema: 1, unreadable: bad });
    return 0;
  }
  if (command === 'coverage') {
    asked(env.log, argv, null);
    const files = args.length ? args : existsSync(join(root, '.state/runs/last.jsonl')) ? [join(root, '.state/runs/last.jsonl')] : [];
    if (!files.length) throw new UsageError('bad-args', '`coverage` needs a recorded run: `sm record` makes one, or name the files: sm coverage <runs.jsonl…> (spec 19.1).');
    const texts = files.map(f => { try { return readFileSync(f, 'utf8'); } catch { throw new UsageError('bad-args', `Cannot read ${f}.`); } });
    const { machines, entries } = await loadMachines(env);
    updateIndex(env, machines, entries, true);
    const systems = await systemsOf(env, machines);
    const { readRuns } = await import('./conform.mjs');
    const { coverage } = await import('./coverage.mjs');
    const valid = machines.filter(m => m.canonical);
    const { runs, bad } = readRuns(texts, valid);
    const result = coverage(valid, systems, runs);
    emit({ command, ...result, schema: 1, summary: { ...result.summary, unreadable: bad } });
    return 0;
  }
  if (command === 'record') {
    asked(env.log, argv, null);
    return recordCommand(env, cwd, argv, flags);
  }
  if (command === 'conform') {
    asked(env.log, argv, null);
    const files = args.length ? args : existsSync(join(root, '.state/runs/last.jsonl')) ? [join(root, '.state/runs/last.jsonl')] : [];
    if (!files.length) throw new UsageError('bad-args', '`conform` needs a recorded run: `sm record` makes one, or name the files: sm conform <runs.jsonl…> (spec 17).');
    // a recorded run is checked step by step with everystate; no other checker replays runs
    if (typeof flags.prover === 'string' && flags.prover !== 'everystate') throw new UsageError('bad-prover', `\`sm conform\` checks recorded runs with everystate only; \`--prover ${flags.prover}\` is for \`sm prove\` and \`sm check\`.`);
    const texts = files.map(f => { try { return readFileSync(f, 'utf8'); } catch { throw new UsageError('bad-args', `Cannot read ${f}.`); } });
    const { machines, entries } = await loadMachines(env);
    updateIndex(env, machines, entries, true);
    const systems = await systemsOf(env, machines);
    const { readRuns, conform } = await import('./conform.mjs');
    const { runs, bad } = readRuns(texts, machines.filter(m => m.canonical));
    const results = await conform(root, machines, systems, runs);
    const all = results.flatMap(r => r.checks);
    const count = (/** @type {string} */ st) => all.filter(c => c.status === st).length;
    emit({ command, prover: 'everystate', results, schema: 1, summary: { runs: results.length, steps: results.reduce((n, r) => n + r.steps, 0), conforms: count('conforms'), differs: count('differs'), unchecked: count('unchecked'), errors: count('error'), unreadable: bad } });
    return count('differs') || count('error') ? 1 : 0;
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
    // spec 25.5: the machines with no saved table, drafted at the ref and now, in the files the change touched
    const { draftedDiff } = await import('./virtual.mjs');
    machines.push(...await draftedDiff(env, args[0], files, included, new Set(machines.map(m => m.id))));
    machines.sort((a, b) => cmp(a.id, b.id));
    if (flags.text) {
      // one paragraph per table the range changed, for a job summary
      const { behaviour } = await import('./contract.mjs');
      const said = behaviour(machines);
      process.stdout.write(said ? said.replace(/^sm: what this edit changed in behaviour, against HEAD:/, `sm: what this change did to the state tables, against ${args[0]}:`).replace(/\n(?!$)/g, '\n\n') + '\n' : `sm: no state table changed against ${args[0]}.\n`);
      return 0;
    }
    emit({ command, machines, ref: args[0], schema: 1 });
    return 0;
  }
  return 0;
}

main(process.argv.slice(2)).then(
  code => { process.exitCode = code; },
  error => {
    if (process.argv.includes('--hook')) {
      // The hook contract: any exit but 0 and 2 is a non-blocking notice carrying the first line of stderr, so the error is
      // one line there (the edit stands; the person sees why the oracle did not run) and stdout stays empty.
      const code = error instanceof UsageError ? error.code : 'internal';
      process.stderr.write(JSON.stringify({ error: { code, message: error?.message ?? String(error) }, schema: 1 }) + '\n');
      process.exitCode = 1;
      return;
    }
    if (error instanceof UsageError) {
      emit({ error: { code: error.code, message: error.message, ...error.extra }, schema: 1 });
      process.exitCode = 2;
    } else {
      emit({ error: { code: 'internal', message: error?.stack ?? String(error) }, schema: 1 });
      process.exitCode = 3;
    }
  },
);
