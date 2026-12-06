// @ts-check
// sm/no-rollback (spec 21.6.1): a TanStack Query mutation whose `onMutate` writes the cache ahead of the server's
// answer (`setQueryData`, `setQueriesData`, tRPC's `utils.x.setData`) and has nothing that puts it back when the
// request fails: no `onError`, and no `onSettled` that reads the list again. The cache then shows a change the
// server never made, until something else refetches it.
// The pattern the rule asks for is TanStack's own, "Updating via the cache":
// https://tanstack.com/query/latest/docs/framework/react/guides/optimistic-updates#updating-via-the-cache
// (`onMutate` returns the old value, `onError` writes it back, `onSettled` invalidates).
// No table and no other file is needed: the options object holds all three callbacks.
import { finding } from '../findings.mjs';
import { walk, unwrap, isFunction, keyName } from '../parse.mjs';

/** @typedef {import('../parse.mjs').Node} Node */

const RULE = 'sm/no-rollback';
/** Calls that make a mutation's options: the hooks, and the helpers that build options for them. */
const MUTATION = /^(use|create|inject)Mutation$|^mutationOptions$|^use[A-Z]\w*Mutation$/;
/** Writes to the cache. */
const WRITES = new Set(['setQueryData', 'setQueriesData', 'setData', 'setInfiniteData']);
/** What puts the cache right again: the old value written back, or the server's value read again. */
const RIGHTS = new Set([...WRITES, 'invalidateQueries', 'invalidate', 'refetchQueries', 'refetch', 'resetQueries', 'reset', 'removeQueries', 'revalidate', 'mutate']);

/** The last name of a call: `a.b.c()` → `c`. @param {Node} call */
function called(call) {
  const c = unwrap(call.callee);
  return c?.type === 'Identifier' ? c.name : c?.type === 'MemberExpression' && !c.computed ? keyName(c.property) : null;
}

/** The first call under `node` whose last name is in `names`. @param {Node | undefined} node @param {Set<string>} names @returns {Node | null} */
function firstCall(node, names) {
  /** @type {Node | null} */
  let hit = null;
  if (node) walk(node, (u) => { if (!hit && u.type === 'CallExpression' && names.has(called(u) ?? '')) hit = u; });
  return hit;
}

/** The name the options are held under: the nearest named function, variable or property above. @param {Node[]} parents */
function scopeOf(parents) {
  for (let i = parents.length - 1; i >= 0; i--) {
    const p = parents[i];
    if (p.type === 'FunctionDeclaration' && p.id?.name) return p.id.name;
    if (p.type === 'VariableDeclarator' && p.id?.type === 'Identifier' && isFunction(unwrap(p.init) ?? p) ) return p.id.name;
    if (p.type === 'VariableDeclarator' && p.id?.type === 'Identifier' && unwrap(p.init)?.type === 'CallExpression' && unwrap(p.init).arguments?.some((/** @type {Node} */ a) => isFunction(unwrap(a)))) {
      // `const X = observer(() => …)`, `forwardRef(function …)`
      if (parents.slice(i + 1).some(isFunction)) return p.id.name;
    }
  }
  return 'module';
}

/**
 * @param {string} file @param {any} parsed
 * @returns {any[]} findings
 */
export function noRollback(file, parsed) {
  /** @type {any[]} */
  const out = [];
  walk(parsed.program, (n, parents) => {
    if (n.type !== 'CallExpression' || !MUTATION.test(called(n) ?? '')) return;
    for (const arg of n.arguments) {
      const options = unwrap(arg);
      if (options?.type !== 'ObjectExpression') continue;
      /** @type {Map<string, Node>} */
      const props = new Map();
      let open = false;   // a spread, or a computed key: the object may hold callbacks this file does not show
      for (const p of options.properties) {
        const k = p.type === 'Property' ? keyName(p.key, p.computed) : null;
        if (k) props.set(k, p.value); else open = true;
      }
      const onMutate = props.get('onMutate') && unwrap(/** @type {Node} */ (props.get('onMutate')));
      if (!onMutate || !isFunction(onMutate) || open) continue;
      const write = firstCall(onMutate, WRITES);
      if (!write) continue;
      // `onError` named but written elsewhere (`onError: rollback`, `onError` shorthand) is taken to put it back
      const onError = props.get('onError') && unwrap(/** @type {Node} */ (props.get('onError')));
      if (onError && (!isFunction(onError) || firstCall(onError, RIGHTS))) continue;
      const onSettled = props.get('onSettled') && unwrap(/** @type {Node} */ (props.get('onSettled')));
      if (onSettled && (!isFunction(onSettled) || firstCall(onSettled, RIGHTS))) continue;
      const line = (/** @type {Node} */ node) => parsed.lines.findLastIndex((/** @type {number} */ s) => s <= node.start) + 1;
      const name = called(write);
      const has = onError ? '`onError` does not write the old value back' : 'there is no `onError`';
      out.push(finding({
        rule: RULE, level: 'advice', file, lines: parsed.lines, node: /** @type {Node} */ (props.get('onMutate')), machine: null,
        scope: scopeOf(parents), detail: `${called(n)}:${name}`,
        message: `\`onMutate\` changes the cache with \`${name}\` on line ${line(write)}, before the server has answered, and ${has}${onSettled ? ', and `onSettled` does not read it again' : ''}. When the request fails the cache keeps a change the server never made.`,
        fix: `Return the old value from \`onMutate\` (\`const previous = queryClient.getQueryData(key); … return { previous }\`), and add \`onError: (_e, _vars, context) => queryClient.setQueryData(key, context?.previous)\`, or \`onSettled: () => queryClient.invalidateQueries({ queryKey: key })\`.`,
      }));
    }
  });
  return out;
}
