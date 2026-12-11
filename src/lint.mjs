// @ts-check
// Core lint (spec 3.1, 3.2, 3.3, 3.6, 3.8): single-writer, send-literal/known-event, flight-check, timer-handle, send-shape/send-missing.
// Every rule walks the oxc AST of one owner with its machine; positions are the matched node's span.
import { finding, nearest, listed, cmp } from './findings.mjs';
import { walk, unwrap, isFunction, keyName, thisMember, isStringLiteral } from './parse.mjs';

/** @typedef {import('./parse.mjs').Node} Node */
/** @typedef {import('./machine.mjs').Machine} Machine */
/** @typedef {import('./machine.mjs').Owner} Owner */

/**
 * The owner-level context (spec 14.1): one per owner, however many machines it holds. `machine` is the id owner-level
 * findings carry: the owner's one machine, or null when it has several.
 * @typedef {{
 *   file: string, lines: number[], owner: Owner, isClass: boolean, isTs: boolean, machines: Machine[], machine: string | null,
 *   token: string, tokenOk: boolean, sends: Map<string, Machine>, fieldMachine: Map<string, Machine>, shadowed: Set<Node>,
 *   writers: Map<string, string[]>, m: Machine, field: string, send: string, initial: string, name: string, events: string[]
 * }} Ctx
 */

/**
 * The lint findings of one owner's bound machines. In-file machines (spec 3): every rule. Config-bound machines (spec 13.3):
 * flight-check when the owner's token is bound, timer-handle, and the write-site or flag rules of 13.4/13.5 in place of
 * single-writer and the send rules. Per-machine rules run for each machine over its own field and send; flight-check and
 * timer-handle run once for the owner (14.1).
 * @param {string} file @param {{ program: Node, lines: number[] }} parsed @param {Machine[]} group bound machines of one owner
 */
export async function lintFindings(file, parsed, group) {
  const owner = /** @type {Owner} */ (group[0].owner);
  /** @type {Map<string, Machine>} */
  const sends = new Map();
  /** @type {Map<string, Machine>} */
  const fieldMachine = new Map();
  for (const m of group) {
    const t = /** @type {import('./machine.mjs').Table} */ (m.table);
    if (t.send !== null) sends.set(t.send, m);
    if (t.field !== null) fieldMachine.set(t.field, m);
    for (const f of t.flags) fieldMachine.set(f, m);
  }
  // the owner's token: the one its tables name (a table that names none shares it, spec 14.1)
  const token = group.map(m => /** @type {import('./machine.mjs').Table} */ (m.table).token).find(Boolean) ?? '';
  const { shadowedIdentifiers } = await import('./scope.mjs');
  const shadowed = owner.kind === 'class' ? new Set() : shadowedIdentifiers(owner.node, ownerNames(owner));
  /** @type {Ctx} */
  const ctx = {
    file, lines: parsed.lines, owner, isClass: owner.kind === 'class', isTs: /\.(ts|tsx|mts|cts)$/.test(file), machines: group, machine: group.length === 1 ? group[0].id : null,
    token, tokenOk: group.some(m => m.tokenOk), sends, fieldMachine, shadowed, writers: new Map(),
    m: group[0], field: '', send: '\0', initial: '', name: '', events: [],
  };
  ctx.writers = writingMethods(ctx);
  const out = [];
  for (const m of group) {
    const mctx = forMachine(ctx, m);
    if (m.form === 'config') {
      const { configFindings } = await import('./writes.mjs');
      out.push(...laterTogether(configFindings(file, parsed, m, shadowed)));
    } else out.push(...singleWriter(mctx), ...sendRules(mctx), ...sendCalls(mctx));
  }
  if (group.some(m => m.form === 'file') || ctx.tokenOk) out.push(...flightCheck(ctx));
  out.push(...phaseClaims(ctx));
  out.push(...timerHandle(ctx));
  return out;
}

/**
 * A machine's writes with no guard that run later (in a timer's callback, an answer's, `after(300, () => …)`) are one
 * finding, at the first of them: the person can move the state while each waits, so each is true, and one note per
 * timer buries the rest. Two or more only; draft and prove read the writes one by one (configFindings), not this.
 * @param {any[]} list
 */
function laterTogether(list) {
  const later = list.filter(f => f.rule === 'sm/source-unknown' && f._later);
  if (later.length < 2) return list;
  const first = later[0];
  const field = /`([^`]+)` is set to/.exec(first.message)?.[1] ?? 'the state';
  const each = later.map(f => `line ${f.line} (\`'${f.key.split('|')[3]}'\`)`);
  const grouped = {
    ...first,
    key: first.key.split('|').slice(0, 3).concat('later', '').join('|'),
    message: `\`${field}\` is set from ${later.length} callbacks that run later, and none says which state it leaves: ${each.join(', ')}. While each waits, the person can move \`${field}\` on, and the callback then moves it again.`,
    fix: `Where a callback should only finish its own step, check the state when it runs (an updater, \`prev => prev === '<from>' ? '<to>' : prev\`, or an early return), or clear its timer when the state is left. Where any state may take it, nothing needs to change.`,
  };
  return [...list.filter(f => !later.includes(f)), grouped];
}

/** The context of one machine's own rules: its field, send, events. @param {Ctx} ctx @param {Machine} m */
function forMachine(ctx, m) {
  const t = /** @type {import('./machine.mjs').Table} */ (m.table);
  const events = new Set();
  for (const s of Object.values(t.states)) for (const e of Object.keys(s.on)) events.add(e);
  return { ...ctx, m, machine: m.id, field: t.field ?? '', send: t.send ?? '\0', initial: t.initial, name: m.name, events: [...events].sort(cmp) };
}

// ---------- shared ----------

/** @param {Ctx} ctx @param {Node} node @param {string} rule @param {string} scope @param {string} detail @param {string} message @param {string} fix @param {string | null} [machine] */
function report(ctx, node, rule, scope, detail, message, fix, machine = ctx.machine) {
  return finding({ rule, file: ctx.file, lines: ctx.lines, node, machine, scope, detail, message, fix });
}

/** The machine an owner-level finding names: the one binding the field, else the owner's one machine, else null (14.1). @param {Ctx} ctx @param {string | null} field */
function machineFor(ctx, field) {
  return (field && ctx.fieldMachine.get(field)?.id) ?? ctx.machine;
}

/** The nearest function in which `this` is not the owner's (class owners only). @param {{ isClass: boolean, owner: { node: Node } }} ctx @param {Node} node @param {Node[]} parents */
export function rebinds(ctx, node, parents) {
  if (!ctx.isClass) return false;
  const parent = parents[parents.length - 1];
  // `Effect.gen(this, function* () { … })` runs its generator with the class's `this`
  if (node.type === 'FunctionExpression' && parent?.type === 'CallExpression' && unwrap(parent.arguments[0])?.type === 'ThisExpression' && parent.arguments.includes(node)) return false;
  // a MobX \`flow\` generator runs with the instance as \`this\` (marked when the file is read)
  if (node.flowFn) return false;
  if (node.type === 'FunctionExpression' || node.type === 'FunctionDeclaration') return parent?.type !== 'MethodDefinition';
  if (node.type === 'ClassBody') return node !== ctx.owner.node.body;
  return false;
}

/** The owner field a target expression names, or null. A shadowed identifier is another variable (spec 14.2). A ref is read as `r.current` (18.1). @param {{ isClass: boolean, owner: Owner, shadowed: Set<Node> }} ctx @param {Node} target */
export function fieldOf(ctx, target) {
  const n = unwrap(target);
  if (ctx.isClass) return thisMember(n);
  if (n?.type === 'Identifier' && ctx.owner.lets.has(n.name) && !ctx.shadowed.has(n)) return n.name;
  return refOf(ctx, n);
}

/** The ref `r.current` names, or null (spec 18.1). @param {{ owner: Owner, shadowed: Set<Node> }} ctx @param {Node | null | undefined} node */
export function refOf(ctx, node) {
  const n = unwrap(node);
  if (n?.type !== 'MemberExpression' || n.computed || keyName(n.property) !== 'current') return null;
  const o = unwrap(n.object);
  return o?.type === 'Identifier' && ctx.owner.react?.refs.has(o.name) && !ctx.shadowed.has(o) ? o.name : null;
}

/**
 * A call of a React setter (`setX(v)`, spec 18.1): the state field it writes and the value written (an updater's
 * returned expression; null when the syntax does not say). Null when the call is no setter call.
 * @param {{ owner: Owner, shadowed: Set<Node> }} ctx @param {Node} node @returns {{ field: string, value: Node | null, prev: string | null } | null}
 * `prev` is an updater's parameter: the current state, never a stale one.
 */
export function setterCall(ctx, node) {
  if (node.type !== 'CallExpression' || node.arguments.length !== 1) return null;
  const c = unwrap(node.callee);
  const field = c?.type === 'Identifier' && !ctx.shadowed.has(c) ? ctx.owner.react?.setters.get(c.name) : undefined;
  if (!field) return null;
  const arg = unwrap(node.arguments[0]);
  if (arg && isFunction(arg)) {
    const p0 = arg.params?.[0];
    return { field, value: arg.body?.type === 'BlockStatement' ? null : unwrap(arg.body), prev: p0?.type === 'Identifier' ? p0.name : null };
  }
  return { field, value: arg ?? null, prev: null };
}

/** The names an owner's fields are reached by, for shadowing (14.2, 18.1): its `let`s, refs, setters and named functions. @param {Owner} owner */
export function ownerNames(owner) {
  return new Set([...owner.lets, ...owner.methods.keys(), ...(owner.react?.refs.keys() ?? []), ...(owner.react?.setters.keys() ?? [])]);
}

/** The written field of an assignment or update, or null. @param {{ isClass: boolean, owner: Owner, shadowed: Set<Node> }} ctx @param {Node} node */
export function writeTarget(ctx, node) {
  if (node.type === 'AssignmentExpression') return fieldOf(ctx, node.left);
  if (node.type === 'UpdateExpression') return fieldOf(ctx, node.argument);
  return null;
}

/** The method the call invokes on the owner (`this.<m>()`; module and function owners: `<m>()`), or null. @param {{ isClass: boolean, shadowed: Set<Node> }} ctx @param {Node} node */
export function calledMethod(ctx, node) {
  if (node.type !== 'CallExpression') return null;
  const callee = unwrap(node.callee);
  if (ctx.isClass) return thisMember(callee);
  if (callee?.type === 'Identifier' && !ctx.shadowed.has(callee)) return callee.name;
  return null;
}

/**
 * `Owner.member` for a class; `module` / `module.fn` for a module; `plumb` / `plumb.fn` for a function owner (spec 6.2, 14.2).
 * The outermost named function below the owner names the scope.
 * @param {{ isClass: boolean, owner: { kind?: string, name: string, node: Node } }} ctx @param {Node[]} parents
 */
export function scopeOf(ctx, parents) {
  if (ctx.isClass) {
    const members = ctx.owner.node.body.body;
    const member = parents.find(p => members.includes(p));
    const key = member ? keyName(member.key, member.computed) : null;
    return key ? `${ctx.owner.name}.${key}` : ctx.owner.name;
  }
  const prefix = ctx.owner.kind === 'function' ? ctx.owner.name : 'module';
  for (let i = 0; i < parents.length; i++) {
    const p = parents[i];
    if (p === ctx.owner.node) continue;
    if (p.type === 'FunctionDeclaration' && p.id) return `${prefix}.${p.id.name}`;
    if (p.type === 'VariableDeclarator' && p.id?.type === 'Identifier' && p.init && isFunction(unwrap(p.init))) return `${prefix}.${p.id.name}`;
    if (p.type === 'Property' && !p.computed && p.value && isFunction(unwrap(p.value))) { const k = keyName(p.key); if (k) return `${prefix}.${k}`; }
  }
  return prefix;
}

/** `this.<x>` (class) or `<x>` (module) as source text. @param {Ctx} ctx @param {string} name */
function self(ctx, name) {
  if (ctx.owner.react?.refs.has(name)) return `${name}.current`;
  return ctx.isClass ? `this.${name}` : name;
}

/** The canonical send body (spec 2.2, 2.4, 2.5) as text. @param {Ctx} ctx */
function canonicalSend(ctx) {
  const head = ctx.isClass ? (ctx.isTs ? `private ${ctx.send}(event: string): boolean {` : `${ctx.send}(event) {`) : `function ${ctx.send}(event) {`;
  return `${head}\n  const next = ${ctx.name}.states[${self(ctx, ctx.field)}]?.on?.[event];\n  if (next) ${self(ctx, ctx.field)} = next;\n  return !!next;\n}`;
}

/** Walks the owner, skipping functions that rebind `this`. @param {Ctx} ctx @param {Node} root @param {(node: Node, parents: Node[]) => void | false} visit */
function walkOwner(ctx, root, visit) {
  walk(root, (node, parents) => {
    if (node !== root && rebinds(ctx, node, parents)) return false;
    return visit(node, parents);
  });
}

// ---------- 3.1 single-writer ----------

/** @param {Ctx} ctx */
function singleWriter(ctx) {
  /** @type {any[]} */
  const out = [];
  const sendFn = ctx.owner.methods.get(ctx.send) ?? null;
  const fix = (/** @type {Node} */ node) => {
    const rhs = node.type === 'AssignmentExpression' ? unwrap(node.right) : null;
    const event = rhs && isStringLiteral(rhs) ? rhs.value : 'event';
    return `Call \`${self(ctx, ctx.send)}('${event}')\` instead; add \`${event}\` to the states that accept it if it is missing.`;
  };
  walkOwner(ctx, ctx.owner.node, (node, parents) => {
    if (node === sendFn) return false;
    if (writeTarget(ctx, node) === ctx.field) {
      out.push(report(ctx, node, 'sm/single-writer', scopeOf(ctx, parents), ctx.field, `\`${ctx.field}\` is written outside \`${ctx.send}\`.`, fix(node)));
    }
  });
  const decl = ctx.owner.fields.get(ctx.field);
  if (decl) {
    const init = unwrap(ctx.isClass ? decl.value : decl.init);
    const fromTable = init?.type === 'MemberExpression' && !init.computed && unwrap(init.object)?.type === 'Identifier' && unwrap(init.object).name === ctx.name && init.property?.name === 'initial';
    const sameLiteral = init && isStringLiteral(init) && init.value === ctx.initial;
    if (!fromTable && !sameLiteral) {
      out.push(report(ctx, init ?? decl, 'sm/single-writer', `${ctx.owner.name}.${ctx.field}`, ctx.field, `\`${ctx.field}\` is written outside \`${ctx.send}\`.`,
        `Initialize it as \`${ctx.field} = ${ctx.name}.initial;\`.`));
    }
  }
  return out;
}

// ---------- 3.8 send-shape / send-missing ----------

/** @param {Ctx} ctx */
function sendRules(ctx) {
  const fn = ctx.owner.methods.get(ctx.send);
  if (!fn) {
    const at = ctx.isClass ? (ctx.owner.node.id ?? ctx.owner.node) : (ctx.m.spans.send ?? ctx.m.spans.id ?? ctx.m.node);
    return [report(ctx, at, 'sm/send-missing', ctx.owner.name, ctx.send, `\`${ctx.owner.label}\` has no \`${ctx.send}\`.`, canonicalSend(ctx))];
  }
  const at = ctx.isClass ? ([...ctx.owner.node.body.body].find(mb => mb.value === fn)?.key ?? fn) : (fn.id ?? fn);
  const bad = () => [report(ctx, at, 'sm/send-shape', `${ctx.owner.name}.${ctx.send}`, '', `\`${ctx.send}\` must look up the next state in the table and assign it once.`, canonicalSend(ctx))];
  if (fn.params?.length !== 1) return bad();
  const param = fn.params[0];
  if (param.type !== 'Identifier') return bad();
  if (!fn.body || fn.body.type !== 'BlockStatement') return bad();
  /** @type {{ node: Node, parents: Node[] }[]} */
  const assigns = [];
  /** @type {Map<string, Node>} */
  const consts = new Map();
  walk(fn.body, (node, parents) => {
    if (node !== fn.body && isFunction(node)) return false;
    if (node.type === 'AssignmentExpression' && fieldOf(ctx, node.left) === ctx.field) assigns.push({ node, parents: [...parents] });
    if (node.type === 'VariableDeclaration' && node.kind === 'const') for (const d of node.declarations) if (d.id?.type === 'Identifier' && d.init) consts.set(d.id.name, d.init);
  });
  if (assigns.length !== 1) return bad();
  const { node: assign, parents } = assigns[0];
  const rhs = unwrap(assign.right);
  if (assign.operator !== '=' || rhs?.type !== 'Identifier') return bad();
  const id = rhs.name;
  const init = consts.get(id);
  if (!init || !isLookup(ctx, init, param.name)) return bad();
  const stmt = parents[parents.length - 1];
  if (stmt?.type !== 'ExpressionStatement') return bad();
  let holder = parents[parents.length - 2];
  // a block may go on after the assignment (what leaving a state means for the owner, such as ending its scope): the
  // assignment is its first statement, and it is still the only one to the field (checked above)
  if (holder?.type === 'BlockStatement') {
    if (holder.body[0] !== stmt) return bad();
    holder = parents[parents.length - 3];
  }
  if (holder?.type !== 'IfStatement' || unwrap(holder.test)?.type !== 'Identifier' || unwrap(holder.test).name !== id) return bad();
  if (holder.consequent !== stmt && !(holder.consequent.type === 'BlockStatement' && holder.consequent.body[0] === stmt)) return bad();
  return [];
}

/** `<NAME>.states[<field>]?.on?.[<param>]`, optional chaining at any step. @param {Ctx} ctx @param {Node} init @param {string} param */
function isLookup(ctx, init, param) {
  const step3 = unwrap(init);
  if (step3?.type !== 'MemberExpression' || !step3.computed || unwrap(step3.property)?.type !== 'Identifier' || unwrap(step3.property).name !== param) return false;
  const step2 = unwrap(step3.object);
  if (step2?.type !== 'MemberExpression' || step2.computed || step2.property?.name !== 'on') return false;
  const step1 = unwrap(step2.object);
  if (step1?.type !== 'MemberExpression' || !step1.computed || fieldOf(ctx, step1.property) !== ctx.field) return false;
  const states = unwrap(step1.object);
  if (states?.type !== 'MemberExpression' || states.computed || states.property?.name !== 'states') return false;
  const table = unwrap(states.object);
  return table?.type === 'Identifier' && table.name === ctx.name;
}

// ---------- 3.2 send-literal / known-event ----------

/** The string literals an event argument can be, or null when it is not literal. @param {Node} arg */
function literals(arg) {
  const a = unwrap(arg);
  if (!a) return null;
  if (isStringLiteral(a)) return [a.value];
  if (a.type === 'ConditionalExpression') {
    const l = literals(a.consequent), r = literals(a.alternate);
    return l && r ? [...l, ...r] : null;
  }
  return null;
}

/** @param {Ctx} ctx */
function sendCalls(ctx) {
  /** @type {any[]} */
  const out = [];
  walkOwner(ctx, ctx.owner.node, (node, parents) => {
    if (node.type !== 'CallExpression' || calledMethod(ctx, node) !== ctx.send) return;
    const scope = scopeOf(ctx, parents);
    const names = node.arguments.length ? literals(node.arguments[0]) : null;
    if (!names) {
      out.push(report(ctx, node, 'sm/send-literal', scope, '', `\`${ctx.send}\` takes a string literal (or a conditional of literals), so the oracle can read it.`,
        'Replace the argument with the literal event names, one per branch.'));
      return;
    }
    for (const event of names) {
      if (ctx.events.includes(event)) continue;
      out.push(report(ctx, node, 'sm/known-event', scope, event, `\`${ctx.send}('${event}')\`: no state handles \`${event}\` (events: ${listed(ctx.events)}).`,
        `Add \`${event}\` to the \`on\` of the states that accept it, or use one of ${listed(nearest(event, ctx.events))}.`));
    }
  });
  return out;
}

// ---------- 3.3 flight-check ----------

/** Methods whose own body writes an owner field or calls a send: name → the fields written (a send writes its machine's field). @param {Ctx} ctx */
function writingMethods(ctx) {
  /** @type {Map<string, string[]>} */
  const out = new Map();
  for (const [name, fn] of ctx.owner.methods) {
    if (ctx.sends.has(name)) continue;
    const written = new Set();
    walk(fn, node => {
      if (node !== fn && isFunction(node)) return false;
      const target = writeTarget(ctx, node);
      if (target) written.add(target);
      else { const called = calledMethod(ctx, node); const s = called && ctx.sends.get(called); if (s) written.add(/** @type {string} */ (s.table?.field)); }
    });
    if (written.size) out.set(name, [...written].sort(cmp));
  }
  return out;
}

/** @param {Node} node @param {Node[]} parents */
function thenCallback(node, parents) {
  const call = parents[parents.length - 1];
  if (!isFunction(node) || call?.type !== 'CallExpression' || !call.arguments.includes(node)) return false;
  const callee = unwrap(call.callee);
  return callee?.type === 'MemberExpression' && !callee.computed && ['then', 'catch', 'finally'].includes(callee.property?.name);
}

/** A function the rule analyses on its own: async, or a then/catch/finally callback. @param {Ctx} ctx @param {Node} node @param {Node[]} parents */
function analysed(ctx, node, parents) {
  if (!isFunction(node)) return false;
  if (ctx.isClass && node.type !== 'ArrowFunctionExpression' && parents[parents.length - 1]?.type !== 'MethodDefinition') return false;
  return node.async === true || thenCallback(node, parents);
}

/** `const <id> = this.<token>` / `++this.<token>` / `(this.<token> = {})`: the captured id, or null. @param {Ctx} ctx @param {Node} node @param {Node[]} parents */
function capture(ctx, node, parents) {
  if (node.type !== 'VariableDeclaration' || node.kind !== 'const') return null;
  const ids = [];
  for (const d of node.declarations) {
    if (d.id?.type !== 'Identifier' || !d.init) continue;
    const init = unwrap(d.init);
    const isToken = (/** @type {Node} */ n) => fieldOf(ctx, n) === ctx.token;
    if (isToken(init)) ids.push(d.id.name);
    else if (init.type === 'UpdateExpression' && init.prefix && init.operator === '++' && isToken(init.argument)) ids.push(d.id.name);
    else if (init.type === 'AssignmentExpression' && init.operator === '=' && isToken(init.left) && unwrap(init.right)?.type === 'ObjectExpression') ids.push(d.id.name);
  }
  return ids.length ? ids : null;
}

/** `<id> !== this.<token>` and friends: 'negative', 'positive' or null. @param {Ctx} ctx @param {Node} test @param {Set<string>} captured @param {Node[]} parents */
function tokenTest(ctx, test, captured, parents) {
  const t = unwrap(test);
  if (!t) return null;
  if (t.type === 'UnaryExpression' && t.operator === '!') {
    const inner = tokenTest(ctx, t.argument, captured, parents);
    return inner === 'negative' ? 'positive' : inner === 'positive' ? 'negative' : null;
  }
  if (t.type !== 'BinaryExpression' || !['!==', '==='].includes(t.operator)) return null;
  const l = unwrap(t.left), r = unwrap(t.right);
  const isId = (/** @type {Node} */ n) => n?.type === 'Identifier' && captured.has(n.name);
  const isTok = (/** @type {Node} */ n) => fieldOf(ctx, n) === ctx.token;
  if (!((isId(l) && isTok(r)) || (isTok(l) && isId(r)))) return null;
  return t.operator === '!==' ? 'negative' : 'positive';
}

/** Direct operands of a `||` or `&&` chain. @param {Node} test @param {string} op */
function operands(test, op) {
  const t = unwrap(test);
  if (t?.type === 'LogicalExpression' && t.operator === op) return [...operands(t.left, op), ...operands(t.right, op)];
  return [t];
}

/** @param {Node} stmt */
function stops(stmt) {
  if (!stmt) return false;
  if (stmt.type === 'ReturnStatement' || stmt.type === 'ThrowStatement') return true;
  return stmt.type === 'BlockStatement' && stops(stmt.body[stmt.body.length - 1]);
}

/** @param {Ctx} ctx */
function flightCheck(ctx) {
  /** @type {any[]} */
  const out = [];
  /** @type {{ fn: Node, parents: Node[] }[]} */
  const functions = [];
  walkOwner(ctx, ctx.owner.node, (node, parents) => { if (node !== ctx.owner.node && analysed(ctx, node, parents)) functions.push({ fn: node, parents: [...parents] }); });
  if (ctx.owner.kind === 'function' && ctx.owner.node.async) functions.push({ fn: ctx.owner.node, parents: [] });   // the owner's own body (14.2)
  const queued = queuedCode(ctx);
  const queueNames = new Set(ctx.machines.flatMap(m => m.table?.queue ?? []));
  for (const { fn, parents } of functions) {
    // spec 15.4: code that runs inside the owner's queue runs one operation at a time: nothing of the owner's lands
    // in between, so its writes after an await need no token
    if (queued(fn, parents)) continue;
    const captured = new Set();
    const enclosing = [...parents.filter(p => isFunction(p)), fn];
    for (const f of enclosing) walk(f, (node, ps) => { for (const id of capture(ctx, node, [...parents, ...ps]) ?? []) captured.add(id); });
    const isThen = thenCallback(fn, parents);
    /** @type {{ start: number, end: number }[]} */
    const awaits = isThen ? [{ start: fn.body.start, end: fn.body.start }] : [];
    /** @type {{ node: Node, kind: 'negative' | 'positive', parent: Node }[]} */
    const guards = [];
    /** @type {{ node: Node, target: string, message: string, machine: string | null }[]} */
    const writes = [];
    walk(fn.body, (node, ps) => {
      const all = [...parents, fn, ...ps];
      // Only this function's own body: a nested function is another body (analysed on its own when async or a then-callback).
      if (isFunction(node) || node.type === 'ClassBody') return false;
      if (node.type === 'AwaitExpression') awaits.push({ start: node.start, end: node.end });
      else if (node.type === 'ForOfStatement' && node.await) awaits.push({ start: node.start, end: node.right.end });
      else if (node.type === 'IfStatement') {
        const negative = operands(node.test, '||').some(o => tokenTest(ctx, o, captured, all) === 'negative');
        const positive = operands(node.test, '&&').some(o => tokenTest(ctx, o, captured, all) === 'positive');
        if (negative && stops(node.consequent)) guards.push({ node, kind: 'negative', parent: ps[ps.length - 1] });
        else if (positive) guards.push({ node, kind: 'positive', parent: ps[ps.length - 1] });
      }
      const target = writeTarget(ctx, node) ?? (ctx.owner.react ? setterCall(ctx, node)?.field : null);
      if (target) { writes.push({ node, target, machine: machineFor(ctx, target), message: `\`${target}\` is written after an await with no check that this run is still current.` }); return; }
      const method = calledMethod(ctx, node);
      // putting work on the owner's queue is how it orders its work, not state a late answer could spoil
      if (method && queueNames.has(method)) return;
      const send = method && ctx.sends.get(method);
      if (send) writes.push({ node, target: method, machine: send.id, message: `\`${method}\` (which writes \`${send.table?.field}\`) is called after an await with no check that this run is still current.` });
      else if (method && ctx.writers.has(method)) {
        const fields = /** @type {string[]} */ (ctx.writers.get(method));
        writes.push({ node, target: method, machine: machineFor(ctx, fields.find(f => ctx.fieldMachine.has(f)) ?? null), message: `\`${method}\` (which writes ${listed(fields)}) is called after an await with no check that this run is still current.` });
      }
    });
    const scope = scopeOf(ctx, [...parents, fn]);
    const fix = `Before the await: \`const flight = (${self(ctx, ctx.token)} = {});\` (or \`const ${ctx.token === 'run' ? 'mine' : 'run'} = ++${self(ctx, ctx.token)};\`). After it: \`if (${self(ctx, ctx.token)} !== flight) return;\` then the write.`;
    // W is after A when A ends before W starts, or A sits inside W (`this.#page = await read()` completes after the
    // await). W inside A (`await this.#read()`: the call is the await's operand) runs before the function suspends.
    const after = (/** @type {{ start: number, end: number }} */ a, /** @type {Node} */ w) => a.end <= w.start || (a.start >= w.start && a.end <= w.end);
    // An await inside a block that always returns (its last statement returns or throws, and nothing in it breaks or
    // continues out) precedes no write after that block: no path goes from it to the write.
    const returning = [];
    walk(fn.body, (node) => {
      if (node !== fn.body && (isFunction(node) || node.type === 'ClassBody')) return false;
      if (node.type !== 'BlockStatement' || node === fn.body) return;
      const lastStmt = node.body[node.body.length - 1];
      if (!lastStmt || (lastStmt.type !== 'ReturnStatement' && lastStmt.type !== 'ThrowStatement')) return;
      let leaves = false;
      walk(node, (n) => { if (n !== node && isFunction(n)) return false; if (n.type === 'BreakStatement' || n.type === 'ContinueStatement') leaves = true; });
      if (!leaves) returning.push(node);
    });
    /** @type {Node[]} */
    const tries = [];
    walk(fn.body, (node) => { if (node !== fn.body && isFunction(node)) return false; if (node.type === 'TryStatement' && node.finalizer) tries.push(node); });
    // a return inside a try still runs its finally: a block there is no dead end for a write in that finally
    const viaFinally = (/** @type {Node} */ b, /** @type {Node} */ w) => tries.some(t => b.start >= t.block.start && b.end <= t.block.end && w.start >= t.finalizer.start && w.end <= t.finalizer.end);
    const deadEnd = (/** @type {{ start: number, end: number }} */ a, /** @type {Node} */ w) => returning.some(b => a.start >= b.start && a.end <= b.end && !(w.start >= b.start && w.end <= b.end) && !viaFinally(b, w));
    // A counter the function raised before its `try` and lowers in its `finally` (`restarts++` … `finally { restarts--; }`)
    // closes a bracket: overlapping calls raise and lower it in any order and it still ends right, so no token may skip
    // it. A value saved and put back (`this.tag = previous`) is not one: overlapping calls put it back in the wrong order.
    const step = (/** @type {Node} */ n) => {
      if (n.type === 'UpdateExpression') return { target: writeTarget(ctx, n), up: n.operator === '++' };
      if (n.type === 'AssignmentExpression' && (n.operator === '+=' || n.operator === '-=')) return { target: writeTarget(ctx, n), up: n.operator === '+=' };
      return null;
    };
    /** @type {Set<Node>} */
    const bracketClosers = new Set();
    walk(fn.body, (node) => {
      if (node !== fn.body && (isFunction(node) || node.type === 'ClassBody')) return false;
      if (node.type !== 'TryStatement' || !node.finalizer) return;
      const raised = new Set();
      walk(fn.body, (n) => { if (n !== fn.body && isFunction(n)) return false; const st = n.end <= node.start ? step(n) : null; if (st?.target && st.up) raised.add(st.target); });
      walk(node.finalizer, (n) => { if (isFunction(n)) return false; const st = step(n); if (st?.target && !st.up && raised.has(st.target)) bracketClosers.add(n); });
    });
    for (const w of writes) {
      if (bracketClosers.has(w.node)) continue;
      let last = -1;
      for (const a of awaits) if (after(a, w.node) && !deadEnd(a, w.node) && a.end > last) last = a.end;
      if (last < 0) continue;
      const guarded = guards.some(g => {
        if (g.node.start < last) return false;
        if (g.kind === 'positive') return w.node.start >= g.node.consequent.start && w.node.end <= g.node.consequent.end;
        const block = g.parent;
        return (block?.type === 'BlockStatement' || block?.type === 'SwitchCase' || block?.type === 'Program') && w.node.start >= g.node.end && w.node.end <= block.end;
      });
      if (!guarded) out.push(report(ctx, w.node, 'sm/flight-check', scope, w.target, w.message, fix, w.machine));
    }
  }
  return out;
}

/**
 * Spec 15.4, `binding.queue` and `binding.serialCalls`: which code runs one operation at a time. A callback passed to a
 * queue method (`this.serialize(async () => …)`) is queued; so is a method every call of which is queued code (followed
 * through the owner's own calls), and, with `serialCalls`, a public method the owner itself never calls from code that
 * is not queued (its host calls its public methods one at a time). Returns a test for one function and its parents.
 * @param {Ctx} ctx
 */
function queuedCode(ctx) {
  const queue = new Set(ctx.machines.flatMap(m => m.table?.queue ?? []));
  const serialCalls = ctx.machines.some(m => m.table?.serialCalls);
  if (!queue.size && !serialCalls) return () => false;
  // the owner's methods: a class's members, or a module's (or function owner's) named functions
  /** @type {Map<string, Node>} */
  const methodNodes = new Map();
  if (ctx.isClass) { for (const mm of ctx.owner.node.body.body) { const k = keyName(mm.key, mm.computed); if (k && (mm.type === 'MethodDefinition' || mm.type === 'PropertyDefinition')) methodNodes.set(k, mm); } }
  else for (const [k, fnNode] of ctx.owner.methods) methodNodes.set(k, fnNode);
  const members = [...methodNodes.values()];
  /** @type {Map<Node, string>} */
  const nameOf = new Map([...methodNodes].map(([k, n]) => [n, k]));
  /** @type {Node[]} */
  const callbacks = [];
  /** @type {Map<string, { member: Node | undefined, parents: Node[] }[]>} */
  const sites = new Map();
  walkOwner(ctx, ctx.owner.node, (node, parents) => {
    // a promise chain named in `queue` (`queue = queue.then(async () => …)`): its callbacks run one after another
    const callee = node.type === 'CallExpression' ? unwrap(node.callee) : null;
    if (callee?.type === 'MemberExpression' && !callee.computed && keyName(callee.property) === 'then' && queue.has(fieldOf(ctx, callee.object) ?? '')) {
      for (const a of node.arguments) { const f = unwrap(a); if (f && isFunction(f)) callbacks.push(f); }
      return;
    }
    const called = calledMethod(ctx, node);
    if (!called) return;
    if (queue.has(called)) { for (const a of node.arguments) { const f = unwrap(a); if (f && isFunction(f)) callbacks.push(f); } return; }
    if (methodNodes.has(called)) (sites.get(called) ?? sites.set(called, []).get(called))?.push({ member: parents.find(p => members.includes(p)), parents: [...parents] });
  });
  const inCallback = (/** @type {Node[]} */ parents, /** @type {Node} */ node) => callbacks.some(cb => cb === node || parents.includes(cb));
  // the function a node runs in: the innermost one around it (a timer's or a then's callback runs later, on its own)
  const innermost = (/** @type {Node[]} */ parents) => { for (let i = parents.length - 1; i >= 0; i--) if (isFunction(parents[i])) return parents[i]; return null; };
  const bodyOf = (/** @type {Node} */ mm) => (mm.type === 'MethodDefinition' || mm.type === 'PropertyDefinition') ? unwrap(mm.value) : mm;
  const isPublic = (/** @type {Node} */ mm) => ctx.isClass && !(mm.key?.type === 'PrivateIdentifier') && mm.accessibility !== 'private' && mm.accessibility !== 'protected';
  const queuedMethods = new Set();
  for (let changed = true; changed;) {
    changed = false;
    for (const [name, mm] of methodNodes) {
      if (queuedMethods.has(name) || queue.has(name)) continue;
      const own = sites.get(name) ?? [];
      const fromQueued = own.every(s => {
        const f = innermost(s.parents);
        if (f && callbacks.includes(f)) return true;   // directly in a queue callback
        if (f && inCallback(s.parents, f)) return true; // in a function inside one (awaited with it)
        return !!s.member && f === bodyOf(s.member) && queuedMethods.has(nameOf.get(s.member) ?? '');
      });
      if ((own.length && fromQueued) || (serialCalls && isPublic(mm) && fromQueued)) { queuedMethods.add(name); changed = true; }
    }
  }
  return (/** @type {Node} */ fn, /** @type {Node[]} */ parents) => {
    if (inCallback(parents, fn)) return true;
    // a queued method's own body; a callback written inside it runs later, on its own
    const member = members.includes(fn) ? fn : parents.find(p => members.includes(p));
    const name = member ? nameOf.get(member) : null;
    return !!name && queuedMethods.has(name) && (fn === member || fn === bodyOf(member));
  };
}

// ---------- 3.11 flight-phase ----------

/**
 * A flight that says `checksPhase` (spec 16.2) promises that the code compares the phase with the flight's state before it
 * sends an answer, so an answer whose state was left goes where `ifLeft` says. The claim lets the model treat such an
 * answer as handed over, so it is checked: every function that sends one of the flight's answers after an await must
 * compare the phase field with one of the flight's states (`this.#phase === 'writing'`) before that send.
 * @param {Ctx} ctx
 */
function phaseClaims(ctx) {
  const out = [];
  for (const m of ctx.machines) {
    const t = /** @type {import('./machine.mjs').Table} */ (m.table);
    if (!t.field) continue;
    for (const [flight, f] of Object.entries(t.flights)) {
      if (!f.checksPhase) continue;
      const homes = Object.entries(t.states).filter(([, s]) => s.flight === flight).map(([n]) => n);
      const answers = new Set(homes.flatMap(h => Object.keys(t.states[h].on)).filter(e => !t.cancel.includes(e)));
      const send = t.send ?? (ctx.isClass ? '#send' : 'send');
      walkOwner(ctx, ctx.owner.node, (node, parents) => {
        if (node.type !== 'CallExpression' || calledMethod(ctx, node) !== send) return;
        const sent = literals(node.arguments[0]).filter(e => answers.has(e));
        if (!sent.length) return;
        let fn = null;
        for (let i = parents.length - 1; i >= 0; i--) if (isFunction(parents[i])) { fn = parents[i]; break; }
        if (!fn) return;
        let awaited = false, compared = false;
        walk(fn, (n) => {
          if (n !== fn && isFunction(n)) return false;
          if (n.start >= node.start) return false;
          if (n.type === 'AwaitExpression') awaited = true;
          if (n.type === 'BinaryExpression' && ['===', '!==', '==', '!='].includes(n.operator)) {
            for (const [a, b] of [[n.left, n.right], [n.right, n.left]]) { const lit = unwrap(b); if (fieldOf(ctx, a) === t.field && isStringLiteral(lit) && homes.includes(lit.value)) compared = true; }
          }
        });
        if (!awaited && !thenCallback(fn, parents.slice(0, parents.indexOf(fn)))) return;
        if (compared) return;
        out.push(report(ctx, node, 'sm/flight-phase', scopeOf(ctx, parents), `${flight}:${sent.join(',')}`,
          `\`flights.${flight}\` says \`checksPhase\`, but this sends \`${sent.join('`, `')}\` without comparing \`${t.field}\` with ${homes.map(h => `'${h}'`).join(' or ')} first.`,
          `Before the send: \`if (${ctx.isClass ? 'this.' : ''}${t.field} !== '${homes[0]}') { /* left: ${f.ifLeft === 'handOff' ? 'hand it to the host' : 'drop it'} */ return; }\`. Or remove \`checksPhase\` from the flight.`, m.id));
      });
    }
  }
  return out;
}

// ---------- 3.6 timer-handle ----------

const TIMERS = ['setTimeout', 'setInterval', 'requestAnimationFrame'];
const CLEARS = { setTimeout: 'clearTimeout', setInterval: 'clearInterval', requestAnimationFrame: 'cancelAnimationFrame' };

/** The timer a call starts (`setTimeout`, `window.setInterval`, `requestAnimationFrame`…), or null. @param {Node} node */
function timerName(node) {
  if (node?.type !== 'CallExpression') return null;
  const c = unwrap(node.callee);
  if (c?.type === 'Identifier' && TIMERS.includes(c.name)) return c.name;
  if (c?.type === 'MemberExpression' && !c.computed && TIMERS.includes(c.property?.name)) {
    const o = unwrap(c.object);
    if (o?.type === 'Identifier' && ['window', 'globalThis'].includes(o.name)) return c.property.name;
  }
  return null;
}

/** @param {Ctx} ctx */
function timerHandle(ctx) {
  /** @type {any[]} */
  const out = [];
  /** @type {Map<string, { call: Node, parents: Node[] }>} */
  const wrappers = new Map();
  const dropped = new Set();
  const add = (/** @type {Node} */ call, /** @type {Node[]} */ parents) => {
    const timer = /** @type {string} */ (timerName(call));
    const scope = scopeOf(ctx, parents);
    const method = scope.includes('.') ? scope.slice(scope.indexOf('.') + 1).replace(/^#/, '') : 'own';
    const first = /** @type {import('./machine.mjs').Table} */ (ctx.machines[0].table);
    const spelling = first.field || first.flags[0] || '';   // the flag form has no field; its flags say how the owner spells fields
    const handle = ctx.isClass ? (spelling.startsWith('#') ? `this.#${method}Timer` : `this.${method}Timer`) : `${method}Timer`;
    out.push(report(ctx, call, 'sm/timer-handle', scope, timer, `The ${timer} handle is dropped; it can fire after this owner moved on.`,
      `Store it: \`${handle} = ${timer}(…)\`, and \`${CLEARS[/** @type {'setTimeout'} */ (timer)]}(${handle})\` on the exit path and before starting it again.`));
  };
  walk(ctx.owner.node, (node, parents) => {
    if (node.type === 'ExpressionStatement') {
      const e = unwrap(node.expression);
      if (timerName(e)) add(e, [...parents, node]);
      else if (e?.type === 'CallExpression' && unwrap(e.callee)?.type === 'Identifier') dropped.add(unwrap(e.callee).name);
    } else if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier' && node.init) {
      const fn = unwrap(node.init);
      if (fn?.type === 'ArrowFunctionExpression' && fn.expression && timerName(unwrap(fn.body))) wrappers.set(node.id.name, { call: unwrap(fn.body), parents: [...parents, node, fn] });
    }
  });
  // `const fold = () => setTimeout(…)` returns the handle to whoever calls `fold()`; a call as a statement drops it (overlay #1 risk 2).
  for (const [name, w] of wrappers) if (dropped.has(name)) add(w.call, w.parents);
  return out;
}
