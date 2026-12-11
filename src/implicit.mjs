// @ts-check
// Spec 3.10 `sm/implicit-machine`: state that behaves like a machine and has no table. Read from the code alone, per owner
// (every top-level class, and the module's top-level `let`s), on the fields no machine of that owner binds. Three shapes:
//   phase: one field set to two or more string literals from two or more places and compared against a string literal
//   flags: two or more booleans, each set to a literal from two or more places and read in a test
//   latch: one boolean set true before an await and false after it in the same function (a flight with no token)
// Every shape is a finding at the field's declaration (or its first write), one per owner and shape.
import { finding, listed, kebab, cmp } from './findings.mjs';
import { walk, unwrap, isFunction, keyName, isStringLiteral, topLevelClass, isReference } from './parse.mjs';
import { findOwner, topLevelFunctions, reactFields } from './machine.mjs';
import { handedOn, nameOf, refsOf, guardedBy, runsNow } from './pins.mjs';
import { fieldOf, rebinds, setterCall, ownerNames } from './lint.mjs';
import { shadowedIdentifiers } from './scope.mjs';
import { indexSchemas, plainValues, taggedValues, refCall, refMade, tagTest, keepsTag, matchArm, TAGS, isWait, armOf } from './schemas.mjs';

/** @typedef {import('./parse.mjs').Node} Node */
/** @typedef {import('./machine.mjs').Machine} Machine */
/** @typedef {import('./machine.mjs').Owner} Owner */

/**
 * @typedef {{ name: string, decl: Node | null, init: Node | null,
 *   writes: { node: Node, value: Node, site: Node, fn: Node | null, parents: Node[] }[],
 *   compared: Set<string>, comparedNum: Set<number>, tested: number, counted: boolean, tagged: Map<string, Set<string>> }} Field
 */

/**
 * @param {string} file @param {{ program: Node, lines: number[] }} parsed @param {Machine[]} machines @param {string} mode
 * @param {{ singles?: boolean, draft?: boolean }} [options] draft: drafting, so every shape is drafted as before, with
 *   no history test and booleans joined by a shared condition too (`sm draft` is asked for, `check` reports). singles: a React component's one boolean, set true and false from two or more
 *   places and read in a condition, is a two-state machine too. Off for the lint (a lone toggle in every component would
 *   be noise); on where a table is drafted to be shown or played (a states row), not reported.
 */
export function implicitFindings(file, parsed, machines, mode, options = {}) {
  const out = [];
  // states declared with Zod or Effect (src/schemas.mjs): what a write or a test names, read as a string is
  options = { ...options, schemas: indexSchemas(parsed.program) };
  for (const stmt of parsed.program.body) {
    const cls = topLevelClass(stmt);
    if (cls) out.push(...ownerImplicit(file, parsed, machines, mode, cls.name, null, options));
  }
  out.push(...ownerImplicit(file, parsed, machines, mode, 'module', null, options));
  // React owners (spec 18.3): every top-level function whose body declares state or a ref
  for (const [name, fn] of topLevelFunctions(parsed.program)) if (reactFields(fn)) out.push(...ownerImplicit(file, parsed, machines, mode, 'module', name, options));
  return out;
}

/** The strings a written value can be: a literal, the sides of a condition, an updater's answer. @param {Node | null | undefined} v @returns {string[]} */
export function stringsOf(v) {
  const u = v && unwrap(v);
  if (!u) return [];
  if (isStringLiteral(u)) return [u.value];
  if (u.type === 'ConditionalExpression') return [...stringsOf(u.consequent), ...stringsOf(u.alternate)];
  if ((u.type === 'ArrowFunctionExpression' || u.type === 'FunctionExpression') && u.body?.type !== 'BlockStatement') return stringsOf(u.body);
  return [];
}

/** The fields any machine of this owner binds: its phase, its token, its flags. @param {Machine[]} machines @param {string} owner @param {string | null} fn */
function boundFields(machines, owner, fn) {
  const set = new Set();
  for (const m of machines) {
    const t = m.table;
    if (!t || t.owner !== owner || (t.function ?? null) !== fn) continue;
    for (const f of [t.field, t.token, ...t.flags]) if (f) set.add(f);
  }
  return set;
}

/** @param {string} file @param {{ program: Node, lines: number[] }} parsed @param {Machine[]} machines @param {string} mode @param {string} name @param {string | null} [fn] a React owner (18.3) @param {any} [options] */
function ownerImplicit(file, parsed, machines, mode, name, fn = null, options = {}) {
  const S = options.schemas ?? indexSchemas(parsed.program);
  /** True when a string reads as a sentence rather than a name: three words or more, or a stop, colon or dash inside it. @param {string} v */
const prose = (v) => v.trim().split(/\s+/).length >= 3 || /[.:;!?\u2014\u2013](\s|$)/.test(v.trim());
const stringsOf = (/** @type {Node | null | undefined} */ v) => plainValues(v, S);
  const owner = findOwner(parsed.program, name, fn);
  if (!owner) return [];
  const isClass = owner.kind === 'class';
  const isFn = owner.kind === 'function';
  const bound = boundFields(machines, name, fn);
  const shadowed = isClass ? new Set() : shadowedIdentifiers(owner.node, ownerNames(owner));
  const ctx = { isClass, owner, shadowed };
  const members = isClass ? owner.node.body.body : [];
  /** @type {Map<string, Field>} */
  const fields = new Map();
  const get = (/** @type {string} */ f) => {
    if (!fields.has(f)) fields.set(f, { name: f, decl: null, init: null, writes: [], compared: new Set(), comparedNum: new Set(), tested: 0, counted: false, tagged: new Map() });
    return /** @type {Field} */ (fields.get(f));
  };
  // Declarations and their initial values.
  if (isClass) {
    for (const m of members) {
      if (m.type !== 'PropertyDefinition' || m.static) continue;
      const k = keyName(m.key, m.computed);
      // an Effect ref holds its first value: `state = Ref.unsafeMake(Idle())`
      if (k) { const f = get(k); f.decl = m; const made = refMade(m.value); f.init = made !== undefined ? made : m.value ? unwrap(m.value) : null; }
    }
  } else if (isFn) {
    // a function owner's `let`s, state and refs (14.2, 18.1); state starts as useState's argument, a ref as useRef's
    for (const [k, d] of owner.fields) {
      const f = get(k); f.decl = d;
      const st = owner.react?.state.get(k), rf = owner.react?.refs.get(k);
      f.init = st ? st.init : rf ? rf.init : d.init ? unwrap(d.init) : null;
    }
  } else {
    for (const stmt of parsed.program.body) {
      const s = stmt.type === 'ExportNamedDeclaration' ? stmt.declaration : stmt;
      if (s?.type !== 'VariableDeclaration' || s.kind === 'const') continue;
      for (const d of s.declarations) if (d.id?.type === 'Identifier') { const f = get(d.id.name); f.decl = d; f.init = d.init ? unwrap(d.init) : null; }
    }
    // a module's Effect ref is a `const` that holds state all the same: `const state = Ref.unsafeMake(Idle())`
    for (const stmt of parsed.program.body) {
      const s = stmt.type === 'ExportNamedDeclaration' ? stmt.declaration : stmt;
      if (s?.type !== 'VariableDeclaration' || s.kind !== 'const') continue;
      for (const d of s.declarations) {
        const made = refMade(d.init);
        if (d.id?.type === 'Identifier' && made !== undefined) { const f = get(d.id.name); f.decl = d; f.init = made; }
      }
    }
  }
  /** The nearest function the node runs in, and the member or top-level statement it belongs to. @param {Node[]} parents */
  const where = (parents) => {
    let fn = null;
    // a callback run at once (\`runInAction(() => …)\`, \`flushSync\`, an array method) is its caller's code
    for (let i = parents.length - 1; i >= 0; i--) if (isFunction(parents[i]) && !runsNow(parents[i], parents.slice(0, i))) { fn = parents[i]; break; }
    const body = isFn && owner.node.body?.type === 'BlockStatement' ? owner.node.body.body : null;
    const site = isClass ? parents.find(p => members.includes(p)) : body ? parents.find(p => body.includes(p)) : parents.find(p => parsed.program.body.includes(p));
    return { fn, site: site ?? owner.node };
  };
  // Setters: a method (module: a top-level function) whose first parameter is assigned to a field; a call of it with a
  // literal is a write of that literal (Blueprint's `#set('off')`).
  /** @type {Set<string>[]} */
  const coTests = [];
  /** @type {{ from: Node, to: Node }[]} */
  const calls = [];
  /** @type {Map<string, string>} setter name → field */
  const setters = new Map();
  for (const [mName, mNode] of owner.methods) {
    const fn = mNode.type === 'MethodDefinition' || mNode.type === 'PropertyDefinition' ? unwrap(mNode.value) : unwrap(mNode);
    const p0 = fn?.params?.[0];
    const param = p0?.type === 'AssignmentPattern' ? p0.left : p0;
    if (!fn?.body || param?.type !== 'Identifier') continue;
    walk(fn.body, (n) => {
      if (n !== fn.body && isFunction(n)) return false;
      if (n.type === 'AssignmentExpression' && n.operator === '=' && unwrap(n.right)?.type === 'Identifier' && unwrap(n.right).name === param.name) {
        const f = fieldOf(ctx, n.left);
        if (f && fields.has(f)) setters.set(mName, f);
      }
    });
  }
  /** @type {Map<string, string>} a name that holds a ref's value (`const s = yield* Ref.get(state)`) → the field */
  const aliases = new Map();
  // A name is such an alias only when every binding of it under the owner is one, of the same field: `const s =
  // yield* Ref.get(a)` in one function and `const s = read()` in another leave `s` no alias anywhere.
  /** @type {Map<string, Set<string>>} name → what each binding of it holds (a field, or '' for anything else) */
  const bindings = new Map();
  const bind = (/** @type {string} */ n, /** @type {string} */ f) => { if (!bindings.has(n)) bindings.set(n, new Set()); /** @type {Set<string>} */ (bindings.get(n)).add(f); };
  walk(owner.node, (n, up) => {
    if (n.type === 'VariableDeclarator' && n.id?.type === 'Identifier') {
      let u = n.init && unwrap(n.init);
      if (u?.type === 'YieldExpression' || u?.type === 'AwaitExpression') u = unwrap(u.argument);
      const rg = u && u.type !== 'Identifier' ? refCall(u) : null;
      const f = u && u.type !== 'Identifier' ? fieldOf(ctx, rg?.op === 'get' ? rg.target : u) : null;
      bind(n.id.name, f && fields.has(f) ? f : '');
    }
    if (isFunction(n)) {
      const call = up[up.length - 1];
      const rc = call?.type === 'CallExpression' && call.arguments[1] === n ? refCall(call) : null;
      const f = rc?.op === 'write' ? fieldOf(ctx, rc.target) : null;
      for (const p of n.params) { const q = unwrap(p); if (q?.type === 'Identifier') bind(q.name, f && fields.has(f) && p === n.params[0] ? f : ''); }
    }
  });
  const alias = (/** @type {string} */ n, /** @type {string} */ f) => { const b = bindings.get(n); if (b && b.size === 1 && b.has(f)) aliases.set(n, f); };
  /** The field a value is, read directly, through a ref's read, or through such a name. @param {Node | null | undefined} x */
  const subjectOf = (x) => {
    let u = x && unwrap(x);
    if (u?.type === 'YieldExpression' || u?.type === 'AwaitExpression') u = unwrap(u.argument);
    if (!u) return null;
    const rg = refCall(u);
    if (rg?.op === 'get') u = rg.target;
    const f = fieldOf(ctx, u);
    if (f && fields.has(f)) return f;
    return u.type === 'Identifier' && aliases.has(u.name) ? /** @type {string} */ (aliases.get(u.name)) : null;
  };
  /** `state.status`, `this.state._tag`, `s._tag` (s a ref's value): [field, tag]. @param {Node | null | undefined} x @returns {[string, string] | null} */
  const tagRead = (x) => {
    const u = x && unwrap(x);
    if (u?.type !== 'MemberExpression' || u.computed) return null;
    const k = keyName(u.property);
    const f = k && TAGS.includes(k) ? subjectOf(u.object) : null;
    return f ? [f, /** @type {string} */ (k)] : null;
  };
  const tagOf = (/** @type {string} */ f, /** @type {string} */ k) => { const t = get(f).tagged; if (!t.has(k)) t.set(k, new Set()); return /** @type {Set<string>} */ (t.get(k)); };
  walk(owner.node, (node, parents) => {
    if (node !== owner.node && rebinds(ctx, node, parents)) return false;
    // a React setter call writes its state (18.1); an updater writes what it returns
    const sc = isFn ? setterCall(ctx, node) : null;
    if (sc && fields.has(sc.field)) {
      const w = where(parents);
      get(sc.field).writes.push({ node, value: sc.value ?? node, site: w.site, fn: w.fn, parents: [...parents] });
    } else if (node.type === 'CallExpression' && node.arguments.length >= 1) {
      const callee = unwrap(node.callee);
      const called = isClass ? (callee?.type === 'MemberExpression' && unwrap(callee.object)?.type === 'ThisExpression' ? keyName(callee.property) : null)
        : callee?.type === 'Identifier' && !shadowed.has(callee) ? callee.name : null;
      const f = called ? setters.get(called) : undefined;
      if (f) { const w = where(parents); get(f).writes.push({ node, value: unwrap(node.arguments[0]), site: w.site, fn: w.fn, parents: [...parents] }); }
    }
    if (!isClass && node !== owner.node && topLevelClass(node)) return false; // a class's `this` fields are that owner's
    // a field counted up or down (`++`, `+=`) is a counter, never a phase
    if (node.type === 'UpdateExpression' || (node.type === 'AssignmentExpression' && node.operator !== '=')) {
      const f = fieldOf(ctx, node.type === 'UpdateExpression' ? node.argument : node.left);
      if (f && fields.has(f)) get(f).counted = true;
    }
    // an Effect ref written: `Ref.set(state, Loading())`, `Ref.update(state, s => …)`; and a read kept in a name
    const rc = refCall(node);
    if (rc?.op === 'write') {
      const f = fieldOf(ctx, rc.target);
      if (f && fields.has(f)) {
        const w = where(parents); get(f).writes.push({ node, value: rc.value ?? node, site: w.site, fn: w.fn, parents: [...parents] });
        // an updater's parameter is the ref's value: `Ref.update(state, s => s._tag === 'A' ? B() : s)` tests it
        const fn = rc.value && unwrap(rc.value);
        const p0 = fn && isFunction(fn) ? unwrap(fn.params[0]) : null;
        if (p0?.type === 'Identifier') alias(p0.name, f);
      }
    }
    if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier' && node.init) {
      const f = subjectOf(node.init);
      if (f && unwrap(node.init)?.type !== 'Identifier') alias(node.id.name, f);
    }
    // a test of a tagged value: `state.status === 'a'`, `$is('A')(state)`, `Match.value(state).pipe(Match.tag('A', …))`
    const tt = tagTest(node, S);
    if (tt) { const f = subjectOf(tt.subject); if (f) for (const t of tt.tags) tagOf(f, '_tag').add(t); }
    const ma = isFunction(node) ? armOf(node, parents) : null;
    if (ma) { const f = subjectOf(ma.subject); if (f) for (const t of ma.values) tagOf(f, ma.tag).add(t); }
    if (node.type === 'AssignmentExpression' && node.operator === '=') {
      const f = fieldOf(ctx, node.left);
      if (f && fields.has(f)) { const w = where(parents); get(f).writes.push({ node, value: unwrap(node.right), site: w.site, fn: w.fn, parents: [...parents] }); }
    }
    // Comparisons with a string literal, and `switch (field) { case 'x': … }`.
    if (node.type === 'BinaryExpression' && ['===', '!==', '==', '!='].includes(node.operator)) {
      for (const [a, b] of [[node.left, node.right], [node.right, node.left]]) {
        const f = fieldOf(ctx, a);
        const lit = unwrap(b);
        const said = stringsOf(lit);
        if (f && fields.has(f) && said.length === 1) get(f).compared.add(said[0]);
        const tg = tagRead(a);
        if (tg && said.length === 1) tagOf(tg[0], tg[1]).add(said[0]);
        if (f && fields.has(f) && lit?.type === 'Literal' && typeof lit.value === 'number' && ['===', '!=='].includes(node.operator)) get(f).comparedNum.add(lit.value);
      }
    }
    if (node.type === 'SwitchStatement') {
      const f = fieldOf(ctx, node.discriminant);
      if (f && fields.has(f)) for (const c of node.cases) { const t = c.test && stringsOf(c.test); if (t?.length === 1) get(f).compared.add(t[0]); }
      const tg = tagRead(node.discriminant);
      if (tg) for (const c of node.cases) { const t = c.test && stringsOf(c.test); if (t?.length === 1) tagOf(tg[0], tg[1]).add(t[0]); }
    }
    // the fields one condition reads together (18.3: React booleans are one machine when read or written together)
    const parent = parents[parents.length - 1];
    const chain = node.type === 'LogicalExpression' && parent?.type !== 'LogicalExpression';
    if (isFn && (node.type === 'IfStatement' || node.type === 'ConditionalExpression' || node.type === 'WhileStatement' || chain)) {
      const read = new Set();
      walk(chain ? node : node.test, (n, up) => {
        if (isFunction(n)) return false;
        const f = n.type !== 'Identifier' || isReference(n, up[up.length - 1]) ? fieldOf(ctx, n) : null;
        if (f && fields.has(f)) read.add(f);
      });
      if (read.size >= 2) coTests.push(read);
    }
    // a function that calls one of the owner's named functions acts through it (one call deep, 18.3)
    if (isFn && node.type === 'CallExpression') {
      const c = unwrap(node.callee);
      if (c?.type === 'Identifier' && !shadowed.has(c) && owner.methods.has(c.name)) {
        const fn = [...parents].reverse().find(p => isFunction(p) && p !== owner.node);
        if (fn) calls.push({ from: fn, to: /** @type {Node} */ (owner.methods.get(c.name)) });
      }
    }
    // A field read as a condition steers.
    const tests = node.type === 'IfStatement' || node.type === 'ConditionalExpression' || node.type === 'WhileStatement' || node.type === 'DoWhileStatement'
      ? [node.test] : node.type === 'LogicalExpression' ? [node.left, node.right] : node.type === 'UnaryExpression' && node.operator === '!' ? [node.argument] : [];
    for (const t of tests) {
      const f = t && fieldOf(ctx, t);
      if (f && fields.has(f)) get(f).tested++;
    }
  });

  const out = [];
  const fix = isFn && owner.react ? reactFix(file, owner.name) : fixFor(mode, name, isClass);
  const at = (/** @type {Field} */ f) => f.decl ?? f.writes[0]?.node ?? owner.node;
  const label = isClass ? name : isFn ? owner.name : 'module';
  const ref = (/** @type {string} */ f) => (isClass ? `${name}.${f}` : isFn ? `${owner.name}().${f}` : f);
  const beside = machines.filter(m => m.table?.owner === name && (m.table?.function ?? null) === fn).map(m => m.id).sort(cmp);
  const besideText = beside.length ? ` beside its machine${beside.length > 1 ? 's' : ''} ${listed(beside)}` : '';
  const report = (/** @type {Node} */ node, /** @type {string} */ detail, /** @type {string} */ message) =>
    // spec 25: sm drafts its table in memory and checks it on every run, so a value with no saved table is news, not a
    // failure; a project that wants every machine written down sets the rule to \`error\` (spec 24.2)
    finding({ rule: 'sm/implicit-machine', level: 'advice', file, lines: parsed.lines, node, machine: null, scope: label, detail, message, fix });

  // A component's plain `let` starts over on every render, so it can hold no state between events: only its state and
  // refs are candidates (a `let view = 'table'` picked during render is a derived value).
  const candidates = [...fields.values()].filter(f => !bound.has(f.name))
    .filter(f => !isFn || !owner.react || owner.react.state.has(f.name) || owner.react.refs.has(f.name))
    .sort((a, b) => cmp(a.name, b.name));
  // `sm draft` (singles) drafts what it is pointed at, as before; `check` reports only values with a history (spec 18.3)
  // classes and modules too (2026-12-03: a config value on Nest's Fastify adapter, a log level read from the environment)
  const history = !options.draft ? historyOf(ctx, owner, aliases) : null;

  // phase: string literals written from two or more places, steered on by comparison.
  const observed = isClass && observable(owner.node);
  for (const f of candidates) {
    // a write is its string, or each string a condition picks between (`t === 'dark' ? 'light' : 'dark'`), also inside
    // an updater (`setTheme(t => …)`)
    const written = new Set(f.writes.flatMap(w => stringsOf(w.value)));
    for (const x of stringsOf(f.init)) written.add(x);
    const literalWrites = f.writes.filter(w => stringsOf(w.value).length).length;
    const steered = [...f.compared].filter(v => written.has(v));
    // Written as literals and steered on; or a string field computed from elsewhere and compared against two or more values
    // (the dock's `#health = next`).
    // A store's field (MobX: the class makes itself observable) is steered on by the components that watch it, in other
    // files: a phase it moves through around an await (\`loading\` before it, \`ready\` after) is a machine there too.
    const byLiterals = written.size >= 2 && literalWrites >= 2 && (steered.length > 0 || (isClass && observed && aroundAwait(f, stringsOf)));
    const byCompare = stringsOf(f.init).length === 1 && f.compared.size >= 2 && f.writes.length >= 2;
    if (!byLiterals && !byCompare) continue;
    const states = [...new Set([...written, ...f.compared])].sort(cmp);
    // a value that reads as a sentence (a caption: `Group 1 reversed: head moved to node 3.`) is text on the screen,
    // not a state: a state is a name
    if (states.some(prose)) continue;
    if (history && !history(f, states.length, w => stringsOf(w.value).length > 0)) continue;
    const r = report(at(f), `phase:${f.name}`,
      `\`${ref(f.name)}\` is a machine without a table${besideText}: it holds ${listed(states)}, is written from ${f.writes.length} places and ${f.compared.size ? `steered on by ${f.compared.size} comparison${f.compared.size > 1 ? 's' : ''}` : 'watched from other files (the class is observable)'}.`);
    r._states = states;   // for \`sm draft\` (18.5): the values read here, setter functions included
    out.push(r);
  }

  // tagged: an object (or an Effect tagged enum) whose tag is written as two or more literals from two or more places
  // and steered on by its tag: `setState({ status: 'loading' })` and `state.status === 'loading'`, `Ref.set(state,
  // Loading())` and `$is('Loading')(state)`. A write that copies the value and keeps its tag (`{ ...s, data }`) moves
  // nothing; any other write the code does not spell out leaves it out (the history test).
  for (const f of candidates) {
    for (const [k, compared] of [...f.tagged].sort(([a], [b]) => cmp(a, b))) {
      const tags = (/** @type {Node | null | undefined} */ v) => taggedValues(v, S).filter(([t]) => t === k).map(([, x]) => x);
      const written = new Set(f.writes.flatMap(w => tags(w.value)));
      for (const x of tags(f.init)) written.add(x);
      const tagWrites = f.writes.filter(w => tags(w.value).length).length;
      if (written.size < 2 || tagWrites < 2 || ![...compared].some(v => written.has(v))) continue;
      const states = [...new Set([...written, ...compared])].sort(cmp);
      if (history && !history(f, states.length, w => tags(w.value).length > 0 || keepsTag(w.value, k))) continue;
      // and a write that sets the tag is itself pinned (by a test of the value, or a wait): a value only ever set from a
      // button and put back to nothing on close is a choice of which dialog is open, not a machine
      const setsTag = { ...f, writes: f.writes.filter(w => tags(w.value).length > 0) };
      if (history && !history(setsTag, states.length, () => true)) continue;
      const r = report(at(f), `tagged:${f.name}:${k}`,
        `\`${ref(f.name)}\` is a machine without a table${besideText}: its \`${k}\` holds ${listed(states)}, is written from ${tagWrites} places and steered on by ${compared.size} test${compared.size > 1 ? 's' : ''} of it.`);
      r._states = states;
      r._tag = k;
      out.push(r);
    }
  }

  // a numbered phase (a walkthrough's step 0..4): numbers written from two or more places, compared with the numbers it
  // holds, and never counted up or down (a counter is not a phase)
  const isNum = (/** @type {Node | null | undefined} */ v) => v?.type === 'Literal' && typeof v.value === 'number';
  for (const f of candidates) {
    if (f.counted || !isNum(f.init)) continue;
    const numWrites = f.writes.filter(w => isNum(w.value));
    const held = new Set([/** @type {Node} */ (f.init).value, ...numWrites.map(w => w.value.value)]);
    if (numWrites.length < 2 || held.size < 2 || ![...f.comparedNum].some(v => held.has(v))) continue;
    const states = [...held].sort((a, b) => a - b);
    if (history && !history(f, states.length, w => isNum(w.value))) continue;
    const r = report(at(f), `phase:${f.name}`,
      `\`${ref(f.name)}\` is a numbered machine without a table${besideText}: it holds ${states.map(v => `\`${v}\``).join(', ')}, is written from ${f.writes.length} places and steered on by comparing it with ${[...f.comparedNum].sort((a, b) => a - b).map(v => `\`${v}\``).join(', ')}.`);
    // a table names its states, so neither `sm draft` nor a hand-written table can hold `0`, `1`, `2` yet: the fix says
    // what does work today, instead of pointing at a draft that refuses it
    r.fix = `Run \`sm draft ${file}\` to write its table: the states are its numbers (\`"0"\`, \`"1"\`, …), and \`step + 1\` is read from each state it can be in. Or keep it in the baseline (\`sm baseline write --allow-growth\`).`;
    /** @type {any} */ (r)._numbered = true;
    out.push(r);
  }

  out.push(...nestedFlags(ctx, owner, isClass, fields, bound, label, ref, besideText, report));

  // booleans set to a literal from two or more places and read as a condition; a guard that lives inside one
  // synchronous call (set, then reset before the call returns) is no state between events, so it is left out
  const isBool = (/** @type {Node | null | undefined} */ v) => v?.type === 'Literal' && typeof v.value === 'boolean';
  const booleans = candidates.filter(f => !callScoped(f)).filter(f => {
    const lits = f.writes.filter(w => isBool(w.value));
    const values = new Set(lits.map(w => w.value.value));
    if (isBool(f.init)) values.add(/** @type {Node} */ (f.init).value);
    return lits.length >= 2 && values.size === 2 && f.tested > 0;
  });

  /** The owner's fields a write runs under: the tests around it, and early returns before it in its blocks. @param {Field['writes'][number]} w */
  const guardReads = (w) => {
    const names = new Set();
    const read = (/** @type {Node} */ t) => walk(t, (u, up) => {
      if (isFunction(u)) return false;
      const f = u.type === 'Identifier' ? (isReference(u, up[up.length - 1] ?? t) ? fieldOf(ctx, u) : null) : fieldOf(ctx, u);
      if (f) names.add(f);
    });
    for (let i = w.parents.length - 1; i >= 0; i--) {
      const p = w.parents[i], c = w.parents[i + 1] ?? w.node;
      if (isFunction(p)) break;
      if ((p.type === 'IfStatement' || p.type === 'ConditionalExpression') && c !== p.test) read(p.test);
      if (p.type === 'LogicalExpression' && c === p.right) read(p.left);
      if (p.type === 'BlockStatement') for (const st of p.body.slice(0, p.body.indexOf(c))) if (st.type === 'IfStatement' && (st.consequent.type === 'ReturnStatement' || (st.consequent.type === 'BlockStatement' && st.consequent.body.some((/** @type {Node} */ x) => x.type === 'ReturnStatement')))) read(st.test);
    }
    return [...names];
  };
  if (isFn) { out.push(...reactFlags(booleans, calls, at, ref, owner.label, besideText, report, !!options.singles, options.draft ? coTests : null, 1, false, options.draft ? null : guardReads)); return out; }
  // a class's or module's booleans: one machine per group one method moves together, as for React (18.3); a lone latch
  // is still reported here, since the bug checks (21) read React state only
  if (!options.draft) { out.push(...reactFlags(booleans, [], at, ref, label, besideText, report, false, null, 0, true, guardReads)); return out; }
  // latch: true before an await, false after it, in one function (or a then/finally callback inside it).
  const latches = booleans.filter(f => latchOf(f));
  if (booleans.length >= 2) {
    const sites = new Set(booleans.flatMap(f => f.writes.map(w => w.site)));
    const names = booleans.map(f => f.name);
    out.push(report(at(booleans[0]), `flags:${names.join(',')}`,
      `\`${isFn ? owner.label : label}\` steers on ${booleans.length} booleans (${listed(names.map(ref))}) set from ${sites.size} places${besideText}; together they are a machine without a table.` +
      (latches.length ? ` ${listed(latches.map(f => ref(f.name)))} ${latches.length > 1 ? 'are' : 'is'} held across an await with no token.` : '')));
  } else if (latches.length === 1) {
    const f = latches[0];
    out.push(report(at(f), `latch:${f.name}`,
      `\`${ref(f.name)}\` is set true before an await and false after it${besideText}: an in-flight state with no table and no token, so a second call or a close while it waits is decided by accident.`));
  }
  return out;
}

/**
 * A React owner's booleans (spec 18.3), grouped: two are one machine when one function writes both, so the code moves
 * them together. Reading them together is no reason (`disabled={saving || deleting}` reads two unrelated waits), and
 * neither is a function that only puts each one back to where it started (a reset touches everything).
 * A function that calls another of the owner's named functions writes what that one writes (one call deep).
 * A boolean alone is two states its name already describes; it is not reported here (the bug checks read it, spec 20),
 * only drafted when `singles` asks for it.
 * @param {Field[]} booleans @param {{ from: Node, to: Node }[]} calls @param {(f: Field) => Node} at @param {(f: string) => string} ref
 * @param {string} label @param {string} besideText @param {(n: Node, d: string, m: string) => any} report
 */
function reactFlags(booleans, calls, at, ref, label, besideText, report, singles = false, coTests = /** @type {Set<string>[] | null} */ (null), floor = 1, keepLatches = false, guardReads = /** @type {((w: any) => string[]) | null} */ (null)) {
  const names = booleans.map(f => f.name);
  /** @type {Map<string, string>} */
  const up = new Map(names.map(n => [n, n]));
  const find = (/** @type {string} */ n) => { while (up.get(n) !== n) n = /** @type {string} */ (up.get(n)); return n; };
  const union = (/** @type {string} */ a, /** @type {string} */ b) => { const ra = find(a), rb = find(b); if (ra !== rb) up.set(cmp(ra, rb) < 0 ? rb : ra, cmp(ra, rb) < 0 ? ra : rb); };
  const initOf = (/** @type {Field} */ f) => (f.init?.type === 'Literal' ? f.init.value : false);
  /** @type {Map<Node, { name: string, back: boolean }[]>} what each function writes, and whether the write puts it back */
  const byFn = new Map();
  // a write puts a value back when it writes the starting value on every path through the function (no branch picks it)
  const branched = (/** @type {Field['writes'][number]} */ w) => w.parents.slice(w.parents.indexOf(/** @type {Node} */ (w.fn)) + 1)
    .some(p => p.type === 'IfStatement' || p.type === 'ConditionalExpression' || p.type === 'LogicalExpression' || p.type === 'SwitchCase');
  // the handler a write belongs to: the outermost function inside the component (a frame or timer callback made in a
  // click handler is that handler's work)
  const handler = (/** @type {Field['writes'][number]} */ w) => {
    // climb from the innermost function while it is a callback handed on (a frame, a timer, a listener, an effect's
    // body), stopping below the component: a render callback (`items.map(i => <input onChange={…} />)`) is no handler
    const fns = w.parents.map((p, i) => [p, i]).filter(([p]) => isFunction(p));
    let k = fns.length - 1;
    while (k > floor && handedOn(fns[k][0], w.parents.slice(0, fns[k][1]))) k--;
    return k >= floor ? fns[k][0] : w.fn;
  };
  for (const f of booleans) for (const w of f.writes) if (w.fn) { const h = /** @type {Node} */ (handler(w)); byFn.set(h, [...(byFn.get(h) ?? []), { name: f.name, back: w.value?.type === 'Literal' && w.value.value === initOf(f) && !branched(w), value: w.value?.type === 'Literal' ? w.value.value : undefined, plain: !branched(w) }]); }
  // a function that sets them all to one value on every path clears a batch of marks (`update()` sets each `…Updated`
  // to false once it has drawn them): marks cleared together are not one machine
  const clears = (/** @type {Node} */ fn) => { const g = byFn.get(fn) ?? []; return g.length > 1 && g.every(x => x.plain) && new Set(g.map(x => x.value)).size === 1; };
  const reset = (/** @type {Node} */ fn) => (byFn.get(fn) ?? []).every(g => g.back) || clears(fn);
  for (const { from, to } of calls) if (byFn.has(to) && !reset(to)) byFn.set(from, [...(byFn.get(from) ?? []), .../** @type {any[]} */ (byFn.get(to))]);
  for (const [fn, group] of byFn) {
    const moved = [...new Set(group.map(g => g.name))];
    if (moved.length < 2 || reset(fn)) continue;
    for (const n of moved) union(moved[0], n);
  }
  // a boolean written only while another holds a value is moved by it: `if (this.#pulling || this.#exhausted) return;
  // this.#pulling = true`, `if (closed) invalid = true`
  if (guardReads) for (const f of booleans) for (const w of f.writes) for (const other of guardReads(w)) if (other !== f.name && up.has(other)) union(f.name, other);
  // a draft also joins booleans one condition reads together, as it always has: it draws what it is asked to
  if (coTests) for (const read of coTests) { const r = [...read].filter(n => up.has(n)); for (const n of r) union(r[0], n); }
  /** @type {Map<string, Field[]>} */
  const groups = new Map();
  for (const f of booleans) groups.set(find(f.name), [...(groups.get(find(f.name)) ?? []), f]);
  const out = [];
  for (const group of [...groups.values()].sort((a, b) => cmp(a[0].name, b[0].name))) {
    const latches = group.filter(f => latchOf(f) && !tokenGuarded(f));
    if (group.length >= 2) {
      // a component's places are the functions that write (handlers, effects, callbacks), not its body's statements
      const sites = new Set(group.flatMap(f => f.writes.map(w => w.fn ?? w.site)));
      const gnames = group.map(f => f.name);
      out.push(report(at(group[0]), `flags:${gnames.join(',')}`,
        `\`${label}\` steers on ${group.length} booleans (${listed(gnames.map(ref))}) set from ${sites.size} place${sites.size === 1 ? '' : 's'}${besideText}; together they are a machine without a table.` +
        (latches.length ? ` ${listed(latches.map(f => ref(f.name)))} ${latches.length > 1 ? 'are' : 'is'} held across an await with no token.` : '')));
    } else if ((coTests || keepLatches) && latches.length === 1) {
      // a draft drafts a lone latch as before; `check` leaves it to the bug checks (spec 21)
      const f = latches[0];
      out.push(report(at(f), `latch:${f.name}`,
        `\`${ref(f.name)}\` is set true before an await and false after it${besideText}: an in-flight state with no table and no token, so a second call or a close while it waits is decided by accident.`));
    } else if (singles) {
      // one toggle on its own (a copy button's `copied`): two states, drafted to be shown, never reported as a finding
      const f = group[0];
      out.push(report(at(f), `flags:${f.name}`, `\`${label}\` toggles ${ref(f.name)}: two states, no table.`));
    }
  }
  return out;
}

/**
 * The test a React value must pass to be a machine: what it becomes next depends on what it is now (spec 18.3). A tab
 * bar's value is set by whichever tab is clicked, from any tab; a value copied from data (`setMode(value)`) follows the
 * data. Neither has a history a table could check. A value is a machine when:
 * - every write is one of its own states (a literal), never data; and
 * - at least one write is pinned to where it comes from: under a test of the value itself (`if (phase !== 'pick')
 *   return`, `phase === 'hook' && <Button onClick={() => setPhase('gate')} />`, also through a named handler only used
 *   there), or a timer's or an answer's step after the function entered another state (`setState('copied');
 *   setTimeout(() => setState('idle'))`, `setStatus('loading'); await load(); setStatus('done')`); and
 * - it has three or more states, or two where one is left by time or an answer.
 * @param {any} ctx @param {Owner} owner
 * @returns {(f: Field, states: number, isState: (w: Field['writes'][number]) => boolean) => boolean}
 */
function historyOf(ctx, owner, aliases) {
  const guarded = guardedBy(ctx, owner, aliases);
  /** every reference to an owner's named function, with its parents */
  const refs = refsOf(owner.node);
  /** @param {Field['writes'][number]} w @param {string} name */
  const pinnedByTest = (w, name) => {
    if (guarded(w.node, w.parents, name)) return true;
    // an updater that decides on the value it is given: `Ref.update(state, s => $is('A')(s) ? B() : s)`
    const f = w.value && unwrap(w.value);
    const p0 = f && isFunction(f) ? unwrap(f.params[0]) : null;
    const body = p0?.type === 'Identifier' && f.body?.type !== 'BlockStatement' ? unwrap(f.body) : null;
    if (body?.type === 'ConditionalExpression') {
      let hit = false;
      walk(body.test, (u) => { if (u.type === 'Identifier' && u.name === p0.name) hit = true; });
      if (hit) return true;
    }
    // or matches on it: `Ref.update(state, s => State.$match(s, { … }))`
    if (body?.type === 'CallExpression' && /^\$match$/.test(String(unwrap(body.callee)?.property?.name ?? unwrap(body.callee)?.name ?? '')) && unwrap(body.arguments[0])?.type === 'Identifier' && unwrap(body.arguments[0]).name === p0?.name) return true;
    // through a named handler: every place that names it runs under a test of the value
    for (let i = w.parents.length - 1; i >= 0; i--) {
      const fn = w.parents[i];
      if (fn === owner.node) break;
      if (!isFunction(fn)) continue;
      const n = nameOf(fn, w.parents);
      const uses = n ? (refs.get(n) ?? []).filter(chain => !chain.includes(fn)) : [];
      if (uses.length && uses.every(chain => guarded(chain[chain.length - 1], chain.slice(0, -1), name))) return true;
    }
    return false;
  };
  /** A step after the same function entered another state: past an await in it, or in a timer or answer callback made in it. @param {Field} f @param {Field['writes'][number]} w */
  const pinnedByTime = (f, w) => f.writes.some(w0 => {
    if (w0 === w || !w0.fn || w0.node.end > w.node.start) return false;
    if (w0.value?.type === 'Literal' && w.value?.type === 'Literal' && w0.value.value === w.value.value) return false;
    const i = w.parents.indexOf(w0.fn);
    if (i === -1 && w.fn !== w0.fn) return false;
    // a callback made in w0's function that runs later
    for (let j = Math.max(i, 0) + 1; j < w.parents.length; j++) if (isFunction(w.parents[j]) && handedOn(w.parents[j], w.parents.slice(0, j))) return true;
    if (w.fn !== w0.fn) return false;
    let waited = false;
    walk(w0.fn, (n) => {
      if (waited) return false;
      if (n !== w0.fn && isFunction(n)) return false;
      if (isWait(n) && n.start >= w0.node.end && n.end <= w.node.start) waited = true;
    });
    return waited;
  });
  /**
   * The answer's step of a wait started elsewhere: a write past an await in its own function, of a value the field also
   * takes elsewhere before it (`open()` sets `'loading'` and calls `#load()`, which awaits and sets `'ready'`).
   * @param {Field} f @param {Field['writes'][number]} w
   */
  const pinnedByAnswer = (f, w) => {
    if (!w.fn || !f.writes.some(o => o !== w && o.fn !== w.fn && !(o.value?.type === 'Literal' && w.value?.type === 'Literal' && o.value.value === w.value.value) && !isNothing(o.value))) return false;
    let waited = false;
    walk(/** @type {Node} */ (w.fn), (n) => {
      if (waited) return false;
      if (n !== w.fn && isFunction(n)) return false;
      if (isWait(n) && n.end <= w.node.start) waited = true;
    });
    return waited;
  };
  return (f, states, isState) => {
    if (!f.writes.every(w => isState(w) || isNothing(w.value))) return false;
    const timed = f.writes.some(w => pinnedByTime(f, w) || pinnedByAnswer(f, w));
    if (!timed && !f.writes.some(w => pinnedByTest(w, f.name))) return false;
    return states >= 3 || timed;
  };
}


/** A write of nothing (`null`, `undefined`): a value cleared, one of a machine's resting states. @param {Node | null | undefined} v */
function isNothing(v) {
  const u = v && unwrap(v);
  return !!u && ((u.type === 'Literal' && u.value === null) || (u.type === 'Identifier' && u.name === 'undefined'));
}

/**
 * True when the latch's releases after the await (its writes of `false` inside the function that set it `true`) all sit
 * under an `if` that compares: a token check (`if (run.current === me) setPlaying(false)`). A release elsewhere (a
 * cancel button) is not the answer landing and does not count.
 * @param {Field} f
 */
function tokenGuarded(f) {
  const trues = f.writes.filter(w => w.value?.type === 'Literal' && w.value.value === true && w.fn);
  const releases = f.writes.filter(w => w.value?.type === 'Literal' && w.value.value === false && trues.some(t => w.parents.includes(/** @type {Node} */ (t.fn)) && w.node.start > t.node.start));
  return releases.length > 0 && releases.every(w => w.parents.some(p => p.type === 'IfStatement' && unwrap(p.test)?.type === 'BinaryExpression' && ['===', '!=='].includes(unwrap(p.test).operator)));
}

/**
 * True when a boolean is a guard for one synchronous call: it starts false, and every write of `true` is undone by a
 * write of `false` in the same function before it can return (in the `finally` of a `try` around it, or later in the same
 * block with no await, `return` or `throw` between). No other event ever sees it set.
 * @param {Field} f
 */
function callScoped(f) {
  const init = f.init;
  if (!(init?.type === 'Literal' && init.value === false)) return false;
  const trues = f.writes.filter(w => w.value?.type === 'Literal' && w.value.value === true);
  const falses = f.writes.filter(w => w.value?.type === 'Literal' && w.value.value === false);
  if (!trues.length || falses.length < trues.length) return false;
  return trues.every(t => falses.some(fl => {
    if (fl.fn !== t.fn || fl.node.start <= t.node.start) return false;
    // in the finally of a try whose block holds the true write
    const tryOf = fl.parents.findLast(p => p.type === 'TryStatement' && p.finalizer && fl.parents.includes(p.finalizer));
    if (tryOf && t.node.start >= tryOf.block.start && t.node.end <= tryOf.block.end) return true;
    // later in the same statement list, nothing between that leaves or waits
    const block = t.parents.findLast(p => p.type === 'BlockStatement' || p.type === 'StaticBlock' || p.type === 'Program');
    if (!block || !fl.parents.includes(block)) return false;
    let leaves = false;
    walk(block, (n) => {
      if (n !== block && isFunction(n)) return false;
      if (n.start > t.node.end && n.end < fl.node.start && ['AwaitExpression', 'ReturnStatement', 'ThrowStatement', 'YieldExpression'].includes(n.type)) leaves = true;
    });
    return !leaves;
  }));
}

/**
 * Flags kept inside an owner field's object: `this.#dk.busy = true`, or through an alias (`const dk = this.#dk;
 * dk.busy = true`), set to two or more literals from two or more methods and read as a condition. The field holds a
 * machine in its properties (the clean-up's renaming step: `{ plan, open, busy, done, err }`; a panel's `hidden`).
 * One finding per field, naming its flags.
 * @param {any} ctx @param {Owner} owner @param {boolean} isClass @param {Map<string, Field>} fields @param {Set<string>} bound
 * @param {string} label @param {(f: string) => string} ref @param {string} besideText @param {(n: Node, d: string, m: string) => any} report
 */
function nestedFlags(ctx, owner, isClass, fields, bound, label, ref, besideText, report) {
  /** @type {Map<string, Map<string, { vals: Set<any>, sites: Set<Node>, tests: number, first: Node }>>} */
  const by = new Map();
  const units = isClass ? owner.node.body.body.filter((/** @type {Node} */ m) => m.type === 'MethodDefinition' || (m.type === 'PropertyDefinition' && m.value && isFunction(unwrap(m.value))))
    : [...owner.methods.values()];
  for (const unit of units) {
    /** @type {Map<string, string>} local name → the field it holds */
    const alias = new Map();
    const fieldOfBase = (/** @type {Node} */ o) => {
      const u = unwrap(o);
      if (!u) return null;
      const f = fieldOf(ctx, u);
      if (f) return f;
      return u.type === 'Identifier' && alias.has(u.name) ? /** @type {string} */ (alias.get(u.name)) : null;
    };
    const member = (/** @type {Node} */ m) => {
      const u = unwrap(m);
      if (u?.type !== 'MemberExpression' || u.computed) return null;
      const f = fieldOfBase(u.object), prop = keyName(u.property);
      return f && prop && fields.has(f) && !bound.has(f) ? [f, prop] : null;
    };
    walk(unit, (n) => {
      if (n !== unit && isFunction(n) && n.type !== 'ArrowFunctionExpression' && n !== unit.value) return false;
      if (n.type === 'VariableDeclarator' && n.id?.type === 'Identifier' && n.init) { const f = fieldOf(ctx, unwrap(n.init)); if (f) alias.set(n.id.name, f); }
      if (n.type === 'AssignmentExpression' && n.operator === '=') {
        const mp = member(n.left), v = unwrap(n.right);
        if (mp && v?.type === 'Literal' && (typeof v.value === 'boolean' || typeof v.value === 'string')) {
          const [f, prop] = mp;
          const props = by.get(f) ?? by.set(f, new Map()).get(f);
          const P = /** @type {any} */ (props).get(prop) ?? /** @type {any} */ (props).set(prop, { vals: new Set(), sites: new Set(), tests: 0, first: n }).get(prop);
          P.vals.add(v.value); P.sites.add(unit);
        }
      }
      const tests = n.type === 'IfStatement' || n.type === 'ConditionalExpression' || n.type === 'WhileStatement' ? [n.test]
        : n.type === 'LogicalExpression' ? [n.left, n.right] : n.type === 'UnaryExpression' && n.operator === '!' ? [n.argument] : [];
      for (const t of tests) {
        const mp = t && member(t);
        if (!mp) continue;
        const props = by.get(mp[0]) ?? by.set(mp[0], new Map()).get(mp[0]);
        const P = /** @type {any} */ (props).get(mp[1]) ?? /** @type {any} */ (props).set(mp[1], { vals: new Set(), sites: new Set(), tests: 0, first: t }).get(mp[1]);
        P.tests++;
      }
    });
  }
  const out = [];
  for (const [f, props] of [...by].sort((a, b) => cmp(a[0], b[0]))) {
    const flags = [...props].filter(([, P]) => P.vals.size >= 2 && P.sites.size >= 2 && P.tests >= 1).map(([p]) => p).sort(cmp);
    if (!flags.length) continue;
    const field = /** @type {Field} */ (fields.get(f));
    const sites = new Set(flags.flatMap(p => [.../** @type {any} */ (props.get(p)).sites]));
    out.push(report(field.decl ?? /** @type {any} */ (props.get(flags[0])).first, `nested:${f}:${flags.join(',')}`,
      `\`${ref(f)}\` keeps a machine in its object${besideText}: ${listed(flags.map(p => `.${p}`))} ${flags.length > 1 ? 'are' : 'is'} set from ${sites.size} methods and steered on.`));
  }
  return out;
}

/** True when a boolean is set true, then awaited past, then set false in the same function or a then/finally callback of it. @param {Field} f */
function latchOf(f) {
  const trues = f.writes.filter(w => w.value.value === true);
  const falses = f.writes.filter(w => w.value.value === false);
  for (const t of trues) {
    if (!t.fn) continue;
    for (const fl of falses) {
      if (fl.node.start <= t.node.start) continue;
      if (!fl.parents.includes(t.fn)) continue;
      let awaited = false;
      walk(t.fn, (n) => {
        if (n !== t.fn && isFunction(n) && !fl.parents.includes(n)) return false;
        if (n.type === 'AwaitExpression' && n.start > t.node.start && n.end <= fl.node.start) awaited = true;
        if (n.type === 'CallExpression' && n.start > t.node.start && fl.parents.includes(n)) {
          const c = unwrap(n.callee);
          if (c?.type === 'MemberExpression' && ['then', 'catch', 'finally'].includes(keyName(c.property) ?? '')) awaited = true;
        }
      });
      if (awaited) return true;
    }
  }
  return false;
}

/** The way out for a React owner (spec 18.3): a drafted sidecar, the code unchanged. @param {string} file @param {string} fn */
function reactFix(file, fn) {
  return `Run \`sm draft ${file}\` to write the table these writes make, then decide what it leaves open; or declare it in \`.state/machines/${kebab(fn)}.json\` with \`binding.function: "${fn}"\` and the field in \`binding.field\` (\`binding.flags\` for booleans). The code need not change.`;
}

/** The way out, by mode (spec 13.6): an in-file table with `#send`, or a sidecar with no code change. @param {string} mode @param {string} owner @param {boolean} isClass */
function fixFor(mode, owner, isClass) {
  const sidecar = `.state/machines/${kebab(isClass ? owner : 'module')}.json`;
  const inFile = `Declare a \`/** @machine */\` table for ${isClass ? `\`${owner}\`` : 'this module'} with one \`field\` holding the phase, list the states these values encode, and route every write through \`#send\`; an awaited answer gets a \`token\` and a \`flight\`.`;
  if (mode === 'config') return `Declare the states in \`${sidecar}\` (\`binding.field\` for a phase, \`binding.flags\` for booleans); the code need not change.`;
  return mode === 'both' ? `${inFile} Or declare it in \`${sidecar}\` with no code change.` : inFile;
}

/** A class that makes itself observable (MobX): its fields are watched from outside it. @param {Node} cls */
function observable(cls) {
  let found = false;
  walk(cls, (n) => {
    if (found) return false;
    if (n.type === 'CallExpression') {
      // \`makeObservable(this, …)\`, \`mobx.makeObservable(this, …)\`
      const c = n.callee?.type === 'Identifier' ? n.callee.name : n.callee?.type === 'MemberExpression' && !n.callee.computed ? n.callee.property?.name : null;
      if ((c === 'makeAutoObservable' || c === 'makeObservable') && n.arguments?.[0]?.type === 'ThisExpression') found = true;
    }
    if (n.type === 'Decorator') {
      const e = n.expression?.type === 'CallExpression' ? n.expression.callee : n.expression;
      if (e?.type === 'Identifier' && e.name === 'observable') found = true;
      if (e?.type === 'MemberExpression' && e.object?.type === 'Identifier' && e.object.name === 'observable') found = true;
    }
  });
  return found;
}

/** The field is written as a string before an await in a function and as another string after it, in the same one. @param {Field} f @param {(v: Node | null | undefined) => string[]} values */
function aroundAwait(f, values) {
  for (const a of f.writes) {
    const va = values(a.value);
    if (!a.fn || !va.length) continue;
    for (const b of f.writes) {
      const vb = values(b.value);
      // another string after it: the same value written twice is no move
      if (b === a || b.node.start <= a.node.end || !vb.length || vb.every(v => va.includes(v))) continue;
      // the other write in an answer's callback of the same function (\`fetch(…).then(() => { this.status = 'ready' })\`)
      // comes after the request, as an await's would
      if (b.fn !== a.fn) {
        // through a wrapper that hands it on as it is (\`.then(action(() => …))\`)
        let i = b.parents.indexOf(/** @type {Node} */ (b.fn)), call = b.parents[i - 1];
        const wrap = call?.type === 'CallExpression' ? unwrap(call.callee) : null;
        if (wrap && ((wrap.type === 'Identifier' && ['action', 'runInAction'].includes(wrap.name)) || (wrap.type === 'MemberExpression' && !wrap.computed && ['action', 'bound'].includes(wrap.property?.name)))) { i -= 1; call = b.parents[i - 1]; }
        const c = call?.type === 'CallExpression' ? unwrap(call.callee) : null;
        const answered = c?.type === 'MemberExpression' && !c.computed && ['then', 'catch', 'finally'].includes(c.property?.name ?? '');
        if (answered && b.parents.includes(/** @type {Node} */ (a.fn)) && call.start >= a.node.end) return true;
        continue;
      }
      let waits = false;
      walk(/** @type {Node} */ (a.fn), (n) => {
        if (n !== a.fn && isFunction(n)) return false;
        // an await, or a \`yield\` in a MobX \`flow\` generator
        if (isWait(n) && n.start >= a.node.end && n.end <= b.node.start) waits = true;
      });
      if (waits) return true;
    }
  }
  return false;
}
