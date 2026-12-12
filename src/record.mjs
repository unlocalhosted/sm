// @ts-check
// Spec 27, `sm record [-- <test command>]`: the project's own tests, run once with every table recorded, so `coverage` and
// `conform` have a run to read. The tests run in a copy of the project (the files git would commit, untracked ones too),
// with node_modules and the ignored files linked, never copied; in the copy, each code file a table is read from gets the
// recorder (spec 17.1). The project's files are never changed. Steps go to `.state/runs/last.jsonl`: a test that runs in
// Node writes them there itself, a page posts them to a server sm runs for the length of the tests.
//
// The copy is of the whole repository, so a package of a monorepo imports its neighbours' copies. Each node_modules is a
// folder of links, not one link: a workspace package's link points at its copy (else it would import the code with no
// recorder), and a tool's cache (\`.vite\`, \`.cache\`) is written in the copy, never into the project's node_modules.
import { mkdtempSync, mkdirSync, copyFileSync, symlinkSync, readFileSync, writeFileSync, appendFileSync, rmSync, existsSync, openSync, closeSync, lstatSync, readlinkSync, readdirSync, realpathSync } from 'node:fs';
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
  // the lock file may sit at the top of a monorepo
  for (let dir = root; ; dir = dirname(dir)) {
    const has = (/** @type {string} */ f) => existsSync(join(dir, f));
    const manager = has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : has('bun.lockb') || has('bun.lock') ? 'bun' : has('package-lock.json') ? 'npm' : null;
    if (manager) return [manager, 'test'];
    if (has('.git') || dirname(dir) === dir) return ['npm', 'test'];
  }
}

/** @param {string} root @param {string[]} args */
const git = (root, args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 }).split('\0').filter(Boolean);

const CACHES = new Set(['.vite', '.vite-temp', '.cache', '.vitest', '.turbo']);

/**
 * A node_modules of the copy: a folder with a link per package. A link the project made to one of its own folders (a
 * workspace package) points at that folder's copy.
 * @param {string} from the project's node_modules @param {string} to the copy's @param {string} top @param {string} copy
 */
function linkModules(from, to, top, copy) {
  mkdirSync(to, { recursive: true });
  const link = (/** @type {string} */ src, /** @type {string} */ dst) => {
    let target = src;
    try {
      if (lstatSync(src).isSymbolicLink()) {
        const real = realpathSync(src);
        const rel = relative(top, real);
        if (!rel.startsWith('..') && !rel.split('/').includes('node_modules')) target = join(copy, rel);
      }
    } catch { /* a broken link: kept as it is */ }
    try { symlinkSync(target, dst); } catch { /* already there */ }
  };
  for (const e of readdirSync(from, { withFileTypes: true })) {
    if (CACHES.has(e.name)) continue;
    if (e.name.startsWith('@') && e.isDirectory()) {
      mkdirSync(join(to, e.name), { recursive: true });
      for (const x of readdirSync(join(from, e.name))) link(join(from, e.name, x), join(to, e.name, x));
    } else link(join(from, e.name), join(to, e.name));
  }
}

/**
 * @param {{ root: string, cwd: string, command: string[], files: Map<string, any[]>, keep?: boolean, minutes?: number }} o
 *   `files`: each code file to record → the saved tables bound to it (empty for a file whose tables are in the code)
 */
export async function record(o) {
  const { root, command } = o;
  let top;
  try { top = realpathSync(git(root, ['rev-parse', '--show-toplevel'])[0].trim()); } catch { throw new UsageError('not-git', '`sm record` copies the files git knows of; this folder is not in a git repository.'); }
  const sub = relative(top, realpathSync(root));
  const copy = realpathSync(mkdtempSync(join(tmpdir(), 'sm-record-')));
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
    // the copy: what git would commit, untracked files too, of the whole repository; node_modules and ignored files
    // (.env) linked, other ignored folders (build output, caches) left out
    for (const f of git(top, ['ls-files', '-co', '--exclude-standard', '-z'])) {
      const from = join(top, f), to = join(copy, f);
      let st;
      try { st = lstatSync(from); } catch { continue; }   // deleted, not yet staged
      mkdirSync(dirname(to), { recursive: true });
      try { if (st.isSymbolicLink()) symlinkSync(readlinkSync(from), to); else if (st.isFile()) copyFileSync(from, to); } catch { /* unreadable: left out */ }
    }
    for (const f of git(top, ['ls-files', '-oi', '--exclude-standard', '--directory', '-z'])) {
      const rel = f.replace(/\/$/, '');
      if (rel.split('/').includes('.state') || existsSync(join(copy, rel))) continue;
      if (/(^|\/)node_modules$/.test(rel)) { linkModules(join(top, rel), join(copy, rel), top, copy); continue; }
      if (f.endsWith('/')) continue;
      mkdirSync(dirname(join(copy, rel)), { recursive: true });
      symlinkSync(join(top, rel), join(copy, rel));
    }
    // the recorder, in the copy's code files
    const recorded = new Set(), files = [];
    for (const [file, sidecars] of [...o.files].sort((a, b) => cmp(a[0], b[0]))) {
      const at = join(copy, sub, file);
      if (!existsSync(at)) continue;
      const r = await instrument(file, readFileSync(at, 'utf8'), { endpoint, sidecars, sync: true });
      if (!r.machines.length) continue;
      writeFileSync(at, r.text);
      files.push(file);
      for (const id of r.machines) recorded.add(id);
    }
    // the tests, from the same folder of the copy; their output goes to the log, not to sm's answer
    const fd = openSync(log, 'w');
    // its own process group, so a dev server or browser the tests start ends with them, on a time limit and on Ctrl+C too
    /** @type {import('node:child_process').ChildProcess | null} */
    let child = null;
    const killAll = (/** @type {NodeJS.Signals} */ sig) => { try { if (child?.pid) process.kill(process.platform === 'win32' ? child.pid : -child.pid, sig); } catch { /* gone */ } };
    const interrupt = () => { killAll('SIGKILL'); server.close(); if (!o.keep) rmSync(copy, { recursive: true, force: true }); process.exit(130); };
    process.once('SIGINT', interrupt); process.once('SIGTERM', interrupt);
    let timedOut = false;
    const exit = await new Promise((done) => {
      child = spawn(command[0], command.slice(1), {
        cwd: join(copy, relative(top, realpathSync(o.cwd))), stdio: ['ignore', fd, fd], shell: process.platform === 'win32', detached: process.platform !== 'win32',
        env: { ...process.env, SM_RECORD_FILE: out },
      });
      const limit = setTimeout(() => { timedOut = true; appendFileSync(log, `\nsm record: stopped after ${o.minutes ?? 30} minutes\n`); killAll('SIGTERM'); setTimeout(() => killAll('SIGKILL'), 5000).unref(); }, (o.minutes ?? 30) * 60000);
      child.on('error', (e) => { clearTimeout(limit); appendFileSync(log, `\n${e.message}\n`); done(127); });
      child.on('exit', (code, signal) => { clearTimeout(limit); done(code ?? (signal ? 128 : 1)); });
    });
    killAll('SIGTERM');   // what the tests left running
    process.off('SIGINT', interrupt); process.off('SIGTERM', interrupt);
    closeSync(fd);
    // a test named by its file in the copy is named by its file in the project
    const prefix = copy.endsWith('/') ? copy : copy + '/';
    const real = (/** @type {string} */ p) => p.startsWith(prefix) ? (sub ? relative(sub, p.slice(prefix.length)) : p.slice(prefix.length)) : p;
    const lines = readFileSync(out, 'utf8').split('\n').filter(Boolean);
    const fixed = lines.map(l => { try { const s = JSON.parse(l); if (typeof s.test === 'string') s.test = real(s.test); return JSON.stringify(s); } catch { return l; } });
    writeFileSync(out, fixed.join('\n') + (fixed.length ? '\n' : ''));
    const tail = readFileSync(log, 'utf8').trimEnd().split('\n').slice(-20);
    return { exit, timedOut, seconds: Math.round((Date.now() - started) / 100) / 10, lines: fixed.length, posted, files, recorded: [...recorded].sort(cmp), tail };
  } finally {
    server.close();
    if (!o.keep) rmSync(copy, { recursive: true, force: true });
  }
}

/** Where the folder the tests ran from sits in the project. @param {string} root @param {string} cwd */
export const inside = (root, cwd) => { const r = relative(root, resolve(cwd)); return !r.startsWith('..'); };
