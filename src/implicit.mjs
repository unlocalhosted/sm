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
import { fieldOf, rebinds, setterCall, ownerNames } from './lint.mjs';
import { shadowedIdentifiers } from './scope.mjs';

/** @typedef {import('./parse.mjs').Node} Node */
/** @typedef {import('./machine.mjs').Machine} Machine */
/** @typedef {import('./machine.mjs').Owner} Owner */

/**
 * @typedef {{ name: string, decl: Node | null, init: Node | null,
 *   writes: { node: Node, value: Node, site: Node, fn: Node | null, parents: Node[] }[],
 *   compared: Set<string>, comparedNum: Set<number>, tested: number, counted: boolean }} Field
 */

/**
 * @param {string} file @param {{ program: Node, lines: number[] }} parsed @param {Machine[]} machines @param {string} mode
 * @param {{ singles?: boolean }} [options] singles: a React component's one boolean, set true and false from two or more
 *   places and read in a condition, is a two-state machine too. Off for the lint (a lone toggle in every component would
 *   be noise); on where a table is drafted to be shown or played (a states row), not reported.
 */
export function implicitFindings(file, parsed, machines, mode, options = {}) {
  const out = [];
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
function stringsOf(v) {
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

/** @param {string} file @param {{ program: Node, lines: number[] }} parsed @param {Machine[]} machines @param {string} mode @param {string} name @param {string | null} [fn] a React owner (18.3) */
function ownerImplicit(file, parsed, machines, mode, name, fn = null, options = {}) {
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
    if (!fields.has(f)) fields.set(f, { name: f, decl: null, init: null, writes: [], compared: new Set(), comparedNum: new Set(), tested: 0, counted: false });
    return /** @type {Field} */ (fields.get(f));
  };
  // Declarations and their initial values.
  if (isClass) {
    for (const m of members) {
      if (m.type !== 'PropertyDefinition' || m.static) continue;
      const k = keyName(m.key, m.computed);
      if (k) { const f = get(k); f.decl = m; f.init = m.value ? unwrap(m.value) : null; }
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
  }
  /** The nearest function the node runs in, and the member or top-level statement it belongs to. @param {Node[]} parents */
  const where = (parents) => {
    let fn = null;
    for (let i = parents.length - 1; i >= 0; i--) if (isFunction(parents[i])) { fn = parents[i]; break; }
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
    if (node.type === 'AssignmentExpression' && node.operator === '=') {
      const f = fieldOf(ctx, node.left);
      if (f && fields.has(f)) { const w = where(parents); get(f).writes.push({ node, value: unwrap(node.right), site: w.site, fn: w.fn, parents: [...parents] }); }
    }
    // Comparisons with a string literal, and `switch (field) { case 'x': … }`.
    if (node.type === 'BinaryExpression' && ['===', '!==', '==', '!='].includes(node.operator)) {
      for (const [a, b] of [[node.left, node.right], [node.right, node.left]]) {
        const f = fieldOf(ctx, a);
        const lit = unwrap(b);
        if (f && fields.has(f) && isStringLiteral(lit)) get(f).compared.add(lit.value);
        if (f && fields.has(f) && lit?.type === 'Literal' && typeof lit.value === 'number' && ['===', '!=='].includes(node.operator)) get(f).comparedNum.add(lit.value);
      }
    }
    if (node.type === 'SwitchStatement') {
      const f = fieldOf(ctx, node.discriminant);
      if (f && fields.has(f)) for (const c of node.cases) { const t = c.test && unwrap(c.test); if (isStringLiteral(t)) get(f).compared.add(t.value); }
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
    finding({ rule: 'sm/implicit-machine', file, lines: parsed.lines, node, machine: null, scope: label, detail, message, fix });

  const candidates = [...fields.values()].filter(f => !bound.has(f.name)).sort((a, b) => cmp(a.name, b.name));

  // phase: string literals written from two or more places, steered on by comparison.
  for (const f of candidates) {
    // a write is its string, or each string a condition picks between (`t === 'dark' ? 'light' : 'dark'`), also inside
    // an updater (`setTheme(t => …)`)
    const written = new Set(f.writes.flatMap(w => stringsOf(w.value)));
    if (isStringLiteral(f.init)) written.add(/** @type {Node} */ (f.init).value);
    const literalWrites = f.writes.filter(w => stringsOf(w.value).length).length;
    const steered = [...f.compared].filter(v => written.has(v));
    // Written as literals and steered on; or a string field computed from elsewhere and compared against two or more values
    // (the dock's `#health = next`).
    const byLiterals = written.size >= 2 && literalWrites >= 2 && steered.length > 0;
    const byCompare = isStringLiteral(f.init) && f.compared.size >= 2 && f.writes.length >= 2;
    if (!byLiterals && !byCompare) continue;
    const states = [...new Set([...written, ...f.compared])].sort(cmp);
    const r = report(at(f), `phase:${f.name}`,
      `\`${ref(f.name)}\` is a machine without a table${besideText}: it holds ${listed(states)}, is written from ${f.writes.length} places and steered on by ${f.compared.size} comparison${f.compared.size > 1 ? 's' : ''}.`);
    r._states = states;   // for \`sm draft\` (18.5): the values read here, setter functions included
    out.push(r);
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
    out.push(report(at(f), `phase:${f.name}`,
      `\`${ref(f.name)}\` is a numbered machine without a table${besideText}: it holds ${states.map(v => `\`${v}\``).join(', ')}, is written from ${f.writes.length} places and steered on by comparing it with ${[...f.comparedNum].sort((a, b) => a - b).map(v => `\`${v}\``).join(', ')}.`));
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

  if (isFn) { out.push(...reactFlags(booleans, coTests, calls, at, ref, owner.label, besideText, report, !!options.singles)); return out; }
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
 * A React owner's booleans (spec 18.3), grouped: two are one machine when one function writes both or one condition reads
 * both. A component keeps unrelated toggles side by side (a player's `playing` and its `sound`); grouping all of them
 * would name a machine that does not exist. Each group of two or more is a flags finding; a boolean alone is a latch
 * when it is held across an await and its release is not guarded by a token comparison.
 * A function that calls another of the owner's named functions writes what that one writes (one call deep).
 * @param {Field[]} booleans @param {Set<string>[]} coTests @param {{ from: Node, to: Node }[]} calls @param {(f: Field) => Node} at @param {(f: string) => string} ref
 * @param {string} label @param {string} besideText @param {(n: Node, d: string, m: string) => any} report
 */
function reactFlags(booleans, coTests, calls, at, ref, label, besideText, report, singles = false) {
  const names = booleans.map(f => f.name);
  /** @type {Map<string, string>} */
  const up = new Map(names.map(n => [n, n]));
  const find = (/** @type {string} */ n) => { while (up.get(n) !== n) n = /** @type {string} */ (up.get(n)); return n; };
  const union = (/** @type {string} */ a, /** @type {string} */ b) => { const ra = find(a), rb = find(b); if (ra !== rb) up.set(cmp(ra, rb) < 0 ? rb : ra, cmp(ra, rb) < 0 ? ra : rb); };
  /** @type {Map<Node, string[]>} */
  const byFn = new Map();
  for (const f of booleans) for (const w of f.writes) if (w.fn) byFn.set(w.fn, [...(byFn.get(w.fn) ?? []), f.name]);
  for (const { from, to } of calls) if (byFn.has(to)) byFn.set(from, [...(byFn.get(from) ?? []), .../** @type {string[]} */ (byFn.get(to))]);
  for (const group of byFn.values()) for (const n of group) union(group[0], n);
  for (const read of coTests) { const r = [...read].filter(n => up.has(n)); for (const n of r) union(r[0], n); }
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
    } else if (latches.length === 1) {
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
