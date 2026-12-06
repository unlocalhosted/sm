// @ts-check
// Known clients: what a call into a package or the platform does, where the library's own documentation says so. A
// row ships only with a link to that documentation and a fixture (test/fixtures/crossfile/clients.tsx). Anything not
// here is unknown, and the call's name decides as before.
//
// A call is named by its trail: the names from the package's export to the call, with `()` where something is called
// on the way. `axios.create().post(…)` is `['create', '()', 'post']`; `const [run] = useLazyQuery(Q); run()` is
// `['useLazyQuery', '()', '0']`.
//
// `changes` follows HTTP: POST and PATCH make a change that differs when made twice; GET, HEAD, PUT and DELETE end
// where one call would (RFC 9110, 9.2.2). `null` leaves it to the name.

/** @typedef {{ leaves: boolean, fails: 'throws' | 'value' | 'never', changes: boolean | null, what?: string }} Known */
/** @typedef {{ method?: string }} Call what was read at the call itself: a `method` in its options */

const HTTP = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'request']);
/** @param {string | undefined} method @returns {boolean | null} */
function byMethod(method) {
  if (!method || method === '?') return null;
  return method === 'POST' || method === 'PATCH';
}
/** @param {string} verb @param {Call} call */
function verb(verb, call) {
  return verb === 'request' ? byMethod(call.method) : verb === 'post' || verb === 'patch';
}
/** @param {string[]} a @param {string[]} b */
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

/** @type {Record<string, (trail: string[], call: Call, major: number | null) => Known | null>} */
const PACKAGES = {
  // https://axios.rest/pages/advanced/error-handling : "The default behaviour of axios is to reject the promise if the
  // request fails": a status outside 2xx, or no response at all.
  // https://axios.rest/pages/advanced/create-an-instance : an instance "shares the same request and response API".
  axios(trail, call) {
    const t = same(trail.slice(0, 2), ['create', '()']) ? trail.slice(2) : trail;
    if (!t.length) return { leaves: true, fails: 'throws', changes: byMethod(call.method) };
    if (t.length === 1 && HTTP.has(t[0])) return { leaves: true, fails: 'throws', changes: verb(t[0], call) };
    return null;
  },
  // https://github.com/sindresorhus/ky#readme : "these will throw an HTTPError if the response status is not in the
  // range of 200...299"; `throwHttpErrors` defaults to true; `ky.get`, `.post`, `.put`, `.patch`, `.head`, `.delete`
  // set the method, which defaults to get.
  ky(trail, call) {
    if (!trail.length) return { leaves: true, fails: 'throws', changes: call.method ? byMethod(call.method) : false };
    if (trail.length === 1 && HTTP.has(trail[0]) && trail[0] !== 'request' && trail[0] !== 'options') return { leaves: true, fails: 'throws', changes: verb(trail[0], call) };
    return null;
  },
  // https://github.com/sindresorhus/got/blob/main/documentation/8-errors.md : `HTTPError` when the final status is not
  // 2xx or 3xx, `RequestError` "when a request fails". The readme shows `got(…)` and `got.post(…)`.
  got(trail, call) {
    if (!trail.length) return { leaves: true, fails: 'throws', changes: byMethod(call.method) };
    if (same(trail, ['post'])) return { leaves: true, fails: 'throws', changes: true };
    return null;
  },
  // https://github.com/graffle-js/graffle/tree/graphql-request#readme : "By default GraphQLClient will throw when an
  // error is received."
  'graphql-request'(trail) {
    return same(trail, ['GraphQLClient', '()', 'request']) ? { leaves: true, fails: 'throws', changes: null } : null;
  },
  // https://www.apollographql.com/docs/react/data/queries (useLazyQuery): "The promise rejects with the error that
  // caused the query to fail" under the default error policy, and `retain()` "returns the original promise".
  // https://www.apollographql.com/docs/react/migrating/apollo-client-4-migration : in version 3, "Network errors
  // always caused the promise to reject, regardless of your configured error policy". So it can fail in both.
  // https://www.apollographql.com/docs/react/data/error-handling : "With the default `none` error policy, an error
  // causes the promise to reject" (`client.query`, `client.mutate`). That page is for version 4; for 3 these two stay
  // unknown. The function `useMutation` returns is not here: no page says what its promise does on an error.
  '@apollo/client'(trail, _call, major) {
    if (same(trail, ['useLazyQuery', '()', '0']) || same(trail, ['useLazyQuery', '()', '0', '()', 'retain'])) {
      return { leaves: true, fails: 'throws', changes: false, what: 'the function `useLazyQuery` returns, which rejects on an error' };
    }
    if (major == null || major < 4) return null;
    if (trail.length === 3 && (trail[0] === 'useApolloClient' || trail[0] === 'ApolloClient') && trail[1] === '()' && (trail[2] === 'query' || trail[2] === 'mutate')) {
      return { leaves: true, fails: 'throws', changes: trail[2] === 'query' ? false : null };
    }
    return null;
  },
  // https://tanstack.com/query/latest/docs/framework/react/guides/mutations : "Use `mutateAsync` instead of `mutate`
  // to get a promise which will resolve on success or throw on an error."
  '@tanstack/react-query'(trail) {
    return same(trail, ['useMutation', '()', 'mutateAsync']) ? { leaves: true, fails: 'throws', changes: null, what: 'the `mutateAsync` of `useMutation`, which throws on an error' } : null;
  },
  // https://trpc.io/docs/client/react/useMutation : "The hooks provided by `@trpc/react-query` are a thin wrapper around
  // @tanstack/react-query." So the `mutateAsync` of `trpc.<path>.useMutation()` is TanStack Query's (the row above) and
  // throws on an error. The path between `createTRPCReact()` and `useMutation` is the app's own router.
  '@trpc/react-query'(trail) {
    const n = trail.length;
    return n >= 6 && same(trail.slice(0, 2), ['createTRPCReact', '()']) && same(trail.slice(n - 3), ['useMutation', '()', 'mutateAsync'])
      ? { leaves: true, fails: 'throws', changes: null, what: 'the `mutateAsync` of tRPC\'s `useMutation`, which throws on an error' } : null;
  },
  // https://supabase.com/docs/reference/javascript/initializing : `createClient` from '@supabase/supabase-js'.
  // https://supabase.com/docs/reference/javascript/select and …/insert : every example reads the failure from the
  // answer, `const { data, error } = await supabase.from(…).select()`. With `throwOnError` it is left unknown.
  '@supabase/supabase-js'(trail) {
    if (!same(trail.slice(0, 4), ['createClient', '()', 'from', '()']) || trail.includes('throwOnError')) return null;
    const verbs = trail.slice(4).filter(x => x !== '()');
    if (!verbs.length || !['select', 'insert', 'update', 'upsert', 'delete'].includes(verbs[0])) return null;
    return { leaves: true, fails: 'value', changes: verbs[0] === 'insert' };
  },
  // https://nodejs.org/api/fs.html#promises-api : "The fs/promises API provides asynchronous file system methods that
  // return promises"; its example catches the failure of an awaited call.
  'node:fs/promises'(trail) {
    return trail.length === 1 && /^[a-z]/.test(trail[0]) ? { leaves: true, fails: 'throws', changes: null } : null;
  },
  'node:fs'(trail) {
    return trail.length === 2 && trail[0] === 'promises' ? PACKAGES['node:fs/promises'](trail.slice(1), {}, null) : null;
  },
};

/** @param {string[]} trail @param {Call} call @returns {Known | null} */
function platform(trail, call) {
  const t = ['window', 'globalThis', 'self'].includes(trail[0]) ? trail.slice(1) : trail;
  // https://developer.mozilla.org/en-US/docs/Web/API/Window/fetch : "A fetch() promise only rejects when the request
  // fails, for example, because of a badly-formed request URL or a network error"; it "does not reject if the server
  // responds with HTTP status codes that indicate errors". Any method but GET counts as a change, as before.
  if (same(t, ['fetch'])) return { leaves: true, fails: 'throws', changes: call.method == null ? false : call.method === '?' ? null : call.method !== 'GET' };
  // The language's own values work in the page and take no input from outside it: `Object.keys(x).every(…)`.
  // https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects ("Fundamental objects", "Numbers and
  // dates", "Structured data")
  if (['Object', 'Array', 'JSON', 'Math', 'Number', 'String', 'Boolean'].includes(t[0]) && t.length > 1) return { leaves: false, fails: 'never', changes: false };
  // `import(…)` loads a module over the network: kept as it was read before this table (spec 21).
  if (same(t, ['import'])) return { leaves: true, fails: 'throws', changes: false };
  return null;
}

/**
 * @param {{ pkg: string | null, sub: string, trail: string[] }} loc @param {Call} call
 * @param {(pkg: string) => number | null} major the package's major version as this project asks for it
 * @returns {Known | null}
 */
export function clientFact(loc, call, major) {
  if (loc.pkg == null) return platform(loc.trail, call);
  const trail = loc.trail[0] === 'default' ? loc.trail.slice(1) : loc.trail;
  const key = loc.pkg === '@apollo/client' || !loc.sub ? loc.pkg : `${loc.pkg}/${loc.sub}`;
  const row = Object.hasOwn(PACKAGES, key) ? PACKAGES[key] : null;
  return row ? row(trail, call, major(loc.pkg)) : null;
}
