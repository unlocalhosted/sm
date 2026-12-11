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
/** @typedef {{ enums: Map<string, string[]>, spaces: Set<string>, ctors: Map<string, string>, is: Set<string>, match: Set<string> }} Schemas */

/** The properties a tagged union is told apart by. */
export const TAGS = ['_tag', 'status', 'type', 'kind', 'state', 'phase', 'step'];
const REF = /^(Ref|SubscriptionRef|SynchronizedRef)$/;
const SETS = new Set(['set', 'getAndSet', 'setAndGet']);
const UPDATES = new Set(['update', 'updateAndGet', 'getAndUpdate', 'updateSome', 'updateSomeAndGet']);
const MODIFIES = new Set(['modify', 'modifySome']);
// a SynchronizedRef's effectful writes: the new value comes out of an effect sm does not read
const EFFECT_WRITES = new Set(['updateEffect', 'updateAndGetEffect', 'getAndUpdateEffect', 'updateSomeEffect', 'updateSomeAndGetEffect', 'getAndUpdateSomeEffect', 'modifyEffect', 'modifySomeEffect', 'setAndGetEffect']);

/** The last name of a callee (`z.enum` → enum, `Eff.Data.taggedEnum` → taggedEnum). @param {Node | null | undefined} c */
const last = (c) => { const u = unwrap(c); return u?.type === 'Identifier' ? u.name : u?.type === 'MemberExpression' && !u.computed ? keyName(u.property) : null; };
/** The name before the last (`Eff.Data.taggedEnum` → Data). @param {Node | null | undefined} c */
const owner = (c) => { const u = unwrap(c); return u?.type === 'MemberExpression' ? last(u.object) : null; };
const strings = (/** @type {Node[]} */ xs) => xs.map(x => unwrap(x)).filter(isStringLiteral).map(x => x.value);

/** The file's schemas. @param {Node} program @returns {Schemas} */
export function indexSchemas(program) {
  /** @type {Schemas} */
  const s = { enums: new Map(), spaces: new Set(), ctors: new Map(), is: new Set(), match: new Set() };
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
      if (k === '$is') s.is.add(local); else if (k === '$match') s.match.add(local); else if (/^[A-Z]/.test(k)) s.ctors.set(local, k);   // `{ Loading: mkLoading }`: the tag is the key
    }
  });
  // a tagged enum made in another file: its namespace is known by what is called on it here (`State.$match(…)`)
  if (effect) walk(program, (n) => {
    if (n.type === 'MemberExpression' && !n.computed && ['$is', '$match'].includes(/** @type {string} */ (keyName(n.property))) && unwrap(n.object)?.type === 'Identifier') s.spaces.add(unwrap(n.object).name);
  });
  return s;
}

/** The strings a plain written value can be (`'a'`, `Status.enum.a`, either side of a condition, an updater's answer). @param {Node | null | undefined} v @param {Schemas} s @returns {string[]} */
export function plainValues(v, s, nothing = false) {
  const u = v && unwrap(v);
  if (!u) return [];
  if (isStringLiteral(u)) return [u.value];
  // spec 25.6: in a table that has them, \`null\` and \`undefined\` are states of their own (a reset to nothing)
  if (nothing && u.type === 'Literal' && u.value === null && u.raw === 'null') return ['null'];
  if (nothing && u.type === 'Identifier' && u.name === 'undefined') return ['undefined'];
  const e = enumMember(u, s);
  if (e) return [e];
  if (u.type === 'ConditionalExpression') return [...plainValues(u.consequent, s, nothing), ...plainValues(u.alternate, s, nothing)];
  if ((u.type === 'ArrowFunctionExpression' || u.type === 'FunctionExpression') && u.body?.type !== 'BlockStatement') return plainValues(u.body, s, nothing);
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
    // every tag the object sets: `{ type: 'upload', status: 'loading' }` is a `type` and a `status`
    /** @type {[string, string][]} */
    const out = [];
    for (const p of u.properties) {
      if (p.type !== 'Property' || p.computed) continue;
      const k = keyName(p.key);
      if (!k || !TAGS.includes(k)) continue;
      const val = plainValues(p.value, s);
      if (val.length === 1) out.push([k, val[0]]);
    }
    return out;
  }
  const mw = u.type === 'CallExpression' ? matchWrite(u, s) : null;
  if (mw) return mw.arms.flatMap(a => a.keeps ? [] : taggedValues(a.body, s));
  if (u.type === 'CallExpression' || u.type === 'NewExpression') {
    const c = unwrap(u.callee);
    if (c?.type === 'MemberExpression' && !c.computed && unwrap(c.object)?.type === 'Identifier' && s.spaces.has(unwrap(c.object).name)) {
      const k = keyName(c.property);
      if (k && /^[A-Z]/.test(k)) return [['_tag', k]];
    }
    if (c?.type === 'Identifier' && s.ctors.has(c.name)) return [['_tag', /** @type {string} */ (s.ctors.get(c.name))]];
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
    // `Ref.modify(r, s => [out, next])`, also `s => test ? [a, x] : [b, s]`: an updater whose answer is each pair's second
    const f = unwrap(node.arguments[1]);
    if (!f || (f.type !== 'ArrowFunctionExpression' && f.type !== 'FunctionExpression') || f.body?.type === 'BlockStatement') return { op: 'write', target, value: null };
    /** @param {Node | null | undefined} b @returns {Node | null} */
    const second = (b) => {
      const x = b && unwrap(b);
      if (x?.type === 'ArrayExpression') return x.elements[1] ? unwrap(x.elements[1]) : null;
      if (x?.type === 'ConditionalExpression') { const c = second(x.consequent), a = second(x.alternate); return c && a ? { ...x, consequent: c, alternate: a } : null; }
      return null;
    };
    const next = second(f.body);
    return { op: 'write', target, value: next ? { ...f, body: next } : null };
  }
  if (EFFECT_WRITES.has(op)) return { op: 'write', target, value: null };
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
 * @param {Node} node @param {Schemas} s @returns {{ subject: Node, tags: string[], kind: 'is' | 'match' | 'Match' } | null}
 */
export function tagTest(node, s) {
  return tagTestOf(node, s);
}

/** @param {Node} node @param {Schemas} s @returns {{ subject: Node, tags: string[], kind: 'is' | 'match' | 'Match' } | null} */
function tagTestOf(node, s) {
  if (node.type !== 'CallExpression') return null;
  const c = unwrap(node.callee);
  const isIs = (/** @type {Node} */ x) => (x?.type === 'Identifier' && s.is.has(x.name)) || (x?.type === 'MemberExpression' && !x.computed && keyName(x.property) === '$is' && s.spaces.has(/** @type {string} */ (last(x.object))));
  const isMatch = (/** @type {Node} */ x) => (x?.type === 'Identifier' && s.match.has(x.name)) || (x?.type === 'MemberExpression' && !x.computed && keyName(x.property) === '$match' && s.spaces.has(/** @type {string} */ (last(x.object))));
  const keys = (/** @type {Node} */ o) => unwrap(o)?.type === 'ObjectExpression' ? unwrap(o).properties.map((/** @type {Node} */ p) => keyName(p.key)).filter(Boolean) : [];
  // $is('A')(x)
  if (c?.type === 'CallExpression' && isIs(unwrap(c.callee)) && node.arguments[0]) return { subject: unwrap(node.arguments[0]), tags: strings(c.arguments), kind: 'is' };
  // State.$match(x, { A, B }) and $match({ A, B })(x)
  if (isMatch(c) && node.arguments.length >= 2) return { subject: unwrap(node.arguments[0]), tags: keys(node.arguments[1]), kind: 'match' };
  if (c?.type === 'CallExpression' && isMatch(unwrap(c.callee)) && node.arguments[0]) return { subject: unwrap(node.arguments[0]), tags: keys(c.arguments[0]), kind: 'match' };
  // Match.value(x).pipe(Match.tag('A', …), …)
  if (c?.type === 'MemberExpression' && keyName(c.property) === 'pipe') {
    const v = unwrap(c.object);
    if (v?.type === 'CallExpression' && last(v.callee) === 'value' && owner(v.callee) === 'Match' && v.arguments[0]) {
      const tags = node.arguments.map((/** @type {Node} */ a) => unwrap(a)).filter((/** @type {Node} */ a) => a?.type === 'CallExpression' && owner(a.callee) === 'Match')
        .flatMap((/** @type {Node} */ a) => last(a.callee) === 'tag' ? strings(a.arguments) : last(a.callee) === 'tags' ? keys(a.arguments[0]) : []);
      return { subject: unwrap(v.arguments[0]), tags, kind: 'Match' };
    }
  }
  return null;
}

/** A write that copies the value and leaves its tag as it was: `{ ...s, data }`, `s => ({ ...s, data })`. @param {Node | null | undefined} v @param {string} k */
export function keepsTag(v, k) {
  let u = v && unwrap(v);
  if (u && (u.type === 'ArrowFunctionExpression' || u.type === 'FunctionExpression') && u.body?.type !== 'BlockStatement') u = unwrap(u.body);
  // a spread anywhere, `{ ...s, data }` or `{ data, ...s }`, and no tag of its own: the tag is the spread's
  return u?.type === 'ObjectExpression' && u.properties.some((/** @type {Node} */ p) => p.type === 'SpreadElement') && !u.properties.some((/** @type {Node} */ p) => p.type === 'Property' && keyName(p.key) === k);
}

/**
 * A ts-pattern arm: `match(x).with({ status: 'a' }, arm)` (also `.with({ status: P.union('a', 'b') }, arm)`): the arm
 * runs only while x's `status` is one of those. For the arm function `fn` and its parent call, the subject, the tag and
 * the values; null when it is no such arm. Effect's `Match.tag('a', arm)` is one too, its `pipe` call the grand parent.
 * @param {Node} fn @param {Node | undefined} parent @param {Node | undefined} [grand]
 * @returns {{ subject: Node, tag: string, values: string[] } | null}
 */
export function matchArm(fn, parent, grand) {
  if (parent?.type !== 'CallExpression' || parent.arguments[parent.arguments.length - 1] !== fn || parent.arguments.length < 2) return null;
  // Effect: `Match.value(x).pipe(Match.tag('A', 'B', arm), …)`: the arm runs while x's `_tag` is one of those
  if (last(parent.callee) === 'tag' && owner(parent.callee) === 'Match') {
    const x = grand?.type === 'CallExpression' && grand.arguments.includes(parent) ? matchSubject(grand) : null;
    const values = strings(parent.arguments.slice(0, -1));
    return x && values.length ? { subject: x, tag: '_tag', values } : null;
  }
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

/**
 * A value made by `$match` with one arm per tag: `State.$match(x, { A: () => B(), B: (b) => b })`, `$match(x, { … })`,
 * `$match({ … })(x)`. Each arm with its tag, the value it returns, and whether it returns its own argument (keeps the
 * state). Null when it is not one, or an arm is not a function returning one expression.
 * @param {Node} node @param {Schemas} s @returns {{ subject: Node, arms: { tag: string, body: Node, keeps: boolean }[] } | null}
 */
export function matchWrite(node, s) {
  if (node.type !== 'CallExpression') return null;
  const c = unwrap(node.callee);
  const isMatch = (/** @type {Node} */ x) => (x?.type === 'Identifier' && s.match.has(x.name)) || (x?.type === 'MemberExpression' && !x.computed && keyName(x.property) === '$match' && s.spaces.has(/** @type {string} */ (last(x.object))));
  /** @type {Node | null} */ let subject = null, cases = null;
  if (isMatch(c) && node.arguments.length >= 2) { subject = unwrap(node.arguments[0]); cases = unwrap(node.arguments[1]); }
  else if (c?.type === 'CallExpression' && isMatch(unwrap(c.callee)) && node.arguments[0]) { subject = unwrap(node.arguments[0]); cases = unwrap(c.arguments[0]); }
  if (!subject || cases?.type !== 'ObjectExpression') return null;
  const arms = [];
  for (const p of cases.properties) {
    const tag = p.type === 'Property' && !p.computed ? keyName(p.key) : null;
    const f = p.type === 'Property' ? unwrap(p.value) : null;
    if (!tag || !f || (f.type !== 'ArrowFunctionExpression' && f.type !== 'FunctionExpression') || f.body?.type === 'BlockStatement') return null;
    const body = unwrap(f.body);
    const param = unwrap(f.params[0]);
    arms.push({ tag, body, keeps: param?.type === 'Identifier' && body?.type === 'Identifier' && body.name === param.name });
  }
  return arms.length ? { subject, arms } : null;
}

/** `Match.value(x).pipe(…)`: x. @param {Node} pipe */
function matchSubject(pipe) {
  const c = unwrap(pipe.callee);
  if (c?.type !== 'MemberExpression' || c.computed || keyName(c.property) !== 'pipe') return null;
  const v = unwrap(c.object);
  return v?.type === 'CallExpression' && last(v.callee) === 'value' && owner(v.callee) === 'Match' && v.arguments[0] ? unwrap(v.arguments[0]) : null;
}

/**
 * A wait in an Effect generator: a `yield*` of anything but a ref's read or write, or a `Match` dispatch whose arms
 * only write refs or do nothing (`Match.value(s).pipe(Match.tag('A', () => Ref.set(r, B())), Match.orElse(() =>
 * Effect.void))`). Also `await` and `for await`. @param {Node} n
 */
export function isWait(n) {
  if (n.type === 'AwaitExpression' || (n.type === 'ForOfStatement' && n.await)) return true;
  // a MobX flow's \`yield\` waits like \`await\` (marked when the file is read)
  if (n.type === 'YieldExpression' && n.flowWait) return true;
  if (n.type !== 'YieldExpression' || !n.delegate) return false;
  const a = unwrap(n.argument);
  if (!a || refCall(a) || refMade(a) !== undefined) return false;
  if (a.type === 'CallExpression' && matchSubject(a)) {
    /** an arm that only writes a ref or does nothing: `() => Ref.set(r, B())`, `() => Effect.void` @param {Node | null | undefined} f */
    const quick = (f) => {
      const g = f && unwrap(f);
      const b = g && (g.type === 'ArrowFunctionExpression' || g.type === 'FunctionExpression') && g.body?.type !== 'BlockStatement' ? unwrap(g.body) : null;
      return !!b && (refCall(b)?.op === 'write' || (b.type === 'MemberExpression' && owner(b) === 'Effect' && ['void', 'unit'].includes(/** @type {string} */ (keyName(b.property)))));
    };
    return !a.arguments.every((/** @type {Node} */ x) => {
      const u = unwrap(x);
      // `Match.exhaustive`, `Match.orElseAbsurd`: no arm of its own
      if (u?.type === 'MemberExpression' && owner(u) === 'Match') return true;
      if (u?.type !== 'CallExpression' || owner(u.callee) !== 'Match') return false;
      // `Match.tags({ A: () => …, B: () => … })`: each value is an arm
      if (last(u.callee) === 'tags') { const o = unwrap(u.arguments[0]); return o?.type === 'ObjectExpression' && o.properties.every((/** @type {Node} */ p) => p.type === 'Property' && quick(p.value)); }
      return quick(u.arguments[u.arguments.length - 1]);
    });
  }
  return true;
}

/**
 * The subject and tag an Effect `$match` arm runs under: `State.$match(x, { A: (a) => … })`, `$match(x, { … })`,
 * `$match({ … })(x)`, by the name `$match`. For the arm function and its parents. @param {Node} fn @param {Node[]} parents
 * @returns {{ subject: Node, tag: string, values: string[] } | null}
 */
export function dollarMatchArm(fn, parents) {
  const prop = parents[parents.length - 1], obj = parents[parents.length - 2], call = parents[parents.length - 3];
  if (prop?.type !== 'Property' || prop.computed || unwrap(prop.value) !== fn || obj?.type !== 'ObjectExpression' || call?.type !== 'CallExpression') return null;
  const tag = keyName(prop.key);
  if (!tag) return null;
  // `$match(x, { … })` / `State.$match(x, { … })`
  if (last(call.callee) === '$match' && call.arguments[1] && unwrap(call.arguments[1]) === obj && call.arguments[0]) return { subject: unwrap(call.arguments[0]), tag: '_tag', values: [tag] };
  // `$match({ … })(x)`
  const outer = parents[parents.length - 4];
  if (last(call.callee) === '$match' && unwrap(call.arguments[0]) === obj && outer?.type === 'CallExpression' && unwrap(outer.callee) === call && outer.arguments[0]) return { subject: unwrap(outer.arguments[0]), tag: '_tag', values: [tag] };
  return null;
}

/** A pattern-match arm (ts-pattern `.with`, Effect `Match.tag`, `$match`): it runs where the match is, under its tag. @param {Node} fn @param {Node[]} parents */
export function armOf(fn, parents) {
  return matchArm(fn, parents[parents.length - 1], parents[parents.length - 2]) ?? dollarMatchArm(fn, parents);
}
