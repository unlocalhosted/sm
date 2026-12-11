// @ts-check
// Sidecars: `.state/machines/<id>.json` (spec 13.2, 13.3). Each is read as JSON, then parsed with oxc as an expression so
// every finding has a position inside the file; the table goes through the same reader as the in-file literal.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { finding } from './findings.mjs';
import { lineTable, walk } from './parse.mjs';
import { newMachine, readTable, fmt, kindOf } from './machine.mjs';

/** @typedef {import('./machine.mjs').Machine} Machine */

export const MACHINES_DIR = '.state/machines';

/** @param {string} rel repo-relative path */
export function isSidecar(rel) {
  return /^\.state\/machines\/[^/]+\.json$/.test(rel);
}

/**
 * One sidecar's machine (form `config`), with its table findings. `m.code` is `binding.file` when the table is valid; the
 * caller decides whether that file exists and is included (`sm/machine-file-missing`).
 * @param {string} path repo-relative sidecar path @param {string} text
 * @returns {Promise<Machine>}
 */
export async function readSidecar(path, text) {
  const name = path.slice(path.lastIndexOf('/') + 1).replace(/\.json$/, '');
  const lines = lineTable(text);
  const whole = { type: 'Program', start: 0, end: text.length };
  const m = newMachine(path, lines, name, whole, whole, 'config');
  try { JSON.parse(text); } catch (error) {
    m.findings.push(fmt(m, { start: 0, end: 0 }, 'sm/parse', '', /** @type {Error} */ (error).message, 'Fix the JSON; nothing in this file was checked.'));
    return m;
  }
  const { parseSync } = await import('oxc-parser');
  const result = parseSync('sidecar.js', `(${text})`);
  const stmt = result.program.body[0];
  /** @type {any} */
  let init = stmt?.type === 'ExpressionStatement' ? stmt.expression : null;
  while (init?.type === 'ParenthesizedExpression') init = init.expression;
  if (!init) {
    m.findings.push(fmt(m, { start: 0, end: 0 }, 'sm/parse', '', 'The sidecar holds no value.', 'Fix the JSON; nothing in this file was checked.'));
    return m;
  }
  walk(init, n => { n.start -= 1; n.end -= 1; });
  if (init.type !== 'ObjectExpression') {
    m.findings.push(fmt(m, init, 'sm/machine-not-literal', '', `A machine holds only string, array and object literals; ${kindOf(init)} is not allowed.`,
      `Replace ${kindOf(init)} with a literal; put computed values in code, not in the table.`));
    return m;
  }
  m.node = init;
  m.stmt = init;
  readTable(m);
  if (m.id && m.id !== name) {
    m.findings.push(fmt(m, m.spans.id ?? init, 'sm/machine-id-file', m.id, `\`${path}\` declares id \`${m.id}\`; a sidecar is named after its id.`,
      `Rename the file to \`${m.id}.json\`, or set \`id\` to \`${name}\`.`));
    m.table = null; m.canonical = null; m.hash = null; m.code = null;
  }
  return m;
}

/**
 * Every sidecar under `.state/machines/`, sorted by name, read and bound to a code file where the binding is sound.
 * In `in-file` mode each is `sm/machine-mode` and nothing else is read (spec 13.1).
 * @param {string} root @param {{ mode: string }} config @param {(rel: string) => boolean} included
 * @returns {Promise<Machine[]>}
 */
export async function loadSidecars(root, config, included) {
  const dir = join(root, MACHINES_DIR);
  if (!existsSync(dir)) return [];
  const names = readdirSync(dir).filter(n => n.endsWith('.json')).sort();
  /** @type {Machine[]} */
  const out = [];
  for (const n of names) {
    const path = `${MACHINES_DIR}/${n}`;
    const abs = join(dir, n);
    if (!statSync(abs, { throwIfNoEntry: false })?.isFile()) continue;
    const text = readFileSync(abs, 'utf8');
    if (config.mode === 'in-file') {
      const lines = lineTable(text);
      const m = newMachine(path, lines, n.replace(/\.json$/, ''), { type: 'Program', start: 0, end: 0 }, { type: 'Program', start: 0, end: 0 }, 'config');
      m.findings.push(finding({ rule: 'sm/machine-mode', file: path, lines, node: { start: 0, end: 0 }, machine: null, scope: `machine:${m.name}`, detail: '',
        message: `\`${path}\` is not read: \`mode\` is \`in-file\`.`, fix: 'Set `mode` to `config` or `both` in .state/config.json, or remove the file.' }));
      m.text = text;
      out.push(m);
      continue;
    }
    const m = await readSidecar(path, text);
    m.text = text;
    if (m.table && m.code) {
      const codeAbs = join(root, m.code);
      const exists = statSync(codeAbs, { throwIfNoEntry: false })?.isFile();
      if (!exists || !included(m.code)) {
        m.findings.push(fmt(m, m.spans.file ?? m.node, 'sm/machine-file-missing', m.code,
          `\`binding.file\` \`${m.code}\` ${exists ? 'is outside `include`' : 'does not exist'}.`,
          'Point `binding.file` at the owner\'s file (repo-relative), or add it to `include` in .state/config.json.'));
        m.code = null;
      }
    }
    out.push(m);
  }
  return out;
}

/**
 * The saved tables as they were at a commit (\`HEAD\`), each bound to its code file: what a check of the code at that
 * commit read. Their code files are taken as they were included then; none when there is no commit.
 * In \`in-file\` mode no saved table is read, then or now.
 * @param {string} root @param {string} ref @param {(f: string) => boolean} included @param {string} [mode] @returns {Promise<Machine[]>}
 */
export async function sidecarsAt(root, ref, included, mode = 'both') {
  if (mode === 'in-file') return [];
  const { execFileSync } = await import('node:child_process');
  const { showMany } = await import('./diff.mjs');
  let names;
  try { names = execFileSync('git', ['ls-tree', '--name-only', ref, '--', `./${MACHINES_DIR}/`], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\n').filter(n => n.endsWith('.json')); } catch { return []; }
  // ls-tree names paths from the repository's top; a project in a subfolder reads them from its own
  const rel = names.map(n => `${MACHINES_DIR}/${n.split('/').pop()}`).sort();
  const texts = showMany(root, ref, rel);
  /** @type {Machine[]} */ const out = [];
  for (const path of rel) {
    const text = texts.get(path);
    if (text === undefined) continue;
    const m = await readSidecar(path, text);
    m.text = text;
    if (m.table && m.code && !included(m.code)) m.code = null;
    out.push(m);
  }
  return out;
}

/** Sidecar machines grouped by the code file they bind. @param {Machine[]} sidecars */
export function byCode(sidecars) {
  /** @type {Map<string, Machine[]>} */
  const map = new Map();
  for (const m of sidecars) if (m.code) map.set(m.code, [...(map.get(m.code) ?? []), m]);
  return map;
}
