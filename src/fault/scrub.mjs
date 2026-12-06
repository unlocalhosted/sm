// @ts-check
// The scrubber (spec 23.8): what a recording of real answers must lose before it is written to a plan that is
// committed. Headers that carry who you are are dropped. A field named for a secret loses its value. A value shaped
// like a secret (a JWT, an API key, an email, a private key, a long random string) is replaced wherever it stands: in
// JSON, in a text body, in a query, in a path. What replaces it has the same type, so the page reads the answer as
// before. A name that only might be a secret (`key`, `cursor`, `id`, `__typename`) is left: the page needs those values
// to draw itself, and a real secret under such a name is still caught by its shape.
// `leaksIn` is the check after: it lists every secret-like value still there. React Plumber's recorder runs both
// before anything touches the disk. Nothing here needs Node: the recorder may run it in the page.

/**
 * @typedef {import('./controller.mjs').Route} Route
 * @typedef {{ routes: number, headersDropped: number, fieldsRedacted: number, valuesRedacted: Record<string, number>, queryDropped: number }} Receipt
 */

export const REDACTED = '<redacted>';
export const EMAIL = 'someone@example.com';

/** A header that says who is asking, or lets the next request be them. */
const HEADER = /^(?:authorization|proxy-authorization|cookie|set-cookie|www-authenticate)$|secret|token|key|session|auth|passw|credential|signature|csrf|xsrf/i;

// A field is a secret by its name only when the name says so outright. Whole names, letters and digits only:
const SECRET_NAMES = new Set(['authorization', 'cookie', 'setcookie', 'password', 'passwd', 'passphrase', 'secret', 'token', 'jwt', 'apikey', 'accesskey',
  'privatekey', 'clientsecret', 'sessionid', 'sid', 'pin', 'otp', 'cvv', 'cvc', 'ssn']);
// ...or a longer name that ends in one of these (`refreshToken`, `login_token`, `newPassword`, `stripeApiKey`):
const SECRET_ENDS = ['token', 'password', 'passwd', 'secret', 'apikey', 'accesskey', 'privatekey', 'sessionid'];
// A token that only says where a list goes on is not a secret, and the page sends it back to get the next page.
const PAGING = /page|next|prev|continu|cursor|sync/;
/** True for `password`, `accessToken`, `refresh_token`, `api_key`, `clientSecret`, `sessionId`. False for `key`, `cursor`, `id`, `__typename`, `nextPageToken`. @param {string} name */
export const secretName = name => {
  const flat = String(name).toLowerCase().replace(/[^a-z0-9]/g, '');
  if (SECRET_NAMES.has(flat)) return true;
  return SECRET_ENDS.some(end => flat.endsWith(end)) && !(flat.endsWith('token') && PAGING.test(flat));
};

/** A short, stable number for a text, as hex. Not Node's crypto: this file also runs in a page. @param {string} text */
function hash6(text) {
  let a = 0xdeadbeef, b = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) { const c = text.charCodeAt(i); a = Math.imul(a ^ c, 2654435761); b = Math.imul(b ^ c, 1597334677); }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  return (a >>> 0).toString(16).padStart(8, '0').slice(0, 6);
}
const FAKE_EMAIL = /^someone(?:\+[0-9a-f]{6})?@example\.com$/;
/** The address that stands for `email`: always the same one for the same address, in any answer and any run, so a row that joins on it still joins. @param {string} email */
export const fakeEmail = email => (FAKE_EMAIL.test(email) ? email : `someone+${hash6(email.toLowerCase())}@example.com`);

/** True when `run` is base64 of a JSON object or list: a pagination cursor, not a key. @param {string} run */
function isCursor(run) {
  try {
    const text = atob(run.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, ''));
    if (!/^\s*[[{]/.test(text)) return false;
    JSON.parse(text);
    return true;
  } catch { return false; }
}
/**
 * True when an unbroken run of 32 or more characters is random enough to be a key or a session: letters and digits
 * mixed through each other, the way no name or slug is. A UUID, a hex id or hash, a cursor and `A_LONG_FLAG_NAME` are not.
 * @param {string} run
 */
function highEntropy(run) {
  // an id inside a longer name (`workspace-<uuid>`) is taken out first: what is left must be 32 long and random by itself
  run = run.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '');
  if (run.length < 32 || /^[0-9a-f]+$/i.test(run)) return false;
  if (!/[a-z]/i.test(run)) return false;
  /** @type {Map<string, number>} */
  const seen = new Map();
  for (const c of run) seen.set(c, (seen.get(c) ?? 0) + 1);
  let bits = 0;
  for (const n of seen.values()) bits -= (n / run.length) * Math.log2(n / run.length);
  if (bits < 3) return false;
  // A name or a slug is made of words: most of its characters stand in runs of four or more letters (`workspaceMemberV2Id`,
  // `a-long-article-slug-2026`), and a digit seldom touches a letter. A random string has neither property.
  // Capitals count as words only between separators (`IS_ENABLED_V2`): base32 is capitals and digits with none.
  const words = run.match(/[_-]/) ? /[A-Z]?[a-z]{4,}|[A-Z]{3,}/g : /[A-Z]?[a-z]{4,}/g;
  const wordy = (run.match(words) ?? []).reduce((n, w) => n + w.length, 0) / run.length;
  const touching = (run.match(/[a-z][0-9]|[0-9][a-z]/gi) ?? []).length;
  if (wordy >= 0.6 && touching < 4) return false;
  if (!/[0-9]/.test(run) && (wordy >= 0.4 || !/[a-z]/.test(run) || !/[A-Z]/.test(run))) return false;   // letters only: a name, unless both cases are mixed through it
  return !isCursor(run);
}

// Each pattern is a kind of value that is a secret whatever field holds it. Order matters: a JWT is also a long token.
// The last part says what stands in its place; a function may answer null to leave what was found.
/** @type {[string, RegExp, string | ((found: string) => string | null)][]} */
const VALUES = [
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, REDACTED],
  ['jwt', /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]*/g, REDACTED],
  // the value after the word has a digit in it: "Basic information" and "Token expired" are prose
  ['bearer', /\b(?:Bearer|Basic|Token)\s+(?=[A-Za-z0-9._~+/=-]*[0-9])[A-Za-z0-9._~+/=-]{8,}/gi, REDACTED],
  ['api key', /\b(?:sk|pk|rk)[-_](?:live|test|proj|ant)?[-_]?[A-Za-z0-9_-]{16,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}|\bxox[abeprs]-[A-Za-z0-9-]{10,}|\b(?:AKIA|ASIA)[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{30,}|\bya29\.[0-9A-Za-z_-]{20,}|\bnpm_[A-Za-z0-9]{30,}|\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}|\bwhsec_[A-Za-z0-9]{16,}|\bglpat-[A-Za-z0-9_-]{16,}/g, REDACTED],
  ['url password', /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/:@"']+:[^\s/@"']+@/gi, found => /^([a-z][a-z0-9+.-]*:\/\/)/i.exec(found)?.[1] ?? ''],
  ['email', /[A-Za-z0-9._+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g, found => (FAKE_EMAIL.test(found) ? null : fakeEmail(found))],
  ['long token', /[A-Za-z0-9_+/=-]{32,}/g, found => (highEntropy(found) ? REDACTED : null)],
];

/** Every secret-like value in a text: its kind, what was found, what stands in its place. @param {string} text @param {(kind: string, found: string) => void} [each] @returns {string} the text with each one replaced */
function replaceSecrets(text, each) {
  let out = String(text);
  for (const [kind, pattern, to] of VALUES) {
    out = out.replace(pattern, found => {
      const put = typeof to === 'string' ? to : to(found);
      if (put === null || put === found) return found;
      each?.(kind, found);
      return put;
    });
  }
  return out;
}

/** @returns {Receipt} */
export const emptyReceipt = () => ({ routes: 0, headersDropped: 0, fieldsRedacted: 0, valuesRedacted: {}, queryDropped: 0 });

/** A text with every secret-like value replaced. @param {string} text @param {Receipt} [receipt] */
export function scrubText(text, receipt) {
  return replaceSecrets(text, kind => { if (receipt) receipt.valuesRedacted[kind] = (receipt.valuesRedacted[kind] ?? 0) + 1; });
}

/**
 * The value of a field named for a secret, with nothing of the original in it and the same type: a text is
 * `<redacted>`, a number 0. An object under such a name (`accessToken: { token, expiresAt }`) is scrubbed field by
 * field, so the date beside the token is still a date.
 * @param {unknown} v @param {Receipt} [receipt] @returns {unknown}
 */
function blank(v, receipt) {
  if (typeof v === 'string') { if (v !== REDACTED && receipt) receipt.fieldsRedacted++; return REDACTED; }
  if (typeof v === 'number') { if (v !== 0 && receipt) receipt.fieldsRedacted++; return 0; }
  if (Array.isArray(v)) return v.map(x => blank(x, receipt));
  return scrubJson(v, receipt);
}

/** JSON with secret-named fields blanked and secret-like values replaced. @param {unknown} value @param {Receipt} [receipt] @returns {unknown} */
export function scrubJson(value, receipt) {
  if (typeof value === 'string') {
    // a string that is itself JSON (a body kept as text, a token wrapped twice) is scrubbed as JSON
    if (/^\s*[[{]/.test(value)) { try { const inner = JSON.parse(value), safe = scrubJson(inner, receipt); return JSON.stringify(safe) === JSON.stringify(inner) ? value : JSON.stringify(safe); } catch { /* text */ } }
    return scrubText(value, receipt);
  }
  if (Array.isArray(value)) return value.map(v => scrubJson(v, receipt));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => (secretName(k) ? [k, blank(v, receipt)] : [scrubText(k), scrubJson(v, receipt)])));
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
  // the variables a route asks for are scrubbed as the answers are, so a request made from scrubbed answers still fits
  if (route.vars) out.vars = /** @type {Record<string, unknown>} */ (scrubJson(route.vars, receipt));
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
  const steps = steps => steps?.map(s => (typeof s?.value === 'string' ? { ...s, value: /pass|secret|token/i.test(String(s.fill ?? s.type ?? '')) ? (s.value !== REDACTED && receipt.fieldsRedacted++, REDACTED) : scrubText(s.value, receipt) } : s));
  const probes = plan.probes?.map((/** @type {any} */ p) => ({ ...p, ...(p.prep ? { prep: steps(p.prep) } : {}), ...(p.trigger ? { trigger: steps(p.trigger) } : {}) }));
  return { plan: { ...plan, routes, ...(probes ? { probes } : {}) }, receipt };
}

/**
 * Every secret-like value still in `value`, as `kind: the first characters`. Empty when it is safe to write, and always
 * empty for what `scrubPlan`, `scrubRoute` or `scrubJson` gave back: the check and the scrub read the same rules.
 * @param {unknown} value @returns {string[]}
 */
export function leaksIn(value) {
  /** @type {string[]} */
  const found = [];
  /** @param {string} text */
  const inText = text => { replaceSecrets(text, (kind, hit) => { found.push(`${kind}: ${hit.slice(0, 6)}…`); }); };
  /** @param {unknown} v @returns {boolean} */
  const isBlank = v => (typeof v === 'string' ? v === REDACTED : typeof v === 'number' ? v === 0 : Array.isArray(v) ? v.every(isBlank) : true);
  /** @param {unknown} v @param {string} at @param {boolean} [named] under a field named for a secret */
  const walk = (v, at, named = false) => {
    if (typeof v === 'string') {
      if (named) { if (v !== REDACTED) found.push(`field: ${at}`); return; }
      if (/^\s*[[{]/.test(v)) { try { walk(JSON.parse(v), at); return; } catch { /* text */ } }
      let text = v;
      if (at.endsWith('.match')) { try { text = decodeURIComponent(v); } catch { /* as it is */ } }
      inText(text);
    } else if (named && (typeof v === 'number' || Array.isArray(v))) {
      if (!isBlank(v)) found.push(`field: ${at}`);
      if (Array.isArray(v)) v.forEach((x, i) => { if (x && typeof x === 'object') walk(x, `${at}[${i}]`); });
    } else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${at}[${i}]`));
    else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) {
        if (at.endsWith('.headers') && HEADER.test(k)) found.push(`header: ${at}.${k}`);
        else if (at.endsWith('.query') && secretName(k)) found.push(`query: ${at}.${k}`);
        else { inText(k); walk(x, `${at}.${k}`, secretName(k)); }
      }
    }
  };
  walk(value, '$');
  return found;
}

/** The receipt as one sentence. @param {Receipt} r */
export function receiptText(r) {
  const values = Object.entries(r.valuesRedacted).map(([kind, n]) => `${n} ${kind}${n > 1 && !kind.endsWith('s') ? 's' : ''}`);
  const parts = [r.headersDropped && `${r.headersDropped} header${r.headersDropped > 1 ? 's' : ''} dropped`, r.fieldsRedacted && `${r.fieldsRedacted} secret field${r.fieldsRedacted > 1 ? 's' : ''} blanked`,
    values.length && `${values.join(', ')} replaced`, r.queryDropped && `${r.queryDropped} query value${r.queryDropped > 1 ? 's' : ''} dropped`].filter(Boolean);
  return `${r.routes} answer${r.routes === 1 ? '' : 's'} scrubbed${parts.length ? `: ${parts.join(', ')}` : ', nothing secret found'}.`;
}
