// @ts-check
// Owner rules that need no machine (spec 3.4, 3.5): pointer-pair, listener-pair. State with no table is implicit.mjs (3.10).
// An owner here is every top-level class in the file, and the module (everything outside those classes).
import { finding } from './findings.mjs';
import { walk, unwrap, keyName, thisMember, isStringLiteral, isFunction, topLevelClass } from './parse.mjs';
import { scopeOf } from './lint.mjs';

/** @typedef {import('./parse.mjs').Node} Node */
/** @typedef {import('./machine.mjs').Machine} Machine */

const GLOBALS = ['window', 'document', 'globalThis'];

/**
 * @param {string} file @param {{ program: Node, lines: number[] }} parsed @param {Machine[]} machines
 */
export function ownerFindings(file, parsed, machines, mode = 'both') {
  /** @type {any[]} */
  const out = [];
  /** @type {Node[]} */
  const classes = [];
  for (const stmt of parsed.program.body) {
    const cls = topLevelClass(stmt);
    if (!cls) continue;
    classes.push(cls.node);
    const own = ownerMachines(machines, cls.name);
    const ctx = { file, lines: parsed.lines, isClass: true, owner: { name: cls.name, node: cls.node }, machine: own.length === 1 ? own[0].id : null, mode };
    out.push(...pointerPair(ctx, cls.node, []), ...listenerPair(ctx, cls.node, []));
  }
  const own = ownerMachines(machines, 'module');
  const ctx = { file, lines: parsed.lines, isClass: false, owner: { name: 'module', node: parsed.program }, machine: own.length === 1 ? own[0].id : null, mode };
  out.push(...pointerPair(ctx, parsed.program, classes), ...listenerPair(ctx, parsed.program, classes));
  return out;
}

/** The valid machines an owner holds (spec 14.1); a function-scoped machine belongs to its function, not to the module. @param {Machine[]} machines @param {string} owner */
function ownerMachines(machines, owner) {
  return machines.filter(x => x.canonical && x.table?.owner === owner && !x.table.function);
}

/** @typedef {{ file: string, lines: number[], isClass: boolean, owner: { name: string, node: Node }, machine: string | null, mode: string }} OwnerCtx */

/** @param {OwnerCtx} ctx @param {Node} node @param {string} rule @param {string} scope @param {string} detail @param {string} message @param {string} fix */
function report(ctx, node, rule, scope, detail, message, fix) {
  return finding({ rule, file: ctx.file, lines: ctx.lines, node, machine: ctx.machine, scope, detail, message, fix });
}

/** Walks the owner, leaving out the top-level classes that are owners of their own. @param {Node} root @param {Node[]} skip @param {(node: Node, parents: Node[]) => void} visit */
function walkOwner(root, skip, visit) {
  walk(root, (node, parents) => { if (node !== root && skip.includes(node)) return false; visit(node, parents); });
}

/** `addEventListener` / `removeEventListener`: the target name when the call is one the rule reads, else null. @param {Node} call @param {string} method */
function listenerCall(call, method) {
  if (call.type !== 'CallExpression') return null;
  const callee = unwrap(call.callee);
  if (callee?.type === 'Identifier' && callee.name === method) return 'window';
  if (callee?.type === 'MemberExpression' && !callee.computed && callee.property?.name === method) {
    const o = unwrap(callee.object);
    return o?.type === 'Identifier' && GLOBALS.includes(o.name) ? o.name : 'element';
  }
  return null;
}

// ---------- 3.4 pointer-pair ----------

/** @param {OwnerCtx} ctx @param {Node} root @param {Node[]} skip */
function pointerPair(ctx, root, skip) {
  /** @type {Record<string, Node | null>} */
  const seen = { pointermove: null, pointerup: null, pointercancel: null };
  walkOwner(root, skip, node => {
    if (!listenerCall(node, 'addEventListener')) return;
    const ev = unwrap(node.arguments[0]);
    if (!ev || !isStringLiteral(ev) || !(ev.value in seen)) return;
    if (!seen[ev.value]) seen[ev.value] = node;
  });
  if (!seen.pointermove || !seen.pointerup || seen.pointercancel) return [];
  return [report(ctx, seen.pointermove, 'sm/pointer-pair', ctx.owner.name, '',
    'This owner tracks pointermove and pointerup but never pointercancel; a cancelled pointer leaves the drag live.',
    "Add `addEventListener('pointercancel', cancel)` where pointerup is added, with `cancel = () => end(false)`, and remove it where pointerup is removed.")];
}

// ---------- 3.5 listener-pair ----------

/** `this.#unhint`, `self.a.b`: the member chain as text, or null. @param {Node} n */
function chain(n) {
  const x = unwrap(n);
  if (!x) return null;
  if (x.type === 'ThisExpression') return 'this';
  if (x.type === 'Identifier') return x.name;
  if (x.type === 'MemberExpression' && !x.computed) {
    const o = chain(x.object);
    const p = keyName(x.property);
    return o && p ? `${o}.${p}` : null;
  }
  return null;
}

/** The handler's name (identifier or member chain), `(anonymous)` for an inline function, else null. @param {Node} arg */
function handlerName(arg) {
  const h = unwrap(arg);
  if (!h) return null;
  if (isFunction(h)) return '(anonymous)';
  if (h.type === 'Identifier') return h.name;
  if (h.type === 'MemberExpression') return chain(h);
  return null;
}

/** `{ once: true }` or `{ signal }` in the options argument. @param {Node | undefined} options */
function exempt(options) {
  const o = options && unwrap(options);
  if (!o || o.type !== 'ObjectExpression') return false;
  return o.properties.some((/** @type {Node} */ p) => {
    if (p.type !== 'Property') return false;
    const name = keyName(p.key, p.computed);
    if (name === 'signal') return true;
    const v = unwrap(p.value);
    return name === 'once' && v?.type === 'Literal' && v.value === true;
  });
}

/** @param {OwnerCtx} ctx @param {Node} root @param {Node[]} skip */
function listenerPair(ctx, root, skip) {
  /** @type {{ node: Node, parents: Node[], target: string, ev: string, handler: string }[]} */
  const added = [];
  const removed = new Set();
  walkOwner(root, skip, (node, parents) => {
    const add = listenerCall(node, 'addEventListener');
    const rem = add ? null : listenerCall(node, 'removeEventListener');
    const target = add ?? rem;
    if (!target || target === 'element') return;
    const ev = unwrap(node.arguments[0]);
    if (!ev || !isStringLiteral(ev)) return;
    const handler = handlerName(node.arguments[1]);
    if (!handler) return;
    if (rem) { removed.add(`${ev.value}\0${handler}`); return; }
    if (exempt(node.arguments[2])) return;
    // added once at a module's top level, as it loads: it lives as long as the page, and nothing is left to remove it
    if (!parents.some(p => isFunction(p))) return;
    added.push({ node, parents: [...parents], target, ev: ev.value, handler });
  });
  const out = [];
  for (const a of added) {
    const inline = a.handler === '(anonymous)';
    if (!inline && removed.has(`${a.ev}\0${a.handler}`)) continue;
    const message = inline
      ? `\`${a.ev}\` is listened for on ${a.target} with a handler that has no name, so it cannot be removed.`
      : `\`${a.ev}\` is listened for on ${a.target} and never removed in this owner.`;
    const name = inline ? 'handler' : a.handler;
    out.push(report(ctx, a.node, 'sm/listener-pair', scopeOf(/** @type {any} */ (ctx), a.parents), `${a.ev}:${a.handler}`, message,
      `Name the handler, add \`removeEventListener('${a.ev}', ${name})\` on the exit path (\`close\`/\`destroy\`/\`disconnectedCallback\`), or pass \`{ signal }\` from an AbortController the exit aborts.`));
  }
  return out;
}
