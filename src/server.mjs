// @ts-check
// Does a request change something on the server? Read from the name of what the code awaits. A late answer to such a
// request is news (the change was made), so it is not dropped: the fix is to keep the person waiting instead.
import { walk, unwrap, keyName, isStringLiteral } from './parse.mjs';

/** @typedef {import('./parse.mjs').Node} Node */

// A request that changes something, by the name of what it calls: `save`, `signIn`, `deleteItem`, `submitOrder`.
const WRITES = /^(save|create|update|upsert|delete|remove|destroy|submit|send|post|put|patch|reset|sign(In|Up|Out)?|log(In|Out)|register|pay|charge|refund|upload|mutate|insert|add|edit|change|verify|confirm|apply|publish|unpublish|invite|accept|approve|reject|decline|cancel|archive|restore|enroll|subscribe|unsubscribe|book|order|purchase|checkout|transfer|withdraw|deposit|redeem|claim|grant|revoke|rename|move|duplicate|import|commit|merge|deploy|trigger|execute)(?=[A-Z0-9_$]|$)/;
const HOOK_WRITES = /^use(Mutation|Action)$/;

/**
 * The first call an owner awaits that changes something on the server, by name: a write verb (`await signIn(…)`), a
 * Convex or React Query mutation (`const save = useMutation(…)`, `await save(…)`, `mutateAsync`), or a `fetch` sent
 * with `POST`, `PUT`, `PATCH` or `DELETE`. Null when none does or sm cannot tell. Hooks are read in `hooks` (the component), awaits in `scope`.
 * @param {Node} scope @param {Node} [hooks] @returns {string | null}
 */
export function serverChanges(scope, hooks = scope) {
  /** @type {Set<string>} */
  const hooked = new Set();
  walk(hooks, (n) => {
    if (n.type !== 'VariableDeclarator' || n.id?.type !== 'Identifier') return;
    const init = unwrap(n.init);
    const c = init?.type === 'CallExpression' ? unwrap(init.callee) : null;
    const name = c?.type === 'Identifier' ? c.name : c?.type === 'MemberExpression' ? keyName(c.property) : null;
    if (name && HOOK_WRITES.test(name)) hooked.add(n.id.name);
  });
  /** @type {string | null} */
  let found = null;
  walk(scope, (n) => {
    if (found || n.type !== 'AwaitExpression') return;
    let a = unwrap(n.argument);
    if (a?.type !== 'CallExpression') return;
    const c = unwrap(a.callee);
    const name = c?.type === 'Identifier' ? c.name : c?.type === 'MemberExpression' ? keyName(c.property) : null;
    if (!name) return;
    if (name === 'fetch') {
      const o = unwrap(a.arguments[1]);
      const m = o?.type === 'ObjectExpression' ? o.properties.find((/** @type {any} */ p) => p.type === 'Property' && keyName(p.key) === 'method') : null;
      const v = m && unwrap(m.value);
      if (v && isStringLiteral(v) && /^(post|put|patch|delete)$/i.test(v.value)) found = 'fetch';
      return;
    }
    if (hooked.has(name) || name === 'mutateAsync' || WRITES.test(name)) found = name;
  });
  return found;
}


/**
 * For each named function of an owner that awaits something: what it awaits that changes the server, or null.
 * `handleVerify` → `signIn`. @param {Node} owner @returns {Record<string, string | null>}
 */
export function changesByFunction(owner) {
  /** @type {Record<string, string | null>} */
  const out = {};
  walk(owner, (n, parents) => {
    if (!(n.type === 'FunctionDeclaration' || n.type === 'ArrowFunctionExpression' || n.type === 'FunctionExpression') || !n.async) return;
    const p = parents[parents.length - 1], q = parents[parents.length - 2];
    const name = n.type === 'FunctionDeclaration' ? n.id?.name
      : p?.type === 'VariableDeclarator' && p.id?.type === 'Identifier' ? p.id.name
      : p?.type === 'CallExpression' && q?.type === 'VariableDeclarator' && q.id?.type === 'Identifier' ? q.id.name
      : (p?.type === 'MethodDefinition' || p?.type === 'Property') ? keyName(p.key) : null;
    if (name && !(name in out)) out[name] = serverChanges(n, owner);
  });
  return out;
}
