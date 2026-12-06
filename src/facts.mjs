// @ts-check
// Whether an awaited call leaves the page, and whether it can fail (docs/details.md, "Calls into other files"). Asked in
// this order, each able to answer "unknown": the project's own list (`calls` in `.state/config.json`), what the called
// function does (its file's summary, followed through imports and through what a hook returns), and the table of
// known clients. `bugs.mjs` falls back to the call's name for whatever stays unknown.
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveImport } from './resolve.mjs';
import { scan, withPath } from './summary.mjs';
import { clientFact } from './clients.mjs';
import { walk, unwrap, isFunction } from './parse.mjs';
import { MOBX, observableFields } from './rules/not-observed.mjs';

/** @typedef {import('./parse.mjs').Node} Node */
/** @typedef {import('./summary.mjs').Ref} Ref */
/** @typedef {import('./summary.mjs').Point} Point */
/** @typedef {import('./summary.mjs').Summary} Summary */
/** @typedef {{ file: string, line: number, text: string }} Why */
/**
 * What a caller is told. `null` is "unknown": the caller falls back to the name.
 * @typedef {{ leaves: boolean | null, fails: 'throws' | 'value' | 'never' | null, changes: boolean | null, why: Why[] }} CallFact
 */
/** @typedef {{ request?: string[], byValue?: string[], safe?: string[], change?: string[] }} Calls */

/** How many files a question may pass through (a barrel counts as one). */
const HOPS = 3;
/** Larger files (a generated client, a bundle) are not read for a summary. */
const TOO_BIG = 1 << 20;
/** How many files one question about a store may read (spec 21.6.2). */
const REACH = 200;
/** How many imports on from a hook's file a class still counts as its store's (spec 21.6.2). */
const FAR = 2;
/** @type {CallFact} */
const UNKNOWN = { leaves: null, fails: null, changes: null, why: [] };

/** @param {string} text */
const sha1 = (text) => createHash('sha1').update(text).digest('hex');

/**
 * @param {{ root: string, dir: string, on: boolean, version: string, calls?: Calls }} o `dir` is the cache folder; `on`
 *   says whether summaries are kept there
 */
export async function openFacts({ root, dir, on, version, calls = {} }) {
  const { parseSync } = await import('oxc-parser');
  const { default: picomatch } = await import('picomatch');
  const glob = (/** @type {string[] | undefined} */ list) => (list?.length ? picomatch(list.map(p => p.replace(/\./g, '/'))) : null);
  const lists = { safe: glob(calls.safe), byValue: glob(calls.byValue), request: glob(calls.request), change: glob(calls.change) };
  const listed = !!(lists.safe || lists.byValue || lists.request || lists.change);

  // ── every read goes through here, so each answer knows the files it stood on
  /** @type {Set<string>[]} */
  const recorders = [];
  const note = (/** @type {string} */ rel) => { recorders[recorders.length - 1]?.add(rel); };
  /** @type {import('./resolve.mjs').Io} */
  const io = {
    read(rel) { note(rel); try { return readFileSync(join(root, rel), 'utf8'); } catch { return null; } },
    isFile(rel) { note(rel); try { return statSync(join(root, rel)).isFile(); } catch { return false; } },
    list(rel) { try { return readdirSync(join(root, rel), { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name); } catch { return []; } },
  };
  /** @type {Map<string, { value: any, deps: Set<string> }>} */
  const kept = new Map();
  /** @type {import('./resolve.mjs').Memo} */
  const memo = {
    get(key, compute) {
      let hit = kept.get(key);
      if (!hit) {
        const deps = new Set();
        recorders.push(deps);
        try { hit = { value: compute(), deps }; } finally { recorders.pop(); }
        kept.set(key, hit);
      }
      const now = recorders[recorders.length - 1];
      if (now) for (const d of hit.deps) now.add(d);
      return hit.value;
    },
  };

  /** A file's summary, from the cache folder when its text is the same. @param {string} rel @returns {Summary | null} */
  const summaryOf = (rel) => memo.get(`sum\0${rel}`, () => {
    if (rel.includes('node_modules/') || /\.d\.[mc]?ts$/.test(rel)) return null;
    const text = io.read(rel);
    if (text == null || text.length > TOO_BIG) return null;
    const path = join(dir, `sum-${sha1(`${version}\0${rel}\0${text}`)}.json`);
    if (on && existsSync(path)) { try { const hit = JSON.parse(readFileSync(path, 'utf8')); if (hit?.schema === 1) return hit; } catch { /* read it again */ } }
    let result = parseSync(rel, text);
    if (result.errors.length && /\.c?js$/.test(rel)) result = parseSync(rel, text, { sourceType: 'commonjs' });
    if (result.errors.length) return null;
    const lines = [0];
    for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lines.push(i + 1);
    const { summary } = scan(rel, { program: /** @type {Node} */ (result.program), lines });
    if (on) { try { mkdirSync(dir, { recursive: true }); const tmp = `${path}.${process.pid}.tmp`; writeFileSync(tmp, JSON.stringify(summary)); renameSync(tmp, path); } catch { /* the cache is never needed */ } }
    return summary;
  });

  /**
   * The major version of a package as the nearest `package.json` that names it asks for it (`^4.0.0` is 4).
   * @param {string} from @param {string} pkg @returns {number | null}
   */
  const majorOf = (from, pkg) => {
    let d = from.includes('/') ? from.slice(0, from.lastIndexOf('/')) : '';
    for (;;) {
      const hit = memo.get(`ver\0${d}\0${pkg}`, () => {
        let json = null;
        try { json = JSON.parse(io.read(d ? `${d}/package.json` : 'package.json') ?? 'null'); } catch { json = null; }
        const range = json?.dependencies?.[pkg] ?? json?.peerDependencies?.[pkg] ?? json?.devDependencies?.[pkg];
        const m = typeof range === 'string' ? /^[\^~>=v\s]*(\d+)\./.exec(range) : null;
        return m ? Number(m[1]) : null;
      });
      if (hit != null || !d) return hit;
      d = d.includes('/') ? d.slice(0, d.lastIndexOf('/')) : '';
    }
  };

  /**
   * One file being checked. @param {string} file @param {{ program: Node, lines: number[] }} parsed
   */
  const open = (file, parsed) => {
    /** @type {ReturnType<typeof scan> | null} */
    let own = null;
    /** @type {Set<string>} */
    const deps = new Set();
    const summary = (/** @type {string} */ rel) => (rel === file ? (own ??= scan(file, parsed)).summary : summaryOf(rel));

    /**
     * Where a reference leads: a function of some file, or a call into a package or the platform.
     * @param {string} from @param {Ref | null | undefined} ref @param {number} hops @param {{ n: number }} budget
     * @returns {{ file: string, id: string, hops: number, cls?: boolean } | { pkg: string | null, sub: string, trail: string[], from: string } | null}
     */
    const locate = (from, ref, hops, budget) => {
      if (!ref || budget.n-- <= 0) return null;
      if (ref.k === 'global') return { pkg: null, sub: '', trail: ref.path, from };
      if (ref.k === 'fn') {
        const s = summary(from);
        if (!s) return null;
        // an object's member, by the longest name that is one: `api.items.save`
        for (let i = ref.path.length; i >= 0; i--) {
          const id = [ref.id, ...ref.path.slice(0, i)].join('.');
          const rest = ref.path.slice(i);
          if (s.alias[id]) return locate(from, withPath(s.alias[id], rest), hops, budget);
          if (s.fns[id]) return rest.length ? null : { file: from, id, hops };
        }
        if (!s.classes.includes(ref.id)) return null;
        if (!ref.path.length) return { file: from, id: ref.id, hops, cls: true };
        // a field that holds another object (`this.library.open`), then what the class extends
        const field = s.fields?.[`${ref.id}.${ref.path[0]}`];
        if (field) return ref.path.length > 1 ? locate(from, withPath(field, ref.path.slice(1)), hops, budget) : null;
        const sup = s.supers?.[ref.id];
        return sup ? locate(from, withPath(sup, ref.path), hops, budget) : null;
      }
      if (ref.k === 'import') {
        const target = resolveImport(io, memo, from, ref.from);
        if (!target) return null;
        if (typeof target !== 'string') return { pkg: target.pkg, sub: target.sub, trail: ref.name === '*' ? ref.path : [ref.name, ...ref.path], from };
        if (hops >= HOPS) return null;
        const s = summary(target);
        if (!s) return null;
        // a namespace, or a default export used as one, hands out the module's own names
        let name = ref.name, path = ref.path;
        if (name === '*' || (name === 'default' && !s.exports.default)) { if (!path.length) return null; name = path[0]; path = path.slice(1); }
        const exported = s.exports[name];
        if (exported) return locate(target, withPath(exported, path), hops + 1, budget);
        for (const star of s.stars) {
          const hit = locate(target, { k: 'import', from: star, name, path }, hops + 1, budget);
          if (hit) return hit;
        }
        return null;
      }
      // what a call hands back: a hook's `return { save }`, or the next link of a client's chain
      const inner = locate(from, ref.of, hops, budget);
      if (!inner) return null;
      if ('trail' in inner) return { ...inner, trail: [...inner.trail, '()', ...ref.path] };
      // an instance's method is its class's
      if (inner.cls) return locate(inner.file, { k: 'fn', id: inner.id, path: ref.path }, inner.hops, budget);
      const made = summary(inner.file)?.fns[inner.id];
      // what its return type names: `getCollection(…): Collection | undefined`
      if (made?.rtype && ref.path.length) { const hit = locate(inner.file, withPath(made.rtype, ref.path), inner.hops, budget); if (hit) return hit; }
      const back = made?.returns;
      if (!back) return null;
      const [first, ...rest] = ref.path;
      if (first != null && back[first]) return locate(inner.file, withPath(back[first], rest), inner.hops, budget);
      if (back['']) return locate(inner.file, withPath(back[''], ref.path), inner.hops, budget);
      return null;
    };

    /** The project's own word on a call, by its written name. @param {Point} p @returns {Partial<CallFact> | null} */
    const told = (p) => {
      if (!listed) return null;
      const names = new Set();
      if (p.dotted) { names.add(p.dotted); names.add(p.dotted.replace(/^this\./, '')); }
      if (p.ref?.k === 'ret' && p.ref.src) { names.add(p.ref.src); if (p.ref.path.length) names.add(`${p.ref.src}.${p.ref.path.join('.')}`); }
      const paths = [...names].map(n => n.replace(/\./g, '/'));
      const has = (/** @type {((s: string) => boolean) | null} */ m) => !!m && paths.some(x => m(x));
      /** @type {Partial<CallFact>} */
      const out = {};
      if (has(lists.safe)) out.fails = 'never';
      else if (has(lists.byValue)) { out.leaves = true; out.fails = 'value'; }
      else if (has(lists.request)) { out.leaves = true; out.fails = 'throws'; }
      if (has(lists.change)) { out.leaves = true; out.changes = true; }
      return Object.keys(out).length ? out : null;
    };

    /** @param {Point} p @param {string} from @param {number} hops @param {Set<string>} seen @returns {CallFact} */
    const judge = (p, from, hops, seen) => {
      const list = told(p);
      if (list && list.fails && list.changes != null) return { ...UNKNOWN, ...list };
      const rest = (() => {
        if (p.quiet) return { leaves: false, fails: /** @type {'never'} */ ('never'), changes: false, why: [] };
        const loc = locate(from, p.ref, hops, { n: 24 });
        if (!loc) return UNKNOWN;
        if ('trail' in loc) { const c = clientFact(loc, p, pkg => majorOf(loc.from, pkg)); return c ? { ...c, why: [] } : UNKNOWN; }
        const key = `${loc.file}\0${loc.id}`;
        if (loc.cls || seen.has(key)) return UNKNOWN;
        return ofFunction(loc.file, loc.id, loc.hops, new Set([...seen, key]));
      })();
      return list ? { ...rest, ...list, why: list.fails ? [] : rest.why } : rest;
    };

    /** What calling one summarised function can do. @param {string} f @param {string} id @param {number} hops @param {Set<string>} seen @returns {CallFact} */
    const ofFunction = (f, id, hops, seen) => {
      const fn = summary(f)?.fns[id];
      if (!fn) return UNKNOWN;
      const results = fn.points.map(p => ({ p, r: judge(p, f, hops, seen) }));
      const leaves = results.some(x => x.r.leaves === true) ? true : results.every(x => x.r.leaves === false) ? false : null;
      const changes = results.some(x => x.r.changes === true) ? true : results.every(x => x.r.changes === false || x.r.leaves === false) ? false : null;
      const thrower = results.find(x => !x.p.guarded && x.r.leaves === true && x.r.fails === 'throws');
      if (thrower) {
        const what = /** @type {any} */ (thrower.r).what ? ` (${/** @type {any} */ (thrower.r).what})` : '';
        return { leaves, changes, fails: 'throws', why: [{ file: f, line: thrower.p.line, text: `\`${fn.name}\` ${thrower.p.awaited ? 'awaits' : 'returns'} \`${thrower.p.text}\`${what} and does not catch` }, ...thrower.r.why] };
      }
      if (fn.throws != null) return { leaves, changes, fails: leaves ? 'throws' : null, why: leaves ? [{ file: f, line: fn.throws, text: `\`${fn.name}\` makes a request and throws here, and nothing in it catches` }] : [] };
      const awaits = fn.points.filter(p => p.awaited);
      const quiet = (awaits.length && awaits.every(p => p.guarded)) || results.every(x => x.p.guarded || x.r.leaves === false || x.r.fails === 'never' || x.r.fails === 'value');
      return { leaves, changes, fails: quiet ? (fn.verdict ? 'value' : 'never') : null, why: [] };
    };

    /**
     * What an await of this file stands on. @param {Node} wait an AwaitExpression @returns {CallFact}
     */
    const at = (wait) => {
      recorders.push(deps);
      try {
        own ??= scan(file, parsed);
        const results = own.at(wait).map(p => ({ p, r: judge(p, file, 0, new Set()) }));
        // SM_FACTS=<file>: one line per question, for measuring what was answered and how (bench/precision)
        if (process.env.SM_FACTS) appendFileSync(process.env.SM_FACTS, results.map(x => JSON.stringify({ file, line: x.p.line, call: x.p.text, leaves: x.r.leaves, fails: x.r.fails, changes: x.r.changes, where: locate(file, x.p.ref, 0, { n: 24 }) }) + '\n').join(''));
        if (!results.length) return UNKNOWN;
        const leaves = results.some(x => x.r.leaves === true) ? true : results.every(x => x.r.leaves === false) ? false : null;
        const changes = results.some(x => x.r.changes === true) ? true : results.every(x => x.r.changes === false || x.r.leaves === false) ? false : null;
        const thrower = results.find(x => !x.p.guarded && x.r.leaves === true && x.r.fails === 'throws');
        if (thrower) return { leaves, changes, fails: 'throws', why: thrower.r.why };
        const settled = results.every(x => x.p.guarded || x.r.leaves === false || x.r.fails === 'never' || x.r.fails === 'value');
        return { leaves, changes, fails: settled ? (results.some(x => x.r.fails === 'value') ? 'value' : 'never') : null, why: [] };
      } catch (error) { if (process.env.SM_DEBUG) throw error; return UNKNOWN; } finally { recorders.pop(); }
    };

    /**
     * The async step a call of this file starts, when it is a function or a method the summaries can find (another
     * object's, another file's, a class this one extends) that sets fields of its own object only after its first
     * await (spec 21.3.3). @param {Node} call @param {Node[]} parents of the call, outermost first
     * @returns {{ file: string, id: string, name: string, line: number, late: string[] } | null}
     */
    const step = (call, parents) => {
      recorders.push(deps);
      try {
        own ??= scan(file, parsed);
        const loc = locate(file, own.ref(call.callee, parents), 0, { n: 24 });
        if (!loc || 'trail' in loc || loc.cls) return null;
        const fn = summary(loc.file)?.fns[loc.id];
        if (!fn?.async || !fn.late?.length) return null;
        return { file: loc.file, id: loc.id, name: fn.name, line: fn.line, late: fn.late };
      } catch (error) { if (process.env.SM_DEBUG) throw error; return null; } finally { recorders.pop(); }
    };
    // `analyze.mjs` hands the checks `at`; the second question rides on it
    at.step = step;
    /**
     * Whether the component a file exports keeps a busy state of its own around a handler it is handed: the function
     * that calls the prop also sets a state to `true` or a name (Supabase's ConfirmationModal: `onConfirm(); setLoading(true)`).
     * Setting a value back (`setIsEditing(false)`) holds nothing.
     * `null` when the file cannot be found or read. @param {string} source the import's specifier @param {string} prop
     * @returns {boolean | null}
     */
    at.holds = (source, prop) => {
      recorders.push(deps);
      try {
        const rel = resolveImport(io, memo, file, source);
        if (typeof rel !== 'string') return null;
        return memo.get(`holds\0${rel}\0${prop}`, () => {
          const text = io.read(rel);
          if (text == null || text.length > TOO_BIG) return null;
          const result = parseSync(rel, text);
          if (result.errors.length) return null;
          let yes = false;
          walk(/** @type {Node} */ (result.program), (n, parents) => {
            if (yes) return false;
            if (n.type !== 'CallExpression') return;
            const c = unwrap(n.callee);
            const called = c?.type === 'Identifier' ? c.name : c?.type === 'MemberExpression' && !c.computed ? c.property?.name : null;
            if (called !== prop) return;
            const fn = [...parents].reverse().find(p => isFunction(p));
            if (!fn) return;
            walk(fn, (x) => {
              const cc = x.type === 'CallExpression' ? unwrap(x.callee) : null;
              const v = cc?.type === 'Identifier' && /^set[A-Z]/.test(cc.name) ? unwrap(x.arguments?.[0]) : null;
              if (v?.type === 'Literal' && (v.value === true || (typeof v.value === 'string' && v.value !== ''))) yes = true;
            });
          });
          return yes;
        });
      } catch (error) { if (process.env.SM_DEBUG) throw error; return null; } finally { recorders.pop(); }
    };

    /**
     * The observable field names of the MobX classes an import of this file leads to (spec 21.6.2): `own` in the
     * imported file itself, `near` also one import further (a hook's file names its store's file), `far` two imports on
     * (a root store's parts; further on, names belong to things that are not the store). `null` when the file cannot be found or leads to none.
     * @param {string} source the import's specifier @returns {{ own: string[], near: string[], far: string[] } | null}
     */
    at.observed = (source) => {
      recorders.push(deps);
      try {
        const rel = resolveImport(io, memo, file, source);
        if (typeof rel !== 'string') return null;
        return memo.get(`mobx\0${rel}`, () => {
          /** @type {Set<string>[]} */
          const at = [new Set(), new Set(), new Set()];
          const seen = new Set([rel]);
          let level = [rel];
          for (let depth = 0; depth <= FAR && level.length && seen.size <= REACH; depth++) {
            /** @type {string[]} */
            const next = [];
            for (const f of level) {
              const text = io.read(f);
              if (text == null || text.length > TOO_BIG) continue;
              if (MOBX.test(text)) {
                const fields = memo.get(`mobxf\0${f}`, () => {
                  const result = parseSync(f, text);
                  return result.errors.length ? [] : observableFields(/** @type {Node} */ (result.program));
                });
                for (const k of fields) at[depth].add(k);
              }
              if (depth === FAR) continue;
              for (const m of text.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"\n]+)['"]/g)) {
                const to = resolveImport(io, memo, f, m[1]);
                if (typeof to === 'string' && !seen.has(to) && !to.includes('node_modules/') && seen.size <= REACH) { seen.add(to); next.push(to); }
              }
            }
            level = next;
          }
          const own = [...at[0]], near = [...new Set([...own, ...at[1]])], far = [...new Set([...near, ...at[2]])];
          return far.length ? { own: own.sort(), near: near.sort(), far: far.sort() } : null;
        });
      } catch (error) { if (process.env.SM_DEBUG) throw error; return null; } finally { recorders.pop(); }
    };

    return { at, step, deps: () => [...deps].filter(d => d !== file).sort() };
  };

  return { open };
}
