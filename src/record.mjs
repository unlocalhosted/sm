// @ts-check
// Spec 27, `sm record [-- <test command>]`: the project's own tests, run once with every table recorded, so `coverage` and
// `conform` have a run to read. The tests run in a copy of the project (the files git would commit, untracked ones too),
// with node_modules and the ignored files linked, never copied; in the copy, each code file a table is read from gets the
// recorder (spec 17.1). The project's files are never changed. Steps go to `.state/runs/last.jsonl`: a test that runs in
// Node writes them there itself, a page posts them to a server sm runs for the length of the tests.
import { mkdtempSync, mkdirSync, copyFileSync, symlinkSync, readFileSync, writeFileSync, appendFileSync, rmSync, existsSync, openSync, closeSync } from 'node:fs';
import { join, dirname, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { UsageError } from './config.mjs';
import { instrument } from './trace.mjs';
import { cmp } from './findings.mjs';

export const RUNS = '.state/runs/last.jsonl';
export const LAST = '.state/runs/last.json';

/**
 * What the recording was taken of: the tables (in-file and saved) and the code they are read from. A recording whose id
 * differs from today's is of other code.
 * @param {string} root @param {{ file: string, code: string | null }[]} machines
 */
export function tablesId(root, machines) {
  const files = [...new Set(machines.flatMap(m => [m.file, m.code]).filter(Boolean))].sort(cmp);
  const h = createHash('sha1');
  for (const f of /** @type {string[]} */ (files)) { h.update(f + '\0'); try { h.update(readFileSync(join(root, f))); } catch { h.update('(gone)'); } h.update('\0'); }
  return h.digest('hex').slice(0, 16);
}

/** The test command package.json names, run with the project's package manager. @param {string} root */
export function defaultCommand(root) {
  let pkg;
  try { pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')); } catch { return null; }
  if (!pkg.scripts?.test || /no test specified/.test(pkg.scripts.test)) return null;
  const manager = existsSync(join(root, 'pnpm-lock.yaml')) ? 'pnpm' : existsSync(join(root, 'yarn.lock')) ? 'yarn' : existsSync(join(root, 'bun.lockb')) || existsSync(join(root, 'bun.lock')) ? 'bun' : 'npm';
  return [manager, 'test'];
}

/** @param {string} root @param {string[]} args */
const git = (root, args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 }).split('\0').filter(Boolean);

/**
 * @param {{ root: string, cwd: string, command: string[], files: Map<string, any[]>, keep?: boolean }} o
 *   `files`: each code file to record → the saved tables bound to it (empty for a file whose tables are in the code)
 */
export async function record(o) {
  const { root, command } = o;
  try { git(root, ['rev-parse', '--show-toplevel']); } catch { throw new UsageError('not-git', '`sm record` copies the files git knows of; this folder is not in a git repository.'); }
  const copy = mkdtempSync(join(tmpdir(), 'sm-record-'));
  const out = join(root, RUNS), log = join(root, '.state/runs/last.log');
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(join(root, '.state/runs/.gitignore'), '*\n');
  writeFileSync(out, '');
  // the server a page posts its steps to; a test in Node appends them itself
  let posted = 0;
  const server = createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'content-type');
    if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
    if (req.method !== 'POST') { res.writeHead(404).end(); return; }
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      try { const v = JSON.parse(body); const list = Array.isArray(v) ? v : [v]; posted += list.length; appendFileSync(out, list.map(x => JSON.stringify(x)).join('\n') + '\n'); } catch { /* not steps */ }
      res.writeHead(204).end();
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', () => r(null)));
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
  const endpoint = `http://127.0.0.1:${port}/steps`;
  const started = Date.now();
  try {
    // the copy: what git would commit, untracked files too; node_modules and ignored files (.env) linked, build output left
    for (const f of git(root, ['ls-files', '-co', '--exclude-standard', '-z'])) {
      const from = join(root, f);
      if (!existsSync(from)) continue;   // deleted, not yet staged
      mkdirSync(dirname(join(copy, f)), { recursive: true });
      try { copyFileSync(from, join(copy, f)); } catch { /* a folder (a submodule) or unreadable: left out */ }
    }
    for (const f of git(root, ['ls-files', '-oi', '--exclude-standard', '--directory', '-z'])) {
      const rel = f.replace(/\/$/, '');
      const isDir = f.endsWith('/');
      if (rel.startsWith('.state/') || (isDir && !/(^|\/)node_modules$/.test(rel))) continue;
      if (existsSync(join(copy, rel))) continue;
      mkdirSync(dirname(join(copy, rel)), { recursive: true });
      symlinkSync(join(root, rel), join(copy, rel));
    }
    // the recorder, in the copy's code files
    const recorded = new Set(), files = [];
    for (const [file, sidecars] of [...o.files].sort((a, b) => cmp(a[0], b[0]))) {
      const at = join(copy, file);
      if (!existsSync(at)) continue;
      const r = await instrument(file, readFileSync(at, 'utf8'), { endpoint, sidecars, sync: true });
      if (!r.machines.length) continue;
      writeFileSync(at, r.text);
      files.push(file);
      for (const id of r.machines) recorded.add(id);
    }
    // the tests, from the same folder of the copy; their output goes to the log, not to sm's answer
    const fd = openSync(log, 'w');
    const exit = await new Promise((done) => {
      const child = spawn(command[0], command.slice(1), {
        cwd: join(copy, relative(root, o.cwd)), stdio: ['ignore', fd, fd], shell: process.platform === 'win32',
        env: { ...process.env, SM_RECORD_FILE: out, CI: process.env.CI ?? '1' },
      });
      child.on('error', (e) => { appendFileSync(log, `\n${e.message}\n`); done(127); });
      child.on('exit', (code, signal) => done(code ?? (signal ? 128 : 1)));
    });
    closeSync(fd);
    // pages post every 250 ms: give the last batch time to land
    await new Promise(r => setTimeout(r, 400));
    // a test named by its file in the copy is named by its file in the project
    const prefix = copy.endsWith('/') ? copy : copy + '/';
    const real = (/** @type {string} */ p) => p.startsWith(prefix) ? p.slice(prefix.length) : p.startsWith('/private' + prefix) ? p.slice(prefix.length + 8) : p;
    const lines = readFileSync(out, 'utf8').split('\n').filter(Boolean);
    const fixed = lines.map(l => { try { const s = JSON.parse(l); if (typeof s.test === 'string') s.test = real(s.test); return JSON.stringify(s); } catch { return l; } });
    writeFileSync(out, fixed.join('\n') + (fixed.length ? '\n' : ''));
    const tail = readFileSync(log, 'utf8').trimEnd().split('\n').slice(-20);
    return { exit, seconds: Math.round((Date.now() - started) / 100) / 10, lines: fixed.length, posted, files, recorded: [...recorded].sort(cmp), tail };
  } finally {
    server.close();
    if (!o.keep) rmSync(copy, { recursive: true, force: true });
  }
}

/** Where the folder the tests ran from sits in the project. @param {string} root @param {string} cwd */
export const inside = (root, cwd) => { const r = relative(root, resolve(cwd)); return !r.startsWith('..'); };
