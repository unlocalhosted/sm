// @ts-check
// sm/not-observed (spec 21.6.2): a React component that reads an observable field of a MobX store while it renders and
// is not wrapped in `observer(…)`. MobX re-renders only observers, so the component shows the value it read first and
// misses every later change (https://mobx.js.org/react-integration.html, "observer"; and "Always read observables
// inside observer components").
// What makes a name a store's observable field is read from the store's own class, in the file a hook or an import
// leads to (`facts.observed`, spec 21.2's reader): `@observable`/`@computed` members, the keys `makeObservable(this,
// { … })` marks observable or computed, and every field and getter of a class that calls `makeAutoObservable(this)`.
// Only a read during render counts: one in a handler or an effect is taken at that moment and is right.
import { finding } from '../findings.mjs';
import { walk, unwrap, isFunction, keyName } from '../parse.mjs';
import { runsNow } from '../pins.mjs';

/** @typedef {import('../parse.mjs').Node} Node */
/** @typedef {{ own: string[], near: string[], far: string[] }} Observed */

const RULE = 'sm/not-observed';
/** Fields that name the thing and do not change while it is the same thing: reading one once is right. */
const SAME = new Set(['id', 'key', 'uuid']);
/** Text that says a file may declare observables: read before parsing. */
export const MOBX = /makeObservable|makeAutoObservable|@observable|@computed/;

/** The last name of a call or a decorator: `observable.ref` → `observable`, `a.b()` → `b`. @param {Node | undefined} node */
function headName(node) {
  let c = unwrap(/** @type {Node} */ (node));
  if (c?.type === 'CallExpression') c = unwrap(c.callee);
  while (c?.type === 'MemberExpression') c = unwrap(c.object);
  return c?.type === 'Identifier' ? c.name : null;
}

/**
 * The observable fields of every class of a file: names a component must be an observer to follow.
 * @param {Node} program @returns {string[]}
 */
export function observableFields(program) {
  /** @type {Set<string>} */
  const out = new Set();
  walk(program, (cls) => {
    if (cls.type !== 'ClassDeclaration' && cls.type !== 'ClassExpression') return;
    const members = cls.body?.body ?? [];
    let auto = false;
    for (const m of members) {
      const k = keyName(m.key, m.computed);
      // `@observable x`, `@observable.ref x`, `@computed get y()`
      if (k && (m.decorators ?? []).some((/** @type {Node} */ d) => ['observable', 'computed'].includes(headName(d.expression) ?? ''))) out.add(k);
      if (m.type !== 'MethodDefinition' || m.kind !== 'constructor') continue;
      walk(m.value, (n) => {
        if (n.type !== 'CallExpression') return;
        const name = headName(n);
        if (name === 'makeAutoObservable' && unwrap(n.arguments[0])?.type === 'ThisExpression') auto = true;
        const marks = unwrap(n.arguments[1]);
        if (name !== 'makeObservable' || unwrap(n.arguments[0])?.type !== 'ThisExpression' || marks?.type !== 'ObjectExpression') return;
        for (const p of marks.properties) {
          const key = p.type === 'Property' ? keyName(p.key, p.computed) : null;
          if (key && ['observable', 'computed'].includes(headName(p.value) ?? '')) out.add(key);
        }
      });
    }
    // makeAutoObservable: every field that is not a function, and every getter
    if (auto) for (const m of members) {
      const k = keyName(m.key, m.computed);
      if (!k || m.static) continue;
      if (m.type === 'PropertyDefinition' && !(m.value && isFunction(unwrap(m.value)))) out.add(k);
      if (m.type === 'MethodDefinition' && m.kind === 'get') out.add(k);
    }
  });
  return [...out];
}

/** The name of what a call calls: `useStores()` → `useStores`. @param {Node | undefined} node */
function calleeName(node) {
  const n = unwrap(/** @type {Node} */ (node));
  if (n?.type !== 'CallExpression') return null;
  const c = unwrap(n.callee);
  return c?.type === 'Identifier' ? c.name : null;
}

/** The first name of a chain of members and calls: `a.b.get(x).c` → `a`; null when it starts with something else. @param {Node | undefined} node */
function rootName(node) {
  let c = unwrap(/** @type {Node} */ (node));
  for (;;) {
    if (c?.type === 'MemberExpression') c = unwrap(c.object);
    else if (c?.type === 'CallExpression') c = unwrap(c.callee);
    else break;
  }
  return c?.type === 'Identifier' ? c.name : null;
}

/** `a`, `a.b`, `a.b.c`: names only, no call and no computed key. @param {Node | undefined} node */
function plainChain(node) {
  let c = unwrap(/** @type {Node} */ (node));
  while (c?.type === 'MemberExpression' && !c.computed) c = unwrap(c.object);
  return c?.type === 'Identifier';
}

/**
 * @param {string} file @param {any} parsed @param {any[]} _machines
 * @param {any} [facts] `facts.observed(source)`: the observable names a file leads to
 * @returns {any[]} findings
 */
export function notObserved(file, parsed, _machines, facts) {
  /** @type {any[]} */
  const out = [];
  if (typeof facts?.observed !== 'function') return out;
  // what this file imports from the project: local name → where from
  /** @type {Map<string, string>} */
  const imports = new Map();
  for (const s of parsed.program.body) {
    if (s.type !== 'ImportDeclaration' || s.importKind === 'type' || typeof s.source?.value !== 'string') continue;
    for (const sp of s.specifiers ?? []) if (sp.importKind !== 'type' && sp.local?.name && sp.type !== 'ImportNamespaceSpecifier') imports.set(sp.local.name, s.source.value);
  }
  if (!imports.size) return out;
  /** @type {Map<string, Observed | null>} */
  const asked = new Map();
  const observed = (/** @type {string} */ local) => {
    const source = imports.get(local);
    if (!source) return null;
    if (!asked.has(source)) asked.set(source, facts.observed(source));
    return asked.get(source) ?? null;
  };

  // names an `observer(…)` call anywhere in the file wraps: `export default observer(Row)`, `withRouter(observer(Row))`
  /** @type {Set<string>} */
  const wrapped = new Set();
  walk(parsed.program, (n) => {
    if (n.type === 'CallExpression' && ['observer', 'inject', 'useObserver'].includes(headName(n) ?? '')) walk(n, (u) => { if (u.type === 'Identifier') wrapped.add(u.name); if (isFunction(u)) return false; });
  });

  walk(parsed.program, (fn, parents) => {
    if (!isFunction(fn)) return;
    if (parents.some(isFunction)) return false;   // a component is the outermost function
    const up = parents[parents.length - 1];
    const held = [...parents].reverse().find(p => p.type === 'VariableDeclarator');
    const name = fn.id?.name ?? (held?.id?.type === 'Identifier' ? held.id.name : up?.type === 'ExportDefaultDeclaration' ? 'default' : null);
    if (!name || !/^[A-Z]/.test(name)) return false;
    // already an observer: wrapped where it is written, or by name elsewhere in the file
    if (parents.some(p => p.type === 'CallExpression' && ['observer', 'inject'].includes(headName(p) ?? ''))) return false;
    if (wrapped.has(name) || (fn.id?.name && wrapped.has(fn.id.name))) return false;

    /** local name → what it holds: a store a hook or an import gave, a part of one, or a value taken from one @type {Map<string, { o: Observed, via: string, top: boolean }>} */
    const stores = new Map();
    /** @type {{ node: Node, field: string, via: string } | null} */
    let hit = null;
    let jsx = false, observerInside = false;
    const read = (/** @type {Node} */ node, /** @type {string} */ field, /** @type {string} */ via) => { if (!hit || node.start < hit.node.start) hit = { node, field, via }; };

    walk(fn.body, (n, inner) => {
      if (isFunction(n) && !runsNow(n, inner)) return false;   // a handler, an effect: read at that moment
      if (n.type === 'JSXElement' || n.type === 'JSXFragment') jsx = true;
      if (n.type === 'JSXOpeningElement' && n.name?.type === 'JSXIdentifier' && n.name.name === 'Observer') observerInside = true;
      if (n.type === 'CallExpression' && calleeName(n) === 'useObserver') observerInside = true;
      if (n.type === 'VariableDeclarator' && n.init) {
        const init = unwrap(n.init);
        const hook = calleeName(init);
        const o = hook && /^use[A-Z]/.test(hook) ? observed(hook) : null;
        /** @type {{ o: Observed, via: string, top: boolean } | null} */
        let from = o ? { o, via: `${hook}()`, top: true } : null;
        if (!from) {
          const root = rootName(init);
          const known = root && init !== undefined ? stores.get(root) : null;
          // a part of a store taken by name (`const ui = stores.ui`); what a call hands back is not followed
          if (known && plainChain(init)) from = { o: known.o, via: known.via, top: false };
        }
        if (!from) return;
        if (n.id.type === 'Identifier') stores.set(n.id.name, from);
        if (n.id.type === 'ObjectPattern') for (const p of n.id.properties) {
          if (p.type !== 'Property') continue;
          const k = keyName(p.key, p.computed);
          const local = p.value?.type === 'Identifier' ? p.value.name : null;
          if (!k || SAME.has(k)) continue;
          // straight off a hook, a name is a field of what the hook hands back: only that class's own names count
          if ((from.top ? from.o.near : from.o.far).includes(k)) read(p, k, from.via);
          else if (local) stores.set(local, { ...from, top: false });
        }
        return;
      }
      if (n.type !== 'MemberExpression' || n.computed) return;
      const field = keyName(n.property);
      const obj = unwrap(n.object);
      // `store.field`, `store.part.field`, and an imported store object's own `store.field`
      const base = obj?.type === 'Identifier' ? obj.name : obj?.type === 'MemberExpression' && !obj.computed && unwrap(obj.object)?.type === 'Identifier' ? unwrap(obj.object).name : null;
      if (!field || !base || SAME.has(field)) return;
      let known = stores.get(base);
      if (!known && obj?.type === 'Identifier' && /^[a-z]/.test(base) && imports.has(base)) {
        const o = observed(base);
        if (o?.own.includes(field)) known = { o: { own: o.own, near: o.own, far: o.own }, via: base, top: false };
      }
      if (!known || !known.o.far.includes(field)) return;
      // not a read of its value: a method called, a handler handed on, a write
      let i = inner.length - 1;
      while (i >= 0 && unwrap(inner[i]) === n && inner[i] !== n) i--;
      const p = inner[i];
      if (p?.type === 'CallExpression' && unwrap(p.callee) === n) return;
      if (p?.type === 'AssignmentExpression' && unwrap(p.left) === n) return;
      if (p?.type === 'UpdateExpression') return;
      if (inner.some(x => x.type === 'JSXAttribute' && /^on[A-Z]/.test(x.name?.name ?? ''))) return;
      read(n, field, known.via);
    });
    if (hit && jsx && !observerInside) {
      const h = /** @type {{ node: Node, field: string, via: string }} */ (hit);
      const line = parsed.lines.findLastIndex((/** @type {number} */ s) => s <= h.node.start) + 1;
      out.push(finding({
        rule: RULE, level: 'advice', file, lines: parsed.lines, node: h.node, machine: null, scope: name, detail: `${h.via.replace(/\(\)$/, '')}:${h.field}`,
        message: `\`${name}\` reads \`${h.field}\`, an observable field of the MobX store from \`${h.via}\`, while it renders (line ${line}), and is not wrapped in \`observer(…)\`. It shows the value it read first and does not render again when the store changes.`,
        fix: `Wrap the component: \`const ${name === 'default' ? 'Component' : name} = observer(function ${name === 'default' ? 'Component' : name}(…) { … })\`, with \`observer\` from \`mobx-react-lite\` (or \`mobx-react\`).`,
      }));
    }
    return false;
  });
  return out;
}
