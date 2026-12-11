// @ts-check
// oxc parse, positions, and AST helpers shared by extraction, graph and lint (spec section 7.1).

/** @typedef {{ type: string, start: number, end: number, [k: string]: any }} Node */

/** @param {string} file @param {string} text */
export async function parse(file, text) {
  const { parseSync } = await import('oxc-parser');
  let result = parseSync(file, text);
  // a CommonJS file may `return` at its top level (Node's own lib/ does): read a .js or .cjs file that fails as a module
  // again as CommonJS
  if (result.errors.length && /\.c?js$/.test(file)) {
    const cjs = parseSync(file, text, { sourceType: 'commonjs' });
    if (!cjs.errors.length) result = cjs;
  }
  const program = /** @type {Node} */ (result.program);
  if (/['"]mobx(-[a-z-]+)?['"]/.test(text) && /\bflow\b|makeAutoObservable/.test(text)) markFlows(program);
  return { program, comments: result.comments, errors: result.errors, lines: lineTable(text) };
}

/** \`flow\`, \`flow.bound\`, \`mobx.flow\`, \`mobx.flow.bound\`. @param {Node | null | undefined} e */
function isFlowRef(e) {
  const x = e && unwrap(e);
  if (x?.type === 'Identifier') return x.name === 'flow';
  if (x?.type !== 'MemberExpression' || x.computed) return false;
  const p = keyName(x.property);
  return p === 'flow' || (p === 'bound' && isFlowRef(x.object));
}

/**
 * MobX runs a generator as an async action (\`load = flow(function* () { … })\`, a generator method of a class made
 * observable, \`@flow *load()\`): each plain \`yield\` in it waits for a promise, the way \`await\` does. Those yields are
 * marked (\`flowWait\`) so every reader takes them as waits. @param {Node} program
 */
function markFlows(program) {
  const callName = (/** @type {Node | undefined} */ c) => { const x = c && unwrap(c.callee); return x?.type === 'Identifier' ? x.name : x?.type === 'MemberExpression' && !x.computed ? x.property?.name : null; };
  /** @param {Node} g */
  const mark = (g) => { g.flowFn = true; walk(g.body, (n) => {
    if (isFunction(n)) return false;
    if (n.type === 'YieldExpression' && !n.delegate) n.flowWait = true;
  }); };
  walk(program, (n, parents) => {
    if (n.type === 'CallExpression' && callName(n) === 'flow') for (const a of n.arguments) { const g = unwrap(a); if (isFunction(g) && g.generator) mark(g); }
    if (n.type === 'ClassBody') {
      // \`makeAutoObservable(this)\` makes every generator method a flow; \`makeObservable(this, { load: flow })\` the ones
      // it names. Read in this class's own constructor only, not in a class or function nested in it.
      let auto = false;
      /** @type {Set<string>} */ const named = new Set();
      // the constructor with a body (an overload signature has none)
      const ctor = n.body.find((/** @type {Node} */ m) => m.type === 'MethodDefinition' && m.kind === 'constructor' && m.value?.body);
      /** names \`makeAutoObservable(this, { walk: false })\` leaves out */ const off = new Set();
      if (ctor) walk(ctor.value.body, (x) => {
        if (isFunction(x) || x.type === 'ClassBody') return false;
        if (x.type !== 'CallExpression' || unwrap(x.arguments[0])?.type !== 'ThisExpression') return;
        const notes = unwrap(x.arguments[1]);
        if (callName(x) === 'makeAutoObservable') {
          auto = true;
          if (notes?.type === 'ObjectExpression') for (const p of notes.properties) { const v = unwrap(p.value), k = p.key && keyName(p.key, p.computed); if (k && v?.type === 'Literal' && v.value === false) off.add(k); else if (k && isFlowRef(v)) named.add(k); }
        }
        if (callName(x) === 'makeObservable' && notes?.type === 'ObjectExpression') for (const p of notes.properties) {
          const v = unwrap(p.value), k = p.key && keyName(p.key, p.computed);
          if (k && isFlowRef(v)) named.add(k);
        }
      });
      for (const m of n.body) {
        const g = m.type === 'MethodDefinition' ? m.value : m.type === 'PropertyDefinition' ? unwrap(m.value) : null;
        // a computed key (\`*[Symbol.iterator]()\`) is an iterator, never a flow
        const k = m.key && !m.computed ? keyName(m.key) : null;
        // \`@flow\`, \`@flow.bound\`, \`@mobx.flow\`, \`@mobx.flow.bound\`, \`@flow(…)\`
        const decorated = (m.decorators ?? []).some((/** @type {Node} */ d) => { const e = unwrap(d.expression); return isFlowRef(e) || (e?.type === 'CallExpression' && isFlowRef(unwrap(e.callee))); });
        if (g && isFunction(g) && g.generator && k && ((auto && !off.has(k)) || decorated || named.has(k))) mark(g);
      }
    }
  });
}

/** @param {string} text */
export function lineTable(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return starts;
}

/** 1-based line and column of a UTF-16 offset. @param {number[]} lines @param {number} offset */
export function position(lines, offset) {
  let lo = 0, hi = lines.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lines[mid] <= offset) lo = mid; else hi = mid - 1;
  }
  return { line: lo + 1, column: offset - lines[lo] + 1 };
}

/** @param {number[]} lines @param {{ start: number, end: number }} node */
export function span(lines, node) {
  const a = position(lines, node.start), b = position(lines, node.end);
  return { line: a.line, column: a.column, endLine: b.line, endColumn: b.column };
}

const SKIP_KEYS = new Set(['start', 'end', 'range', 'loc', 'type', 'raw']);

/** Child nodes of a node, in source order of appearance in the object. @param {Node} node */
export function children(node) {
  /** @type {Node[]} */
  const out = [];
  for (const key in node) {
    if (SKIP_KEYS.has(key)) continue;
    const v = node[key];
    if (!v || typeof v !== 'object') continue;
    if (Array.isArray(v)) { for (const item of v) if (item && typeof item.type === 'string') out.push(item); }
    else if (typeof v.type === 'string') out.push(v);
  }
  return out;
}

/**
 * Depth-first walk. `visit` returns `false` to skip a subtree.
 * @param {Node} node @param {(node: Node, parents: Node[]) => void | false} visit @param {Node[]} [parents]
 */
export function walk(node, visit, parents = []) {
  if (visit(node, parents) === false) return;
  parents.push(node);
  for (const child of children(node)) walk(child, visit, parents);
  parents.pop();
}

/** Strips TS wrappers around an expression. @param {Node} node */
export function unwrap(node) {
  let n = node;
  for (;;) {
    if (!n) return n;
    if (n.type === 'TSAsExpression' || n.type === 'TSSatisfiesExpression' || n.type === 'TSNonNullExpression' || n.type === 'TSTypeAssertion') n = n.expression;
    else if (n.type === 'ParenthesizedExpression') n = n.expression;
    else if (n.type === 'ChainExpression') n = n.expression;
    else return n;
  }
}

/** @param {Node} node */
export function isFunction(node) {
  return node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression';
}

/** The property name of a non-computed member or class key: `#x` for private names. @param {Node} key @param {boolean} [computed] */
export function keyName(key, computed = false) {
  if (!key || computed) return null;
  if (key.type === 'PrivateIdentifier') return '#' + key.name;
  if (key.type === 'Identifier') return key.name;
  if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
  return null;
}

/** `this.<name>` at depth one, or null. @param {Node} node */
export function thisMember(node) {
  const n = unwrap(node);
  if (!n || n.type !== 'MemberExpression' || n.computed) return null;
  if (unwrap(n.object)?.type !== 'ThisExpression') return null;
  return keyName(n.property);
}

/**
 * False for an identifier that names no variable: a member's non-computed property (`w.backend`), an object key that is
 * not shorthand, a method or property name in a class, a JSX attribute name.
 * @param {Node} node @param {Node | undefined} parent
 */
export function isReference(node, parent) {
  if (!parent) return true;
  if (parent.type === 'MemberExpression' && parent.property === node && !parent.computed) return false;
  if ((parent.type === 'Property' || parent.type === 'MethodDefinition' || parent.type === 'PropertyDefinition') && parent.key === node && !parent.computed && !parent.shorthand) return false;
  if (parent.type === 'JSXAttribute') return false;
  return true;
}

/** @param {Node} node */
export function isStringLiteral(node) {
  return node?.type === 'Literal' && typeof node.value === 'string';
}

/** The class name of a top-level class statement, or null. @param {Node} stmt */
export function topLevelClass(stmt) {
  let s = stmt;
  if (s.type === 'ExportNamedDeclaration' || s.type === 'ExportDefaultDeclaration') s = s.declaration;
  if (!s) return null;
  if (s.type === 'ClassDeclaration' && s.id) return { name: s.id.name, node: s };
  // `export default class extends Component {}` goes by `default`
  if (s.type === 'ClassDeclaration' && stmt.type === 'ExportDefaultDeclaration') return { name: 'default', node: s };
  if (s.type === 'VariableDeclaration') {
    for (const d of s.declarations) {
      const init = unwrap(d.init);
      if (init?.type === 'ClassExpression' && d.id?.type === 'Identifier') return { name: d.id.name, node: init };
    }
  }
  return null;
}
