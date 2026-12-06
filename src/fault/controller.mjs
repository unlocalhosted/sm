// @ts-check
// The network side of `sm fault` (spec 23.2, 23.3): every request the page makes is answered here, in Node, from the
// plan's routes or from a folder of built files. Nothing leaves the machine. A probe arms one fault; the answers a
// fault holds back are kept as promises here, where no race inside the page can reach them.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import picomatch from 'picomatch';

/**
 * @typedef {{ match: string, query?: Record<string, string>, status?: number, json?: unknown, body?: string, headers?: Record<string, string>, delayMs?: number }} Route
 * @typedef {{ kind: 'fail-once' | 'slow' | 'reverse-order' | 'double-trigger', endpoint?: string, status?: number, transport?: 'http' | 'abort', delayMs?: number, after?: 'response' }} Fault
 * @typedef {{ seq: number, method: string, url: string, endpoint: string, mutation: boolean, bodyHash: string, idempotencyKey: string | null,
 *   armed: boolean, status: number | 'aborted' | null, held: boolean, faulted: boolean, answer: unknown, tStart: number, tEnd: number | null }} Recorded
 */

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.map': 'application/json', '.ico': 'image/x-icon', '.woff2': 'font/woff2' };
const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** `GET /orgs/:id/invoices`: the method and the path, with numbers and ids replaced, so two calls for different rows are one endpoint. @param {string} method @param {string} pathname */
export function endpointKey(method, pathname) {
  return `${method} ${pathname.split('/').map(s => (/^\d+$/.test(s) || /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(s) ? ':id' : s)).join('/')}`;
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
    return { route: r, method: rest.length ? method.toUpperCase() : null, is: picomatch(glob, { dot: true }) };
  });
  /** @type {Recorded[]} */
  const records = [];
  /** @type {string[]} */
  const unmatched = [];
  /** @type {Fault | null} */
  let fault = null;
  let armed = false;
  let open = 0;            // requests being answered that no fault holds
  let lastActivity = Date.now();
  let slowed = false;
  /** @type {{ record: Recorded, release: () => void }[]} */
  let held = [];
  /** @type {(() => void)[]} */
  let heldWaiters = [];

  /** @param {URL} url @param {string} method */
  const routeFor = (url, method) => compiled.find(c => (!c.method || c.method === method) && c.is(url.pathname)
    && Object.entries(c.route.query ?? {}).every(([k, v]) => url.searchParams.get(k) === v))?.route;

  /** @param {Recorded} record */
  const targets = record => !fault?.endpoint || fault.endpoint === record.endpoint;

  /** @param {import('playwright').Route} route */
  async function handle(route) {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const headers = request.headers();
    // An API on another origin is answered with the headers a browser asks for, credentials included, so the app's own fetch wrapper runs as written.
    const cors = { 'access-control-allow-origin': headers.origin ?? '*', 'access-control-allow-credentials': 'true',
      'access-control-allow-headers': headers['access-control-request-headers'] ?? '*', 'access-control-allow-methods': headers['access-control-request-method'] ?? '*' };
    const found = routeFor(url, method === 'OPTIONS' ? headers['access-control-request-method'] ?? 'GET' : method);
    if (!found) {
      if (url.origin === origin && dir) {
        const file = join(dir, normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, ''));
        const path = existsSync(file) && statSync(file).isDirectory() ? join(file, 'index.html') : file;
        if (existsSync(path)) return route.fulfill({ status: 200, contentType: TYPES[/** @type {keyof typeof TYPES} */ (extname(path))] ?? 'application/octet-stream', body: readFileSync(path) });
      } else if (url.origin === origin) return route.continue();
      if (!url.pathname.endsWith('/favicon.ico')) unmatched.push(`${method} ${url.origin === origin ? '' : url.origin}${url.pathname}`);
      return route.abort('failed');
    }
    if (method === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    /** @type {Recorded} */
    const record = {
      seq: records.length + 1, method, url: url.pathname + url.search, endpoint: endpointKey(method, url.pathname), mutation: MUTATING.has(method),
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
    /** @param {number} ms */
    const sleep = ms => new Promise(done => setTimeout(done, ms));
    /** Keeps the answer back until `release()`. */
    const hold = async () => {
      record.held = true;
      await new Promise(release => {
        held.push({ record, release: () => release(undefined) });
        for (const wake of heldWaiters.splice(0)) wake();
      });
    };

    const hit = armed && fault && targets(record);
    if (hit && fault?.kind === 'fail-once') {
      record.faulted = true;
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
    open++;
    try {
      if (hit && fault?.kind === 'slow' && !slowed) { slowed = record.faulted = true; await sleep(fault.delayMs ?? 1200); }
      if (found.delayMs) await sleep(found.delayMs);
      await answer();
    } finally { open--; }
  }

  return {
    records, unmatched,
    /** @param {import('playwright').BrowserContext} context */
    attach: context => context.route('**/*', handle),
    /** From here on requests count as the trigger's, and `f` (when given) is applied to them. @param {Fault | null} f */
    arm(f) { armed = true; fault = f; },
    /** Lets every held answer go, oldest first. */
    release() { for (const h of held.splice(0)) h.release(); },
    /** True when no answer is on its way (held ones aside) and none has been for `quietMs`. @param {number} quietMs */
    quiet: quietMs => open === 0 && Date.now() - lastActivity >= quietMs,
    heldCount: () => held.length,
    /** Resolves true once a fault holds a request, false after `ms`. @param {number} ms */
    waitHeld: ms => (held.length ? Promise.resolve(true) : new Promise(done => {
      const timer = setTimeout(() => done(false), ms);
      heldWaiters.push(() => { clearTimeout(timer); done(true); });
    })),
  };
}
