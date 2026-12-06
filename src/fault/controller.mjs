// @ts-check
// The network side of `sm fault` (spec 23.2, 23.3): every request the page makes is answered here, in Node, from the
// plan's routes or from a folder of built files. Nothing leaves the machine. A probe arms one fault; the answers a
// fault holds back are kept as promises here, where no race inside the page can reach them.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import picomatch from 'picomatch';

/**
 * @typedef {{ match: string, op?: string, vars?: Record<string, unknown>, query?: Record<string, string>, status?: number, json?: unknown, body?: string, headers?: Record<string, string>, delayMs?: number }} Route
 * @typedef {{ kind: 'fail-once' | 'slow' | 'reverse-order' | 'double-trigger', endpoint?: string, status?: number, transport?: 'http' | 'abort', delayMs?: number, after?: 'response', times?: number }} Fault
 * @typedef {{ seq: number, method: string, url: string, endpoint: string, path: string, op: string | null, mutation: boolean, bodyHash: string, idempotencyKey: string | null,
 *   armed: boolean, status: number | 'aborted' | null, held: boolean, faulted: boolean, answer: unknown, tStart: number, tEnd: number | null }} Recorded
 */

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.map': 'application/json', '.ico': 'image/x-icon', '.woff2': 'font/woff2' };
const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/**
 * `GET /orgs/:id/invoices`: the method and the path, with numbers and ids replaced, so two calls for different rows are one
 * endpoint. A GraphQL request adds its operation, `POST /graphql CreateOneTask`, so one path is as many endpoints as it has operations.
 * @param {string} method @param {string} pathname @param {string | null} [op]
 */
export function endpointKey(method, pathname, op = null) {
  return `${method} ${pathname.split('/').map(s => (/^\d+$/.test(s) || /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(s) ? ':id' : s)).join('/')}${op ? ` ${op}` : ''}`;
}

/**
 * The operations a GraphQL document defines, in order: `[{ type: 'query', name: 'Tasks' }]`. Only what stands outside every
 * brace is read, so a field called `query` or a word in a string is not an operation. A document that opens with `{` is one
 * unnamed query.
 * @param {string} doc @returns {{ type: 'query' | 'mutation' | 'subscription', name: string | null }[]}
 */
export function graphqlOperations(doc) {
  /** @type {{ type: 'query' | 'mutation' | 'subscription', name: string | null }[]} */
  const ops = [];
  let depth = 0, shorthand = true;   // `shorthand`: the next `{` outside every brace opens an unnamed query
  for (let i = 0; i < doc.length;) {
    const c = doc[i];
    if (c === '#') { while (i < doc.length && doc[i] !== '\n') i++; continue; }
    if (c === '"') {
      const block = doc.startsWith('"""', i);
      i += block ? 3 : 1;
      while (i < doc.length && !(block ? doc.startsWith('"""', i) : doc[i] === '"')) i += doc[i] === '\\' ? 2 : 1;
      i += block ? 3 : 1;
      continue;
    }
    if (c === '{') { if (depth === 0 && shorthand) ops.push({ type: 'query', name: null }); depth++; i++; continue; }
    if (c === '}') { depth--; if (depth === 0) shorthand = true; i++; continue; }
    const word = depth === 0 ? /^[A-Za-z_]\w*/.exec(doc.slice(i, i + 80))?.[0] : null;
    if (word) {
      i += word.length;
      if (word === 'query' || word === 'mutation' || word === 'subscription') {
        const name = /^\s*([A-Za-z_]\w*)/.exec(doc.slice(i, i + 200))?.[1] ?? null;
        ops.push({ type: word, name });
        shorthand = false;
      } else if (word === 'fragment') shorthand = false;
      continue;
    }
    i++;
  }
  return ops;
}

/**
 * What a request body says when it is one GraphQL operation (spec 23.9): its name (`operationName`, else the first named
 * operation in `query`), its kind, and its variables. `batch` when the body is an array of them; null for any other body.
 * A body with a name and no query text (a persisted query) has no kind: `type` is null.
 * @param {string | null | undefined} body
 * @returns {{ op: string | null, type: 'query' | 'mutation' | 'subscription' | null, vars: Record<string, unknown>, batch: boolean } | null}
 */
export function graphqlOf(body) {
  if (!body || !/^\s*[[{]/.test(body)) return null;
  let parsed;
  try { parsed = JSON.parse(body); } catch { return null; }
  /** @param {any} b */
  const one = b => {
    if (!b || typeof b !== 'object' || Array.isArray(b)) return null;
    const hasQuery = typeof b.query === 'string', named = typeof b.operationName === 'string' && b.operationName !== '';
    if (!hasQuery && !(named && ('variables' in b || 'extensions' in b))) return null;
    const ops = hasQuery ? graphqlOperations(b.query) : [];
    if (hasQuery && !ops.length) return null;   // `{ "query": "shoes" }` is a search, not a document
    const op = named ? b.operationName : ops.find(o => o.name)?.name ?? null;
    const type = (ops.find(o => o.name === op) ?? ops[0])?.type ?? null;
    return { op, type, vars: b.variables && typeof b.variables === 'object' ? b.variables : {}, batch: false };
  };
  if (Array.isArray(parsed)) {
    const all = parsed.map(one);
    if (!all.length || all.some(g => !g)) return null;
    return { op: null, type: all.some(g => g?.type === 'mutation') ? 'mutation' : all.every(g => g?.type) ? 'query' : null, vars: {}, batch: true };
  }
  return one(parsed);
}

/** True when every variable a route gives is in the request, deep-equal. @param {unknown} want @param {unknown} got @returns {boolean} */
function deepEqual(want, got) {
  if (want === got) return true;
  if (!want || !got || typeof want !== 'object' || typeof got !== 'object' || Array.isArray(want) !== Array.isArray(got)) return false;
  const a = Object.keys(want), b = Object.keys(got);
  return a.length === b.length && a.every(k => deepEqual(/** @type {any} */ (want)[k], /** @type {any} */ (got)[k]));
}

/** A hash of a request body that two presses of one button share: keys sorted, random ids and clock times replaced. @param {string | null} body */
export function bodyHash(body) {
  let text = body ?? '';
  try {
    const sort = (/** @type {any} */ v) => (Array.isArray(v) ? v.map(sort) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sort(v[k])])) : v);
    text = JSON.stringify(sort(JSON.parse(text)));
  } catch { /* not JSON: hash it as it is */ }
  return createHash('sha256').update(text.replace(UUID, '<UUID>').replace(/\b\d{13}\b/g, '<TS>')).digest('hex').slice(0, 12);
}

/**
 * @param {{ origin: string, dir?: string | null, routes: Route[] }} options `dir`: built files served for the page's own origin; without it the
 *   page's own origin goes to the local server that is already running.
 */
export function createController({ origin, dir = null, routes }) {
  const compiled = routes.map(r => {
    const [method, ...rest] = r.match.trim().split(/\s+/);
    const glob = rest.length ? rest.join(' ') : method;
    // a `match` may carry the operation after the path, as an endpoint key does: `POST /graphql CreateOneTask`
    const [path, opInMatch] = glob.split(' ');
    const op = r.op ?? opInMatch ?? null;
    return { route: r, method: rest.length ? method.toUpperCase() : null, is: picomatch(path, { dot: true }), op,
      group: JSON.stringify([rest.length ? method.toUpperCase() : null, path, op, r.query ?? null]) };
  });
  /** How many requests each group of routes with one match and op (and no `vars`) has answered. @type {Map<string, number>} */
  const answered = new Map();
  /** @type {Recorded[]} */
  const records = [];
  /** @type {string[]} */
  const unmatched = [];
  /** @type {Fault | null} */
  let fault = null;
  let armed = false;
  /** Requests being answered that no fault holds, with when each began. @type {Set<{ t: number }>} */
  const open = new Set();
  let armedAt = Infinity;
  /** The endpoints the page asked for before the trigger: its own loading and polling (23.4). @type {Set<string>} */
  const before = new Set();
  /** A request out for this long is a stream or a long poll: it is not waited for. */
  const STREAM_MS = 5000;
  /** True for a request that began at `t` and is still worth waiting for: not a stream, and not one that was already out when the trigger began. @param {number} t */
  const waitedFor = t => (armed ? t >= armedAt : true) && Date.now() - t < STREAM_MS;
  let lastActivity = Date.now();
  let slowed = false;
  /** How many times `fail-once` has failed each endpoint: it fails `times` in a row (1), then the endpoint answers. @type {Map<string, number>} */
  const failed = new Map();
  // Every request sm answers or passes to the page's own server, with when it began (23.4). A request sm refuses (no
  // route has it) is not here: an app sends those again for ever, and nothing will come of them.
  /** @type {Map<import('playwright').Request, number>} */
  const flying = new Map();
  let started = 0;
  let lastRequest = Date.now();
  /** @type {{ record: Recorded, release: () => void }[]} */
  let held = [];
  /** @type {(() => void)[]} */
  let heldWaiters = [];
  /** The delays still running. @type {Set<() => void>} */
  const waits = new Set();

  /**
   * The route that answers a request (spec 23.9). Among the routes its method, path, query and operation fit: the first
   * whose `vars` are all in the request; else the first with no `vars`, and when several of those share its match and op
   * they answer in order, one per request, the last one again after that. `peek` (a preflight) takes no turn.
   * @param {URL} url @param {string} method @param {ReturnType<typeof graphqlOf>} gql @param {boolean} [peek]
   */
  const routeFor = (url, method, gql, peek = false) => {
    const fits = compiled.filter(c => (!c.method || c.method === method) && c.is(url.pathname)
      && Object.entries(c.route.query ?? {}).every(([k, v]) => url.searchParams.get(k) === v));
    if (peek) return fits[0]?.route;
    // a route with an `op` or `vars` answers one operation: never a batch, never a body that is not GraphQL
    const ok = fits.filter(c => (c.op === null || (!gql?.batch && gql?.op === c.op)) && (!c.route.vars || (gql && !gql.batch)));
    const byVars = ok.find(c => c.route.vars && Object.entries(c.route.vars).every(([k, v]) => deepEqual(v, gql?.vars[k])));
    if (byVars) return byVars.route;
    const first = ok.find(c => !c.route.vars);
    if (!first) return undefined;
    const turns = ok.filter(c => !c.route.vars && c.group === first.group);
    const n = answered.get(first.group) ?? 0;
    answered.set(first.group, n + 1);
    return turns[Math.min(n, turns.length - 1)].route;
  };

  /** A probe's `endpoint` names one operation (`POST /graphql CreateOneTask`) or every request to the path (`POST /graphql`). @param {Recorded} record */
  const targets = record => !fault?.endpoint || fault.endpoint === record.endpoint || fault.endpoint === record.path;

  /** @param {import('playwright').Route} route */
  async function handle(route) {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const headers = request.headers();
    // An API on another origin is answered with the headers a browser asks for, credentials included, so the app's own fetch wrapper runs as written.
    const cors = { 'access-control-allow-origin': headers.origin ?? '*', 'access-control-allow-credentials': 'true',
      'access-control-allow-headers': headers['access-control-request-headers'] ?? '*', 'access-control-allow-methods': headers['access-control-request-method'] ?? '*' };
    const gql = method === 'OPTIONS' || method === 'GET' ? null : graphqlOf(request.postData());
    const found = method === 'OPTIONS' ? routeFor(url, headers['access-control-request-method'] ?? 'GET', null, true) : routeFor(url, method, gql);
    if (!found) {
      if (url.origin === origin && dir) {
        const file = join(dir, normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, ''));
        const path = existsSync(file) && statSync(file).isDirectory() ? join(file, 'index.html') : file;
        if (existsSync(path)) { flying.set(request, Date.now()); started++; lastRequest = Date.now(); }
        if (existsSync(path)) return route.fulfill({ status: 200, contentType: TYPES[/** @type {keyof typeof TYPES} */ (extname(path))] ?? 'application/octet-stream', body: readFileSync(path) });
      } else if (url.origin === origin) {
        const key = endpointKey(method, url.pathname, gql?.op);
        if (!armed) before.add(key);
        if (!before.has(key)) { flying.set(request, Date.now()); started++; lastRequest = Date.now(); }
        return route.continue();
      }
      if (!url.pathname.endsWith('/favicon.ico')) unmatched.push(`${method} ${url.origin === origin ? '' : url.origin}${url.pathname}${gql?.op ? ` ${gql.op}` : gql?.batch ? ' (a GraphQL batch)' : ''}`);
      return route.abort('failed');
    }
    // After the trigger a request restarts the wait only when it is new: to an endpoint the page had not asked for before
    // (its loading and polling had), or to the one the fault is for.
    const key = endpointKey(method, url.pathname, gql?.op);
    if (!armed) before.add(key);
    const own = !before.has(key) || failed.has(key) || (!!fault?.endpoint && (fault.endpoint === key || fault.endpoint === endpointKey(method, url.pathname)));
    if (method !== 'OPTIONS' && own) { flying.set(request, Date.now()); started++; lastRequest = Date.now(); }
    if (method === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    /** @type {Recorded} */
    const record = {
      seq: records.length + 1, method, url: url.pathname + url.search, endpoint: endpointKey(method, url.pathname, gql?.op), path: endpointKey(method, url.pathname), op: gql?.op ?? null,
      // a GraphQL request changes something only when its operation is a mutation; with no query text to read, the method decides
      mutation: gql?.type ? gql.type === 'mutation' : MUTATING.has(method),
      bodyHash: bodyHash(request.postData()), idempotencyKey: headers['idempotency-key'] ?? headers['x-idempotency-key'] ?? null,
      armed, status: null, held: false, faulted: false, answer: found.json ?? found.body ?? null, tStart: Date.now(), tEnd: null,
    };
    records.push(record);
    lastActivity = Date.now();
    const answer = async () => {
      record.status = found.status ?? 200;
      record.tEnd = lastActivity = Date.now();
      await route.fulfill({
        status: record.status,
        headers: { ...cors, 'content-type': found.json !== undefined ? 'application/json' : 'text/plain', ...found.headers },
        body: found.json !== undefined ? JSON.stringify(found.json) : found.body ?? '',
      }).catch(() => {});
    };
    /** Ends early when the run is over (`dispose`), so a route that answers in a minute does not keep the command alive. @param {number} ms */
    const sleep = ms => new Promise(done => { const wake = () => { clearTimeout(timer); waits.delete(wake); done(undefined); }; const timer = setTimeout(wake, ms); waits.add(wake); });
    /** Keeps the answer back until `release()`. */
    const hold = async () => {
      record.held = true;
      await new Promise(release => {
        held.push({ record, release: () => release(undefined) });
        for (const wake of heldWaiters.splice(0)) wake();
      });
    };

    const hit = armed && fault && targets(record);
    if (hit && fault?.kind === 'fail-once' && (failed.get(record.endpoint) ?? 0) < (fault.times ?? 1)) {
      failed.set(record.endpoint, (failed.get(record.endpoint) ?? 0) + 1);
      record.faulted = true;
      if (!own) { flying.set(request, Date.now()); started++; lastRequest = Date.now(); }
      record.tEnd = lastActivity = Date.now();
      if (fault.transport === 'abort') { record.status = 'aborted'; return route.abort('failed').catch(() => {}); }
      record.status = fault.status ?? 500;
      return route.fulfill({ status: record.status, headers: cors, contentType: 'application/json', body: JSON.stringify({ error: 'sm_fault_injected', message: 'Injected 500' }) }).catch(() => {});
    }
    if (hit && fault?.kind === 'reverse-order' && !held.length && !records.some(r => r !== record && r.faulted)) { record.faulted = true; await hold(); return answer(); }
    if (hit && fault?.kind === 'double-trigger' && record.mutation) {
      record.faulted = true;
      if (fault.after !== 'response') { await hold(); return answer(); }   // `after: response`: the first answer goes straight back, the second press comes after it
    }
    const mine = { t: record.tStart };
    open.add(mine);
    try {
      if (hit && fault?.kind === 'slow' && !slowed) { slowed = record.faulted = true; await sleep(fault.delayMs ?? 1200); }
      if (found.delayMs) await sleep(found.delayMs);
      await answer();
    } finally { open.delete(mine); }
  }

  return {
    records, unmatched,
    /** @param {import('playwright').BrowserContext} context */
    attach: context => {
      const done = (/** @type {import('playwright').Request} */ r) => { if (flying.delete(r)) lastRequest = Date.now(); };
      context.on('requestfinished', done);
      context.on('requestfailed', done);
      return context.route('**/*', handle);
    },
    /** How many requests the page has started that are waited for. */
    started: () => started,
    /** True when no request that is waited for is in flight and none has started or ended for `quietMs`. @param {number} quietMs */
    netQuiet: quietMs => ![...flying.values()].some(waitedFor) && Date.now() - lastRequest >= quietMs,
    /** From here on requests count as the trigger's, and `f` (when given) is applied to them. @param {Fault | null} f */
    arm(f) { armed = true; armedAt = Date.now(); fault = f; },
    /** Ends every delay that is still running: the run is over. */
    dispose() { for (const wake of [...waits]) wake(); },
    /** Lets every held answer go, oldest first. */
    release() { for (const h of held.splice(0)) h.release(); },
    /** True when no answer is on its way (held ones aside) and none has been for `quietMs`. @param {number} quietMs */
    quiet: quietMs => ![...open].some(o => waitedFor(o.t)) && Date.now() - lastActivity >= quietMs,
    heldCount: () => held.length,
    /** Resolves true once a fault holds a request, false after `ms`. @param {number} ms */
    waitHeld: ms => (held.length ? Promise.resolve(true) : new Promise(done => {
      const timer = setTimeout(() => done(false), ms);
      heldWaiters.push(() => { clearTimeout(timer); done(true); });
    })),
  };
}
