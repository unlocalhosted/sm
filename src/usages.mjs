// @ts-check
// How a component is used by the files that render it (spec 21.4). A check that reads one file cannot see whether a
// prop can change while the component stays mounted: that is decided where the component is rendered. This index
// answers it: every JSX element of the project that renders a component (through imports, barrels, re-exports,
// default exports and wrappers like `memo`), with what each prop is given (a literal, the parent's state, data from a
// hook, a prop of the parent), whether the element has a `key`, and the conditions it is rendered under.
// Built on the first question. One summary per file, kept in the cache folder by the file's text; imports are followed
// with `resolve.mjs`, and every file an answer stood on is recorded for the cache entry of the file that asked.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveImport } from './resolve.mjs';
import { walk, unwrap, isFunction, isReference, keyName, position } from './parse.mjs';
import { patternNames } from './scope.mjs';

/** @typedef {import('./parse.mjs').Node} Node */
/** What a prop is given: `via` is the parent's own prop it comes from. @typedef {{ kind: 'literal' | 'state' | 'data' | 'prop' | 'other', via?: string }} Given */
/** @typedef {{ kind: 'open' | 'loading' | 'other', text: string, line: number }} Cond */
/**
 * One JSX element that renders a component.
 * @typedef {{ tag: string, line: number, text: string, parent: string | null, props: Record<string, Given>, spread: boolean,
 *   key: string | null, conds: Cond[], map: boolean }} Site
 */
/** @typedef {{ id?: string, from?: string, name?: string }} Exported a local name, or a name of another file */
/**
 * @typedef {{ schema: 1, imports: Record<string, { from: string, name: string }>, exports: Record<string, Exported>,
 *   stars: string[], wraps: Record<string, string>, sites: Site[] }} Usage `wraps`: `const A = memo(B)`, A → B
 */
/** @typedef {Site & { file: string }} Found */
/** A site where the prop can change, with the sites above it when the value is handed down. @typedef {{ site: Found, chain: Found[], given: Given }} Live */

const TOO_BIG = 1 << 20;
const HOPS = 5;
const SKIP_DIR = /^(node_modules|dist|build|out|coverage|vendor|__tests__|__mocks__|__snapshots__|e2e|cypress|playwright)$/;
const SKIP_FILE = /\.(test|spec|stories|story)\.[jt]sx?$|\.d\.ts$/;
/** Hooks whose answer does not change with the app's data. */
const STABLE = /^use(Ref|Id|Callback|Transition|ImperativeHandle|Form|FormContext|Dispatch|AppDispatch|Translation|Translations|T|I18n|Intl|Theme|Styles|ClassNames|Navigate|Navigation|History|Router|QueryClient|ApolloClient|Mutation|Toast|Toasts|Snackbar|Analytics|Tracking|Event|EventCallback|Latest|Stable\w*|Constant|MediaQuery|Breakpoint\w*|IsMobile|IsMounted|Mounted|Hotkeys?|Click\w*|Outside\w*|Measure|Animat\w*|Spring\w*|Motion\w*)$/;
/** A name of a hook's answer that is a flag or a function, not data. */
const NOT_DATA = /^(is[A-Z]|has[A-Z]|set[A-Z]|on[A-Z]|handle[A-Z]|refetch|mutate|mutateAsync|fetch[A-Z]?|status$|error$|loading$|t$)/;
const LOADING = /load|ready|fetch|pending|success|status|initiali[sz]|hydrat|skeleton/i;
const OPEN = /open|visible|show|hidden|display|active|edit|expand|collaps|select|hover|focus|mode|modal|dialog|popover|menu|tab|step|view|toggl|creat|add|renam|delet|confirm/i;
const RANK = { state: 3, data: 2, prop: 1, other: 0, literal: 0 };

/** @param {string} text */
const sha1 = (text) => createHash('sha1').update(text).digest('hex');

/** `useState`, `React.useState`: the last name of a call when it is a hook's. @param {Node} call */
function hookName(call) {
  const c = unwrap(call.callee);
  const name = c?.type === 'Identifier' ? c.name : c?.type === 'MemberExpression' && !c.computed && c.property?.type === 'Identifier' ? c.property.name : null;
  return name && /^use[A-Z]/.test(name) ? name : null;
}

/** @param {Node | null | undefined} pattern */
const names = (pattern) => [...patternNames(pattern, new Set())];

/** @typedef {{ kinds: Map<string, Given>, propsName: string | null }} Env what the names of one parent function hold */

/**
 * What an expression is made of, by the strongest thing it reads: the parent's state, then data from a hook, then a
 * prop of the parent. @param {Node | null | undefined} expr @param {Env} env @returns {Given}
 */
function classify(expr, env) {
  const e = expr && unwrap(expr);
  if (!e) return { kind: 'literal' };
  if (isFunction(e)) return { kind: 'other' };
  /** @type {Given | null} */
  let best = null;
  let refs = 0;
  const take = (/** @type {Given} */ g) => { refs++; if (!best || RANK[g.kind] > RANK[best.kind]) best = g; };
  walk(e, (n, parents) => {
    if (n.type === 'MemberExpression' && !n.computed) {
      const o = unwrap(n.object);
      if (o?.type === 'Identifier' && o.name === env.propsName) { take({ kind: 'prop', via: keyName(n.property) ?? undefined }); return false; }
      if (o?.type === 'ThisExpression') {
        const k = keyName(n.property);
        const up = parents[parents.length - 1];
        if (k === 'state') { take({ kind: 'state' }); return false; }
        if (k === 'props') { take({ kind: 'prop', via: up?.type === 'MemberExpression' && up.object === n && !up.computed ? keyName(up.property) ?? undefined : undefined }); return false; }
      }
    }
    if (n.type === 'Identifier' && n.name !== 'undefined' && isReference(n, parents[parents.length - 1])) take(env.kinds.get(n.name) ?? { kind: 'other' });
  });
  if (!refs) return { kind: 'literal' };
  return best ?? { kind: 'other' };
}

/** What each name of a parent function holds: its props, its state, a hook's data, and plain values worked out from them. @param {Node} fn @returns {Env} */
function envOf(fn) {
  /** @type {Env} */
  const env = { kinds: new Map(), propsName: null };
  const { kinds } = env;
  const fromProps = (/** @type {Node} */ pattern) => {
    for (const q of pattern.properties) {
      if (q.type !== 'Property') { for (const b of names(q.argument)) kinds.set(b, { kind: 'prop' }); continue; }
      const key = keyName(q.key, q.computed);
      for (const b of names(q.value)) kinds.set(b, { kind: 'prop', via: key ?? undefined });
    }
  };
  const p = fn.params?.[0]?.type === 'AssignmentPattern' ? fn.params[0].left : fn.params?.[0];
  if (p?.type === 'Identifier') env.propsName = p.name;
  else if (p?.type === 'ObjectPattern') fromProps(p);
  if (!fn.body) return env;
  walk(fn.body, (n, parents) => {
    if (isFunction(n)) {
      // `items.map(item => …)`: the callback's names hold what the list holds
      const up = parents[parents.length - 1];
      const callee = up?.type === 'CallExpression' && up.arguments.includes(n) ? unwrap(up.callee) : null;
      if (callee?.type === 'MemberExpression') {
        const g = classify(callee.object, env);
        if (g.kind !== 'literal') for (const prm of n.params ?? []) for (const b of names(prm)) if (!kinds.has(b)) kinds.set(b, g);
      }
      return;
    }
    if (n.type !== 'VariableDeclarator' || !n.init) return;
    const init = unwrap(n.init);
    const bound = names(n.id);
    const all = (/** @type {Given} */ g) => { for (const b of bound) kinds.set(b, g); };
    const isProps = (init.type === 'Identifier' && init.name === env.propsName) || (init.type === 'MemberExpression' && unwrap(init.object)?.type === 'ThisExpression' && keyName(init.property) === 'props');
    if (isProps && n.id.type === 'ObjectPattern') return fromProps(n.id);
    const hook = init.type === 'CallExpression' ? hookName(init) : null;
    if (hook === 'useState' || hook === 'useReducer') {
      all({ kind: 'other' });
      const first = n.id.type === 'ArrayPattern' ? n.id.elements[0] : null;
      for (const b of names(first)) kinds.set(b, { kind: 'state' });
    } else if (hook === 'useMemo') {
      const f = unwrap(init.arguments[0]);
      all(f && isFunction(f) ? classify(f.body, env) : { kind: 'other' });
    } else if (hook) {
      if (STABLE.test(hook)) return all({ kind: 'other' });
      // a pair whose second name is a setter is state kept elsewhere (`const [x, setX] = useAtom(a)`)
      if (n.id.type === 'ArrayPattern' && n.id.elements[1]?.type === 'Identifier' && /^set[A-Z]/.test(n.id.elements[1].name)) {
        all({ kind: 'other' });
        for (const b of names(n.id.elements[0])) kinds.set(b, { kind: 'state' });
        return;
      }
      if (n.id.type === 'ObjectPattern') {
        for (const q of n.id.properties) {
          const key = q.type === 'Property' ? keyName(q.key, q.computed) ?? '' : '';
          for (const b of names(q.type === 'Property' ? q.value : q.argument)) kinds.set(b, { kind: NOT_DATA.test(key) ? 'other' : 'data' });
        }
      } else all({ kind: 'data' });
    } else if (isFunction(init)) all({ kind: 'other' });
    else all(classify(init, env));
  });
  return env;
}

/** A JSX element's name: `Dialog`, `Menu.Item`; null for an HTML tag. @param {Node} name @returns {string | null} */
function tagOf(name) {
  if (name.type === 'JSXIdentifier') return /^[A-Z]/.test(name.name) ? name.name : null;
  if (name.type === 'JSXMemberExpression') { const o = name.object.type === 'JSXIdentifier' ? name.object.name : tagOf(name.object); return o ? `${o}.${name.property.name}` : null; }
  return null;
}

/** A capitalised name a call wraps: `memo(Row)`, `connect(map)(Row)`, `memo(function Row() {})`. @param {Node} call @param {number} [depth] @returns {string | null} */
function wrapped(call, depth = 0) {
  if (depth > 3) return null;
  for (const a of call.arguments ?? []) {
    const u = unwrap(a);
    if (u?.type === 'Identifier' && /^[A-Z]/.test(u.name)) return u.name;
    if (u && isFunction(u) && u.id && /^[A-Z]/.test(u.id.name)) return u.id.name;
    if (u?.type === 'CallExpression') { const hit = wrapped(u, depth + 1); if (hit) return hit; }
  }
  return null;
}

/** The path of a dynamic import inside a call: `lazy(() => import('./Row'))`. @param {Node} call @returns {string | null} */
function dynamicImport(call) {
  /** @type {string | null} */
  let hit = null;
  walk(call, n => { if (!hit && n.type === 'ImportExpression' && n.source?.type === 'Literal' && typeof n.source.value === 'string') hit = n.source.value; });
  return hit;
}

/** A statement that leaves its function. @param {Node | null | undefined} s @returns {boolean} */
const returns = (s) => !!s && (s.type === 'ReturnStatement' || s.type === 'ThrowStatement' || (s.type === 'BlockStatement' && returns(s.body[s.body.length - 1])));

/**
 * One file's imports, exports and the components it renders. @param {Node} program @param {number[]} lines @param {string} text
 * @returns {Usage}
 */
export function scanUsage(program, lines, text) {
  /** @type {Usage} */
  const u = { schema: 1, imports: {}, exports: {}, stars: [], wraps: {}, sites: [] };
  const nameOf = (/** @type {Node} */ n) => (n.type === 'Identifier' ? n.name : String(n.value));
  for (const stmt of program.body) {
    if (stmt.type === 'ImportDeclaration') {
      if (stmt.importKind === 'type') continue;
      for (const s of stmt.specifiers ?? []) u.imports[s.local.name] = { from: stmt.source.value, name: s.type === 'ImportDefaultSpecifier' ? 'default' : s.type === 'ImportNamespaceSpecifier' ? '*' : nameOf(s.imported) };
      continue;
    }
    if (stmt.type === 'ExportAllDeclaration') { if (!stmt.exported) u.stars.push(stmt.source.value); continue; }
    if (stmt.type === 'ExportNamedDeclaration' && !stmt.declaration) {
      for (const s of stmt.specifiers ?? []) u.exports[nameOf(s.exported)] = stmt.source ? { from: stmt.source.value, name: nameOf(s.local) } : { id: nameOf(s.local) };
      continue;
    }
    if (stmt.type === 'ExportDefaultDeclaration') {
      const d = unwrap(stmt.declaration);
      if (d?.type === 'Identifier') u.exports.default = { id: d.name };
      else if (d && (isFunction(d) || d.type === 'ClassDeclaration') && d.id) u.exports.default = { id: d.id.name };
      else if (d?.type === 'CallExpression') { const inner = wrapped(d) ?? wrapped(unwrap(d.callee) ?? d); if (inner) u.exports.default = { id: inner }; }
      continue;
    }
    const exported = stmt.type === 'ExportNamedDeclaration';
    const s = exported ? stmt.declaration : stmt;
    if (!s) continue;
    if ((s.type === 'FunctionDeclaration' || s.type === 'ClassDeclaration') && s.id && exported) u.exports[s.id.name] = { id: s.id.name };
    if (s.type !== 'VariableDeclaration') continue;
    for (const d of s.declarations) {
      if (d.id?.type !== 'Identifier') continue;
      const name = d.id.name;
      if (exported) u.exports[name] = { id: name };
      const init = d.init && unwrap(d.init);
      if (init?.type === 'Identifier' && /^[A-Z]/.test(init.name)) u.wraps[name] = init.name;
      if (init?.type !== 'CallExpression') continue;
      const dyn = dynamicImport(init);
      if (dyn) { u.imports[name] = { from: dyn, name: 'default' }; continue; }
      const inner = wrapped(init) ?? (unwrap(init.callee)?.type === 'CallExpression' ? wrapped(unwrap(init.callee)) : null);
      if (inner && inner !== name) u.wraps[name] = inner;
    }
  }

  /** @type {Map<Node, Env>} */
  const envs = new Map();
  /** @type {Env} */
  const none = { kinds: new Map(), propsName: null };
  const within = (/** @type {Node | null | undefined} */ box, /** @type {Node} */ n) => !!box && n.start >= box.start && n.end <= box.end;
  walk(program, (n, parents) => {
    if (n.type !== 'JSXElement') return;
    const open = n.openingElement;
    const tag = tagOf(open.name);
    if (!tag) return;
    const at = parents.findIndex(isFunction);
    const outer = at < 0 ? null : parents[at];
    let env = none;
    if (outer) { if (!envs.has(outer)) envs.set(outer, envOf(outer)); env = /** @type {Env} */ (envs.get(outer)); }
    // the parent's name: its own, the constant it is held in, or the class whose method it is
    /** @type {string | null} */
    let parent = outer?.id?.name ?? null;
    for (let i = at - 1; i >= 0 && !parent; i--) {
      const q = parents[i];
      if (q.type === 'VariableDeclarator') parent = q.id?.type === 'Identifier' ? q.id.name : null;
      else if (q.type === 'ClassDeclaration' || q.type === 'ClassExpression') parent = q.id?.name ?? null;
      else if (q.type !== 'CallExpression' && q.type !== 'MethodDefinition' && q.type !== 'PropertyDefinition' && q.type !== 'ClassBody' && q.type !== 'FunctionExpression') break;
    }
    /** @type {Site} */
    const site = { tag, line: position(lines, open.start).line, text: text.slice(open.start, open.end).replace(/\s+/g, ' ').slice(0, 100), parent, props: {}, spread: false, key: null, conds: [], map: false };
    /** the names the element's props read @type {Set<string>} */
    const roots = new Set();
    for (const a of open.attributes ?? []) {
      if (a.type === 'JSXSpreadAttribute') { site.spread = true; continue; }
      const name = a.name?.type === 'JSXIdentifier' ? a.name.name : null;
      if (!name) continue;
      const expr = a.value?.type === 'JSXExpressionContainer' ? a.value.expression : a.value;
      if (name === 'key') { site.key = expr ? text.slice(expr.start, expr.end).slice(0, 60) : ''; continue; }
      // `disabled` alone is `true`
      site.props[name] = !a.value || a.value.type === 'Literal' ? { kind: 'literal' } : classify(expr, env);
      const e = expr && unwrap(expr);
      if (e && !isFunction(e)) walk(e, (m, ps) => { if (m.type === 'Identifier' && isReference(m, ps[ps.length - 1])) roots.add(m.name); });
    }
    const cond = (/** @type {Node} */ test) => {
      const t = text.slice(test.start, test.end).replace(/\s+/g, ' ');
      let passes = false;
      walk(test, (m, ps) => { if (m.type === 'Identifier' && isReference(m, ps[ps.length - 1]) && roots.has(m.name)) passes = true; });
      // a test of a loading flag, or of the very data the element is given, is a parent that waits; else a name like
      // `open` or `visible` is a parent that mounts it when shown
      site.conds.push({ kind: LOADING.test(t) || passes ? 'loading' : OPEN.test(t) ? 'open' : 'other', text: t.slice(0, 60), line: position(lines, test.start).line });
    };
    let crossed = false;
    for (let i = parents.length - 1; i >= at && i >= 0; i--) {
      const q = parents[i];
      if (q.type === 'LogicalExpression' && within(q.right, n)) cond(q.left);
      else if ((q.type === 'ConditionalExpression' || q.type === 'IfStatement') && !within(q.test, n)) cond(q.test);
      else if (q.type === 'SwitchCase' && q.test) cond(parents[i - 1].discriminant);
      else if (q.type === 'CallExpression' && !crossed && q.arguments.some((/** @type {Node} */ a) => within(a, n))) {
        // the element is handed to a call as a value (`dialogs.openModal({ content: <Form /> })`): mounted when that shows it
        const c = unwrap(q.callee);
        const called = c?.type === 'Identifier' ? c.name : c?.type === 'MemberExpression' ? keyName(c.property) ?? '' : '';
        if (!/^(createPortal|cloneElement|memo|forwardRef|observer)$/.test(called)) site.conds.push({ kind: 'open', text: `${called}(…)`, line: position(lines, q.start).line });
      } else if (isFunction(q)) {
        crossed = true;
        const up = parents[i - 1];
        const callee = up?.type === 'CallExpression' && up.arguments.includes(q) ? unwrap(up.callee) : null;
        if (callee?.type === 'MemberExpression' && /^(map|flatMap|forEach|reduce)$/.test(keyName(callee.property) ?? '')) site.map = true;
        // an earlier `if (…) return …` of the function it is rendered in
        if (q.body?.type === 'BlockStatement') for (const s of q.body.body) {
          if (s.end > n.start) break;
          if (s.type === 'IfStatement' && returns(s.consequent)) cond(s.test);
        }
      }
    }
    u.sites.push(site);
  });
  return u;
}

/**
 * @param {{ root: string, dir: string, on: boolean, version: string }} o `dir` is the cache folder; `on` says whether
 *   the summaries are kept there
 */
export async function openUsages({ root, dir, on, version }) {
  const { parseSync } = await import('oxc-parser');

  // every read goes through here, so each answer knows the files it stood on (as in facts.mjs)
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

  /** A file's usage summary, from the cache folder when its text is the same. @param {string} rel @returns {Usage | null} */
  const useOf = (rel) => memo.get(`use\0${rel}`, () => {
    if (rel.includes('node_modules/') || /\.d\.[mc]?ts$/.test(rel)) return null;
    const text = io.read(rel);
    if (text == null || text.length > TOO_BIG) return null;
    const path = join(dir, `use-${sha1(`${version}\0${rel}\0${text}`)}.json`);
    if (on && existsSync(path)) { try { const hit = JSON.parse(readFileSync(path, 'utf8')); if (hit?.schema === 1) return hit; } catch { /* read it again */ } }
    let result = parseSync(rel, text);
    if (result.errors.length && /\.c?js$/.test(rel)) result = parseSync(rel, text, { sourceType: 'commonjs' });
    if (result.errors.length) return null;
    const lines = [0];
    for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lines.push(i + 1);
    const usage = scanUsage(/** @type {Node} */ (result.program), lines, text);
    if (on) { try { mkdirSync(dir, { recursive: true }); const tmp = `${path}.${process.pid}.tmp`; writeFileSync(tmp, JSON.stringify(usage)); renameSync(tmp, path); } catch { /* the cache is never needed */ } }
    return usage;
  });

  /**
   * Which files write a tag by a name, read from their text once a run: the files worth a parse when a component is
   * asked about. Tests and stories are not the app's parents. @type {Map<string, string[]> | null}
   */
  let tagged = null;
  const tags = () => {
    if (tagged) return tagged;
    const map = tagged = new Map();
    const visit = (/** @type {string} */ d) => {
      let entries;
      try { entries = readdirSync(join(root, d), { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const rel = d ? `${d}/${e.name}` : e.name;
        if (e.isDirectory()) { if (!e.name.startsWith('.') && !SKIP_DIR.test(e.name)) visit(rel); continue; }
        if (!/\.(tsx|jsx|js)$/.test(e.name) || SKIP_FILE.test(e.name)) continue;
        let text;
        try { text = readFileSync(join(root, rel), 'utf8'); } catch { continue; }
        if (text.length > TOO_BIG || (e.name.endsWith('.js') && !text.includes('/>') && !text.includes('</'))) continue;
        const seen = new Set();
        for (const m of text.matchAll(/<([A-Z][\w$]*)/g)) seen.add(m[1]);
        for (const t of seen) { const list = map.get(t); if (list) list.push(rel); else map.set(t, [rel]); }
      }
    };
    visit('');
    return map;
  };

  /** Every element of the project that renders the component `name` of `file`. @param {string} file @param {string} name @returns {Found[]} */
  const sitesOf = (file, name) => memo.get(`sites\0${file}\0${name}`, () => {
    const own = useOf(file);
    if (!own) return [];
    /** Whether a local name of some file is the component: through wrappers, then through an import. @type {(f: string, u: Usage, id: string, hops: number, seen: Set<string>) => boolean} */
    const leads = (f, u, id, hops, seen) => {
      /** @type {string | undefined} */
      let x = id;
      for (let i = 0; i < 5 && x; i++, x = u.wraps[x]) {
        if (f === file && x === name) return true;
        const imp = u.imports[x];
        if (imp) return imported(f, imp.from, imp.name, [], hops, seen);
      }
      return false;
    };
    /** @type {(from: string, spec: string, nm: string, path: string[], hops: number, seen: Set<string>) => boolean} */
    const imported = (from, spec, nm, path, hops, seen) => {
      const target = resolveImport(io, memo, from, spec);
      if (typeof target !== 'string') return false;
      if (nm === '*') { if (!path.length) return false; [nm, ...path] = path; }
      return path.length ? false : exported(target, nm, hops + 1, seen);
    };
    /** @type {(f: string, nm: string, hops: number, seen: Set<string>) => boolean} */
    const exported = (f, nm, hops, seen) => {
      const k = `${f}\0${nm}`;
      if (hops > HOPS || seen.has(k)) return false;
      seen.add(k);
      const u = useOf(f);
      if (!u) return false;
      const e = u.exports[nm];
      if (e?.id) return leads(f, u, e.id, hops, seen);
      if (e?.from) return imported(f, e.from, e.name ?? nm, [], hops, seen);
      return nm !== 'default' && u.stars.some(star => imported(f, star, nm, [], hops, seen));
    };

    // the names it may be written under: its own, a wrapper's, an export's, its file's (a default import)
    const known = new Set([name]);
    for (const w of Object.keys(own.wraps)) if (leads(file, own, w, 0, new Set())) known.add(w);
    for (const [ex, e] of Object.entries(own.exports)) if (ex !== 'default' && e.id && leads(file, own, e.id, 0, new Set())) known.add(ex);
    const parts = file.replace(/\.[^./]+$/, '').split('/');
    const base = parts.pop() === 'index' ? parts.pop() : file.replace(/\.[^./]+$/, '').split('/').pop();
    if (base) known.add(base);
    const files = new Set();
    for (const k of known) for (const f of tags().get(k) ?? []) files.add(f);
    /** @type {Found[]} */
    const out = [];
    for (const f of [...files].sort()) {
      const u = useOf(f);
      if (!u) continue;
      /** @type {Map<string, boolean>} */
      const verdict = new Map();
      for (const s of u.sites) {
        const [head, ...path] = s.tag.split('.');
        if (!known.has(head) && !known.has(path[path.length - 1] ?? '')) continue;
        if (!verdict.has(s.tag)) {
          const imp = u.imports[head];
          verdict.set(s.tag, path.length ? !!imp && imported(f, imp.from, imp.name, path, 0, new Set()) : leads(f, u, head, 0, new Set()));
        }
        if (verdict.get(s.tag)) out.push({ ...s, file: f });
      }
    }
    return out;
  });

  /** An element that is mounted anew when it is shown: it has a `key`, or sits under an open, visible or loading test. @param {Found} s */
  const fresh = (s) => s.key != null || s.conds.some(c => c.kind !== 'other');
  /**
   * Whether a component is itself mounted anew wherever it is rendered (a cell's editor, a dialog's body): what it
   * renders is then as fresh as it is. Looked up two levels. @param {string} file @param {string} name @param {number} depth @returns {boolean}
   */
  const shortLived = (file, name, depth) => {
    const sites = sitesOf(file, name);
    return sites.length > 0 && sites.every(s => fresh(s) || (depth < 2 && !!s.parent && shortLived(s.file, s.parent, depth + 1)));
  };

  /**
   * The sites where a prop of a component can change. `mounted`: the value is the parent's state or a hook's data, and
   * the element has no `key` and is not rendered under an open, visible or loading test (nor is every use of its
   * parent), so the component stays mounted across the change. `state`: the parent passes its own state. A prop filled from the parent's own prop is
   * followed to the parent's sites, two levels up.
   * @param {string} file @param {string} name @param {string} prop @param {'mounted' | 'state'} mode @param {number} [depth] @returns {Live[]}
   */
  const live = (file, name, prop, mode, depth = 0) => {
    /** @type {Live[]} */
    const out = [];
    for (const s of sitesOf(file, name)) {
      if (mode === 'mounted' && (fresh(s) || (s.parent && shortLived(s.file, s.parent, 0)))) continue;
      const g = s.props[prop];
      if (!g) continue;   // not passed, or inside a spread: not known
      if (g.kind === 'state' || (g.kind === 'data' && mode === 'mounted')) out.push({ site: s, chain: [s], given: g });
      else if (g.kind === 'prop' && g.via && s.parent && depth < 2) {
        const up = live(s.file, s.parent, g.via, mode, depth + 1);
        if (up.length) out.push({ site: s, chain: [s, ...up[0].chain], given: up[0].given });
      }
    }
    return out;
  };

  /** One file being checked. @param {string} file */
  const open = (file) => {
    /** @type {Set<string>} */
    const deps = new Set();
    /** @type {<T>(ask: () => T, miss: T) => T} */
    const asked = (ask, miss) => {
      recorders.push(deps);
      try { return ask(); } catch (error) { if (process.env.SM_DEBUG) throw error; return miss; } finally { recorders.pop(); }
    };
    return {
      /** @param {string} name a top-level component of this file @returns {Found[]} */
      sites: (name) => asked(() => sitesOf(file, name), []),
      /** @param {string} name @param {string} prop @param {'mounted' | 'state'} mode @returns {Live[]} */
      live: (name, prop, mode) => asked(() => live(file, name, prop, mode), []),
      deps: () => [...deps].filter(d => d !== file).sort(),
    };
  };

  return { open };
}

/** A site as a line of evidence (spec 5.2). @param {Found} s */
export function evidenceOf(s) {
  return { file: s.file, line: s.line, text: `${s.parent ? `\`${s.parent}\`` : 'this file'} renders \`${s.text}\`` };
}
