// @ts-check
// The scrubber (spec 23.8): what a recording of real answers must lose before it is written to a plan that is
// committed. Headers that carry who you are are dropped. A field named like a secret loses its value. A value that
// looks like a secret (a JWT, an API key, an email, a private key) is replaced wherever it stands: in JSON, in a text
// body, in a query, in a path. What replaces it has the same type, so the page reads the answer as before.
// `leaksIn` is the check after: it lists every secret-like value still there. React Plumber's recorder runs both
// before anything touches the disk.

/**
 * @typedef {import('./controller.mjs').Route} Route
 * @typedef {{ routes: number, headersDropped: number, fieldsRedacted: number, valuesRedacted: Record<string, number>, queryDropped: number }} Receipt
 */

export const REDACTED = '<redacted>';
export const EMAIL = 'someone@example.com';

/** A header that says who is asking, or lets the next request be them. */
const HEADER = /^(?:authorization|proxy-authorization|cookie|set-cookie|www-authenticate)$|secret|token|key|session|auth|passw|credential|signature|csrf|xsrf/i;
/** The words of a field name (`accessToken`, `api_key`, `X-Auth`) that make its value a secret. */
const SECRET_WORDS = new Set(['password', 'passwd', 'pass', 'pwd', 'passphrase', 'secret', 'token', 'jwt', 'key', 'apikey', 'credential', 'credentials', 'authorization', 'auth',
  'cookie', 'session', 'sessionid', 'sid', 'signature', 'sig', 'otp', 'pin', 'ssn', 'cvv', 'cvc', 'cardnumber', 'iban', 'bearer', 'private', 'salt', 'nonce', 'csrf', 'xsrf']);
/** @param {string} name */
export const secretName = name => String(name).replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).some(w => SECRET_WORDS.has(w));

// Each pattern is a kind of value that is a secret whatever field holds it. Order matters: a JWT is also a long token.
/** @type {[string, RegExp, string][]} */
const VALUES = [
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, REDACTED],
  ['jwt', /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]*/g, REDACTED],
  ['bearer', /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, REDACTED],
  ['api key', /\b(?:sk|pk|rk)[-_](?:live|test|proj|ant)?[-_]?[A-Za-z0-9_-]{16,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}|\bxox[abeprs]-[A-Za-z0-9-]{10,}|\b(?:AKIA|ASIA)[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{30,}|\bya29\.[0-9A-Za-z_-]{20,}|\bnpm_[A-Za-z0-9]{30,}|\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}|\bwhsec_[A-Za-z0-9]{16,}|\bglpat-[A-Za-z0-9_-]{16,}/g, REDACTED],
  ['url password', /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/:@"']+:[^\s/@"']+@/gi, '$1'],
  ['email', /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g, EMAIL],
  // 32 or more hex digits, or 40 or more characters of one unbroken run with letters and digits: a key, a hash, a session
  ['long token', /\b[0-9a-f]{32,}\b|\b(?=[A-Za-z0-9_+/=-]*[0-9])(?=[A-Za-z0-9_+/=-]*[a-z])(?=[A-Za-z0-9_+/=-]*[A-Z])[A-Za-z0-9_+/=-]{40,}/g, REDACTED],
];

/** @returns {Receipt} */
export const emptyReceipt = () => ({ routes: 0, headersDropped: 0, fieldsRedacted: 0, valuesRedacted: {}, queryDropped: 0 });

/** A text with every secret-like value replaced. @param {string} text @param {Receipt} [receipt] */
export function scrubText(text, receipt) {
  let out = String(text);
  for (const [kind, pattern, to] of VALUES) {
    out = out.replace(pattern, found => {
      if (found === EMAIL) return found;
      if (receipt) receipt.valuesRedacted[kind] = (receipt.valuesRedacted[kind] ?? 0) + 1;
      return to.replace('$1', /^([a-z][a-z0-9+.-]*:\/\/)/i.exec(found)?.[1] ?? '');
    });
  }
  return out;
}

/** A value of the same type with nothing of the original in it. @param {unknown} v @returns {unknown} */
const blank = v => (typeof v === 'string' ? REDACTED : typeof v === 'number' ? 0 : Array.isArray(v) ? v.map(blank) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, blank(x)])) : v);

/** JSON with secret-named fields blanked and secret-like values replaced. @param {unknown} value @param {Receipt} [receipt] @returns {unknown} */
export function scrubJson(value, receipt) {
  if (typeof value === 'string') {
    // a string that is itself JSON (a body kept as text, a token wrapped twice) is scrubbed as JSON
    if (/^\s*[[{]/.test(value)) { try { return JSON.stringify(scrubJson(JSON.parse(value), receipt)); } catch { /* text */ } }
    return scrubText(value, receipt);
  }
  if (Array.isArray(value)) return value.map(v => scrubJson(v, receipt));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => {
      if (secretName(k) && v !== null && typeof v !== 'boolean') { if (receipt) receipt.fieldsRedacted++; return [k, blank(v)]; }
      return [scrubText(k), scrubJson(v, receipt)];
    }));
  }
  return value;
}

/** Headers with the ones that carry who you are gone. @param {Record<string, string> | undefined} headers @param {Receipt} [receipt] */
export function scrubHeaders(headers, receipt) {
  /** @type {Record<string, string>} */
  const kept = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (HEADER.test(name)) { if (receipt) receipt.headersDropped++; continue; }
    kept[name] = scrubText(String(value), receipt);
  }
  return kept;
}

/** One route of a plan, safe to commit. @param {Route} route @param {Receipt} [receipt] @returns {Route} */
export function scrubRoute(route, receipt = emptyReceipt()) {
  receipt.routes++;
  /** @type {Route} */
  const out = { ...route };
  // a secret in the path (a reset link's token, an email) becomes a glob: the route still answers that address
  const [method, ...rest] = String(route.match).trim().split(/\s+/);
  const path = (rest.length ? rest.join(' ') : method).split('/').map(part => { let safe = part; try { safe = decodeURIComponent(part); } catch { /* as it is */ } return scrubText(safe) === safe ? part : '*'; }).join('/');
  if (path !== (rest.length ? rest.join(' ') : method)) receipt.valuesRedacted.path = (receipt.valuesRedacted.path ?? 0) + 1;
  out.match = rest.length ? `${method} ${path}` : path;
  if (route.query) {
    // a query value that is a secret cannot narrow the route: the narrowing is dropped, the route answers any value
    const query = Object.fromEntries(Object.entries(route.query).filter(([k, v]) => {
      const safe = !secretName(k) && scrubText(String(v)) === String(v) && scrubText(k) === k;
      if (!safe) receipt.queryDropped++;
      return safe;
    }));
    if (Object.keys(query).length) out.query = query; else delete out.query;
  }
  if (route.headers) { const headers = scrubHeaders(route.headers, receipt); if (Object.keys(headers).length) out.headers = headers; else delete out.headers; }
  if (route.json !== undefined) out.json = scrubJson(route.json, receipt);
  if (route.body !== undefined) out.body = /** @type {string} */ (scrubJson(String(route.body), receipt));
  return out;
}

/** @param {Route[]} routes @returns {{ routes: Route[], receipt: Receipt }} */
export function scrubRoutes(routes) {
  const receipt = emptyReceipt();
  return { routes: routes.map(r => scrubRoute(r, receipt)), receipt };
}

/** A whole plan: its routes, and the words its probes type. @param {any} plan @returns {{ plan: any, receipt: Receipt }} */
export function scrubPlan(plan) {
  const { routes, receipt } = scrubRoutes(plan.routes ?? []);
  /** @param {any[]} [steps] */
  const steps = steps => steps?.map(s => (typeof s?.value === 'string' ? { ...s, value: /pass|secret|token/i.test(String(s.fill ?? s.type ?? '')) ? (receipt.fieldsRedacted++, REDACTED) : scrubText(s.value, receipt) } : s));
  const probes = plan.probes?.map((/** @type {any} */ p) => ({ ...p, ...(p.prep ? { prep: steps(p.prep) } : {}), ...(p.trigger ? { trigger: steps(p.trigger) } : {}) }));
  return { plan: { ...plan, routes, ...(probes ? { probes } : {}) }, receipt };
}

/** Every secret-like value still in `value`, as `kind: the first characters`. Empty when it is safe to write. @param {unknown} value @returns {string[]} */
export function leaksIn(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value) ?? '';
  /** @type {string[]} */
  const found = [];
  for (const [kind, pattern] of VALUES) for (const m of text.matchAll(pattern)) if (m[0] !== EMAIL) found.push(`${kind}: ${m[0].slice(0, 6)}…`);
  /** @param {unknown} v @param {string} at */
  const walk = (v, at) => {
    if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${at}[${i}]`));
    else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) {
        if (at.endsWith('.headers') && HEADER.test(k)) found.push(`header: ${at}.${k}`);
        else if (secretName(k) && JSON.stringify(x) !== JSON.stringify(blank(x))) found.push(`field: ${at}.${k}`);
        else walk(x, `${at}.${k}`);
      }
    }
  };
  if (typeof value !== 'string') walk(value, '$');
  return found;
}

/** The receipt as one sentence. @param {Receipt} r */
export function receiptText(r) {
  const values = Object.entries(r.valuesRedacted).map(([kind, n]) => `${n} ${kind}${n > 1 && !kind.endsWith('s') ? 's' : ''}`);
  const parts = [r.headersDropped && `${r.headersDropped} header${r.headersDropped > 1 ? 's' : ''} dropped`, r.fieldsRedacted && `${r.fieldsRedacted} secret field${r.fieldsRedacted > 1 ? 's' : ''} blanked`,
    values.length && `${values.join(', ')} replaced`, r.queryDropped && `${r.queryDropped} query value${r.queryDropped > 1 ? 's' : ''} dropped`].filter(Boolean);
  return `${r.routes} answer${r.routes === 1 ? '' : 's'} scrubbed${parts.length ? `: ${parts.join(', ')}` : ', nothing secret found'}.`;
}
