// @ts-check
// Owner rules that need no machine (spec 3.4, 3.5, 3.7): pointer-pair, listener-pair, mode-flags.
// An owner here is every top-level class in the file, and the module (everything outside those classes).
import { finding, listed, kebab } from './findings.mjs';
import { walk, unwrap, keyName, thisMember, isStringLiteral, isFunction, topLevelClass } from './parse.mjs';
import { scopeOf } from './lint.mjs';

/** @typedef {import('./parse.mjs').Node} Node */
/** @typedef {import('./machine.mjs').Machine} Machine */

const GLOBALS = ['window', 'document', 'globalThis'];

/**
 * @param {string} file @param {{ program: Node, lines: number[] }} parsed @param {Machine[]} machines @param {string} [mode] spec 13.1; `mode-flags` names the way out by it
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
    if (!own.length) out.push(...modeFlags(ctx, cls.node));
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

// ---------- 3.7 mode-flags ----------

/** @param {OwnerCtx} ctx @param {Node} cls */
function modeFlags(ctx, cls) {
  const members = cls.body.body;
  /** @type {string[]} */
  const flags = [];
  for (const member of members) {
    if (member.type !== 'PropertyDefinition' || member.static) continue;
    const key = keyName(member.key, member.computed);
    const v = member.value && unwrap(member.value);
    if (key && v?.type === 'Literal' && typeof v.value === 'boolean') flags.push(key);
  }
  if (flags.length < 2) return [];
  /** @type {Map<string, Set<Node>>} */
  const writers = new Map(flags.map(f => [f, new Set()]));
  const read = new Set();
  walk(cls, (node, parents) => {
    if (node !== cls && (node.type === 'FunctionExpression' || node.type === 'FunctionDeclaration') && parents[parents.length - 1]?.type !== 'MethodDefinition') return false;
    if (node.type === 'AssignmentExpression') {
      const f = thisMember(node.left);
      const member = parents.find(p => members.includes(p));
      if (f && writers.has(f) && member) /** @type {Set<Node>} */ (writers.get(f)).add(member);
    }
    const tests = node.type === 'IfStatement' || node.type === 'ConditionalExpression' || node.type === 'WhileStatement' || node.type === 'DoWhileStatement' || node.type === 'ForStatement'
      ? [node.test] : node.type === 'LogicalExpression' ? [node.left, node.right] : [];
    for (const t of tests) if (t) walk(t, n => { const f = thisMember(n); if (f && writers.has(f)) read.add(f); });
  });
  const steering = flags.filter(f => /** @type {Set<Node>} */ (writers.get(f)).size >= 3 && read.has(f));
  if (steering.length < 2) return [];
  const methods = new Set();
  for (const f of steering) for (const m of /** @type {Set<Node>} */ (writers.get(f))) methods.add(m);
  // Spec 13.6: the way out depends on the mode; in `config` mode the fix never asks for `#send` or a literal.
  const sidecar = `.state/machines/${kebab(ctx.owner.name)}.json`;
  const inFile = 'Declare a `@machine` with one `field`, list the states those flags encode, and route every write through `#send`.';
  const fix = ctx.mode === 'config'
    ? `Declare the states those flags encode in \`${sidecar}\` with \`binding.flags\` (13.5), or bind one phase field there (13.4); the code need not change.`
    : ctx.mode === 'both' ? `${inFile} Or declare it in \`${sidecar}\` with no code change.` : inFile;
  return [finding({
    rule: 'sm/mode-flags', level: 'advice', file: ctx.file, lines: ctx.lines, node: cls.id ?? cls, machine: null, scope: ctx.owner.name, detail: '',
    message: `\`${ctx.owner.name}\` steers on ${steering.length} booleans (${listed(steering)}) written from ${methods.size} methods; that is a machine without a table.`,
    fix,
  })];
}
