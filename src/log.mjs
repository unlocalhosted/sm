// @ts-check
// The log (spec 6): `.state/log.jsonl`, the open set in `.state/open.json`, and rotation at 5 MB.
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cmp } from './findings.mjs';

const LIMIT = 5 * 1024 * 1024;

/** @typedef {{ root: string, on: boolean, open: { nextSeq: number, open: Record<string, number> }, lines: Record<string, unknown>[] }} Log */

/** @param {string} root @param {boolean} on */
export function openLog(root, on) {
  let open = { nextSeq: 1, open: {} };
  if (on) {
    try {
      const raw = JSON.parse(readFileSync(join(root, '.state', 'open.json'), 'utf8'));
      open = { nextSeq: Number.isInteger(raw.nextSeq) && raw.nextSeq > 0 ? raw.nextSeq : 1, open: raw.open && typeof raw.open === 'object' ? raw.open : {} };
    } catch { /* first run */ }
  }
  return /** @type {Log} */ ({ root, on, open, lines: [] });
}

/** A query line. @param {Log} log @param {string[]} argv @param {string | null} machine */
export function asked(log, argv, machine) {
  line(log, { kind: 'asked', rule: null, file: null, line: null, machine, key: null, detail: argv.join(' ') });
}

/**
 * Drift and alignment for one `check`: every reported error-level key not yet open opens; every open key whose file was
 * covered and which was not reported closes with `resolves`.
 * @param {Log} log @param {string[]} covered repo-relative files the check read
 * @param {import('./findings.mjs').Finding[]} findings the reported findings
 */
export function checked(log, covered, findings) {
  if (!log.on) return;
  const reported = new Set();
  for (const f of findings) {
    if (f.level !== 'error') continue;
    reported.add(f.key);
    if (f.key in log.open.open) continue;
    const seq = line(log, { kind: 'drift', rule: f.rule, file: f.file, line: f.line, machine: f.machine, key: f.key, detail: f.message });
    log.open.open[f.key] = seq;
  }
  const files = new Set(covered);
  for (const key of Object.keys(log.open.open).sort((a, b) => log.open.open[a] - log.open.open[b])) {
    const [rule, file] = key.split('|');
    if (!files.has(file) || reported.has(key)) continue;
    line(log, { kind: 'aligned', rule, file, line: null, machine: null, key, detail: '', resolves: log.open.open[key] });
    delete log.open.open[key];
  }
}

/** @param {Log} log @param {{ file: string, line: number, id: string }} m @param {string} detail */
export function machineChanged(log, m, detail) {
  line(log, { kind: 'machine-changed', rule: null, file: m.file, line: m.line, machine: m.id, key: null, detail });
}

/** @param {Log} log @param {Record<string, unknown>} fields */
function line(log, fields) {
  if (!log.on) return 0;
  const seq = log.open.nextSeq++;
  log.lines.push({ seq, at: new Date().toISOString(), ...fields });
  return seq;
}

/** Appends the lines, writes `open.json`, rotates when the file passed 5 MB. @param {Log} log */
export function flush(log) {
  if (!log.on) return;
  const dir = join(log.root, '.state');
  mkdirSync(dir, { recursive: true });
  const open = { nextSeq: log.open.nextSeq, open: Object.fromEntries(Object.keys(log.open.open).sort(cmp).map(k => [k, log.open.open[k]])) };
  writeFileSync(join(dir, 'open.json'), JSON.stringify(open, null, 2) + '\n');
  if (!log.lines.length) return;
  const path = join(dir, 'log.jsonl');
  appendFileSync(path, log.lines.map(l => JSON.stringify(l)).join('\n') + '\n');
  if (statSync(path).size > LIMIT) renameSync(path, join(dir, 'log.1.jsonl'));
}
