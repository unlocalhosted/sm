// @ts-check
// What each function of one file awaits or returns, read from that file alone (docs/details.md, "Calls into other
// files"). A summary names the calls a function's answer stands on (`points`), whether each sits where a failure is
// caught, and what the function hands back (`returns`, for a hook). It follows nothing: `facts.mjs` follows the
// references through imports when a check asks whether a call can fail.
import { walk, unwrap, isFunction, keyName, position } from './parse.mjs';

/** @typedef {import('./parse.mjs').Node} Node */
/**
 * What a name or a callee stands for.
 * @typedef {{ k: 'global', path: string[] }
 *   | { k: 'fn', id: string, path: string[] }
 *   | { k: 'import', from: string, name: string, path: string[] }
 *   | { k: 'ret', of: Ref, path: string[], src?: string }} Ref
 */
/**
 * One call a function's answer stands on.
 * @typedef {{ ref: Ref | null, text: string, dotted: string | null, line: number, guarded: boolean, awaited: boolean,
 *   method?: string, quiet?: boolean }} Point `guarded`: a failure here is caught and not thrown again. `quiet`: it
 *   cannot fail for a reason outside the code (a timer wrapped in a promise that takes no `reject`).
 */
/**
 * @typedef {{ name: string, line: number, points: Point[], throws: number | null, verdict: boolean,
 *   returns: Record<string, Ref> | null, async?: true, late?: string[], rtype?: Ref }} FnFact `throws`: the line of a
 *   `throw` nothing in the function catches. `verdict`: a `catch` hands the failure back as a value
 *   (`return { error }`). `async`: calling it starts a step somebody could wait for. `late`: the fields of `this` it
 *   sets only after its own first await (or in a `.then`), and never before: not set when the call returns (spec
 *   21.3.3). `rtype`: the class its return type names.
 */
/**
 * @typedef {{ schema: 1, file: string, exports: Record<string, Ref>, stars: string[], fns: Record<string, FnFact>,
 *   alias: Record<string, Ref>, classes: string[], fields?: Record<string, Ref>, supers?: Record<string, Ref> }} Summary
 *   `alias`: an object's member that is another name (`{ save }`, `{ send: http.post }`). `classes`: their methods are
 *   in `fns` as `Name.method`. `fields`: the class a field holds an instance of, as `Name.field` (its type, or the
 *   `new X()` it is given). `supers`: the class a class extends.
 */

export const VERDICT = new Set(['status', 'success', 'ok', 'error', 'errors', 'failed', 'isSuccess', 'isError']);
/** How deep a named function may sit and still be summarised: a handler inside a callback inside a component. */
const DEPTH = 3;

/** A method call that changes what it is called on. */
export const MUTATES = new Set(['push', 'pop', 'shift', 'unshift', 'splice', 'set', 'add', 'delete', 'clear', 'replace', 'merge', 'sort', 'reverse', 'fill']);

/**
 * The fields of `this` a function sets only after its own first await, or in a `.then`, and never before: what is not
 * yet set when a call to it returns. `this.items[id] = x` and `this.items.push(x)` set `items`.
 * @param {Node} fn @returns {string[]}
 */
export function lateFields(fn) {
  /** @type {Node | null} */
  let first = null;
  walk(fn.body, (n) => {
    if (n !== fn.body && isFunction(n)) return false;
    if (!first && (n.type === 'AwaitExpression' || (n.type === 'ForOfStatement' && n.await))) first = n;
  });
  const early = new Set(), late = new Set();
  walk(fn.body, (n, parents) => {
    // another function's `this` is not ours
    if (n !== fn.body && (n.type === 'FunctionExpression' || n.type === 'FunctionDeclaration' || n.type === 'ClassDeclaration' || n.type === 'ClassExpression')) return false;
    let t = null;
    if (n.type === 'AssignmentExpression') t = unwrap(n.left);
    else if (n.type === 'UpdateExpression') t = unwrap(n.argument);
    else if (n.type === 'CallExpression') { const c = unwrap(n.callee); if (c?.type === 'MemberExpression' && !c.computed && MUTATES.has(keyName(c.property) ?? '')) t = unwrap(c.object); }
    while (t?.type === 'MemberExpression' && unwrap(t.object)?.type !== 'ThisExpression') t = unwrap(t.object);
    if (t?.type !== 'MemberExpression' || t.computed) return;
    const k = keyName(t.property);
    if (!k || k === 'props' || k === 'state') return;
    const later = parents.some((cb, i) => {
      if (!isFunction(cb)) return false;
      const call = parents[i - 1];
      if (call?.type !== 'CallExpression' || !call.arguments.includes(cb)) return false;
      const c = unwrap(call.callee);
      const name = c?.type === 'MemberExpression' ? keyName(c.property) : null;
      return name === 'then' || name === 'finally';
    });
    (later || (first != null && n.start > first.end) ? late : early).add(k);
  });
  return [...late].filter(k => !early.has(k)).sort();
}

/** @param {Ref} ref @param {string[]} extra @returns {Ref} */
export function withPath(ref, extra) {
  return extra.length ? { ...ref, path: [...ref.path, ...extra] } : ref;
}

/** The function a declaration holds: itself, or the first argument of a wrapper (`useCallback(fn)`, `memo(fn)`). @param {Node | null} init @returns {Node | null} */
function heldFunction(init) {
  let n = init && unwrap(init);
  if (n?.type === 'CallExpression' && n.arguments.length && isFunction(unwrap(n.arguments[0]))) {
    n = unwrap(n.arguments[0]);
    // a factory handed to the wrapper (`useRecoilCallback(({ set }) => async () => …)`): the function it makes
    const inner = n.body?.type === 'BlockStatement' ? (n.body.body.length === 1 && n.body.body[0].type === 'ReturnStatement' ? unwrap(n.body.body[0].argument) : null) : unwrap(n.body);
    if (inner && isFunction(inner)) n = inner;
  }
  return n && isFunction(n) ? n : null;
}

/** The awaited or called expression as a short text. @param {Node} n */
function textOf(n) {
  const u = unwrap(n);
  if (u?.type === 'ImportExpression') return 'import(…)';
  if (u?.type === 'CallExpression') { const d = shown(u.callee); return d ? `${d}(…)` : 'a call'; }
  return shown(u) ?? 'a promise';
}
/** A callee as it is written, with `(…)` for each call on the way: `run(…).retain`. @param {Node} n @returns {string | null} */
function shown(n) {
  const u = unwrap(n);
  if (u?.type === 'Identifier') return u.name;
  if (u?.type === 'ThisExpression') return 'this';
  if (u?.type === 'MemberExpression' && !u.computed) { const o = shown(u.object); const k = keyName(u.property); return o && k ? `${o}.${k}` : null; }
  if (u?.type === 'CallExpression') { const o = shown(u.callee); return o ? `${o}(…)` : null; }
  return null;
}
/** `a.b.c` for a chain of plain names, else null. @param {Node} n @returns {string | null} */
export function dottedOf(n) {
  const u = unwrap(n);
  if (u?.type === 'Identifier') return u.name;
  if (u?.type === 'ThisExpression') return 'this';
  if (u?.type === 'MemberExpression' && !u.computed) { const o = dottedOf(u.object); const k = keyName(u.property); return o && k ? `${o}.${k}` : null; }
  if (u?.type === 'CallExpression') { const o = dottedOf(u.callee); return o; }
  return null;
}

/** Every name a pattern binds. @param {Node | null} p @param {(name: string) => void} add */
function patternNames(p, add) {
  if (!p) return;
  if (p.type === 'Identifier') add(p.name);
  else if (p.type === 'ObjectPattern') for (const q of p.properties) patternNames(q.type === 'RestElement' ? q.argument : q.value, add);
  else if (p.type === 'ArrayPattern') for (const q of p.elements) patternNames(q, add);
  else if (p.type === 'AssignmentPattern') patternNames(p.left, add);
  else if (p.type === 'RestElement') patternNames(p.argument, add);
  else if (p.type === 'TSParameterProperty') patternNames(p.parameter, add);
}

/**
 * Reads one file. `summary` is what other files may ask of it; `at` answers for an await in this file itself.
 * @param {string} file @param {{ program: Node, lines: number[] }} parsed
 */
export function scan(file, parsed) {
  /** @type {Record<string, FnFact>} */
  const fns = {};
  /** @type {Record<string, Ref>} */
  const exports = {};
  /** @type {string[]} */
  const stars = [];
  /** @type {string[]} */
  const classes = [];
  /** @type {Map<string, Ref | null>} */
  const top = new Map();
  /** @type {Map<string, Ref>} names imported as types only: they say what class a field or a parameter holds */
  const types = new Map();
  /** @type {Record<string, Ref>} */
  const fields = {};
  /** @type {Record<string, Ref>} */
  const supers = {};
  /**
   * The class a type names: `Library`, `Library | undefined`, `Promise<Library>`. Null for anything that is not a class
   * of this file or a name it imports. @param {Node | null | undefined} t @returns {Ref | null}
   */
  const typeRef = (t) => {
    let n = t?.type === 'TSTypeAnnotation' ? t.typeAnnotation : t;
    if (n?.type === 'TSUnionType') n = n.types.find((/** @type {Node} */ x) => x.type === 'TSTypeReference');
    if (n?.type !== 'TSTypeReference' || n.typeName?.type !== 'Identifier') return null;
    const name = n.typeName.name;
    if (name === 'Promise') return typeRef((n.typeArguments ?? n.typeParameters)?.params?.[0]);
    const r = types.get(name) ?? top.get(name);
    return r && !r.path.length && (r.k === 'import' || (r.k === 'fn' && classes.includes(r.id))) ? r : null;
  };
  /** @type {Map<Node, { id: string, depth: number, bindings: Map<string, Ref | null> | null, cls: string | null }>} */
  const info = new Map();
  /** @type {{ id: string, node: Node, chain: Map<string, Ref | null>[], cls: string | null }[]} functions waiting for their facts */
  const queue = [];
  const lineOf = (/** @type {Node} */ n) => position(parsed.lines, n.start).line;

  /** @param {string} id @param {Node} node @param {Map<string, Ref | null>[]} chain @param {number} depth @param {string | null} cls @returns {Ref} */
  const register = (id, node, chain, depth, cls) => {
    if (!info.has(node)) { info.set(node, { id, depth, bindings: null, cls }); queue.push({ id, node, chain, cls }); }
    return { k: 'fn', id: /** @type {any} */ (info.get(node)).id, path: [] };
  };

  /** @param {Node} n @param {Map<string, Ref | null>[]} chain innermost last @param {string | null} cls @returns {Ref | null} */
  const refOf = (n, chain, cls) => {
    const u = unwrap(n);
    if (!u) return null;
    if (u.type === 'Identifier') {
      for (let i = chain.length - 1; i >= 0; i--) if (chain[i].has(u.name)) return chain[i].get(u.name) ?? null;
      if (top.has(u.name)) return top.get(u.name) ?? null;
      return { k: 'global', path: [u.name] };
    }
    if (u.type === 'ThisExpression') return cls ? { k: 'fn', id: cls, path: [] } : null;
    if (u.type === 'MemberExpression') {
      const key = u.computed ? (unwrap(u.property)?.type === 'Literal' ? String(unwrap(u.property).value) : null) : keyName(u.property);
      const base = key == null ? null : refOf(u.object, chain, cls);
      return base ? withPath(base, [key]) : null;
    }
    // `new Client(…)` hands back an instance as a call hands back its answer
    if (u.type === 'CallExpression' || u.type === 'NewExpression') {
      const of = refOf(u.callee, chain, cls);
      return of ? { k: 'ret', of, path: [] } : null;
    }
    return null;
  };

  /**
   * Binds the names one declarator makes. @param {Node} d @param {Map<string, Ref | null>} into @param {Map<string, Ref | null>[]} chain
   * @param {string} prefix @param {number} depth @param {string | null} cls
   */
  const bind = (d, into, chain, prefix, depth, cls) => {
    const init = d.init ? unwrap(d.init) : null;
    if (d.id?.type === 'Identifier') {
      const name = d.id.name;
      const fn = heldFunction(init);
      if (fn) { into.set(name, depth <= DEPTH ? register(prefix + name, fn, chain, depth, cls) : null); return; }
      const typed = typeRef(d.id.typeAnnotation);
      if (typed) { into.set(name, typed); return; }
      if (init?.type === 'ObjectExpression' && depth === 1) { into.set(name, { k: 'fn', id: name, path: [] }); members(init, name, chain); return; }
      if (init?.type === 'CallExpression' || init?.type === 'NewExpression') { const of = refOf(init.callee, chain, cls); into.set(name, of ? { k: 'ret', of, path: [], src: dottedOf(init.callee) ?? undefined } : null); return; }
      if (init?.type === 'Identifier' || init?.type === 'MemberExpression') { into.set(name, refOf(init, chain, cls)); return; }
      into.set(name, null);
      return;
    }
    // `const { save } = useSave()`, `const [run] = useLazyQuery(…)`, `const { post } = api`
    /** @type {Ref | null} */
    let base = null;
    if (init?.type === 'CallExpression') { const of = refOf(init.callee, chain, cls); base = of ? { k: 'ret', of, path: [], src: dottedOf(init.callee) ?? undefined } : null; }
    else if (init?.type === 'Identifier' || init?.type === 'MemberExpression') base = refOf(init, chain, cls);
    const take = (/** @type {Node | null} */ target, /** @type {string | null} */ key) => {
      const t = target?.type === 'AssignmentPattern' ? target.left : target;
      if (t?.type === 'Identifier') into.set(t.name, base && key != null ? withPath(base, [key]) : null);
      else patternNames(t ?? null, name => into.set(name, null));
    };
    if (d.id?.type === 'ObjectPattern') for (const p of d.id.properties) { if (p.type === 'Property') take(p.value, keyName(p.key, p.computed)); else patternNames(p.argument, name => into.set(name, null)); }
    else if (d.id?.type === 'ArrayPattern') d.id.elements.forEach((/** @type {Node | null} */ e, /** @type {number} */ i) => { if (e) take(e.type === 'RestElement' ? null : e, String(i)); });
  };

  /** The functions an object literal holds, as `name.key`. @param {Node} obj @param {string} id @param {Map<string, Ref | null>[]} chain */
  const members = (obj, id, chain) => {
    for (const p of obj.properties) {
      if (p.type !== 'Property') continue;
      const key = keyName(p.key, p.computed);
      const v = unwrap(p.value);
      if (!key || !v) continue;
      const fn = heldFunction(v);
      if (fn) register(`${id}.${key}`, fn, chain, 2, null);
      else if (v.type === 'ObjectExpression') members(v, `${id}.${key}`, chain);
      else if (v.type === 'Identifier' || v.type === 'MemberExpression') { const r = refOf(v, chain, null); if (r) alias[`${id}.${key}`] = r; }
    }
  };
  /** @type {Record<string, Ref>} */
  const alias = {};

  /**
   * The names a function declares, with what each stands for.
   * @param {Node} fn @param {Map<string, Ref | null>[]} outer @param {{ id: string, depth: number, cls: string | null } | null} [parent] the function around it
   */
  const bindingsOf = (fn, outer, parent = null) => {
    const me = info.get(fn) ?? { id: `${parent?.id ?? ''}>@${fn.start}`, depth: (parent?.depth ?? 0) + 1, bindings: null, cls: parent?.cls ?? null };
    if (!info.has(fn)) info.set(fn, me);
    if (me.bindings) return me.bindings;
    /** @type {Map<string, Ref | null>} */
    const own = new Map();
    me.bindings = own;
    for (const p of fn.params ?? []) {
      const q = p.type === 'TSParameterProperty' ? p.parameter : p;
      const id = q?.type === 'AssignmentPattern' ? q.left : q;
      if (id?.type === 'Identifier' && typeRef(id.typeAnnotation)) own.set(id.name, typeRef(id.typeAnnotation));
      else patternNames(p, name => own.set(name, null));
    }
    const chain = [...outer, own];
    /** @type {Node[]} */
    const decls = [];
    walk(fn.body, (n) => {
      if (n.type === 'FunctionDeclaration' && n.id) { own.set(n.id.name, me.depth < DEPTH ? register(`${me.id}>${n.id.name}`, n, chain, me.depth + 1, me.cls) : null); return false; }
      if (isFunction(n) || n.type === 'ClassDeclaration' || n.type === 'ClassExpression') return false;
      if (n.type === 'VariableDeclarator') decls.push(n);
      if (n.type === 'CatchClause' && n.param) patternNames(n.param, name => own.set(name, null));
    });
    // functions first, so a name used before its line still finds one
    for (const d of decls) if (d.id?.type === 'Identifier' && heldFunction(d.init)) bind(d, own, chain, `${me.id}>`, me.depth + 1, me.cls);
    for (const d of decls) if (!(d.id?.type === 'Identifier' && heldFunction(d.init))) bind(d, own, chain, `${me.id}>`, me.depth + 1, me.cls);
    return own;
  };

  /** The calls an awaited or returned expression stands on. @param {Node} e @param {Map<string, Ref | null>[]} chain @param {string | null} cls @param {boolean} awaited @param {boolean} guarded @returns {Point[]} */
  const pointsOf = (e, chain, cls, awaited, guarded) => {
    const u = unwrap(e);
    if (!u) return [];
    const base = { line: lineOf(u), guarded, awaited };
    if (u.type === 'AwaitExpression') return pointsOf(u.argument, chain, cls, true, guarded);
    if (u.type === 'ConditionalExpression') return [...pointsOf(u.consequent, chain, cls, awaited, guarded), ...pointsOf(u.alternate, chain, cls, awaited, guarded)];
    if (u.type === 'LogicalExpression') return [...pointsOf(u.left, chain, cls, awaited, guarded), ...pointsOf(u.right, chain, cls, awaited, guarded)];
    if (u.type === 'ImportExpression') return [{ ...base, ref: { k: 'global', path: ['import'] }, text: 'import(…)', dotted: null }];
    if (u.type === 'NewExpression') {
      // a promise whose executor takes no `reject` cannot fail from outside: `new Promise(r => setTimeout(r, ms))`
      const ex = unwrap(u.arguments?.[0]);
      const quiet = unwrap(u.callee)?.type === 'Identifier' && unwrap(u.callee).name === 'Promise' && !!ex && isFunction(ex) && ex.params.length < 2;
      return [{ ...base, ref: null, text: 'a new promise', dotted: null, quiet }];
    }
    if (u.type === 'CallExpression') {
      const c = unwrap(u.callee);
      const prop = c?.type === 'MemberExpression' && !c.computed ? keyName(c.property) : null;
      if (prop === 'then' || prop === 'finally') {
        // a second argument to `then` catches what came before it
        return pointsOf(c.object, chain, cls, awaited, guarded || (prop === 'then' && u.arguments.length > 1));
      }
      if (prop === 'catch') return pointsOf(c.object, chain, cls, awaited, true);
      if (prop && ['all', 'race', 'any', 'allSettled'].includes(prop) && unwrap(c.object)?.type === 'Identifier' && unwrap(c.object).name === 'Promise') {
        const list = unwrap(u.arguments[0]);
        if (list?.type !== 'ArrayExpression') return [{ ...base, ref: null, text: textOf(u), dotted: null }];
        return list.elements.flatMap((/** @type {Node | null} */ x) => (x ? pointsOf(x.type === 'SpreadElement' ? x.argument : x, chain, cls, awaited, guarded || prop === 'allSettled') : []));
      }
      /** @type {Point} */
      const point = { ...base, ref: refOf(c, chain, cls), text: textOf(u), dotted: dottedOf(c) };
      // `fetch(url, { method: 'POST' })`, `axios({ method: 'post' })`: the method is what makes it a change
      for (const a of u.arguments.slice(0, 2)) {
        const o = unwrap(a);
        const m = o?.type === 'ObjectExpression' ? o.properties.find((/** @type {Node} */ p) => p.type === 'Property' && keyName(p.key, p.computed) === 'method') : null;
        const v = m && unwrap(m.value);
        if (v?.type === 'Literal' && typeof v.value === 'string') point.method = v.value.toUpperCase();
        else if (m) point.method = '?';
      }
      return [point];
    }
    // a promise held in a name: `const p = fetch(url); … await p`
    if (u.type === 'Identifier' || u.type === 'MemberExpression') {
      const r = refOf(u, chain, cls);
      if (r?.k === 'ret' && !r.path.length) return [{ ...base, ref: r.of, text: `${r.src ?? dottedOf(u) ?? 'a call'}(…)`, dotted: r.src ?? null }];
      return [{ ...base, ref: null, text: textOf(u), dotted: null }];
    }
    return [];
  };

  /** True when a failure at this place is caught and not thrown again. @param {Node[]} parents */
  const caughtHere = (parents) => parents.some((t, i) => t.type === 'TryStatement' && parents[i + 1] === t.block && t.handler && !rethrows(t.handler));

  /** @param {{ id: string, node: Node, chain: Map<string, Ref | null>[], cls: string | null }} job @returns {FnFact} */
  const factOf = ({ id, node: fn, chain: outer, cls }) => {
    const chain = [...outer, bindingsOf(fn, outer)];
    /** @type {Point[]} */
    const points = [];
    /** @type {Record<string, Ref>} */
    const returns = {};
    let throws = null, verdict = false;
    const me = /** @type {{ id: string, depth: number }} */ (info.get(fn));
    const handBack = (/** @type {Node | null} */ value, /** @type {Node[]} */ parents) => {
      const v = value && unwrap(value);
      if (!v) return;
      const set = (/** @type {string} */ key, /** @type {Node} */ x) => {
        if (key in returns) return;
        const held = heldFunction(x);
        const r = held ? (me.depth < DEPTH ? register(`${id}>${key || 'returned'}`, held, chain, me.depth + 1, cls) : null) : refOf(x, chain, cls);
        if (r) returns[key] = r;
      };
      if (v.type === 'ObjectExpression') {
        for (const p of v.properties) { if (p.type !== 'Property') continue; const k = keyName(p.key, p.computed); if (k) set(k, p.value); }
        if (parents.some(p => p.type === 'CatchClause') && v.properties.some((/** @type {Node} */ p) => p.type === 'Property' && VERDICT.has(keyName(p.key, p.computed) ?? ''))) verdict = true;
      } else if (v.type === 'ArrayExpression') v.elements.forEach((/** @type {Node | null} */ x, /** @type {number} */ i) => { if (x && x.type !== 'SpreadElement') set(String(i), x); });
      else if (isFunction(v) || v.type === 'Identifier' || v.type === 'MemberExpression' || v.type === 'CallExpression') set('', v);
      // what the caller's await stands on: a returned call, or (outside an async function) a promise by another name
      if (v.type === 'CallExpression' || v.type === 'ImportExpression' || v.type === 'NewExpression' || v.type === 'ConditionalExpression' || v.type === 'LogicalExpression') {
        points.push(...pointsOf(v, chain, cls, false, false));
      } else if (v.type === 'Identifier' || v.type === 'MemberExpression') {
        const r = refOf(v, chain, cls);
        if (r?.k === 'ret' && !r.path.length) points.push(...pointsOf(v, chain, cls, false, false));
        else if (!r || r.k !== 'fn') (fn.async ? held : points).push({ ref: null, text: textOf(v), dotted: null, line: lineOf(v), guarded: false, awaited: false });
      }
    };
    /** @type {Point[]} what an async function returns by a name: its data, unless nothing else in it could be the wait */
    const held = [];
    // `() => fetch(url)` is `() => { return fetch(url) }`
    const body = fn.body?.type === 'BlockStatement' ? fn.body : { type: 'BlockStatement', start: fn.body.start, end: fn.body.end, body: [{ type: 'ReturnStatement', start: fn.body.start, end: fn.body.end, argument: fn.body }] };
    walk(body, (n, parents) => {
      if (isFunction(n) || n.type === 'ClassDeclaration' || n.type === 'ClassExpression') return false;
      if (n.type === 'AwaitExpression') { points.push(...pointsOf(n.argument, chain, cls, true, caughtHere(parents))); return; }
      if (n.type === 'ForOfStatement' && n.await) points.push({ ref: null, text: 'a stream', dotted: null, line: lineOf(n), guarded: caughtHere(parents), awaited: true });
      if (n.type === 'ReturnStatement' && n.argument && unwrap(n.argument)?.type !== 'AwaitExpression') handBack(n.argument, parents);
      if (n.type === 'ThrowStatement' && throws == null && !caughtHere(parents)) throws = lineOf(n);
    });
    if (!points.length) points.push(...held);
    /** @type {FnFact} */
    const fact = { name: id.replace(/^.*>/, '').replace('#', '.'), line: lineOf(fn), points, throws, verdict, returns: Object.keys(returns).length ? returns : null };
    if (fn.async) fact.async = true;
    const late = fn.async || points.length ? lateFields(fn) : [];
    if (late.length) fact.late = late;
    const rtype = typeRef(fn.returnType);
    if (rtype) fact.rtype = rtype;
    return fact;
  };

  // ── the module's own names
  /** @type {Node[]} */
  const later = [];
  const declare = (/** @type {Node} */ s) => {
    if (s.type === 'FunctionDeclaration' && s.id) top.set(s.id.name, register(s.id.name, s, [], 1, null));
    else if (s.type === 'ClassDeclaration' && s.id) classOf(s.id.name, s);
    else if (s.type === 'VariableDeclaration') for (const d of s.declarations) {
      const init = d.init ? unwrap(d.init) : null;
      if (d.id?.type === 'Identifier' && init?.type === 'ClassExpression') classOf(d.id.name, init);
      else if (d.id?.type === 'Identifier' && heldFunction(init)) bind(d, top, [], '', 1, null);
      else later.push(d);
    }
  };
  /** @type {{ name: string, cls: Node }[]} */
  const classNodes = [];
  /** A class's methods, as `Name#method`; `this` inside them is the class. @param {string} name @param {Node} cls */
  const classOf = (name, cls) => {
    top.set(name, { k: 'fn', id: name, path: [] });
    classes.push(name);
    classNodes.push({ name, cls });
    for (const m of cls.body?.body ?? []) {
      if (m.type !== 'MethodDefinition' && m.type !== 'PropertyDefinition') continue;
      const k = keyName(m.key, m.computed);
      const fn = m.value ? heldFunction(m.value) : null;
      if (k && fn && m.kind !== 'constructor') register(`${name}.${k}`, fn, [], 2, name);
    }
  };
  for (const s of parsed.program.body) {
    if (s.type === 'ImportDeclaration') {
      const from = String(s.source.value);
      if (s.importKind === 'type') {
        for (const sp of s.specifiers) { const name = sp.type === 'ImportDefaultSpecifier' ? 'default' : sp.type === 'ImportNamespaceSpecifier' ? null : keyName(sp.imported) ?? sp.imported?.value; if (name) types.set(sp.local.name, { k: 'import', from, name, path: [] }); }
        continue;
      }
      for (const sp of s.specifiers) {
        const name = sp.type === 'ImportDefaultSpecifier' ? 'default' : sp.type === 'ImportNamespaceSpecifier' ? '*' : keyName(sp.imported) ?? sp.imported?.value;
        if (sp.importKind === 'type') { if (name && name !== '*') types.set(sp.local.name, { k: 'import', from, name, path: [] }); continue; }
        if (name) top.set(sp.local.name, { k: 'import', from, name, path: [] });
      }
    } else if (s.type === 'ExportNamedDeclaration' && s.declaration) declare(s.declaration);
    else if (s.type === 'ExportDefaultDeclaration' && (s.declaration.type === 'FunctionDeclaration' || s.declaration.type === 'ClassDeclaration') && s.declaration.id) declare(s.declaration);
    else declare(s);
  }
  for (const d of later) {
    const init = d.init ? unwrap(d.init) : null;
    // CommonJS: `const x = require('./y')`, `const { a } = require('./y')`
    const req = init?.type === 'CallExpression' && unwrap(init.callee)?.type === 'Identifier' && unwrap(init.callee).name === 'require' && unwrap(init.arguments[0])?.type === 'Literal' ? String(unwrap(init.arguments[0]).value) : null;
    if (req && d.id?.type === 'Identifier') top.set(d.id.name, { k: 'import', from: req, name: '*', path: [] });
    else if (req && d.id?.type === 'ObjectPattern') { for (const p of d.id.properties) if (p.type === 'Property' && p.value?.type === 'Identifier') { const k = keyName(p.key, p.computed); if (k) top.set(p.value.name, { k: 'import', from: req, name: k, path: [] }); } }
    else bind(d, top, [], '', 1, null);
  }

  // ── what each class's fields hold, and what it extends: `library: Library`, `library = new Library(this)`,
  //    `constructor(private root: RootStore)`, `this.auth = new AuthStore(this)` in the constructor
  for (const { name, cls } of classNodes) {
    const sup = cls.superClass ? refOf(cls.superClass, [], null) : null;
    if (sup && sup.k !== 'global') supers[name] = sup;
    const put = (/** @type {string | null} */ k, /** @type {Ref | null} */ r) => { if (k && r && !(`${name}.${k}` in fields)) fields[`${name}.${k}`] = r; };
    const made = (/** @type {Node | null} */ v, /** @type {Map<string, Ref>} */ params) => {
      const u = v && unwrap(v);
      if (u?.type === 'NewExpression') { const r = refOf(u.callee, [], null); return r && r.k !== 'global' ? r : null; }
      return u?.type === 'Identifier' ? params.get(u.name) ?? null : null;
    };
    for (const m of cls.body?.body ?? []) {
      if (m.type === 'PropertyDefinition' && !m.computed && !m.static) put(keyName(m.key), typeRef(m.typeAnnotation) ?? made(m.value, new Map()));
      if (m.type !== 'MethodDefinition' || m.kind !== 'constructor') continue;
      /** @type {Map<string, Ref>} */
      const params = new Map();
      for (const p of m.value?.params ?? []) {
        const q = p.type === 'TSParameterProperty' ? p.parameter : p;
        const id = q?.type === 'AssignmentPattern' ? q.left : q;
        const r = id?.type === 'Identifier' ? typeRef(id.typeAnnotation) : null;
        if (!r) continue;
        params.set(id.name, r);
        if (p.type === 'TSParameterProperty') put(id.name, r);
      }
      for (const st of m.value?.body?.body ?? []) {
        const e = st.type === 'ExpressionStatement' ? st.expression : null;
        const left = e?.type === 'AssignmentExpression' && e.operator === '=' ? unwrap(e.left) : null;
        if (left?.type === 'MemberExpression' && !left.computed && unwrap(left.object)?.type === 'ThisExpression') put(keyName(left.property), made(e.right, params));
      }
    }
  }

  // ── what the module hands out
  const out = (/** @type {string} */ name, /** @type {Ref | null | undefined} */ ref) => { if (ref && !(name in exports)) exports[name] = ref; };
  const value = (/** @type {Node} */ e, /** @type {string} */ id) => {
    const v = unwrap(e);
    const fn = heldFunction(v);
    if (fn) return register(id, fn, [], 1, null);
    if (v?.type === 'ObjectExpression') { members(v, id, []); return /** @type {Ref} */ ({ k: 'fn', id, path: [] }); }
    return v ? refOf(v, [], null) : null;
  };
  for (const s of parsed.program.body) {
    if (s.type === 'ExportAllDeclaration') {
      if (s.exportKind === 'type') continue;
      if (s.exported) out(keyName(s.exported) ?? s.exported.value, { k: 'import', from: String(s.source.value), name: '*', path: [] });
      else stars.push(String(s.source.value));
    } else if (s.type === 'ExportNamedDeclaration') {
      if (s.exportKind === 'type') continue;
      const d = s.declaration;
      if (d?.type === 'FunctionDeclaration' || d?.type === 'ClassDeclaration') { if (d.id) out(d.id.name, top.get(d.id.name)); }
      else if (d?.type === 'VariableDeclaration') for (const x of d.declarations) patternNames(x.id, name => out(name, top.get(name)));
      for (const sp of s.specifiers ?? []) {
        const local = keyName(sp.local) ?? sp.local?.value, name = keyName(sp.exported) ?? sp.exported?.value;
        if (!local || !name || sp.exportKind === 'type') continue;
        out(name, s.source ? { k: 'import', from: String(s.source.value), name: local, path: [] } : top.get(local));
      }
    } else if (s.type === 'ExportDefaultDeclaration') {
      const d = s.declaration;
      if ((d.type === 'FunctionDeclaration' || d.type === 'ClassDeclaration') && d.id) out('default', top.get(d.id.name));
      else out('default', value(d, 'default'));
    } else if (s.type === 'ExpressionStatement' && s.expression.type === 'AssignmentExpression' && s.expression.operator === '=') {
      // CommonJS: `module.exports = …`, `module.exports.a = …`, `exports.a = …`
      const left = dottedOf(s.expression.left);
      if (left === 'module.exports') {
        const v = unwrap(s.expression.right);
        if (v?.type === 'ObjectExpression') for (const p of v.properties) { if (p.type !== 'Property') continue; const k = keyName(p.key, p.computed); if (k) out(k, value(p.value, k)); }
        else out('default', value(s.expression.right, 'default'));
      } else {
        const m = left ? /^(?:module\.)?exports\.([A-Za-z_$][\w$]*)$/.exec(left) : null;
        if (m) out(m[1], value(s.expression.right, m[1]));
      }
    }
  }

  // ── every summarised function's facts; reading one may add the functions it declares
  for (let i = 0; i < queue.length; i++) if (!(queue[i].id in fns)) fns[queue[i].id] = factOf(queue[i]);

  /** The names in reach inside these nodes, and whose `this` it is. @param {Node[]} parents outermost first */
  const reach = (parents) => {
    /** @type {Map<string, Ref | null>[]} */
    const chain = [];
    let cls = null, around = null;
    for (const p of parents) {
      if (!isFunction(p)) continue;
      chain.push(bindingsOf(p, [...chain], around));
      around = info.get(p) ?? null;
      cls = around?.cls ?? cls;
    }
    return { chain, cls };
  };
  /** @type {WeakMap<Node, Node[]> | null} */
  let chains = null;
  /**
   * The calls an await of this file stands on, with the names in reach where it is written.
   * @param {Node} wait an AwaitExpression of this file @returns {Point[]}
   */
  const at = (wait) => {
    if (!chains) {
      chains = new WeakMap();
      const map = chains;
      walk(parsed.program, (n, parents) => { if (n.type === 'AwaitExpression') map.set(n, [...parents]); });
    }
    const parents = chains.get(wait);
    if (!parents) return [];
    const { chain, cls } = reach(parents);
    const before = queue.length;
    const points = pointsOf(wait.argument, chain, cls, true, false);
    for (let i = before; i < queue.length; i++) if (!(queue[i].id in fns)) fns[queue[i].id] = factOf(queue[i]);
    return points;
  };

  /**
   * What a callee of this file stands for, with the names in reach where it is written.
   * @param {Node} callee @param {Node[]} parents of the call, outermost first @returns {Ref | null}
   */
  const ref = (callee, parents) => { const { chain, cls } = reach(parents); return refOf(callee, chain, cls); };

  /** @type {Summary} */
  const summary = { schema: 1, file, exports, stars, fns, alias, classes };
  if (Object.keys(fields).length) summary.fields = fields;
  if (Object.keys(supers).length) summary.supers = supers;
  return { summary, at, ref };
}

/** A `catch` that throws again, at any depth of its own body. @param {Node} handler */
function rethrows(handler) {
  let found = false;
  walk(handler.body, (n) => {
    if (found || isFunction(n)) return false;
    if (n.type === 'ThrowStatement') found = true;
  });
  return found;
}
