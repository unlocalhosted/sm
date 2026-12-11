// @ts-check
// Repo root, `.state/config.json`, and file discovery (spec sections 0 and 7.4).
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';

export class UsageError extends Error {
  /** @param {string} code @param {string} message @param {Record<string, unknown>} [extra] */
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    this.extra = extra;
  }
}

/** The committed debt list (spec 0, 5.1, 8.2): `check` applies it when it exists, `baseline write` regenerates it. */
export const BASELINE = '.state/baseline.json';

/** The sorted, de-duplicated keys of a baseline file. @param {string} path @param {string} [name] how the file is named in errors */
export function readBaseline(path, name = BASELINE) {
  let raw;
  try { raw = JSON.parse(readFileSync(path, 'utf8')); } catch (error) {
    throw new UsageError('bad-flag', `${name} is not valid JSON: ${/** @type {Error} */ (error).message}`);
  }
  if (!raw || !Array.isArray(raw.keys)) throw new UsageError('bad-flag', `${name} has no \`keys\` list.`);
  return [...new Set(raw.keys.map(String))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** @param {string} cwd @param {string | undefined} rootFlag */
export function findRoot(cwd, rootFlag) {
  if (rootFlag) {
    const root = resolve(cwd, rootFlag);
    if (!existsSync(join(root, '.state', 'config.json'))) throw new UsageError('no-config', `No .state/config.json in ${rootFlag}.`);
    return root;
  }
  let dir = resolve(cwd);
  for (;;) {
    if (existsSync(join(dir, '.state', 'config.json'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) throw new UsageError('no-config', 'No .state/config.json in this directory or any parent; pass --root <dir>.');
    dir = parent;
  }
}

/** @param {string} root */
export function loadConfig(root) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(join(root, '.state', 'config.json'), 'utf8'));
  } catch (error) {
    throw new UsageError('no-config', `.state/config.json is not valid JSON: ${/** @type {Error} */ (error).message}`);
  }
  const include = Array.isArray(raw.include) ? raw.include.map(String) : [];
  const exclude = Array.isArray(raw.exclude) ? raw.exclude.map(String) : [];
  if (!include.length) throw new UsageError('no-config', '.state/config.json has no `include` patterns.');
  // Spec 13.1: where tables may live. Absent means `both`; anything else is a config error for every command.
  const mode = raw.mode === undefined ? 'both' : raw.mode;
  if (!MODES.includes(mode)) throw new UsageError('bad-config', `\`mode\` is ${JSON.stringify(mode)}; it is one of \`in-file\`, \`config\`, \`both\`.`);
  // which model checker `sm prove` and `sm check` run (src/prover/); absent means everystate
  const prover = raw.prover === undefined ? 'everystate' : raw.prover;
  if (!PROVER_NAMES.includes(prover)) throw new UsageError('bad-config', `\`prover\` is ${JSON.stringify(prover)}; it is one of ${PROVER_NAMES.map(p => `\`${p}\``).join(', ')}.`);
  return { include, exclude, mode: /** @type {'in-file' | 'config' | 'both'} */ (mode), calls: readCalls(raw.calls), prover, rules: readRules(raw.rules) };
}

/** What a rule may be set to in `rules` (spec 24.2). */
export const RULE_LEVELS = ['error', 'advice', 'off'];

/**
 * Spec 24.2: the project's own level for a rule, `{ "sm/timer-handle": "advice" }`. A rule set to `off` is not reported.
 * @param {unknown} raw @returns {Record<string, 'error' | 'advice' | 'off'>}
 */
function readRules(raw) {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new UsageError('bad-config', '`rules` is not an object; it maps a rule (`sm/timer-handle`) to `error`, `advice` or `off`.');
  /** @type {Record<string, any>} */
  const out = {};
  for (const [rule, level] of Object.entries(raw)) {
    if (!/^sm\/[a-z-]+$/.test(rule)) throw new UsageError('bad-config', `\`rules\` names \`${rule}\`; a rule is named like \`sm/timer-handle\`.`);
    if (!RULE_LEVELS.includes(/** @type {string} */ (level))) throw new UsageError('bad-config', `\`rules\` sets \`${rule}\` to ${JSON.stringify(level)}; it is one of \`error\`, \`advice\`, \`off\`.`);
    out[rule] = level;
  }
  return out;
}

/** The findings a person dismissed one by one, each with its reason (spec 24.3). */
export const IGNORED = '.state/ignored.json';

/** @param {string} root @returns {{ key: string, why: string, at: string }[]} */
export function readIgnored(root) {
  const path = join(root, IGNORED);
  if (!existsSync(path)) return [];
  let raw;
  try { raw = JSON.parse(readFileSync(path, 'utf8')); } catch (error) {
    throw new UsageError('bad-config', `${IGNORED} is not valid JSON: ${/** @type {Error} */ (error).message}`);
  }
  if (!raw || !Array.isArray(raw.ignored)) throw new UsageError('bad-config', `${IGNORED} has no \`ignored\` list.`);
  return raw.ignored.filter((/** @type {any} */ x) => x && typeof x.key === 'string').map((/** @type {any} */ x) => ({ key: x.key, why: String(x.why ?? ''), at: String(x.at ?? '') }));
}

/** The lists `calls` may hold (spec 21.2). */
export const CALLS = ['request', 'byValue', 'safe', 'change'];

/**
 * Spec 21.2: the project's own word on what its calls do, as lists of patterns over a callee's dotted name.
 * @param {unknown} raw @returns {{ request?: string[], byValue?: string[], safe?: string[], change?: string[] }}
 */
function readCalls(raw) {
  if (raw === undefined) return {};
  const bad = (/** @type {string} */ what) => new UsageError('bad-config', `\`calls\` ${what}; it holds lists of patterns under \`request\`, \`byValue\`, \`safe\` and \`change\`.`);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw bad('is not an object');
  /** @type {Record<string, string[]>} */
  const out = {};
  for (const [key, list] of Object.entries(raw)) {
    if (!CALLS.includes(key)) throw bad(`has the unknown list \`${key}\``);
    if (!Array.isArray(list) || list.some(p => typeof p !== 'string' || !p)) throw bad(`has a \`${key}\` that is not a list of patterns`);
    if (list.length) out[key] = list.map(String);
  }
  return out;
}

export const MODES = ['in-file', 'config', 'both'];

/** The model checkers sm knows (src/prover/index.mjs keeps the same list). */
export const PROVER_NAMES = ['everystate', 'tla-ts', 'spock'];

/** @param {string} path */
export function slashes(path) {
  return sep === '/' ? path : path.split(sep).join('/');
}

/**
 * Repo-relative, forward-slash path of a file given on the command line. Directories are compared by their real path, so a
 * root reached through a symlink (macOS's `/var` → `/private/var`, a linked worktree) still contains the files named under it.
 * @param {string} root @param {string} cwd @param {string} file
 */
export function relPath(root, cwd, file) {
  const abs = resolve(cwd, file);
  return slashes(relative(realDir(root), join(realDir(dirname(abs)), basename(abs))));
}

/** @param {string} dir */
function realDir(dir) {
  try { return realpathSync.native(dir); } catch { return dir; }
}

/** @param {{ include: string[], exclude: string[] }} config */
export async function includeMatcher(config) {
  const { default: picomatch } = await import('picomatch');
  const inc = picomatch(config.include);
  const exc = config.exclude.length ? picomatch(config.exclude) : () => false;
  return (/** @type {string} */ rel) => inc(rel) && !exc(rel);
}

/** Every file in `include` minus `exclude`, repo-relative, sorted. @param {string} root @param {{ include: string[], exclude: string[] }} config */
export async function discover(root, config) {
  const { glob } = await import('tinyglobby');
  const files = await glob(config.include, { cwd: root, ignore: config.exclude, onlyFiles: true });
  return files.map(slashes).sort();
}

/** Only the included files whose text contains `@machine`, with their text. @param {string} root @param {string[]} files */
export function withMachines(root, files) {
  /** @type {{ file: string, text: string }[]} */
  const out = [];
  for (const file of files) {
    const abs = join(root, file);
    if (!statSync(abs, { throwIfNoEntry: false })?.isFile()) continue;
    const text = readFileSync(abs, 'utf8');
    if (text.includes('@machine')) out.push({ file, text });
  }
  return out;
}
