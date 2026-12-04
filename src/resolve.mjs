// @ts-check
// Where an import leads (docs/details.md, "Calls into other files"): a file of this repo, a package by name, or nowhere
// known. Relative paths, a tsconfig's `baseUrl` and `paths`, and workspace packages are read. Every file is reached
// through `io`, so whoever asks can record what the answer stood on.

/** An answer kept for the run, with what it was read from. @typedef {{ get: (key: string, compute: () => any) => any }} Memo */
/** @typedef {{ read: (rel: string) => string | null, isFile: (rel: string) => boolean, list: (rel: string) => string[] }} Io */

const EXT = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'];
const NODE = new Set(['assert', 'buffer', 'child_process', 'cluster', 'crypto', 'dgram', 'dns', 'events', 'fs', 'fs/promises', 'http', 'http2', 'https',
  'net', 'os', 'path', 'process', 'readline', 'stream', 'stream/promises', 'timers', 'timers/promises', 'tls', 'url', 'util', 'vm', 'worker_threads', 'zlib']);

/** Joins repo-relative parts and folds `.` and `..`; null when the path leaves the root. @param {...string} parts */
export function joinRel(...parts) {
  /** @type {string[]} */
  const out = [];
  for (const p of parts.join('/').split('/')) {
    if (!p || p === '.') continue;
    if (p === '..') { if (!out.length) return null; out.pop(); } else out.push(p);
  }
  return out.join('/');
}
/** @param {string} file */
function dirOf(file) {
  const i = file.lastIndexOf('/');
  return i < 0 ? '' : file.slice(0, i);
}

/**
 * The file a path without its ending names: the path itself, the path with a source ending (`./x.js` written for
 * `x.ts`), or its `index`. @param {Io} io @param {string | null} stem
 */
function fileAt(io, stem) {
  if (stem == null) return null;
  if (/\.(m|c)?[jt]sx?$/.test(stem)) {
    if (io.isFile(stem)) return stem;
    const bare = stem.replace(/\.(m|c)?jsx?$/, '');
    if (bare !== stem) for (const e of EXT) if (io.isFile(bare + e)) return bare + e;
  }
  for (const e of EXT) if (io.isFile(stem + e)) return stem + e;
  for (const e of EXT) if (io.isFile(`${stem}/index${e}`)) return `${stem}/index${e}`;
  return null;
}

/** JSON with comments and trailing commas, as a tsconfig is written. @param {string | null} text */
function looseJson(text) {
  if (text == null) return null;
  let out = '', i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1); i = j + 1;
    } else if (c === '/' && text[i + 1] === '/') { while (i < text.length && text[i] !== '\n') i++; }
    else if (c === '/' && text[i + 1] === '*') { i = text.indexOf('*/', i + 2); i = i < 0 ? text.length : i + 2; }
    else { out += c; i++; }
  }
  try { return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1')); } catch { return null; }
}

/**
 * The `baseUrl` and `paths` that hold for a folder: from the nearest `tsconfig.json` or `jsconfig.json` going up, with
 * what it `extends` by a relative path. @param {Io} io @param {Memo} memo @param {string} dir
 * @returns {{ base: string, paths: [string, string[]][], hasBase: boolean } | null}
 */
function tsconfigFor(io, memo, dir) {
  return memo.get(`ts\0${dir}`, () => {
    for (const name of ['tsconfig.json', 'jsconfig.json']) {
      const file = joinRel(dir, name);
      if (file && io.isFile(file)) return readTsconfig(io, file, 0);
    }
    return dir ? tsconfigFor(io, memo, dirOf(dir)) : null;
  });
}
/** @param {Io} io @param {string} file @param {number} depth @returns {{ base: string, paths: [string, string[]][], hasBase: boolean } | null} */
function readTsconfig(io, file, depth) {
  const json = looseJson(io.read(file));
  if (!json) return null;
  const dir = dirOf(file);
  const co = json.compilerOptions ?? {};
  /** @type {{ base: string, paths: [string, string[]][], hasBase: boolean } | null} */
  let parent = null;
  const ext = Array.isArray(json.extends) ? json.extends[0] : json.extends;
  if (typeof ext === 'string' && ext.startsWith('.') && depth < 4) {
    const up = joinRel(dir, ext);
    const target = up == null ? null : io.isFile(up) ? up : io.isFile(up + '.json') ? up + '.json' : null;
    if (target) parent = readTsconfig(io, target, depth + 1);
  }
  const hasBase = typeof co.baseUrl === 'string';
  const base = hasBase ? joinRel(dir, co.baseUrl) ?? dir : null;
  // `paths` are relative to `baseUrl`, or to the tsconfig that writes them when there is none
  const paths = co.paths && typeof co.paths === 'object'
    ? Object.entries(co.paths).filter(([, v]) => Array.isArray(v)).map(([k, v]) => /** @type {[string, string[]]} */ ([k, /** @type {string[]} */ (v).map(t => joinRel(base ?? dir, String(t)) ?? '').filter(Boolean)]))
    : null;
  if (!hasBase && !paths) return parent;
  return { base: base ?? parent?.base ?? dir, hasBase: hasBase || !!parent?.hasBase, paths: paths ?? parent?.paths ?? [] };
}

/** The workspace packages of the repo, name → folder, from the root `package.json` and `pnpm-workspace.yaml`. @param {Io} io @param {Memo} memo */
function workspaces(io, memo) {
  return /** @type {Map<string, string>} */ (memo.get('ws', () => readWorkspaces(io)));
}
/** @param {Io} io */
function readWorkspaces(io) {
  /** @type {Map<string, string>} */
  const out = new Map();
  /** @type {string[]} */
  const globs = [];
  const root = looseJson(io.read('package.json'));
  const w = root?.workspaces;
  if (Array.isArray(w)) globs.push(...w.map(String)); else if (Array.isArray(w?.packages)) globs.push(...w.packages.map(String));
  const yaml = io.read('pnpm-workspace.yaml');
  if (yaml) {
    let on = false;
    for (const line of yaml.split('\n')) {
      if (/^packages\s*:/.test(line)) { on = true; continue; }
      if (on && /^\S/.test(line)) on = false;
      const m = on ? /^\s*-\s*['"]?([^'"#\s]+)['"]?/.exec(line) : null;
      if (m) globs.push(m[1]);
    }
  }
  /** @param {string} dir @param {number} depth how many folders below `dir` may hold a package */
  const add = (dir, depth) => {
    const pkg = looseJson(io.read(joinRel(dir, 'package.json') ?? ''));
    if (pkg && typeof pkg.name === 'string' && !out.has(pkg.name)) out.set(pkg.name, dir);
    if (depth > 0) for (const d of io.list(dir)) if (d !== 'node_modules' && !d.startsWith('.')) add(joinRel(dir, d) ?? d, depth - 1);
  };
  for (const g of globs) {
    if (g.startsWith('!')) continue;
    const parts = g.replace(/^\.\//, '').split('/');
    const star = parts.findIndex(p => p.includes('*'));
    if (star < 0) add(parts.join('/'), 0);
    else add(parts.slice(0, star).join('/'), parts.slice(star).includes('**') ? 3 : parts.length - star);
  }
  return out;
}

/** The file a workspace package's name, or a path inside it, leads to. @param {Io} io @param {string} dir @param {string} rest */
function inPackage(io, dir, rest) {
  if (rest) return fileAt(io, joinRel(dir, rest)) ?? fileAt(io, joinRel(dir, 'src', rest));
  const pkg = looseJson(io.read(joinRel(dir, 'package.json') ?? '')) ?? {};
  const dot = pkg.exports && typeof pkg.exports === 'object' ? pkg.exports['.'] ?? pkg.exports : pkg.exports;
  const entry = (/** @type {any} */ e) => (typeof e === 'string' ? e : e && typeof e === 'object' ? e.source ?? e.import ?? e.default ?? e.require ?? e.types : null);
  let e = entry(dot);
  if (e && typeof e === 'object') e = entry(e);
  for (const c of [pkg.source, typeof e === 'string' ? e : null, pkg.module, pkg.main, pkg.types]) {
    if (typeof c !== 'string') continue;
    // an entry that names built output (`dist/index.js`) stands for the source beside it
    const hit = fileAt(io, joinRel(dir, c)) ?? fileAt(io, joinRel(dir, c.replace(/^(\.\/)?(dist|build|lib|out)\//, 'src/').replace(/\.d\.ts$/, '')));
    if (hit && !/\.d\.ts$/.test(hit)) return hit;
  }
  return fileAt(io, joinRel(dir, 'src/index')) ?? fileAt(io, joinRel(dir, 'index'));
}

/**
 * @param {Io} io @param {Memo} memo kept by the caller for one run
 * @param {string} fromFile repo-relative @param {string} specifier
 * @returns {string | { pkg: string, sub: string } | null} a repo-relative file, a package (with the path asked inside it), or unknown
 */
export function resolveImport(io, memo, fromFile, specifier) {
  return memo.get(`r\0${dirOf(fromFile)}\0${specifier}`, () => resolve(io, memo, fromFile, specifier));
}
/** @param {Io} io @param {Memo} memo @param {string} fromFile @param {string} specifier */
function resolve(io, memo, fromFile, specifier) {
  if (!specifier || /^[a-z]+:\/\//.test(specifier) || specifier.includes('?')) return null;
  if (specifier.startsWith('.')) {
    const hit = fileAt(io, joinRel(dirOf(fromFile), specifier));
    return hit && !hit.includes('node_modules/') ? hit : null;
  }
  if (specifier.startsWith('/')) return null;
  if (specifier.startsWith('node:')) return { pkg: specifier, sub: '' };
  const ts = tsconfigFor(io, memo, dirOf(fromFile));
  if (ts) {
    // the longest matching pattern wins, as in TypeScript
    const hits = ts.paths.map(([pattern, targets]) => {
      const star = pattern.indexOf('*');
      if (star < 0) return pattern === specifier ? { len: pattern.length + 1, targets, mid: '' } : null;
      const pre = pattern.slice(0, star), post = pattern.slice(star + 1);
      if (specifier.length < pre.length + post.length || !specifier.startsWith(pre) || !specifier.endsWith(post)) return null;
      return { len: pre.length, targets, mid: specifier.slice(pre.length, specifier.length - post.length) };
    }).filter(Boolean).sort((a, b) => /** @type {any} */ (b).len - /** @type {any} */ (a).len);
    for (const h of hits) for (const t of /** @type {any} */ (h).targets) {
      const hit = fileAt(io, t.replace('*', /** @type {any} */ (h).mid));
      if (hit && !hit.includes('node_modules/')) return hit;
    }
    if (ts.hasBase) {
      const hit = fileAt(io, joinRel(ts.base, specifier));
      if (hit && !hit.includes('node_modules/')) return hit;
    }
  }
  const parts = specifier.split('/');
  const name = specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
  const sub = parts.slice(specifier.startsWith('@') ? 2 : 1).join('/');
  const dir = workspaces(io, memo).get(name);
  if (dir != null) return inPackage(io, dir, sub);
  if (NODE.has(specifier)) return { pkg: `node:${specifier}`, sub: '' };
  return { pkg: name, sub };
}
