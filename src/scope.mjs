// @ts-check
// Exact shadowing for module and function-scoped owners (spec 14.2): an identifier inside the owner refers to the owner's
// variable unless a scope between it and the owner declares the same name. One pre-pass per owner marks the identifiers
// that are another variable; lint and the write-site walk consult the set and never guess.
import { walk, isFunction } from './parse.mjs';

/** @typedef {import('./parse.mjs').Node} Node */

/** Names a binding pattern introduces. @param {Node | null | undefined} pattern @param {Set<string>} into */
export function patternNames(pattern, into) {
  if (!pattern) return into;
  switch (pattern.type) {
    case 'Identifier': into.add(pattern.name); break;
    case 'AssignmentPattern': patternNames(pattern.left, into); break;
    case 'RestElement': patternNames(pattern.argument, into); break;
    case 'ArrayPattern': for (const el of pattern.elements) patternNames(el, into); break;
    case 'ObjectPattern': for (const p of pattern.properties) patternNames(p.type === 'Property' ? p.value : p.argument, into); break;
    case 'TSParameterProperty': patternNames(pattern.parameter, into); break;
    default: break;
  }
  return into;
}

/** Names declared by the statements directly in a list (`let`/`const`/`class`/`function`; `var` when asked). @param {Node[]} stmts @param {Set<string>} into @param {boolean} withVar */
function directDeclarations(stmts, into, withVar) {
  for (const stmt of stmts) {
    const s = stmt.type === 'ExportNamedDeclaration' || stmt.type === 'ExportDefaultDeclaration' ? stmt.declaration : stmt;
    if (!s) continue;
    if (s.type === 'VariableDeclaration' && (s.kind !== 'var' || withVar)) for (const d of s.declarations) patternNames(d.id, into);
    else if ((s.type === 'FunctionDeclaration' || s.type === 'ClassDeclaration') && s.id) into.add(s.id.name);
  }
  return into;
}

/** `var` declarators anywhere in a function, outside deeper functions. @param {Node} fn @param {Set<string>} into */
function hoistedVars(fn, into) {
  walk(fn.body ?? fn, n => {
    if (n !== fn.body && isFunction(n)) return false;
    if (n.type === 'VariableDeclaration' && n.kind === 'var') for (const d of n.declarations) patternNames(d.id, into);
  });
  return into;
}

/** Statement lists a scope node owns directly. @param {Node} node */
function statementsOf(node) {
  if (node.type === 'BlockStatement' || node.type === 'StaticBlock') return node.body;
  if (node.type === 'SwitchStatement') return node.cases.flatMap((/** @type {Node} */ c) => c.consequent);
  return null;
}

/** The names a scope node declares for everything inside it, or null when the node is no scope. @param {Node} node */
function declaresIn(node) {
  const names = new Set();
  if (isFunction(node)) {
    if (node.id) names.add(node.id.name);
    for (const p of node.params ?? []) patternNames(p, names);
    if (node.body?.type === 'BlockStatement') directDeclarations(node.body.body, names, true);
    hoistedVars(node, names);
    return names;
  }
  if (node.type === 'ClassExpression' && node.id) { names.add(node.id.name); return names; }
  if (node.type === 'CatchClause') { patternNames(node.param, names); return names; }
  if (node.type === 'ForStatement' && node.init?.type === 'VariableDeclaration' && node.init.kind !== 'var') { for (const d of node.init.declarations) patternNames(d.id, names); return names; }
  if ((node.type === 'ForOfStatement' || node.type === 'ForInStatement') && node.left?.type === 'VariableDeclaration' && node.left.kind !== 'var') { for (const d of node.left.declarations) patternNames(d.id, names); return names; }
  const stmts = statementsOf(node);
  if (stmts) { directDeclarations(stmts, names, false); return names; }
  return null;
}

/**
 * Every identifier under `owner` named in `names` that is NOT the owner's variable: a scope strictly inside the owner
 * declares the name. The owner itself (the program, or the owner function whose body holds the fields) never shadows.
 * @param {Node} owner @param {Set<string>} names
 * @returns {Set<Node>}
 */
export function shadowedIdentifiers(owner, names) {
  /** @type {Set<Node>} */
  const out = new Set();
  if (!names.size) return out;
  /** @type {Map<Node, Set<string> | null>} */
  const memo = new Map();
  const declares = (/** @type {Node} */ n) => { if (!memo.has(n)) memo.set(n, declaresIn(n)); return memo.get(n); };
  walk(owner, (node, parents) => {
    if (node.type !== 'Identifier' || !names.has(node.name)) return;
    for (let i = parents.length - 1; i >= 0; i--) {
      const p = parents[i];
      if (p === owner || p === owner.body) break;   // the owner's own body holds the fields; it shadows nothing
      if (declares(p)?.has(node.name)) { out.add(node); break; }
    }
  });
  return out;
}
