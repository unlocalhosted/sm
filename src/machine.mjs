// @ts-check
// `@machine` extraction, format errors (spec 1.5), the sidecar table (spec 13.2, 13.3), binding to the owner (spec 2.1)
// and the canonical table (spec 1.6, 13.2). Both forms share one reader: the in-file literal and the sidecar JSON.
import { createHash } from 'node:crypto';
import { finding, camel, kebab, listed, cmp } from './findings.mjs';
import { unwrap, keyName, topLevelClass, walk, isFunction, isStringLiteral } from './parse.mjs';
// promises.mjs reads promises with this file's helpers; the two import each other, used only at call time
import { readPromises, canonicalPromises } from './promises.mjs';
import { refMade, isWait } from './schemas.mjs';

/** @typedef {import('./parse.mjs').Node} Node */

const NAME_RE = /^[a-z][a-zA-Z0-9]*$/;
const ID_RE = /^[a-z][a-z0-9-]*$/;
const FILE_KEYS = ['cancel', 'field', 'flights', 'function', 'id', 'initial', 'owner', 'promises', 'send', 'states', 'token'];
const CONFIG_KEYS = ['binding', 'cancel', 'flights', 'id', 'initial', 'promises', 'schema', 'states'];
const BINDING_KEYS = ['field', 'file', 'flags', 'function', 'owner', 'queue', 'serialCalls', 'tag', 'token'];
// a sidecar names states as the code spells them (Effect's `Loading`, a Zod enum's `in_progress`): sm never asks for the
// code to change, so only in-file tables keep to lower camel case
const CONFIG_STATE_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;
const STATE_KEYS = ['final', 'flight', 'ignores', 'on'];
const STATE_KEYS_CONFIG = ['final', 'flight', 'ignores', 'is', 'on'];
const FLIGHT_KEYS = ['checksPhase', 'ifLeft', 'timeout'];
const REQUIRED_FILE = ['id', 'owner', 'field', 'initial', 'states'];
const REQUIRED_CONFIG = ['id', 'binding', 'initial', 'states'];
const MEANING = {
  id: 'the name the CLI uses (lower-case, digits and dashes, unique in the repo)',
  owner: "the class name in this file, or 'module' for module-level state",
  field: "the phase field: '#name' (JS private), 'name' (public or TS private), or a module-level let name when owner is 'module'",
  initial: 'a state name',
  states: 'state name → { on, ignores, flight, final }',
  promises: "promise name → one of { answered, oneAtATime, settles, tla } (spec 16.1)",
  binding: 'the code it describes: { file, owner, field (or flags), token }',
  'binding.file': 'the code file, repo-relative with /, inside include',
  'binding.owner': "a top-level class in that file, or 'module'",
  'binding.field': "the field that holds the phase as a string ('#name', 'name', or a module-level let), or `binding.flags`: the boolean or nullable fields that encode it",
  function: "a top-level function whose let/var declarations hold the state (with owner 'module')",
  'binding.function': "a top-level function in that file whose let/var declarations hold the state (with owner 'module')",
};

/**
 * @typedef {{
 *   id: string, name: string, form: 'file' | 'config', file: string, code: string | null, line: number, lines: number[], node: Node, stmt: Node,
 *   table: Table | null, canonical: Canonical | null, hash: string | null,
 *   spans: Record<string, Node>, stateKeys: Record<string, Node>,
 *   owner: Owner | null, bound: boolean, tokenOk: boolean, findings: any[], text?: string
 * }} Machine
 * `file` is where the table is declared (the source for a literal, the sidecar for a config-bound machine); `code` is the
 * file the owner lives in (`binding.file`; the same as `file` for a literal); `text` is a sidecar's text, for the cache key.
 * @typedef {{ id: string, form: 'file' | 'config', owner: string, function: string | null, field: string | null, flags: string[], token: string | null, send: string | null,
 *   initial: string, cancel: string[],
 *   states: Record<string, { on: Record<string, string>, ignores: string[], flight: string | null, final: boolean, is: Record<string, boolean | null | 'set'> | null }>,
 *   flights: Record<string, { ifLeft: string, timeout: string | null, checksPhase: boolean }>, domains: Record<string, 'boolean' | 'nullable'>,
 *   queue: string[], serialCalls: boolean, promises: import('./promises.mjs').Promise_[], tag?: string }} Table
 * `tag`: the field holds an object and this property of it is the state (`state.status`, an Effect enum's `_tag`).
 * @typedef {{ id: string, form: 'file' | 'config', owner: string, function: string | null, field: string | null, tag?: string, flags: string[], token: string | null, send: string | null, initial: string, cancel: string[],
 *   states: { name: string, final: boolean, flight: string | null, ignores: string[], is: Record<string, boolean | null | 'set'> | null, on: { event: string, to: string }[] }[],
 *   flights: { name: string, ifLeft: string, timeout: string | null, checksPhase: boolean }[], promises: { name: string, kind: string, refs: string[], expr: string | null, why: string | null }[] }} Canonical
 * @typedef {{ kind: 'class' | 'module' | 'function', name: string, label: string, node: Node, fields: Map<string, Node>, methods: Map<string, Node>, lets: Set<string>, hasAsync: boolean, react?: React | null }} Owner
 * @typedef {{ state: Map<string, { decl: Node, init: Node | null, setter: string | null }>, setters: Map<string, string>, refs: Map<string, { decl: Node, init: Node | null }> }} React
 * A React owner's fields (spec 18.1): state variables (read as `x`, written through their setter) and refs (read and
 * written as `r.current`).
 */

/**
 * The in-file machines of a parsed file, bound to their owners, followed by the sidecar machines bound to this file.
 * @param {string} file @param {{ program: Node, comments: any[], lines: number[] }} parsed @param {string} text
 * @param {{ sidecars?: Machine[], mode?: string }} [options] sidecar machines whose `code` is this file; the project's mode
 * @returns {{ machines: Machine[], findings: any[] }}
 */
export function extractMachines(file, parsed, text, options = {}) {
  const { program, comments, lines } = parsed;
  const mode = options.mode ?? 'both';
  /** @type {Machine[]} */
  const machines = [];
  /** @type {any[]} */
  const findings = [];
  const body = program.body;
  for (const c of comments) {
    if (c.type !== 'Block' || !c.value.includes('@machine')) continue;
    const stmt = body.find((/** @type {Node} */ s) => s.start >= c.end);
    if (!stmt || text.slice(c.end, stmt.start).trim() !== '') continue;
    const m = readTagged(file, lines, stmt, findings);
    if (m) machines.push(m);
  }
  if (mode === 'config') {
    // Spec 13.1: in `config` mode a literal is not a declaration; it is reported and neither listed nor bound.
    for (const m of machines) {
      if (!m.table) continue;
      m.findings.push(fmt(m, m.stmt, 'sm/machine-mode', m.id, `Machine \`${m.id}\` is declared in code, but \`mode\` is \`config\`.`,
        `Move the table to \`.state/machines/${m.id}.json\` with a \`binding\`, or set \`mode\` to \`both\`.`));
      m.table = null; m.canonical = null; m.hash = null;
    }
  }
  for (const s of options.sidecars ?? []) {
    machines.push({ ...s, findings: [...s.findings], owner: null, bound: false, tokenOk: false });
  }
  // Spec 14.1: an owner holds any number of machines, each on its own fields; the owner's machines are bound together so
  // shared fields, shared sends and differing tokens are seen, and the token is checked once per owner.
  /** @type {Map<string, Machine[]>} */
  const groups = new Map();
  for (const m of machines) {
    if (!m.table) continue;
    bind(program, m);
    if (!m.owner) continue;
    const key = m.table.function ? `${m.table.owner}:${m.table.function}` : m.table.owner;
    groups.set(key, [...(groups.get(key) ?? []), m]);
  }
  for (const group of groups.values()) bindGroup(group);
  for (const m of machines) findings.push(...m.findings);
  return { machines, findings };
}

/**
 * A finding positioned in the machine's own file (the source for a literal, the sidecar for a config-bound one).
 * @param {Machine | { id: string, name: string, file: string, lines: number[] }} m @param {Node} node @param {string} rule @param {string} detail @param {string} message @param {string} fix @param {'error' | 'advice'} [level]
 */
export function fmt(m, node, rule, detail, message, fix, level = 'error') {
  return finding({ rule, level, file: m.file, lines: m.lines, node, machine: m.id || null, scope: `machine:${m.id || m.name}`, detail, message, fix });
}

/** @param {Node} node */
export function kindOf(node) {
  if (!node) return 'nothing';
  switch (node.type) {
    case 'Identifier': return 'an identifier';
    case 'TemplateLiteral': return 'a template literal';
    case 'CallExpression': case 'NewExpression': return 'a call';
    case 'SpreadElement': return 'a spread';
    case 'ArrowFunctionExpression': case 'FunctionExpression': return 'a function';
    case 'ArrayExpression': return 'an array';
    case 'ObjectExpression': return 'an object';
    case 'MemberExpression': return 'a member expression';
    case 'Literal':
      if (node.value === null) return 'null';
      if (typeof node.value === 'number') return 'a number';
      if (typeof node.value === 'boolean') return 'a boolean';
      if (typeof node.value === 'string') return 'a string';
      return 'a literal';
    default: return 'a ' + node.type.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
  }
}

/** A fresh machine record around an object literal. @param {string} file @param {number[]} lines @param {string} name @param {Node} init @param {Node} stmt @param {'file' | 'config'} form */
export function newMachine(file, lines, name, init, stmt, form) {
  /** @type {Machine} */
  const m = {
    id: '', name, form, file, code: form === 'file' ? file : null, line: position(lines, stmt.start), lines, node: init, stmt, table: null, canonical: null, hash: null,
    spans: {}, stateKeys: {}, owner: null, bound: false, tokenOk: false, findings: [],
  };
  return m;
}

/**
 * @param {string} file @param {number[]} lines @param {Node} stmt @param {any[]} findings
 * @returns {Machine | null}
 */
function readTagged(file, lines, stmt, findings) {
  const declared = stmt.type === 'ExportNamedDeclaration' ? stmt.declaration : stmt;
  const shape = { id: '', name: declared?.type === 'VariableDeclaration' && declared.declarations[0]?.id?.type === 'Identifier' ? declared.declarations[0].id.name : '', file, lines };
  const notExported = () => {
    findings.push(fmt(shape, stmt, 'sm/machine-not-exported', '', 'A @machine must be `export const NAME = { … }`.',
      'Export it as a const; the oracle reads the file, it never runs it.'));
    return null;
  };
  if (stmt.type !== 'ExportNamedDeclaration' || stmt.declaration?.type !== 'VariableDeclaration') return notExported();
  const decl = stmt.declaration;
  if (decl.kind !== 'const' || decl.declarations.length !== 1) return notExported();
  const d = decl.declarations[0];
  if (d.id?.type !== 'Identifier' || !d.init) return notExported();
  shape.name = d.id.name;
  let init = d.init;
  for (;;) {
    if (init.type === 'TSSatisfiesExpression' || init.type === 'ParenthesizedExpression') init = init.expression;
    else if (init.type === 'TSAsExpression' && init.typeAnnotation?.type === 'TSTypeReference' && init.typeAnnotation.typeName?.name === 'const') init = init.expression;
    else break;
  }
  if (init.type !== 'ObjectExpression') {
    if (init.type === 'TSAsExpression') return notExported();
    findings.push(fmt(shape, init, 'sm/machine-not-literal', '', `A machine holds only string, array and object literals; ${kindOf(init)} is not allowed.`,
      `Replace ${kindOf(init)} with a literal; put computed values in code, not in the table.`));
    return null;
  }
  const m = newMachine(file, lines, shape.name, init, stmt, 'file');
  readTable(m);
  return m;
}

/** @param {number[]} lines @param {number} offset */
export function position(lines, offset) {
  let lo = 0, hi = lines.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (lines[mid] <= offset) lo = mid; else hi = mid - 1; }
  return lo + 1;
}

/**
 * Reads the entries of an object literal: duplicate, unknown and non-literal keys are reported.
 * @param {Machine} m @param {Node} obj @param {string[] | null} allowed
 * @returns {Map<string, { key: Node, value: Node }>}
 */
export function entries(m, obj, allowed) {
  /** @type {Map<string, { key: Node, value: Node }>} */
  const out = new Map();
  for (const p of obj.properties) {
    if (p.type !== 'Property' || p.computed || p.method || p.kind !== 'init') {
      const kind = p.type === 'SpreadElement' ? 'a spread' : p.computed ? 'a computed key' : p.method ? 'a method' : 'a getter or setter';
      m.findings.push(fmt(m, p, 'sm/machine-not-literal', '', `A machine holds only string, array and object literals; ${kind} is not allowed.`,
        `Replace ${kind} with a literal; put computed values in code, not in the table.`));
      continue;
    }
    const name = keyName(p.key);
    if (name === null) {
      m.findings.push(fmt(m, p.key, 'sm/machine-not-literal', '', `A machine holds only string, array and object literals; ${kindOf(p.key)} is not allowed.`,
        `Replace ${kindOf(p.key)} with a literal; put computed values in code, not in the table.`));
      continue;
    }
    if (p.shorthand) {
      m.findings.push(fmt(m, p, 'sm/machine-not-literal', name, 'A machine holds only string, array and object literals; an identifier is not allowed.',
        'Replace an identifier with a literal; put computed values in code, not in the table.'));
      continue;
    }
    if (out.has(name)) {
      m.findings.push(fmt(m, p.key, 'sm/machine-key-duplicate', name, `\`${name}\` appears twice.`, 'Keep one.'));
      continue;
    }
    if (allowed && !allowed.includes(name)) {
      m.findings.push(fmt(m, p.key, 'sm/machine-key-unknown', name, `\`${name}\` is not a machine key (allowed here: ${listed(allowed)}).`,
        `Remove it, or rename it to one of: ${listed(allowed)}.`));
      continue;
    }
    out.set(name, { key: p.key, value: p.value });
  }
  return out;
}

/**
 * The value as a string, string[] or object node, or null with a not-literal finding.
 * @param {Machine} m @param {string} key @param {Node} value @param {'string' | 'array' | 'object' | 'boolean'} want
 */
export function literal(m, key, value, want) {
  const v = unwrap(value) ?? value;
  const kind = kindOf(v);
  const ok = (want === 'string' && isStringLiteral(v)) || (want === 'array' && v.type === 'ArrayExpression') || (want === 'object' && v.type === 'ObjectExpression')
    || (want === 'boolean' && v.type === 'Literal' && typeof v.value === 'boolean');
  if (!ok) {
    const literalKind = ['a string', 'an array', 'an object', 'a boolean'].includes(kind) ? `${kind} (\`${key}\` takes ${want === 'array' ? 'an array' : want === 'object' ? 'an object' : 'a ' + want})` : kind;
    m.findings.push(fmt(m, v, 'sm/machine-not-literal', key, `A machine holds only string, array and object literals; ${literalKind} is not allowed.`,
      `Replace ${literalKind} with a literal; put computed values in code, not in the table.`));
    return null;
  }
  if (want === 'array') {
    /** @type {{ value: string, node: Node }[]} */
    const items = [];
    for (const el of v.elements) {
      const e = el && unwrap(el);
      if (!e || !isStringLiteral(e)) {
        const k = kindOf(e);
        m.findings.push(fmt(m, el ?? v, 'sm/machine-not-literal', key, `A machine holds only string, array and object literals; ${k} is not allowed.`,
          `Replace ${k} with a literal; put computed values in code, not in the table.`));
        continue;
      }
      items.push({ value: e.value, node: e });
    }
    return items;
  }
  return v;
}

/** @param {Machine} m @param {string} name @param {Node} node @param {string} what */
function checkName(m, name, node, what) {
  if (NAME_RE.test(name)) return true;
  if (what === 'state' && m.form === 'config' && CONFIG_STATE_RE.test(name)) return true;
  // a numbered step (`0`, `1`, `2`): a table bound to a field the code sets with numbers
  if (what === 'state' && m.form === 'config' && /^(0|[1-9][0-9]*)$/.test(name)) return true;
  m.findings.push(fmt(m, node, 'sm/machine-name-shape', name,
    `\`${name}\` is not a lower-camel domain name. Key names (\`Escape\`) are mapped in code: \`if (k === 'Escape') this.#send('escape')\`.`,
    `Rename \`${name}\` to \`${camel(name)}\`.`));
  return what === 'ignore';
}

/** `sm/machine-binding-shape` (spec 13.3). @param {Machine} m @param {Node} node @param {string} detail @param {string} message @param {string} fix */
function shape(m, node, detail, message, fix) {
  m.findings.push(fmt(m, node, 'sm/machine-binding-shape', detail, message, fix));
}

/**
 * Reads the table out of `m.node` (an object literal) for its form; sets `m.table`, `m.canonical`, `m.hash` when it is valid.
 * @param {Machine} m
 */
export function readTable(m) {
  const config = m.form === 'config';
  const before = m.findings.length;
  const top = entries(m, m.node, config ? CONFIG_KEYS : FILE_KEYS);
  for (const [k, e] of top) m.spans[k] = e.key;
  const str = (/** @type {string} */ k) => (top.has(k) ? literal(m, k, top.get(k).value, 'string') : null);
  const idNode = str('id');
  if (idNode) {
    m.id = idNode.value;
    if (!ID_RE.test(m.id)) {
      m.findings.push(fmt(m, idNode, 'sm/machine-id-shape', m.id, `Machine ids are lower-case, digits and dashes: \`${m.id}\`.`, `Rename it to ${kebab(m.id)}.`));
    }
  }
  const missing = (/** @type {string} */ k, /** @type {Node} */ at) => {
    m.findings.push(fmt(m, at, 'sm/machine-key-missing', k, `Machine ${m.id || m.name} is missing \`${k}\`.`, `Add \`${k}\`: ${MEANING[/** @type {'id'} */ (k)]}.`));
  };
  for (const k of config ? REQUIRED_CONFIG : REQUIRED_FILE) if (!top.has(k)) missing(k, m.node);
  if (config && top.has('schema')) {
    const v = unwrap(top.get('schema').value);
    if (!(v?.type === 'Literal' && v.value === 1)) shape(m, v ?? top.get('schema').key, 'schema', `\`schema\` is ${v?.type === 'Literal' ? JSON.stringify(v.value) : kindOf(v)}; this sidecar format is schema 1.`, 'Set `schema` to 1.');
  }
  /** @type {Node | null} */
  let ownerNode = null, fieldNode = null, tokenNode = null, sendNode = null, fileNode = null, fnNode = null, tagNode = null;
  /** @type {string[] | null} */
  let flags = null;
  /** @type {string[]} spec 15.4: the owner's methods whose callbacks run one at a time */
  let queue = [];
  let serialCalls = false;
  if (!config) {
    ownerNode = str('owner'); fieldNode = str('field'); tokenNode = str('token'); sendNode = str('send'); fnNode = str('function');
  } else if (top.has('binding')) {
    const bobj = literal(m, 'binding', top.get('binding').value, 'object');
    if (bobj) {
      const be = entries(m, bobj, BINDING_KEYS);
      for (const k of ['owner', 'field', 'token', 'function']) if (be.has(k)) m.spans[k] = be.get(k).key;
      if (be.has('file')) m.spans.file = be.get('file').key;
      if (be.has('flags')) m.spans.flags = be.get('flags').key;
      const bstr = (/** @type {string} */ k) => (be.has(k) ? literal(m, k, be.get(k).value, 'string') : null);
      fileNode = bstr('file'); ownerNode = bstr('owner'); fieldNode = bstr('field'); tokenNode = bstr('token'); fnNode = bstr('function'); tagNode = bstr('tag');
      // `tag`: the field holds an object (or an Effect tagged enum) and this property of it is the state
      if (tagNode && !be.has('field')) shape(m, be.get('tag').key, 'binding.tag', '`binding.tag` names the property of `binding.field` that holds the state; it needs `binding.field`.', 'Bind `field` to the variable that holds the object, or remove `tag`.');
      else if (tagNode && !/^[A-Za-z_$][\w$]*$/.test(tagNode.value)) shape(m, be.get('tag').value, 'binding.tag', `\`binding.tag\` is \`${tagNode.value}\`, which is not a property name.`, 'Name the property that tells the states apart, such as `_tag` or `status`.');
      if (!be.has('file')) missing('binding.file', bobj);
      if (!be.has('owner')) missing('binding.owner', bobj);
      if (be.has('flags')) {
        const items = literal(m, 'flags', be.get('flags').value, 'array');
        if (items) {
          flags = [];
          for (const { value, node } of items) {
            if (flags.includes(value)) m.findings.push(fmt(m, node, 'sm/machine-ignores-duplicate', value, `\`${value}\` is listed twice.`, 'Keep one.'));
            else { flags.push(value); m.spans[`flags.${value}`] = node; }
          }
          if (!flags.length) shape(m, be.get('flags').value, 'binding.flags', '`binding.flags` is empty.', 'List the fields whose values encode the state, or bind `field` instead.');
        }
      }
      if (be.has('queue')) { const items = literal(m, 'queue', be.get('queue').value, 'array'); if (items) queue = items.map(i => i.value); }
      if (be.has('serialCalls')) serialCalls = literal(m, 'serialCalls', be.get('serialCalls').value, 'boolean')?.value === true;
      if (be.has('field') && be.has('flags')) shape(m, be.get('flags').key, 'binding', '`binding` names both `field` and `flags`; a machine has one.', 'Keep `field` (one phase string) or `flags` (a set of booleans or nullables).');
      if (!be.has('field') && !be.has('flags')) missing('binding.field', bobj);
    }
  }
  const flagForm = config && !!flags && !fieldNode;
  const initialNode = str('initial');
  const isModule = ownerNode?.value === 'module';
  // Spec 14.2: `function` scopes a module owner to one of its top-level functions; a class has no such scope.
  if (fnNode && ownerNode && !isModule) {
    shape(m, m.spans.function ?? fnNode, 'function', `\`function\` goes with \`owner: 'module'\`; \`${ownerNode.value}\` is a class.`, "Set `owner` to `'module'`, or bind the class without `function`.");
  }
  /** @type {string[]} */
  const cancel = [];
  if (top.has('cancel')) {
    const items = literal(m, 'cancel', top.get('cancel').value, 'array');
    if (items) {
      for (const { value, node } of items) {
        if (!checkName(m, value, node, 'ignore')) continue;
        if (cancel.includes(value)) m.findings.push(fmt(m, node, 'sm/machine-ignores-duplicate', value, `\`${value}\` is listed twice.`, 'Keep one.'));
        else cancel.push(value);
      }
    }
  }
  /** @type {Table['states']} */
  const states = {};
  /** @type {Record<string, { state: string, kind: 'boolean' | 'nullable', node: Node }>} */
  const domainSeen = {};
  /** @type {Table['domains']} */
  const domains = {};
  const statesObj = top.has('states') ? literal(m, 'states', top.get('states').value, 'object') : null;
  if (statesObj) {
    const stateEntries = entries(m, statesObj, null);
    if (!stateEntries.size) missing('states', statesObj);
    for (const [name, e] of stateEntries) {
      m.stateKeys[name] = e.key;
      checkName(m, name, e.key, 'state');
      const obj = literal(m, name, e.value, 'object');
      if (!obj) continue;
      const se = entries(m, obj, config ? STATE_KEYS_CONFIG : STATE_KEYS);
      /** @type {Table['states'][string]} */
      const state = { on: {}, ignores: [], flight: null, final: false, is: null };
      if (se.has('on')) {
        const onObj = literal(m, 'on', se.get('on').value, 'object');
        if (onObj) {
          for (const [event, oe] of entries(m, onObj, null)) {
            checkName(m, event, oe.key, 'event');
            const target = literal(m, event, oe.value, 'string');
            if (target) state.on[event] = target.value;
            m.spans[`${name}.on.${event}`] = oe.value;
          }
        }
      }
      if (se.has('ignores')) {
        const items = literal(m, 'ignores', se.get('ignores').value, 'array');
        if (items) {
          for (const { value, node } of items) {
            if (!checkName(m, value, node, 'ignore')) continue;
            if (state.ignores.includes(value)) m.findings.push(fmt(m, node, 'sm/machine-ignores-duplicate', value, `\`${value}\` is listed twice.`, 'Keep one.'));
            else state.ignores.push(value);
            if (value in state.on) m.findings.push(fmt(m, node, 'sm/machine-event-both', value, `\`${name}\` both handles and ignores \`${value}\`.`, 'Keep it in one of the two.'));
          }
        }
      }
      if (se.has('flight')) {
        const f = literal(m, 'flight', se.get('flight').value, 'string');
        if (f) { state.flight = f.value; checkName(m, f.value, f, 'flight'); m.spans[`${name}.flight`] = f; }
      }
      if (se.has('final')) {
        const f = literal(m, 'final', se.get('final').value, 'boolean');
        if (f) state.final = f.value === true;
        m.spans[`${name}.final`] = se.get('final').key;
      }
      if (se.has('is')) {
        if (!flagForm) {
          shape(m, se.get('is').key, `${name}.is`, `\`${name}.is\` is for the flag form; this machine binds \`field\`.`, 'Remove `is`, or bind `flags` instead of `field`.');
        } else {
          const isObj = literal(m, 'is', se.get('is').value, 'object');
          if (isObj) {
            /** @type {Record<string, boolean | null | 'set'>} */
            const is = {};
            for (const [flag, fe] of entries(m, isObj, null)) {
              if ((/** @type {string[]} */ (flags)).length && !(/** @type {string[]} */ (flags)).includes(flag)) {   // an empty `flags` is reported once, above
                shape(m, fe.key, `${name}.is.${flag}`, `\`${name}.is\` names \`${flag}\`, which is not in \`binding.flags\`.`, `Remove it, or add \`${flag}\` to \`binding.flags\`.`);
                continue;
              }
              const v = unwrap(fe.value);
              /** @type {boolean | null | 'set' | undefined} */
              let value;
              if (v?.type === 'Literal' && (typeof v.value === 'boolean' || v.value === null)) value = v.value;
              else if (isStringLiteral(v) && v.value === 'set') value = 'set';
              if (value === undefined) {
                shape(m, v ?? fe.key, `${name}.is.${flag}`, `\`${name}.is.${flag}\` is ${kindOf(v)}; a flag is \`true\`, \`false\`, \`null\` or \`"set"\`.`, 'Set it to one of those four.');
                continue;
              }
              is[flag] = value;
              const kind = typeof value === 'boolean' ? 'boolean' : 'nullable';
              const seen = domainSeen[flag];
              if (seen && seen.kind !== kind) {
                shape(m, fe.value, `${name}.is.${flag}`, `\`${flag}\` is boolean in \`${seen.kind === 'boolean' ? seen.state : name}\` and nullable in \`${seen.kind === 'nullable' ? seen.state : name}\`.`,
                  'Give the flag one kind of value in every state: `true`/`false`, or `null`/`"set"`.');
              } else if (!seen) { domainSeen[flag] = { state: name, kind, node: fe.value }; domains[flag] = kind; }
            }
            for (const flag of /** @type {string[]} */ (flags)) {
              if (!(flag in is) && !m.findings.some(f => f.rule === 'sm/machine-binding-shape' && f.key.includes(`|${name}.is.${flag}|`))) {
                shape(m, se.get('is').key, `${name}.is.${flag}`, `\`${name}.is\` does not say what \`${flag}\` is.`, `Add \`${flag}\` to \`${name}.is\`.`);
              }
            }
            state.is = is;
          }
        }
      } else if (flagForm) {
        shape(m, e.key, `${name}.is`, `\`${name}\` has no \`is\`; in the flag form every state says what each flag is.`, `Add \`is: { ${(/** @type {string[]} */ (flags)).map(f => `${JSON.stringify(f)}: …`).join(', ')} }\` to \`${name}\`.`);
      }
      if (state.final) {
        const which = [];
        if (se.has('on') && Object.keys(state.on).length) which.push('`on`');
        if (state.flight) which.push('`flight`');
        if (which.length) {
          m.findings.push(fmt(m, m.spans[`${name}.final`], 'sm/machine-final-shape', name,
            `A final state has no transitions and no flight; \`${name}\` has ${which.join(' and ')}.`, `Remove \`final\`, or remove ${which.join(' and ')}.`));
        }
      }
      states[name] = state;
    }
  }
  /** @type {Table['flights']} */
  const flights = {};
  if (top.has('flights')) {
    const obj = literal(m, 'flights', top.get('flights').value, 'object');
    if (obj) {
      for (const [name, fe] of entries(m, obj, null)) {
        checkName(m, name, fe.key, 'flight');
        m.spans[`flights.${name}`] = fe.key;
        const fobj = literal(m, name, fe.value, 'object');
        if (!fobj) continue;
        const ff = entries(m, fobj, FLIGHT_KEYS);
        const ifLeft = ff.has('ifLeft') ? literal(m, 'ifLeft', ff.get('ifLeft').value, 'string') : null;
        if (!ifLeft || !['drop', 'handOff'].includes(ifLeft.value)) {
          m.findings.push(fmt(m, ifLeft ?? fe.key, 'sm/machine-flight-undecided', name,
            `Flight \`${name}\` does not say what happens to a result that lands after its state was left.`,
            "Set `ifLeft` to `'drop'` (discard it) or `'handOff'` (give it to the host)."));
          continue;
        }
        const timeout = ff.has('timeout') ? literal(m, 'timeout', ff.get('timeout').value, 'string') : null;
        if (timeout) m.spans[`flights.${name}.timeout`] = timeout;
        // spec 16.2: the code compares the phase with the flight's state after its guard, so a result that lands after the
        // state was left goes where ifLeft says even when the token did not change (lint 3.11 checks the code does)
        const checksPhase = ff.has('checksPhase') ? literal(m, 'checksPhase', ff.get('checksPhase').value, 'boolean')?.value === true : false;
        if (checksPhase) m.spans[`flights.${name}.checksPhase`] = ff.get('checksPhase').key;
        flights[name] = { ifLeft: ifLeft.value, timeout: timeout ? timeout.value : null, checksPhase };
      }
    }
  }
  const stateNames = Object.keys(states).sort(cmp);
  if (initialNode && statesObj && !(initialNode.value in states)) {
    m.findings.push(fmt(m, initialNode, 'sm/machine-initial-unknown', initialNode.value,
      `\`initial\` is \`${initialNode.value}\`, which is not a state (states: ${listed(stateNames)}).`, `Set \`initial\` to one of ${listed(stateNames)}, or add the state.`));
  }
  for (const name of Object.keys(states)) {
    const s = states[name];
    for (const [event, to] of Object.entries(s.on)) {
      if (!(to in states)) {
        m.findings.push(fmt(m, m.spans[`${name}.on.${event}`], 'sm/machine-target-unknown', `${name}.on.${event}`,
          `\`${name}.on.${event}\` points to \`${to}\`, which is not a state.`, `Add state \`${to}\`, or point the event at one of ${listed(stateNames)}.`));
      }
    }
    if (s.flight && !(s.flight in flights) && !m.findings.some(f => f.rule === 'sm/machine-flight-undecided' && f.key.includes(`|${s.flight}|`))) {
      m.findings.push(fmt(m, m.spans[`${name}.flight`], 'sm/machine-flight-unknown', s.flight,
        `\`${name}\` has flight \`${s.flight}\`, but \`flights.${s.flight}\` is not declared.`, `Add \`flights: { ${s.flight}: { ifLeft: 'drop' } }\` (or \`'handOff'\`).`));
    }
  }
  // spec 16.2: a flight's timeout is the event the code sends when its answer takes too long; every state that runs the
  // flight takes it (else a slow answer leaves that state waiting with nothing to say)
  for (const [name, f] of Object.entries(flights)) {
    if (!f.timeout) continue;
    const homes = Object.entries(states).filter(([, s]) => s.flight === name);
    for (const [home, s] of homes) if (!(f.timeout in s.on)) {
      m.findings.push(fmt(m, m.spans[`flights.${name}.timeout`], 'sm/machine-timeout-unhandled', `${name}:${home}`,
        `Flight \`${name}\` times out with \`${f.timeout}\`, but \`${home}\` (which runs it) has no \`${f.timeout}\` in its \`on\`.`,
        `Add \`${f.timeout}: '<state>'\` to \`${home}.on\`: where the person is taken when the answer takes too long.`));
    }
  }
  /** @type {import('./promises.mjs').Promise_[]} */
  let promises = [];
  if (top.has('promises')) {
    const stateNames0 = Object.keys(states);
    promises = readPromises(m, top.get('promises').value, {
      system: false, machines: [],
      states: () => stateNames0, flights: () => Object.keys(flights),
      flightStates: () => stateNames0.filter(n => states[n].flight),
    });
  }
  for (const name of Object.keys(flights)) {
    if (!Object.values(states).some(s => s.flight === name)) {
      m.findings.push(fmt(m, m.spans[`flights.${name}`], 'sm/machine-flight-unused', name, `Flight \`${name}\` belongs to no state.`,
        `Add \`flight: '${name}'\` to the state that runs it, or remove the entry.`));
    }
  }
  if (m.id) for (const f of m.findings) f.key = f.key.replace(`|machine:${m.name}|`, `|machine:${m.id}|`);
  if (m.findings.length > before || !idNode || !ownerNode || !initialNode || !statesObj) return;
  if (!config && !fieldNode) return;
  if (config && (!fileNode || (!fieldNode && !flags))) return;
  const privateField = !!fieldNode && fieldNode.value.startsWith('#');
  m.table = {
    id: m.id, form: m.form, owner: ownerNode.value, function: fnNode ? fnNode.value : null, field: fieldNode ? fieldNode.value : null, flags: flagForm ? [...(/** @type {string[]} */ (flags))] : [],
    token: config ? (tokenNode ? tokenNode.value : null) : tokenNode ? tokenNode.value : isModule || !privateField ? 'flight' : '#flight',
    send: config ? null : sendNode ? sendNode.value : isModule || !privateField ? 'send' : '#send',
    initial: initialNode.value, cancel: [...cancel].sort(cmp), states, flights, domains, queue, serialCalls, promises,
    ...(tagNode && fieldNode ? { tag: tagNode.value } : {}),
  };
  if (config && fileNode) m.code = fileNode.value;
  if (config && idNode) m.line = position(m.lines, idNode.start);
  m.canonical = canonical(m.table);
  m.hash = createHash('sha1').update(JSON.stringify(m.canonical)).digest('hex');
}

/** @param {Table} t @returns {Canonical} */
export function canonical(t) {
  return {
    id: t.id, form: t.form, owner: t.owner, function: t.function, field: t.field, ...(t.tag ? { tag: t.tag } : {}), flags: [...t.flags].sort(cmp), token: t.token, send: t.send, initial: t.initial, cancel: [...t.cancel].sort(cmp),
    states: Object.keys(t.states).sort(cmp).map(name => {
      const s = t.states[name];
      return {
        name, final: s.final, flight: s.flight, ignores: [...s.ignores].sort(cmp),
        is: s.is ? Object.fromEntries(Object.keys(s.is).sort(cmp).map(k => [k, /** @type {Record<string, any>} */ (s.is)[k]])) : null,
        on: Object.keys(s.on).sort(cmp).map(event => ({ event, to: s.on[event] })),
      };
    }),
    flights: Object.keys(t.flights).sort(cmp).map(name => ({ name, ifLeft: t.flights[name].ifLeft, timeout: t.flights[name].timeout ?? null, checksPhase: !!t.flights[name].checksPhase })),
    promises: canonicalPromises(t.promises ?? []),
  };
}

/** The owner's name as messages say it: the class, `module`, or `plumb()` (spec 14.2). @param {Table} t */
export function ownerLabel(t) {
  return t.function ? `${t.function}()` : t.owner;
}

/**
 * Finds the owner the table names and checks that its fields exist (spec 1.5 owner/field rules, 2.1; sidecar rules 13.3;
 * function owners 14.2). The token is the owner's and is checked in `bindGroup`.
 * @param {Node} program the code file's program @param {Machine} m
 */
export function bind(program, m) {
  const t = /** @type {Table} */ (m.table);
  const config = m.form === 'config';
  const owner = findOwner(program, t.owner, t.function);
  const label = ownerLabel(t);
  if (!owner) {
    const where = config ? `in ${m.code}` : 'in this file';
    const fix = t.function
      ? (config ? `Fix \`binding.function\` in ${m.file}, or \`binding.file\`.` : 'Put the machine in the function\'s file, or fix `function`.')
      : (config ? `Fix \`binding.owner\` in ${m.file}, or \`binding.file\`.` : 'Put the machine in the owner\'s file, or fix `owner`.');
    m.findings.push(fmt(m, (t.function ? m.spans.function : null) ?? m.spans.owner, 'sm/machine-owner-missing', label, `Owner \`${label}\` is not declared ${where}.`, fix));
    return;
  }
  m.owner = owner;
  let ok = true;
  // React state is bound from a sidecar (spec 18.4): its writes are setter calls, and a send cannot route them
  const reactField = [t.field, ...t.flags].find(f => f !== null && owner.react?.state.has(f));
  if (!config && reactField) {
    m.findings.push(fmt(m, m.spans.field ?? m.spans.flags ?? m.spans.owner, 'sm/machine-binding-shape', reactField,
      `React state is bound from a sidecar; \`${reactField}\` is \`useState\` state.`,
      `Move the table to \`.state/machines/${m.table?.id}.json\` with \`binding.function: "${t.function}"\` and \`binding.field: "${reactField}"\` (\`sm draft ${m.file}\` writes it).`));
    return;
  }
  if (t.field !== null && !owner.fields.has(t.field)) {
    ok = false;
    const declare = t.function ? `Declare \`let ${t.field} = ${m.name}.initial;\` in \`${label}\`.` : `Declare \`${t.field} = ${m.name}.initial;\` on the owner.`;
    m.findings.push(fmt(m, m.spans.field, 'sm/machine-field-missing', t.field, `\`${label}\` has no field \`${t.field}\`.`,
      config ? `Fix \`binding.field\` in ${m.file}: it names a field the owner declares.` : declare));
  }
  for (const flag of t.flags) {
    if (owner.fields.has(flag)) continue;
    ok = false;
    m.findings.push(fmt(m, m.spans[`flags.${flag}`] ?? m.spans.flags, 'sm/machine-field-missing', flag, `\`${label}\` has no field \`${flag}\`.`,
      `Fix \`binding.flags\` in ${m.file}: it names a field the owner declares.`));
  }
  if (t.token !== null && m.spans.token && !owner.fields.has(t.token)) {
    m.findings.push(fmt(m, m.spans.token, 'sm/machine-field-missing', t.token, `\`${label}\` has no field \`${t.token}\`.`,
      config ? `Fix \`binding.token\` in ${m.file}: it names a field the owner declares.` : `Declare \`${t.token} = null;\`.`));
  }
  m.bound = ok;
}

/**
 * The machines of one owner, bound together (spec 14.1): a field two machines bind, a send two share, a token that differs,
 * are errors on the later machine, which is then not bound; the token is the owner's, so it is checked once.
 * @param {Machine[]} group in declaration order
 */
export function bindGroup(group) {
  const owner = /** @type {Owner} */ (group[0].owner);
  const label = ownerLabel(/** @type {Table} */ (group[0].table));
  /** @type {Map<string, Machine>} */
  const claimed = new Map();
  /** @type {Map<string, Machine>} */
  const sends = new Map();
  /** @type {{ name: string, m: Machine } | null} */
  let token = null;
  const shared = (/** @type {Machine} */ m, /** @type {Node} */ at, /** @type {string} */ field, /** @type {Machine} */ other) => {
    m.findings.push(fmt(m, at, 'sm/machine-field-shared', field, `\`${field}\` is bound by \`${other.id}\` and \`${m.id}\`; a field holds one machine's state.`,
      'Bind each machine to its own field: one phase (or one set of flags) per concern.'));
  };
  for (const m of group) {
    const t = /** @type {Table} */ (m.table);
    let ok = m.bound;
    const own = [...(t.field !== null ? [t.field] : []), ...t.flags];
    for (const f of own) {
      const other = claimed.get(f) ?? (token && token.name === f ? token.m : null);
      if (other) { ok = false; shared(m, m.spans[`flags.${f}`] ?? m.spans.field ?? m.spans.flags ?? m.spans.owner, f, other); }
    }
    if (t.send !== null) {
      const other = sends.get(t.send);
      if (other) {
        ok = false;
        m.findings.push(fmt(m, m.spans.send ?? m.spans.owner, 'sm/machine-send-shared', t.send, `\`${t.send}\` is the send of \`${other.id}\` and \`${m.id}\`; a send writes one machine's field.`,
          'Name a `send` for each machine (`#sendA`, `#sendB`); each looks up its own table.'));
      }
    }
    if (t.token !== null) {
      const at = m.spans.token ?? m.spans.owner ?? m.spans.binding;
      const fieldOwner = claimed.get(t.token) ?? (own.includes(t.token) ? m : null);
      if (fieldOwner) { ok = false; shared(m, at, t.token, fieldOwner); }
      else if (token && token.name !== t.token) {
        ok = false;
        m.findings.push(fmt(m, at, 'sm/machine-token-differs', t.token, `\`${label}\` has token \`${token.name}\` for \`${token.m.id}\` and \`${t.token}\` for \`${m.id}\`; an owner has one flight token.`,
          'Name the same `token` in both machines (or drop it from one to share the other\'s).'));
      } else if (!token) token = { name: t.token, m };
    }
    if (ok) {
      for (const f of own) if (!claimed.has(f)) claimed.set(f, m);
      if (t.send !== null && !sends.has(t.send)) sends.set(t.send, m);
    }
    m.bound = ok;
  }
  const tokenOk = token !== null && owner.fields.has(token.name);
  for (const m of group) m.tokenOk = tokenOk;
  // One token per owner: when none is declared, the gap is said once, at the first machine. An in-file machine always has a
  // token name (its default), so the gap is an error there (1.5); sidecars alone make it advice (13.3). A named token that
  // is missing was `field-missing` already.
  if (!tokenOk && owner.hasAsync && !group.some(m => m.spans.token)) {
    const inFile = group.find(m => m.form === 'file');
    if (inFile) {
      const t = /** @type {Table} */ (inFile.table);
      inFile.findings.push(fmt(inFile, inFile.spans.owner, 'sm/machine-token-missing', /** @type {string} */ (t.token), `\`${label}\` has async work but no flight token.`,
        "Declare `#flight = null;` and, if you name it differently, `token: '<name>'` in the machine."));
    } else {
      const first = group[0];
      first.findings.push(fmt(first, first.spans.binding, 'sm/machine-token-missing', '', `\`${label}\` has async work but no flight token.`,
        'Name the field a result compares itself to in `binding.token` (or add one to the owner); until then nothing checks a result that lands late.', 'advice'));
    }
  }
}

/** A function's name when it is bound to one: `function f`, `const f = () => …`, an object's `f() {}` / `f: () => …`. @param {Node} node @param {Node | undefined} parent */
function functionName(node, parent) {
  if (node.type === 'FunctionDeclaration' && node.id) return node.id.name;
  if (!parent) return null;
  if (parent.type === 'VariableDeclarator' && parent.id?.type === 'Identifier' && unwrap(parent.init) === node) return parent.id.name;
  if (parent.type === 'Property' && !parent.computed && unwrap(parent.value) === node) return keyName(parent.key);
  return null;
}

/** A call that makes an Effect value: on `Effect`, a ref, `Layer`, `Stream` or `STM` (`Effect.gen(…)`, `Ref.update(…)`). @param {Node | null | undefined} init */
export function effectCall(init) {
  const u = unwrap(init);
  const c = u?.type === 'CallExpression' ? unwrap(u.callee) : null;
  // `Effect.fn('name')(function* () { … })`: the call made by a call
  const cc = c?.type === 'CallExpression' ? unwrap(c.callee) : c;
  const on = cc?.type === 'MemberExpression' ? unwrap(cc.object) : null;
  const name = on?.type === 'Identifier' ? on.name : on?.type === 'MemberExpression' && !on.computed ? keyName(on.property) : null;
  return !!name && /^(Effect|Ref|SubscriptionRef|SynchronizedRef|Layer|Stream|STM)$/.test(name);
}

/** Every named function under `root` (first of a name wins), outside the given nodes. @param {Node} root @param {Node[]} skip */
function namedFunctions(root, skip) {
  /** @type {Map<string, Node>} */
  const methods = new Map();
  walk(root, (node, parents) => {
    if (node !== root && skip.includes(node)) return false;
    // an Effect made once and run later is the owner's method by its constant's name: `const close = Ref.update(…)`,
    // `const connect = Effect.gen(function* () { … })` (the generator is the code that runs)
    if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier' && effectCall(node.init) && !methods.has(node.id.name)) {
      const init = unwrap(node.init);
      const body = init.arguments.map((/** @type {Node} */ a) => unwrap(a)).find((/** @type {Node} */ a) => isFunction(a) && a.generator);
      methods.set(node.id.name, body ?? init);
      return;
    }
    // MobX: \`const load = flow(function* () { … })\` is \`load\`, and its generator the code that runs
    if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier' && unwrap(node.init)?.type === 'CallExpression' && !methods.has(node.id.name)) {
      const gen = unwrap(node.init).arguments.map((/** @type {Node} */ a) => unwrap(a)).find((/** @type {Node} */ a) => a?.flowFn);
      if (gen) { methods.set(node.id.name, gen); return; }
    }
    if (!isFunction(node)) return;
    const name = functionName(node, parents[parents.length - 1]);
    if (name && !methods.has(name)) methods.set(name, node);
  });
  return methods;
}

/**
 * A function, or a function wrapped in a component wrapper (spec 18.1): `memo(…)`, `forwardRef(…)`, MobX's
 * `observer(…)`, a `withRouter(…)`-style `with*(…)`, or a curried one, `connect(…)(…)`.
 * @param {Node | null | undefined} node @returns {Node | null}
 */
function functionIn(node) {
  const n = unwrap(node);
  if (!n) return null;
  if (isFunction(n)) return n;
  if (n.type === 'CallExpression' && n.arguments.length) {
    let c = unwrap(n.callee);
    // `connect(mapState)(View)`, `withStyles(styles)(View)`: the wrapper is made by a call
    if (c?.type === 'CallExpression') c = unwrap(c.callee);
    const name = c?.type === 'Identifier' ? c.name : c?.type === 'MemberExpression' && !c.computed ? c.property?.name : null;
    if (name && WRAPPER.test(name)) return functionIn(n.arguments[0]);
  }
  return null;
}
const WRAPPER = /^(memo|forwardRef|observer|connect|inject|with[A-Z]\w*)$/;

/**
 * Every top-level function statement, by name, in source order (spec 14.2, 18.1). A default export with no name
 * (`export default function () {}`, `export default observer(() => …)`) goes by `default`.
 * @param {Node} program @returns {[string, Node][]}
 */
export function topLevelFunctions(program) {
  /** @type {[string, Node][]} */
  const out = [];
  for (const stmt of program.body) {
    const s = stmt.type === 'ExportNamedDeclaration' || stmt.type === 'ExportDefaultDeclaration' ? stmt.declaration : stmt;
    if (!s) continue;
    if (s.type === 'FunctionDeclaration' && s.id?.name) out.push([s.id.name, s]);
    else if (stmt.type === 'ExportDefaultDeclaration') {
      const fn = functionIn(s);
      if (fn) out.push([fn.id?.name ?? 'default', fn]);
    }
    if (s.type === 'VariableDeclaration') {
      for (const d of s.declarations) {
        const fn = functionIn(d.init);
        if (d.id?.type === 'Identifier' && fn) out.push([d.id.name, fn]);
      }
    }
  }
  return out;
}

/** The top-level function statement named `name`, or null (spec 14.2). @param {Node} program @param {string} name */
function topLevelFunction(program, name) {
  return topLevelFunctions(program).find(([n]) => n === name)?.[1] ?? null;
}

/** The hook a call makes, `useState`/`useRef` (or `React.useState`), or null. @param {Node | null | undefined} node */
function hookOf(node) {
  const n = unwrap(node);
  if (n?.type !== 'CallExpression') return null;
  const c = unwrap(n.callee);
  const name = c?.type === 'Identifier' ? c.name : c?.type === 'MemberExpression' && !c.computed && unwrap(c.object)?.type === 'Identifier' && unwrap(c.object).name === 'React' ? c.property?.name : null;
  return name === 'useState' || name === 'useRef' ? name : null;
}

/** `const [x, setX] = useSomething(…)`: a hook call destructured into a value and a setter named for it. @param {Node} d */
function storeHook(d) {
  const n = unwrap(d.init);
  if (n?.type !== 'CallExpression' || d.id?.type !== 'ArrayPattern' || d.id.elements.length !== 2) return false;
  const c = unwrap(n.callee);
  const name = c?.type === 'Identifier' ? c.name : c?.type === 'MemberExpression' && !c.computed ? c.property?.name : null;
  const [x, set] = d.id.elements;
  return !!name && /^use[A-Z]/.test(name) && name !== 'useReducer' && name !== 'useTransition' && x?.type === 'Identifier' && set?.type === 'Identifier'
    && set.name === `set${x.name[0].toUpperCase()}${x.name.slice(1)}`;
}

/** A literal a ref may hold as state: a string, number, boolean or null (spec 18.1). @param {Node | null | undefined} node */
function literalValue(node) {
  const n = unwrap(node);
  return !n || (n.type === 'Literal' && !(n.value instanceof RegExp) && typeof n.value !== 'bigint') || (n.type === 'Identifier' && n.name === 'undefined');
}

/**
 * The React fields of a function owner's own body (spec 18.1): `const [x, setX] = useState(init)` and `const r =
 * useRef(literal)`. `init` is the value the field starts with (a lazy initializer's returned expression).
 * @param {Node} fn @returns {import('./machine.mjs').React | null}
 */
export function reactFields(fn) {
  const body = fn.body?.type === 'BlockStatement' ? fn.body.body : [];
  /** @type {import('./machine.mjs').React} */
  const r = { state: new Map(), setters: new Map(), refs: new Map() };
  for (const s of body) {
    if (s.type !== 'VariableDeclaration') continue;
    for (const d of s.declarations) {
      // a store's state hook reads like useState: `const [x, setX] = useAtom(a)`, `useRecoilState(a)`, an app's own
      // `useAtomComponentState(…)`. A pair whose second name is a setter is state; where it starts is the store's
      // business (null here)
      if (!hookOf(d.init) && storeHook(d)) {
        const [x, set] = d.id.elements;
        r.state.set(x.name, { decl: d, init: null, setter: set.name });
        r.setters.set(set.name, x.name);
        continue;
      }
      const hook = hookOf(d.init);
      if (!hook) continue;
      const arg = unwrap(d.init).arguments[0] ?? null;
      if (hook === 'useState' && d.id?.type === 'ArrayPattern') {
        const [x, set] = d.id.elements;
        if (x?.type !== 'Identifier') continue;
        const a = unwrap(arg);
        const init = a && isFunction(a) && a.body?.type !== 'BlockStatement' ? unwrap(a.body) : a;
        r.state.set(x.name, { decl: d, init: init ?? null, setter: set?.type === 'Identifier' ? set.name : null });
        if (set?.type === 'Identifier') r.setters.set(set.name, x.name);
      }
      if (hook === 'useRef' && d.id?.type === 'Identifier' && literalValue(arg)) r.refs.set(d.id.name, { decl: d, init: arg ? unwrap(arg) : null });
    }
  }
  // the split form: `const x = useAtomValue(a)` and `const setX = useSetAtom(a)`, read and set through the same store
  /** @type {Map<string, { decl: Node, name: string }>} */
  const values = new Map(), sets = new Map();
  for (const st of body) {
    if (st.type !== 'VariableDeclaration') continue;
    for (const d of st.declarations) {
      const n = unwrap(d.init);
      if (n?.type !== 'CallExpression' || d.id?.type !== 'Identifier' || !n.arguments.length) continue;
      const c = unwrap(n.callee);
      const name = c?.type === 'Identifier' ? c.name : null;
      const key = storeKey(n.arguments[0]);
      if (!name || !key) continue;
      if (/^useSet[A-Z]/.test(name)) sets.set(key, { decl: d, name: d.id.name });
      else if (/^use[A-Z]\w*Value$/.test(name)) values.set(key, { decl: d, name: d.id.name });
    }
  }
  for (const [key, v] of values) {
    const set = sets.get(key);
    if (!set || r.state.has(v.name)) continue;
    r.state.set(v.name, { decl: v.decl, init: null, setter: set.name });
    r.setters.set(set.name, v.name);
  }
  return r.state.size || r.refs.size ? r : null;
}

/** A store argument as text, for matching a value hook to its setter hook: names, members, literals and calls. @param {Node} node @returns {string | null} */
function storeKey(node) {
  const n = unwrap(node);
  if (!n) return null;
  if (n.type === 'Identifier') return n.name;
  if (n.type === 'Literal') return JSON.stringify(n.value);
  if (n.type === 'MemberExpression' && !n.computed) { const o = storeKey(n.object); return o && `${o}.${n.property?.name}`; }
  if (n.type === 'CallExpression') { const c = storeKey(n.callee); const a = n.arguments.map(storeKey); return c && a.every(Boolean) ? `${c}(${a.join(',')})` : null; }
  if (n.type === 'ObjectExpression') {
    const parts = n.properties.map((/** @type {Node} */ p) => p.type === 'Property' && !p.computed ? `${p.key?.name ?? p.key?.value}:${storeKey(p.value)}` : null);
    return parts.every(Boolean) ? `{${parts.join(',')}}` : null;
  }
  return null;
}

/** @param {Node} program @param {string} name @param {string | null} [fn] a top-level function of the module (spec 14.2) @returns {Owner | null} */
export function findOwner(program, name, fn = null) {
  if (name === 'module' && fn) {
    const node = topLevelFunction(program, fn);
    if (!node) return null;
    /** @type {Map<string, Node>} */
    const fields = new Map();
    const body = node.body?.type === 'BlockStatement' ? node.body.body : [];
    for (const s of body) {
      if (s.type !== 'VariableDeclaration' || (s.kind !== 'let' && s.kind !== 'var')) continue;
      for (const d of s.declarations) if (d.id?.type === 'Identifier') fields.set(d.id.name, d);
    }
    const react = reactFields(node);
    const lets = new Set(fields.keys());
    if (react) {
      for (const [x, st] of react.state) { fields.set(x, st.decl); lets.add(x); }
      for (const [x, ref] of react.refs) fields.set(x, ref.decl);
    }
    return { kind: 'function', name: fn, label: `${fn}()`, node, fields, methods: namedFunctions(node, []), lets, hasAsync: hasAsync(node), react };
  }
  if (name === 'module') {
    /** @type {Map<string, Node>} */
    const fields = new Map();
    for (const stmt of program.body) {
      const s = stmt.type === 'ExportNamedDeclaration' ? stmt.declaration : stmt;
      if (!s) continue;
      if (s.type === 'VariableDeclaration' && (s.kind === 'let' || s.kind === 'var')) {
        for (const d of s.declarations) if (d.id?.type === 'Identifier') fields.set(d.id.name, d);
      }
      // an Effect ref is a `const` that holds state all the same: `const state = Ref.unsafeMake(Idle())`
      if (s.type === 'VariableDeclaration' && s.kind === 'const') for (const d of s.declarations) if (d.id?.type === 'Identifier' && refMade(d.init) !== undefined) fields.set(d.id.name, d);
    }
    if (!fields.size) return null;
    return { kind: 'module', name, label: 'module', node: program, fields, methods: namedFunctions(program, []), lets: new Set(fields.keys()), hasAsync: hasAsync(program) };
  }
  for (const stmt of program.body) {
    const cls = topLevelClass(stmt);
    if (!cls || cls.name !== name) continue;
    /** @type {Map<string, Node>} */
    const fields = new Map();
    /** @type {Map<string, Node>} */
    const methods = new Map();
    for (const member of cls.node.body.body) {
      if (member.static) continue;
      const key = keyName(member.key, member.computed);
      if (key === null) continue;
      if (member.type === 'PropertyDefinition') {
        if (member.value && isFunction(unwrap(member.value))) methods.set(key, unwrap(member.value));
        // \`load = flow(function* () { … })\` (MobX): the generator is the method
        else if (member.value && unwrap(member.value)?.type === 'CallExpression' && unwrap(member.value).arguments.some((/** @type {Node} */ a) => unwrap(a)?.flowFn)) methods.set(key, unwrap(member.value).arguments.map((/** @type {Node} */ a) => unwrap(a)).find((/** @type {Node} */ a) => a?.flowFn));
        // `open = Effect.gen(this, function* () { … })`: the generator is the code that runs
        else if (member.value && effectCall(member.value)) {
          const init = unwrap(member.value);
          methods.set(key, init.arguments.map((/** @type {Node} */ a) => unwrap(a)).find((/** @type {Node} */ a) => isFunction(a) && a.generator) ?? init);
        } else fields.set(key, member);
      } else if (member.type === 'MethodDefinition' && member.kind === 'method') methods.set(key, member.value);
    }
    return { kind: 'class', name, label: name, node: cls.node, fields, methods, lets: new Set(), hasAsync: hasAsync(cls.node) };
  }
  return null;
}

/** @param {Node} node */
function hasAsync(node) {
  let found = false;
  walk(node, n => {
    if (found) return false;
    if (isWait(n)) found = true;
    else if (n.type === 'CallExpression') {
      const callee = unwrap(n.callee);
      if (callee?.type === 'MemberExpression' && !callee.computed && callee.property?.name === 'then') found = true;
    }
  });
  return found;
}
