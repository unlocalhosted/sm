// @ts-check
// `@machine` extraction, format errors (spec 1.5), the sidecar table (spec 13.2, 13.3), binding to the owner (spec 2.1)
// and the canonical table (spec 1.6, 13.2). Both forms share one reader: the in-file literal and the sidecar JSON.
import { createHash } from 'node:crypto';
import { finding, camel, kebab, listed, cmp } from './findings.mjs';
import { unwrap, keyName, topLevelClass, walk, isFunction, isStringLiteral } from './parse.mjs';

/** @typedef {import('./parse.mjs').Node} Node */

const NAME_RE = /^[a-z][a-zA-Z0-9]*$/;
const ID_RE = /^[a-z][a-z0-9-]*$/;
const FILE_KEYS = ['cancel', 'field', 'flights', 'id', 'initial', 'owner', 'send', 'states', 'token'];
const CONFIG_KEYS = ['binding', 'cancel', 'flights', 'id', 'initial', 'schema', 'states'];
const BINDING_KEYS = ['field', 'file', 'flags', 'owner', 'token'];
const STATE_KEYS = ['final', 'flight', 'ignores', 'on'];
const STATE_KEYS_CONFIG = ['final', 'flight', 'ignores', 'is', 'on'];
const FLIGHT_KEYS = ['ifLeft'];
const REQUIRED_FILE = ['id', 'owner', 'field', 'initial', 'states'];
const REQUIRED_CONFIG = ['id', 'binding', 'initial', 'states'];
const MEANING = {
  id: 'the name the CLI uses (lower-case, digits and dashes, unique in the repo)',
  owner: "the class name in this file, or 'module' for module-level state",
  field: "the phase field: '#name' (JS private), 'name' (public or TS private), or a module-level let name when owner is 'module'",
  initial: 'a state name',
  states: 'state name → { on, ignores, flight, final }',
  binding: 'the code it describes: { file, owner, field (or flags), token }',
  'binding.file': 'the code file, repo-relative with /, inside include',
  'binding.owner': "a top-level class in that file, or 'module'",
  'binding.field': "the field that holds the phase as a string ('#name', 'name', or a module-level let), or `binding.flags`: the boolean or nullable fields that encode it",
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
 * @typedef {{ id: string, form: 'file' | 'config', owner: string, field: string | null, flags: string[], token: string | null, send: string | null,
 *   initial: string, cancel: string[],
 *   states: Record<string, { on: Record<string, string>, ignores: string[], flight: string | null, final: boolean, is: Record<string, boolean | null | 'set'> | null }>,
 *   flights: Record<string, { ifLeft: string }>, domains: Record<string, 'boolean' | 'nullable'> }} Table
 * @typedef {{ id: string, form: 'file' | 'config', owner: string, field: string | null, flags: string[], token: string | null, send: string | null, initial: string, cancel: string[],
 *   states: { name: string, final: boolean, flight: string | null, ignores: string[], is: Record<string, boolean | null | 'set'> | null, on: { event: string, to: string }[] }[],
 *   flights: { name: string, ifLeft: string }[] }} Canonical
 * @typedef {{ kind: 'class' | 'module', name: string, node: Node, fields: Map<string, Node>, methods: Map<string, Node>, lets: Set<string>, hasAsync: boolean }} Owner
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
  const byOwner = new Map();
  for (const m of machines) {
    if (!m.table) continue;
    const other = byOwner.get(m.table.owner);
    if (other) {
      m.findings.push(fmt(m, m.spans.owner, 'sm/machine-owner-duplicate', m.table.owner, `\`${m.table.owner}\` already has machine \`${other.id}\`.`,
        m.form === 'file' ? 'One machine per owner. Merge them, or split the owner.' : 'One machine per owner. Remove one declaration, or split the owner.'));
      continue; // the owner belongs to the first machine; the duplicate is not bound, so no lint runs for it
    }
    byOwner.set(m.table.owner, m);
    bind(program, m);
  }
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
function entries(m, obj, allowed) {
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
function literal(m, key, value, want) {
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
  let ownerNode = null, fieldNode = null, tokenNode = null, sendNode = null, fileNode = null;
  /** @type {string[] | null} */
  let flags = null;
  if (!config) {
    ownerNode = str('owner'); fieldNode = str('field'); tokenNode = str('token'); sendNode = str('send');
  } else if (top.has('binding')) {
    const bobj = literal(m, 'binding', top.get('binding').value, 'object');
    if (bobj) {
      const be = entries(m, bobj, BINDING_KEYS);
      for (const k of ['owner', 'field', 'token']) if (be.has(k)) m.spans[k] = be.get(k).key;
      if (be.has('file')) m.spans.file = be.get('file').key;
      if (be.has('flags')) m.spans.flags = be.get('flags').key;
      const bstr = (/** @type {string} */ k) => (be.has(k) ? literal(m, k, be.get(k).value, 'string') : null);
      fileNode = bstr('file'); ownerNode = bstr('owner'); fieldNode = bstr('field'); tokenNode = bstr('token');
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
      if (be.has('field') && be.has('flags')) shape(m, be.get('flags').key, 'binding', '`binding` names both `field` and `flags`; a machine has one.', 'Keep `field` (one phase string) or `flags` (a set of booleans or nullables).');
      if (!be.has('field') && !be.has('flags')) missing('binding.field', bobj);
    }
  }
  const flagForm = config && !!flags && !fieldNode;
  const initialNode = str('initial');
  const isModule = ownerNode?.value === 'module';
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
        flights[name] = { ifLeft: ifLeft.value };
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
    id: m.id, form: m.form, owner: ownerNode.value, field: fieldNode ? fieldNode.value : null, flags: flagForm ? [...(/** @type {string[]} */ (flags))] : [],
    token: config ? (tokenNode ? tokenNode.value : null) : tokenNode ? tokenNode.value : isModule || !privateField ? 'flight' : '#flight',
    send: config ? null : sendNode ? sendNode.value : isModule || !privateField ? 'send' : '#send',
    initial: initialNode.value, cancel: [...cancel].sort(cmp), states, flights, domains,
  };
  if (config && fileNode) m.code = fileNode.value;
  if (config && idNode) m.line = position(m.lines, idNode.start);
  m.canonical = canonical(m.table);
  m.hash = createHash('sha1').update(JSON.stringify(m.canonical)).digest('hex');
}

/** @param {Table} t @returns {Canonical} */
export function canonical(t) {
  return {
    id: t.id, form: t.form, owner: t.owner, field: t.field, flags: [...t.flags].sort(cmp), token: t.token, send: t.send, initial: t.initial, cancel: [...t.cancel].sort(cmp),
    states: Object.keys(t.states).sort(cmp).map(name => {
      const s = t.states[name];
      return {
        name, final: s.final, flight: s.flight, ignores: [...s.ignores].sort(cmp),
        is: s.is ? Object.fromEntries(Object.keys(s.is).sort(cmp).map(k => [k, /** @type {Record<string, any>} */ (s.is)[k]])) : null,
        on: Object.keys(s.on).sort(cmp).map(event => ({ event, to: s.on[event] })),
      };
    }),
    flights: Object.keys(t.flights).sort(cmp).map(name => ({ name, ifLeft: t.flights[name].ifLeft })),
  };
}

/**
 * Finds the owner the table names and checks its fields (spec 1.5 owner/field/token rules, 2.1; sidecar rules 13.3).
 * @param {Node} program the code file's program @param {Machine} m
 */
export function bind(program, m) {
  const t = /** @type {Table} */ (m.table);
  const config = m.form === 'config';
  const owner = findOwner(program, t.owner);
  if (!owner) {
    m.findings.push(fmt(m, m.spans.owner, 'sm/machine-owner-missing', t.owner,
      config ? `Owner \`${t.owner}\` is not declared in ${m.code}.` : `Owner \`${t.owner}\` is not declared in this file.`,
      config ? `Fix \`binding.owner\` in ${m.file}, or \`binding.file\`.` : 'Put the machine in the owner\'s file, or fix `owner`.'));
    return;
  }
  m.owner = owner;
  let ok = true;
  if (t.field !== null && !owner.fields.has(t.field)) {
    ok = false;
    m.findings.push(fmt(m, m.spans.field, 'sm/machine-field-missing', t.field, `\`${t.owner}\` has no field \`${t.field}\`.`,
      config ? `Fix \`binding.field\` in ${m.file}: it names a field the owner declares.` : `Declare \`${t.field} = ${m.name}.initial;\` on the owner.`));
  }
  for (const flag of t.flags) {
    if (owner.fields.has(flag)) continue;
    ok = false;
    m.findings.push(fmt(m, m.spans[`flags.${flag}`] ?? m.spans.flags, 'sm/machine-field-missing', flag, `\`${t.owner}\` has no field \`${flag}\`.`,
      `Fix \`binding.flags\` in ${m.file}: it names a field the owner declares.`));
  }
  if (t.token !== null && !owner.fields.has(t.token)) {
    if (m.spans.token) {
      m.findings.push(fmt(m, m.spans.token, 'sm/machine-field-missing', t.token, `\`${t.owner}\` has no field \`${t.token}\`.`,
        config ? `Fix \`binding.token\` in ${m.file}: it names a field the owner declares.` : `Declare \`${t.token} = null;\`.`));
    } else if (owner.hasAsync) {
      m.findings.push(fmt(m, m.spans.owner, 'sm/machine-token-missing', t.token, `\`${t.owner}\` has async work but no flight token.`,
        "Declare `#flight = null;` and, if you name it differently, `token: '<name>'` in the machine."));
    }
  } else if (t.token === null && owner.hasAsync) {
    // Spec 13.3: advice for a config-bound machine; the code was not written for the oracle, and the cost is said.
    m.findings.push(fmt(m, m.spans.binding, 'sm/machine-token-missing', '', `\`${t.owner}\` has async work but no flight token.`,
      'Name the field a result compares itself to in `binding.token` (or add one to the owner); until then nothing checks a result that lands late.', 'advice'));
  }
  m.tokenOk = t.token !== null && owner.fields.has(t.token);
  m.bound = ok;
}

/** @param {Node} program @param {string} name @returns {Owner | null} */
export function findOwner(program, name) {
  if (name === 'module') {
    /** @type {Map<string, Node>} */
    const fields = new Map();
    /** @type {Map<string, Node>} */
    const methods = new Map();
    for (const stmt of program.body) {
      const s = stmt.type === 'ExportNamedDeclaration' ? stmt.declaration : stmt;
      if (!s) continue;
      if (s.type === 'VariableDeclaration') {
        for (const d of s.declarations) {
          if (d.id?.type !== 'Identifier') continue;
          if (s.kind === 'let' || s.kind === 'var') fields.set(d.id.name, d);
          else if (d.init && isFunction(unwrap(d.init))) methods.set(d.id.name, unwrap(d.init));
        }
      }
    }
    walk(program, node => { if (node.type === 'FunctionDeclaration' && node.id && !methods.has(node.id.name)) methods.set(node.id.name, node); });
    if (!fields.size) return null;
    return { kind: 'module', name, node: program, fields, methods, lets: new Set(fields.keys()), hasAsync: hasAsync(program) };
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
        if (member.value && isFunction(unwrap(member.value))) methods.set(key, unwrap(member.value)); else fields.set(key, member);
      } else if (member.type === 'MethodDefinition' && member.kind === 'method') methods.set(key, member.value);
    }
    return { kind: 'class', name, node: cls.node, fields, methods, lets: new Set(), hasAsync: hasAsync(cls.node) };
  }
  return null;
}

/** @param {Node} node */
function hasAsync(node) {
  let found = false;
  walk(node, n => {
    if (found) return false;
    if (n.type === 'AwaitExpression' || (n.type === 'ForOfStatement' && n.await)) found = true;
    else if (n.type === 'CallExpression') {
      const callee = unwrap(n.callee);
      if (callee?.type === 'MemberExpression' && !callee.computed && callee.property?.name === 'then') found = true;
    }
  });
  return found;
}
