// @ts-check
// States declared with Zod or Effect (docs/lld/provers-and-schemas.md, piece C), read from one file's syntax. A schema
// alone is never a machine: this only says which values a write or a test names, so the machine test of spec 18.3 can
// see `Status.enum.loading`, `{ status: 'loading' }`, `State.Loading()` or `Ref.set(ref, …)` the way it sees a string.
//   Zod:    z.enum([...]) and z.union of z.literal (a constant's members: X.enum.a, X.Values.a, X.Enum.a)
//   Effect: Schema.Literal(...), Data.taggedEnum (State.Idle(), or Idle() destructured), $is and $match,
//           Match.value(x).pipe(Match.tag(...)), and Ref / SubscriptionRef / SynchronizedRef reads and writes
// A tagged value is an object whose tag (`_tag`, `status`, `type`, `kind`, `state`, `phase`, `step`) is a literal.
import { walk, unwrap, isStringLiteral, keyName } from './parse.mjs';

/** @typedef {import('./parse.mjs').Node} Node */
/** @typedef {{ enums: Map<string, string[]>, spaces: Set<string>, ctors: Set<string>, is: Set<string>, match: Set<string> }} Schemas */

/** The properties a tagged union is told apart by. */
export const TAGS = ['_tag', 'status', 'type', 'kind', 'state', 'phase', 'step'];
const REF = /^(Ref|SubscriptionRef|SynchronizedRef)$/;
const SETS = new Set(['set', 'getAndSet', 'setAndGet']);
const UPDATES = new Set(['update', 'updateAndGet', 'getAndUpdate', 'updateSome', 'updateSomeAndGet']);
const MODIFIES = new Set(['modify', 'modifySome']);

/** The last name of a callee (`z.enum` → enum, `Eff.Data.taggedEnum` → taggedEnum). @param {Node | null | undefined} c */
const last = (c) => { const u = unwrap(c); return u?.type === 'Identifier' ? u.name : u?.type === 'MemberExpression' && !u.computed ? keyName(u.property) : null; };
/** The name before the last (`Eff.Data.taggedEnum` → Data). @param {Node | null | undefined} c */
const owner = (c) => { const u = unwrap(c); return u?.type === 'MemberExpression' ? last(u.object) : null; };
const strings = (/** @type {Node[]} */ xs) => xs.map(x => unwrap(x)).filter(isStringLiteral).map(x => x.value);

/** The file's schemas. @param {Node} program @returns {Schemas} */
export function indexSchemas(program) {
  /** @type {Schemas} */
  const s = { enums: new Map(), spaces: new Set(), ctors: new Set(), is: new Set(), match: new Set() };
  let zod = false, effect = false;
  for (const st of program.body) if (st.type === 'ImportDeclaration') {
    const from = String(st.source?.value ?? '');
    if (/^zod(\/|$)/.test(from)) zod = true;
    if (/^(effect|@effect\/)/.test(from)) effect = true;
  }
  if (!zod && !effect) return s;
  walk(program, (n) => {
    if (n.type !== 'VariableDeclarator' || !n.init) return;
    let init = unwrap(n.init);
    // `z.enum([...]).describe(…)`, `Schema.Literal(…).pipe(…)`: the schema is the innermost call
    while (init?.type === 'CallExpression' && unwrap(init.callee)?.type === 'MemberExpression' && unwrap(unwrap(init.callee).object)?.type === 'CallExpression'
      && !['enum', 'Literal', 'union', 'Union', 'taggedEnum'].includes(/** @type {string} */ (last(init.callee)))) init = unwrap(unwrap(init.callee).object);
    if (init?.type !== 'CallExpression') return;
    const fn = last(init.callee), on = owner(init.callee);
    if (n.id?.type === 'Identifier') {
      if (zod && fn === 'enum' && unwrap(init.arguments[0])?.type === 'ArrayExpression') { const v = strings(unwrap(init.arguments[0]).elements); if (v.length) s.enums.set(n.id.name, v); }
      if (zod && fn === 'union' && unwrap(init.arguments[0])?.type === 'ArrayExpression') {
        const v = unwrap(init.arguments[0]).elements.map((/** @type {Node} */ e) => unwrap(e)).filter((/** @type {Node} */ e) => e?.type === 'CallExpression' && last(e.callee) === 'literal').flatMap((/** @type {Node} */ e) => strings(e.arguments));
        if (v.length >= 2) s.enums.set(n.id.name, v);
      }
      if (effect && fn === 'Literal' && on === 'Schema') { const v = strings(init.arguments); if (v.length >= 2) s.enums.set(n.id.name, v); }
      if (effect && fn === 'taggedEnum') s.spaces.add(n.id.name);
    }
    // const { Idle, Loading, $is, $match } = Data.taggedEnum<State>()
    if (effect && fn === 'taggedEnum' && n.id?.type === 'ObjectPattern') for (const p of n.id.properties) {
      const k = keyName(p.key), v = unwrap(p.value);
      const local = v?.type === 'Identifier' ? v.name : null;
      if (!k || !local) continue;
      if (k === '$is') s.is.add(local); else if (k === '$match') s.match.add(local); else if (/^[A-Z]/.test(k)) s.ctors.add(local);
    }
  });
  // a tagged enum made in another file: its namespace is known by what is called on it here (`State.$match(…)`)
  if (effect) walk(program, (n) => {
    if (n.type === 'MemberExpression' && !n.computed && ['$is', '$match'].includes(/** @type {string} */ (keyName(n.property))) && unwrap(n.object)?.type === 'Identifier') s.spaces.add(unwrap(n.object).name);
  });
  return s;
}

/** The strings a plain written value can be (`'a'`, `Status.enum.a`, either side of a condition, an updater's answer). @param {Node | null | undefined} v @param {Schemas} s @returns {string[]} */
export function plainValues(v, s) {
  const u = v && unwrap(v);
  if (!u) return [];
  if (isStringLiteral(u)) return [u.value];
  const e = enumMember(u, s);
  if (e) return [e];
  if (u.type === 'ConditionalExpression') return [...plainValues(u.consequent, s), ...plainValues(u.alternate, s)];
  if ((u.type === 'ArrowFunctionExpression' || u.type === 'FunctionExpression') && u.body?.type !== 'BlockStatement') return plainValues(u.body, s);
  return [];
}

/** `Status.enum.a`, `Status.Values.a`, `Status.Enum.a` of a known enum: `a`. @param {Node} u @param {Schemas} s */
function enumMember(u, s) {
  if (u.type !== 'MemberExpression' || u.computed) return null;
  const mid = unwrap(u.object);
  if (mid?.type !== 'MemberExpression' || mid.computed || !['enum', 'Values', 'Enum'].includes(/** @type {string} */ (keyName(mid.property)))) return null;
  const base = unwrap(mid.object);
  const name = keyName(u.property);
  return base?.type === 'Identifier' && s.enums.get(base.name)?.includes(/** @type {string} */ (name)) ? name : null;
}

/**
 * What a written value says its tag is: `{ status: 'a', … }`, `{ ...prev, status: 'a' }`, `State.A(…)`, `A(…)` from a
 * destructured tagged enum (tag `_tag`), either side of a condition, an updater's answer. Each as [tag, value].
 * @param {Node | null | undefined} v @param {Schemas} s @returns {[string, string][]}
 */
export function taggedValues(v, s) {
  const u = v && unwrap(v);
  if (!u) return [];
  if (u.type === 'ObjectExpression') {
    for (const p of u.properties) {
      if (p.type !== 'Property' || p.computed) continue;
      const k = keyName(p.key);
      if (!k || !TAGS.includes(k)) continue;
      const val = plainValues(p.value, s);
      if (val.length === 1) return [[k, val[0]]];
    }
    return [];
  }
  if (u.type === 'CallExpression' || u.type === 'NewExpression') {
    const c = unwrap(u.callee);
    if (c?.type === 'MemberExpression' && !c.computed && unwrap(c.object)?.type === 'Identifier' && s.spaces.has(unwrap(c.object).name)) {
      const k = keyName(c.property);
      if (k && /^[A-Z]/.test(k)) return [['_tag', k]];
    }
    if (c?.type === 'Identifier' && s.ctors.has(c.name)) return [['_tag', c.name]];
  }
  if (u.type === 'ConditionalExpression') return [...taggedValues(u.consequent, s), ...taggedValues(u.alternate, s)];
  if ((u.type === 'ArrowFunctionExpression' || u.type === 'FunctionExpression') && u.body?.type !== 'BlockStatement') return taggedValues(u.body, s);
  return [];
}

/**
 * A call that reads or writes an Effect ref: `Ref.set(r, v)`, `SubscriptionRef.update(r, f)`, `Ref.modify(r, f)` (the
 * new value is the second of the pair f returns), `Ref.get(r)`. `Eff.Ref.set` counts too.
 * @param {Node} node @returns {{ op: 'get' | 'write', target: Node, value: Node | null } | null}
 */
export function refCall(node) {
  if (node.type !== 'CallExpression' || !node.arguments.length) return null;
  const c = unwrap(node.callee);
  if (c?.type !== 'MemberExpression' || c.computed || !REF.test(/** @type {string} */ (last(c.object)))) return null;
  const op = /** @type {string} */ (keyName(c.property));
  const target = unwrap(node.arguments[0]);
  if (op === 'get') return { op: 'get', target, value: null };
  if (SETS.has(op)) return { op: 'write', target, value: node.arguments[1] ? unwrap(node.arguments[1]) : null };
  if (UPDATES.has(op)) return { op: 'write', target, value: node.arguments[1] ? unwrap(node.arguments[1]) : null };
  if (MODIFIES.has(op)) {
    const f = unwrap(node.arguments[1]);
    const body = f && (f.type === 'ArrowFunctionExpression' || f.type === 'FunctionExpression') && f.body?.type !== 'BlockStatement' ? unwrap(f.body) : null;
    return { op: 'write', target, value: body?.type === 'ArrayExpression' ? unwrap(body.elements[1]) : null };
  }
  return null;
}

/** A ref made with its first value: `Ref.unsafeMake(v)`, `SubscriptionRef.make(v)` (also behind `yield*`). @param {Node | null | undefined} init @returns {Node | null | undefined} undefined: no ref */
export function refMade(init) {
  let u = init && unwrap(init);
  if (u?.type === 'YieldExpression') u = unwrap(u.argument);
  if (u?.type !== 'CallExpression') return undefined;
  const c = unwrap(u.callee);
  if (c?.type !== 'MemberExpression' || !REF.test(/** @type {string} */ (last(c.object))) || !['make', 'unsafeMake'].includes(/** @type {string} */ (keyName(c.property)))) return undefined;
  return u.arguments[0] ? unwrap(u.arguments[0]) : null;
}

/**
 * The tags a test names about a value: `$is('A')(x)` / `State.$is('A')(x)`, `State.$match(x, { A, B })`,
 * `$match({ A, B })(x)`, `Match.value(x).pipe(Match.tag('A', …), Match.tags({ B }))`. Each as [subject, tags].
 * @param {Node} node @param {Schemas} s @returns {{ subject: Node, tags: string[] } | null}
 */
export function tagTest(node, s) {
  if (node.type !== 'CallExpression') return null;
  const c = unwrap(node.callee);
  const isIs = (/** @type {Node} */ x) => (x?.type === 'Identifier' && s.is.has(x.name)) || (x?.type === 'MemberExpression' && !x.computed && keyName(x.property) === '$is' && s.spaces.has(/** @type {string} */ (last(x.object))));
  const isMatch = (/** @type {Node} */ x) => (x?.type === 'Identifier' && s.match.has(x.name)) || (x?.type === 'MemberExpression' && !x.computed && keyName(x.property) === '$match' && s.spaces.has(/** @type {string} */ (last(x.object))));
  const keys = (/** @type {Node} */ o) => unwrap(o)?.type === 'ObjectExpression' ? unwrap(o).properties.map((/** @type {Node} */ p) => keyName(p.key)).filter(Boolean) : [];
  // $is('A')(x)
  if (c?.type === 'CallExpression' && isIs(unwrap(c.callee)) && node.arguments[0]) return { subject: unwrap(node.arguments[0]), tags: strings(c.arguments) };
  // State.$match(x, { A, B }) and $match({ A, B })(x)
  if (isMatch(c) && node.arguments.length >= 2) return { subject: unwrap(node.arguments[0]), tags: keys(node.arguments[1]) };
  if (c?.type === 'CallExpression' && isMatch(unwrap(c.callee)) && node.arguments[0]) return { subject: unwrap(node.arguments[0]), tags: keys(c.arguments[0]) };
  // Match.value(x).pipe(Match.tag('A', …), …)
  if (c?.type === 'MemberExpression' && keyName(c.property) === 'pipe') {
    const v = unwrap(c.object);
    if (v?.type === 'CallExpression' && last(v.callee) === 'value' && owner(v.callee) === 'Match' && v.arguments[0]) {
      const tags = node.arguments.map((/** @type {Node} */ a) => unwrap(a)).filter((/** @type {Node} */ a) => a?.type === 'CallExpression' && owner(a.callee) === 'Match')
        .flatMap((/** @type {Node} */ a) => last(a.callee) === 'tag' ? strings(a.arguments) : last(a.callee) === 'tags' ? keys(a.arguments[0]) : []);
      return { subject: unwrap(v.arguments[0]), tags };
    }
  }
  return null;
}

/** A write that copies the value and leaves its tag as it was: `{ ...s, data }`, `s => ({ ...s, data })`. @param {Node | null | undefined} v @param {string} k */
export function keepsTag(v, k) {
  let u = v && unwrap(v);
  if (u && (u.type === 'ArrowFunctionExpression' || u.type === 'FunctionExpression') && u.body?.type !== 'BlockStatement') u = unwrap(u.body);
  return u?.type === 'ObjectExpression' && u.properties[0]?.type === 'SpreadElement' && !u.properties.some((/** @type {Node} */ p) => p.type === 'Property' && keyName(p.key) === k);
}

/**
 * A ts-pattern arm: `match(x).with({ status: 'a' }, arm)` (also `.with({ status: P.union('a', 'b') }, arm)`): the arm
 * runs only while x's `status` is one of those. For the arm function `fn` and its parent call, the subject, the tag and
 * the values; null when it is no such arm. @param {Node} fn @param {Node | undefined} parent
 * @returns {{ subject: Node, tag: string, values: string[] } | null}
 */
export function matchArm(fn, parent) {
  if (parent?.type !== 'CallExpression' || parent.arguments[parent.arguments.length - 1] !== fn || parent.arguments.length < 2) return null;
  const c = unwrap(parent.callee);
  if (c?.type !== 'MemberExpression' || c.computed || keyName(c.property) !== 'with') return null;
  const pat = unwrap(parent.arguments[0]);
  if (pat?.type !== 'ObjectExpression') return null;
  // down the chain of `.with(…)` calls to `match(x)`
  let root = unwrap(c.object);
  while (root?.type === 'CallExpression' && unwrap(root.callee)?.type === 'MemberExpression' && ['with', 'when', 'otherwise'].includes(/** @type {string} */ (keyName(unwrap(root.callee).property)))) root = unwrap(unwrap(root.callee).object);
  if (root?.type !== 'CallExpression' || last(root.callee) !== 'match' || !root.arguments[0]) return null;
  for (const p of pat.properties) {
    const k = p.type === 'Property' && !p.computed ? keyName(p.key) : null;
    if (!k || !TAGS.includes(k)) continue;
    const v = unwrap(p.value);
    const values = isStringLiteral(v) ? [v.value] : v?.type === 'CallExpression' && last(v.callee) === 'union' ? strings(v.arguments) : [];
    if (values.length) return { subject: unwrap(root.arguments[0]), tag: k, values };
  }
  return null;
}
