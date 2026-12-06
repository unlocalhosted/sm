// @ts-check
// What `sm fault` puts in the page (spec 23.4). It only watches: when the page last changed, uncaught errors, promise
// rejections nobody caught. It answers no request and replaces no function of the app.

/** Runs in the page before any of its own code. */
export function initScript() {
  const w = /** @type {any} */ (window);
  if (w.__smFault) return;
  // React Plumber's dev overlay answers requests in the page; under a fault run Playwright must be the only one that does.
  w.__plumbInterceptOff = true;
  const state = w.__smFault = { changed: performance.now(), errors: /** @type {string[]} */ ([]), rejections: /** @type {string[]} */ ([]) };
  new MutationObserver(() => { state.changed = performance.now(); }).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  window.addEventListener('error', e => { state.errors.push(String(e.message)); });
  window.addEventListener('unhandledrejection', e => { state.rejections.push(String(e.reason?.message ?? e.reason)); });
}

/** Milliseconds since the page last changed, read after two frames. Runs in the page. */
export function sinceChange() {
  return new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(performance.now() - /** @type {any} */ (window).__smFault.changed))));
}

/**
 * What a person would see and could press right now. Runs in the page.
 * @returns {{ text: string, busy: { at: string, why: string, text: string }[], alerts: string[], errors: string[], rejections: string[] }}
 */
export function snapshot() {
  const state = /** @type {any} */ (window).__smFault ?? { errors: [], rejections: [] };
  /** @param {Element} el */
  const visible = el => {
    const box = /** @type {HTMLElement} */ (el).getBoundingClientRect();
    const style = getComputedStyle(el);
    return box.width > 0 && box.height > 0 && style.visibility !== 'hidden' && style.opacity !== '0';
  };
  /** Where an element is, in a form that stays the same when its words change. @param {Element} el */
  const at = el => {
    const parts = [];
    for (let node = /** @type {Element | null} */ (el); node && node !== document.body && parts.length < 6; node = node.parentElement) {
      if (node.id) { parts.unshift(`${node.tagName.toLowerCase()}#${node.id}`); break; }
      const same = node.parentElement ? [...node.parentElement.children].filter(c => c.tagName === node.tagName) : [node];
      parts.unshift(node.tagName.toLowerCase() + (same.length > 1 ? `:nth-of-type(${same.indexOf(node) + 1})` : ''));
    }
    return parts.join('>');
  };
  /** @type {{ at: string, why: string, text: string }[]} */
  const busy = [];
  /** @param {string} selector @param {string} why */
  const add = (selector, why) => {
    for (const el of document.querySelectorAll(selector)) {
      if (visible(el) && !busy.some(b => b.at === at(el))) busy.push({ at: at(el), why, text: (el.textContent ?? '').trim().slice(0, 60) });
    }
  };
  add('[aria-busy="true"]', 'aria-busy');
  add('[role="progressbar"], progress', 'progress');
  add('[data-loading="true"], [data-state="loading"], .animate-spin, .spinner', 'spinner');
  add('button:disabled, input[type="submit"]:disabled, fieldset:disabled, [role="button"][aria-disabled="true"], button[aria-disabled="true"]', 'disabled');
  const alerts = [...document.querySelectorAll('[role="alert"], [role="status"], [aria-live="assertive"], [aria-live="polite"]')].filter(visible).map(el => (el.textContent ?? '').trim()).filter(Boolean);
  return { text: document.body ? document.body.innerText : '', busy, alerts, errors: [...state.errors], rejections: [...state.rejections] };
}
