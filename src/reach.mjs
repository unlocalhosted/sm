// @ts-check
// Spec 20, `sm reach <machine>`: the way into every state of a machine, as things a driver can do in the running app.
// The table gives each state's shortest path from the start (`paths`); the code gives, for each step, the write that
// makes it, the handler that write runs in, the JSX attribute that calls that handler (where its element is written,
// the place a stamp names), what the write waits for (an await, and whether it is the answer or the failure), and a
// timer it sits in. A step the code does not tie to an element (an effect, an answer from elsewhere) says so: the driver
// cannot do it, and the state it leads to is listed as not reached, never guessed.
import { indexSchemas, plainValues, taggedValues, refCall } from './schemas.mjs';
import { parse, walk, unwrap, isFunction, keyName, isStringLiteral } from './parse.mjs';
import { findOwner, topLevelFunctions } from './machine.mjs';
import { fieldOf, setterCall, ownerNames } from './lint.mjs';
import { shadowedIdentifiers } from './scope.mjs';
import { paths } from './graph.mjs';
import { cmp } from './findings.mjs';
import { lineTable, position } from './parse.mjs';

/** @typedef {import('./parse.mjs').Node} Node */
/** @typedef {{ file: string, line: number, column: number }} Place */
/** @typedef {{ attribute: string, element: Place, tag: string, needs?: Need[], via?: string }} Trigger */
/** @typedef {{ test: string, when: boolean, reads: string[] }} Need */
/** @typedef {(file: string) => string | null} Read */
/** @typedef {{ field: string, targets: string[], handler: string | null, triggers: Trigger[], wait: { await: string, outcome: 'answer' | 'failure' } | null, timer: number | null, effect: boolean }} Write */

/** @param {string} text @param {Node} node */
const textOf = (text, node) => text.slice(node.start, node.end);

/**
 * What an element needs to be on the page: the conditions it is rendered under, from its own place up to the
 * component (`open && <Dialog>`: `open` true; `a ? <x/> : <y/>`: `a` true for x, false for y; an item of `list.map`:
 * `list` has items), each with the identifiers it reads.
 * @param {string} text @param {Node[]} parents from the root down to the element @param {Node} until the component
 * @returns {Need[]}
 */
function needsOf(text, parents, until) {
  /** @type {Need[]} */
  const out = [];
  const reads = (/** @type {Node} */ n) => { const ids = new Set(); walk(n, (x, up) => { if (isFunction(x)) return false; const parent = up[up.length - 1]; if (x.type === 'Identifier' && !(parent?.type === 'MemberExpression' && parent.property === x && !parent.computed)) ids.add(x.name); }); return [...ids].sort(cmp); };
  for (let i = parents.length - 1; i > 0; i--) {
    const p = parents[i], parent = parents[i - 1];
    if (p === until) break;
    if (parent?.type === 'LogicalExpression' && parent.operator === '&&' && parent.right === p) out.push({ test: textOf(text, parent.left).replace(/\s+/g, ' ').slice(0, 80), when: true, reads: reads(parent.left) });
    if (parent?.type === 'ConditionalExpression' && (parent.consequent === p || parent.alternate === p)) out.push({ test: textOf(text, parent.test).replace(/\s+/g, ' ').slice(0, 80), when: parent.consequent === p, reads: reads(parent.test) });
    // an item of `list.map(…)`: the list must have items
    if (isFunction(p) && parent?.type === 'CallExpression' && parent.arguments[0] === p && keyName(unwrap(parent.callee)?.property) === 'map') {
      const list = unwrap(parent.callee).object;
      out.push({ test: `${textOf(text, list).replace(/\s+/g, ' ').slice(0, 60)} has items`, when: true, reads: reads(list) });
    }
  }
  return out;
}

/**
 * The handler props a component tag is given, followed into the component (same file, or the file it is imported from)
 * to the DOM elements that call them (spec 20.1): `<MorphButton onPress={press}>` → `<button onClick={onPress}>` in
 * MorphButton. Two components deep. Key `<tag>\0<prop>` → the elements' triggers, in the child's file.
 * @param {string} file @param {any} parsed @param {Node} ownerNode @param {Read} read
 */
export async function childHandlers(file, parsed, ownerNode, read) {
  /** @type {Map<string, Trigger[]>} */
  const out = new Map();
  /** @type {Map<string, any>} */
  const files = new Map([[file, parsed]]);
  const parseFile = async (/** @type {string} */ f) => {
    if (files.has(f)) return files.get(f);
    const t = read(f);
    const pf = t == null ? null : await parse(f, t);
    if (pf) { pf.lines = pf.lines ?? lineTable(t); pf.text = t; }
    files.set(f, pf && !pf.errors?.length ? pf : null);
    return files.get(f);
  };
  parsed.text = parsed.text ?? null;
  /** Where a component tag is defined: this file, or the relative file it is imported from. @param {any} pf @param {string} f @param {string} tag */
  const defined = async (pf, f, tag) => {
    const here = topLevelFunctions(pf.program).find(([n]) => n === tag);
    if (here) return { pf, f, fn: here[1] };
    for (const st of pf.program.body) {
      if (st.type !== 'ImportDeclaration' || !st.source.value.startsWith('.')) continue;
      const spec = st.specifiers.find((/** @type {any} */ x) => x.local?.name === tag);
      if (!spec) continue;
      const base = f.split('/').slice(0, -1).join('/');
      const parts = [...base.split('/'), ...st.source.value.split('/')].reduce((/** @type {string[]} */ a, x) => (x === '..' ? a.slice(0, -1) : x === '.' || !x ? a : [...a, x]), []);
      const stem = parts.join('/').replace(/\.(m?[jt]sx?)$/, '');
      for (const cand of ['.tsx', '.ts', '.jsx', '.js', '/index.tsx', '/index.ts', '/index.jsx', '/index.js'].map((e) => stem + e)) {
        const cpf = await parseFile(cand);
        if (!cpf) continue;
        const name = spec.type === 'ImportDefaultSpecifier' ? null : (spec.imported?.name ?? tag);
        const fns = topLevelFunctions(cpf.program);
        const hit = name ? fns.find(([n]) => n === name) : fns[0];
        if (hit) return { pf: cpf, f: cand, fn: hit[1] };
      }
    }
    return null;
  };
  /** The DOM elements in a component that call its prop `prop`. @param {any} pf @param {string} f @param {Node} fn @param {string} prop @param {number} depth @returns {Promise<Trigger[]>} */
  const callersOf = async (pf, f, fn, prop, depth) => {
    const p0 = fn.params?.[0];
    const local = new Set(), viaProps = new Set();
    if (p0?.type === 'ObjectPattern') for (const pr of p0.properties) { if (pr.type === 'Property' && keyName(pr.key) === prop) { const v = pr.value?.type === 'AssignmentPattern' ? pr.value.left : pr.value; if (v?.type === 'Identifier') local.add(v.name); } }
    else if (p0?.type === 'Identifier') viaProps.add(p0.name);
    const isProp = (/** @type {Node} */ e) => { const u = unwrap(e); return (u?.type === 'Identifier' && local.has(u.name)) || (u?.type === 'MemberExpression' && !u.computed && keyName(u.property) === prop && unwrap(u.object)?.type === 'Identifier' && viaProps.has(unwrap(u.object).name)); };
    /** @type {Trigger[]} */
    const found = [];
    const jobs = [];
    walk(fn, (n, parents) => {
      if (n.type !== 'JSXAttribute' || n.value?.type !== 'JSXExpressionContainer') return;
      const opening = parents[parents.length - 1];
      if (opening?.type !== 'JSXOpeningElement') return;
      const e = unwrap(n.value.expression);
      let calls = isProp(e);
      if (!calls && e && isFunction(e)) walk(e, (c) => { if (c.type === 'CallExpression' && isProp(c.callee)) calls = true; });
      if (!calls) return;
      const tag = tagName(opening.name), attr = keyName(n.name) ?? n.name?.name ?? '';
      if (/^[a-z]/.test(tag)) found.push({ attribute: attr, element: { file: f, ...position(pf.lines, opening.start) }, tag, needs: needsOf(pf.text ?? '', [...parents, opening], fn), via: `${prop} of <${fn.id?.name ?? 'component'}>` });
      else if (depth < 2) jobs.push([tag, attr]);
    });
    for (const [tag, attr] of jobs) { const d = await defined(pf, f, tag); if (d) found.push(...await callersOf(d.pf, d.f, d.fn, attr, depth + 1)); }
    return found;
  };
  const tags = [];
  walk(ownerNode, (n, parents) => {
    if (n.type !== 'JSXAttribute' || n.value?.type !== 'JSXExpressionContainer') return;
    const opening = parents[parents.length - 1];
    const tag = opening?.type === 'JSXOpeningElement' ? tagName(opening.name) : '';
    const attr = keyName(n.name) ?? n.name?.name ?? '';
    if (/^[A-Z]/.test(tag) && /^on[A-Z]/.test(attr)) tags.push([tag, attr]);
  });
  for (const [tag, attr] of tags) {
    const key = `${tag}\0${attr}`;
    if (out.has(key)) continue;
    const d = await defined(parsed, file, tag);
    out.set(key, d ? await callersOf(d.pf, d.f, d.fn, attr, 0) : []);
  }
  return out;
}

/** The JSX element name, as written. @param {Node} n */
function tagName(n) {
  if (!n) return '';
  if (n.type === 'JSXIdentifier') return n.name;
  if (n.type === 'JSXMemberExpression') return `${tagName(n.object)}.${tagName(n.property)}`;
  return '';
}

/**
 * The machine's writes, each with how it is set off: of a phase field (its string targets), or of flags (`'true'` /
 * `'false'`).
 * @param {string} file @param {string} text @param {any} parsed @param {any} owner @param {Set<string>} fields
 * @param {Map<string, Trigger[]>} [children] handler props followed into child components
 */
function writesOf(file, text, parsed, owner, fields, children = new Map(), tag = null) {
  const S = indexSchemas(parsed.program);
  const shadowed = owner.kind === 'class' ? new Set() : shadowedIdentifiers(owner.node, ownerNames(owner));
  const ctx = { isClass: owner.kind === 'class', owner, shadowed };
  const lines = parsed.lines;
  const place = (/** @type {Node} */ n) => ({ file, ...position(lines, n.start) });
  /** @type {Map<string, Trigger[]>} handler name → the JSX attributes that call it */
  const callers = new Map();
  /** @type {Map<Node, Trigger>} an inline handler (the arrow in the attribute) → its attribute */
  const inline = new Map();
  const add = (/** @type {string} */ name, /** @type {Trigger} */ t) => { const l = callers.get(name) ?? []; if (!l.includes(t)) callers.set(name, [...l, t]); };
  /**
   * A handler attached to an element reaches what it calls: the owner's named functions it calls, and theirs, a few calls
   * deep (`onPointerDown` → `beginDrag`), each set off by the same element.
   * @param {Node} fn @param {Trigger} t @param {number} depth @param {Set<Node>} seen
   */
  const through = (fn, t, depth = 0, seen = new Set()) => {
    if (depth > 3 || seen.has(fn)) return;
    seen.add(fn);
    walk(fn, (c) => {
      if (c.type !== 'CallExpression') return;
      const callee = unwrap(c.callee);
      const name = callee?.type === 'Identifier' ? callee.name : null;
      if (!name || !owner.methods.has(name)) return;
      add(name, t);
      const target = unwrap(owner.methods.get(name));
      if (target) through(target, t, depth + 1, seen);
    });
  };
  /** A named function of the owner by name, as written (the arrow of `const f = () => …`). @param {string} name */
  const fnOf = (name) => { const m = owner.methods.get(name); return m ? unwrap(m) : null; };
  walk(owner.node, (n, parents) => {
    const opening = parents[parents.length - 1];
    if (opening?.type !== 'JSXOpeningElement') return;
    const element = place(opening), tag = tagName(opening.name);
    const needs = needsOf(text, parents.slice(0, -1).concat([opening]), owner.node);
    // `{...dragProps(MAG)}` / `{...handlers}`: each `onX` of the object spread on the element is a handler of it
    if (n.type === 'JSXSpreadAttribute') {
      const arg = unwrap(n.argument);
      const objects = [];
      if (arg?.type === 'CallExpression' && unwrap(arg.callee)?.type === 'Identifier') {
        const f = fnOf(unwrap(arg.callee).name);
        if (f) walk(f, (x) => { if (x.type === 'ReturnStatement' && unwrap(x.argument)?.type === 'ObjectExpression') objects.push(unwrap(x.argument)); });
        if (f && f.body && unwrap(f.body)?.type === 'ObjectExpression') objects.push(unwrap(f.body));
      } else if (arg?.type === 'ObjectExpression') objects.push(arg);
      for (const o of objects) for (const prop of o.properties ?? []) {
        const key = prop.type === 'Property' && !prop.computed ? keyName(prop.key) : null;
        if (!key || !/^on[A-Z]/.test(key)) continue;
        const t = { attribute: key, element, tag, needs };
        const v = unwrap(prop.value);
        if (v && isFunction(v)) { inline.set(v, t); through(v, t); }
        else if (v?.type === 'Identifier') { add(v.name, t); const f = fnOf(v.name); if (f) through(f, t); }
      }
      return;
    }
    if (n.type !== 'JSXAttribute' || n.value?.type !== 'JSXExpressionContainer') return;
    const attribute = keyName(n.name) ?? n.name?.name ?? '';
    // a component tag has no stamp of its own: its handler prop is set off by the elements inside it that call it
    const inner = /^[A-Z]/.test(tag) ? children.get(`${tag}\0${attribute}`) ?? [] : null;
    const triggers = inner ? inner.map((t) => ({ ...t, needs: [...needs, ...(t.needs ?? [])] })) : [{ attribute, element, tag, needs }];
    const e = unwrap(n.value.expression);
    for (const trigger of triggers) {
      if (e?.type === 'Identifier') { add(e.name, trigger); const f = fnOf(e.name); if (f) through(f, trigger); }
      else if (e && isFunction(e)) { if (!inline.has(e)) inline.set(e, trigger); through(e, trigger); }
    }
  });
  /** @type {Write[] & { vocabulary?: any[] }} */
  const out = [];
  walk(owner.node, (n, parents) => {
    let value = null, field = null;
    const sc = owner.react ? setterCall(ctx, n) : null;
    if (sc && fields.has(sc.field)) { value = sc.value; field = sc.field; }
    else if (n.type === 'AssignmentExpression' && n.operator === '=') { const f = fieldOf(ctx, n.left); if (f && fields.has(f)) { value = unwrap(n.right); field = f; } }
    else { const rc = refCall(n); const f = rc?.op === 'write' ? fieldOf(ctx, rc.target) : null; if (f && fields.has(f)) { value = rc?.value ?? null; field = f; } }
    if (!field) return;
    // a state name (`'a'`, `Stage.enum.a`), or with a tag, the tag a value sets (`{ status: 'a' }`, `State.A()`)
    const lits = (/** @type {Node | null} */ v) => { const u = unwrap(v); if (u?.type === 'ConditionalExpression') return [...lits(u.consequent), ...lits(u.alternate)]; if (u?.type === 'Literal' && typeof u.value === 'boolean') return [String(u.value)]; return tag ? taggedValues(u, S).filter(([k]) => k === tag).map(([, x]) => x) : plainValues(u, S); };
    const targets = lits(value);
    if (!targets.length) return;
    let handler = null, timer = null, effect = false, wait = null;
    /** @type {Trigger[]} */
    let triggers = [];
    const chain = [...parents, n];
    for (let i = chain.length - 1; i > 0; i--) {
      const p = chain[i], parent = chain[i - 1];
      if (p === owner.node) break;
      if (!isFunction(p)) continue;
      // a timer: setTimeout(fn, ms)
      if (parent?.type === 'CallExpression' && parent.arguments[0] === p) {
        const c = unwrap(parent.callee);
        const callee = c?.type === 'Identifier' ? c.name : keyName(c?.property);
        if (callee === 'setTimeout') { const ms = unwrap(parent.arguments[1]); timer = ms?.type === 'Literal' && typeof ms.value === 'number' ? ms.value : 0; continue; }
        if (callee && /^use(Layout)?Effect$/.test(callee)) { effect = true; break; }
      }
      // the await before the write in this function, and which side of a try the write is on
      if (!wait && !timer) {
        const body = p.body;
        let last = null;
        walk(body, (x) => { if (x !== body && isFunction(x)) return false; if (x.type === 'AwaitExpression' && x.end <= n.start) last = x; });
        if (last) {
          const inCatch = chain.slice(i).some((x, k, arr) => x.type === 'CatchClause' && arr.includes(n));
          wait = { await: textOf(text, /** @type {any} */ (last).argument).replace(/\s+/g, ' ').slice(0, 80), outcome: inCatch ? 'failure' : 'answer' };
        }
      }
      const trig = inline.get(p);
      if (trig) { triggers = [trig]; handler = trig.attribute; break; }
      const name = parent?.type === 'VariableDeclarator' && parent.id?.type === 'Identifier' ? parent.id.name : p.type === 'FunctionDeclaration' ? p.id?.name : null;
      if (name) { handler = name; triggers = callers.get(name) ?? []; break; }
    }
    out.push({ field, targets, handler, triggers, wait, timer, effect });
  });
  out.vocabulary = vocabulary(owner, ctx, callers, inline, fnOf);
  return out;
}

/**
 * The component's actions, every one (not only the machine's): each handler set off by an element, with the state
 * variables its code writes, directly or through the owner's functions it calls. A driver takes one of these to make an
 * element appear (its `needs` read a variable an action writes).
 * @param {any} owner @param {any} ctx @param {Map<string, Trigger[]>} callers @param {Map<Node, Trigger>} inline @param {(n: string) => Node | null} fnOf
 */
function vocabulary(owner, ctx, callers, inline, fnOf) {
  const writesIn = (/** @type {Node} */ fn) => {
    const vars = new Set(), seen = new Set();
    const go = (/** @type {Node} */ f, /** @type {number} */ d) => {
      if (d > 3 || seen.has(f)) return;
      seen.add(f);
      walk(f, (c) => {
        const sc = owner.react ? setterCall(ctx, c) : null;
        if (sc) vars.add(sc.field);
        if (c.type === 'CallExpression' && unwrap(c.callee)?.type === 'Identifier') { const g = fnOf(unwrap(c.callee).name); if (g) go(g, d + 1); }
      });
    };
    go(fn, 0);
    return [...vars].sort(cmp);
  };
  /** @type {{ handler: string, triggers: Trigger[], writes: string[] }[]} */
  const out = [];
  for (const [name, triggers] of callers) { const f = fnOf(name); if (f) { const w = writesIn(f); if (w.length) out.push({ handler: name, triggers, writes: w }); } }
  for (const [fn, t] of inline) { const w = writesIn(fn); if (w.length) out.push({ handler: t.attribute, triggers: [t], writes: w }); }
  return out;
}

/** The component's root element: the first JSX element it returns. @param {string} file @param {any} parsed @param {any} owner */
function rootOf(file, parsed, owner) {
  /** @type {Node | null} */
  let found = null;
  walk(owner.node, (n) => {
    if (found) return false;
    if (n !== owner.node && isFunction(n)) return false;
    if (n.type === 'ReturnStatement' && n.argument) walk(n.argument, (x) => { if (!found && x.type === 'JSXOpeningElement' && /^[a-z]/.test(tagName(x.name))) found = x; });
  });
  if (!found && owner.node.body?.type?.startsWith('JSX')) walk(owner.node.body, (x) => { if (!found && x.type === 'JSXOpeningElement') found = x; });
  return found ? { file, ...position(parsed.lines, /** @type {Node} */ (found).start), tag: tagName(/** @type {any} */ (found).name) } : null;
}

/**
 * Every state's way in, for one machine bound in `text` (its code file).
 * @param {any} c the machine's canonical table @param {string} file @param {string} text
 * @param {Read} [read] another file of the repo, for components imported from it (null when it cannot be read)
 */
export async function reach(c, file, text, read = () => null) {
  const parsed = await parse(file, text);
  const owner = findOwner(parsed.program, c.owner, c.function);
  if (!owner) return { machine: c.id, error: 'owner not found' };
  parsed.lines = parsed.lines ?? lineTable(text);
  parsed.text = text;
  const flags = !c.field;
  const children = await childHandlers(file, parsed, owner.node, read);
  const writes = writesOf(file, text, parsed, owner, new Set(flags ? c.flags : [c.field]), children, c.tag ?? null);
  const isOf = new Map(c.states.map((/** @type {any} */ s) => [s.name, s.is]));
  /**
   * The writes that make a step. A phase: writes of its target. Flags: writes that set a flag the step changes to the
   * value it changes to (the step's change is the flags that differ between the two states).
   * @param {{ event: string, from: string, to: string }} step
   */
  const writesFor = (step) => {
    if (!flags) return writes.filter(w => w.targets.includes(step.to));
    const a = isOf.get(step.from) ?? {}, b = isOf.get(step.to) ?? {};
    const changed = c.flags.filter((/** @type {string} */ f) => a[f] !== b[f]);
    return writes.filter(w => changed.includes(w.field) && w.targets.includes(String(b[w.field])));
  };
  /** The write that makes a step, named after its handler when the table's event is (draft names them so). */
  const how = (/** @type {{ event: string, from: string, to: string }} */ step) => {
    const cands = writesFor(step);
    const named = cands.filter(w => w.handler && step.event.toLowerCase().startsWith(w.handler.replace(/^on/, '').toLowerCase()));
    const timed = /Timeout$/.test(step.event) ? cands.filter(w => w.timer !== null) : cands.filter(w => w.timer === null);
    // an element to act on first: a write with a trigger is one the driver can make happen
    const acts = (/** @type {Write[]} */ l) => [...l.filter(w => w.triggers.length), ...l];
    const pick = [...acts(named.filter(w => timed.includes(w))), ...acts(named), ...acts(timed), ...acts(cands)][0];
    if (!pick) return null;
    return { handler: pick.handler, triggers: pick.triggers, wait: pick.wait, timer: pick.timer, effect: pick.effect };
  };
  const states = c.states.map((/** @type {any} */ s) => {
    const path = s.name === c.initial ? [] : paths(c, s.name);
    if (!path) return { state: s.name, reachable: false };
    const steps = path.map(step => ({ ...step, how: how(step) }));
    const blocked = steps.find(st => !st.how || (!st.how.triggers.length && st.how.timer === null && !st.how.effect && !(st.how.wait && steps.indexOf(st) > 0)));
    return { state: s.name, reachable: true, drivable: !blocked, path: steps, ...(blocked ? { why: `\`${blocked.event}\` (${blocked.from} → ${blocked.to}) is not tied to an element the driver can use` } : {}) };
  });
  return { machine: c.id, file, function: c.function, owner: c.owner, initial: c.initial, root: rootOf(file, parsed, owner), states: states.sort((/** @type {any} */ a, /** @type {any} */ b) => cmp(a.state, b.state)),
    actions: /** @type {any} */ (writes).vocabulary ?? [] };
}
