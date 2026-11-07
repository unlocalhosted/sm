// The words editor as it was before 190efd1 / 78bee38 (overlay #3): `git show 190efd1^:overlay/src/text-edit.js`, cut to the class and
// the helpers it uses, with no edit to its logic. Its state lives in `#edit` (null, or the edit in hand) and in `ed.done`; while a write
// is out (`saving`) the keydown listener is gone and `#finish` returns early, so Esc does nothing and destroy() cannot stop it.
// A sidecar (.state/machines/text-edit.json, flag form on `#edit`) declares the table the code implies; the oracle finds the gaps.
import { request, post } from './api.js';
import { locate } from './locate.js';
import { esc } from './choices.js';

const RESUME = 'plumb:text-resume';

// What an edit changed, in words: only the words that differ, with none of the sentence around them
// ("and" → "then" in a long caption reads as Changed “and” to “then”)
function changed(from, to) {
  const a = from.split(/(\s+)/), b = to.split(/(\s+)/);
  let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++;
  let j = 0; while (j < a.length - i && j < b.length - i && a[a.length - 1 - j] === b[b.length - 1 - j]) j++;
  const was = a.slice(i, a.length - j).join('').trim(), now = b.slice(i, b.length - j).join('').trim();
  const cut = (w) => (w.length > 40 ? `${w.slice(0, 39)}…` : w);
  return !was ? `Added “${cut(now)}”` : !now ? `Removed “${cut(was)}”` : `Changed “${cut(was)}” to “${cut(now)}”`;
}

const norm = (v) => v.replace(/\s+/g, ' ').trim();
const short = (file) => String(file ?? '').split('/').pop();
// Something on the page that already takes typing: its own double-click is its own
const ownEditing = (el) => !!el?.closest?.('input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]');

// The text node and offset under a point, through the overlay.
function caretAt(x, y) {
  const pos = document.caretPositionFromPoint?.(x, y);
  if (pos) return { node: pos.offsetNode, offset: pos.offset };
  const range = document.caretRangeFromPoint?.(x, y);
  return range ? { node: range.startContainer, offset: range.startOffset } : null;
}

export class TextEditor {
  #root; #host; #ring; #tag; #edit = null; #hideTimer = 0;

  // host: editing(on, rect) lets the edit through blueprint's glass; announce(text); changed(); inBlueprint() and
  // blueprint() say whether blueprint is on and turn it back on after a reload
  constructor(root, host) {
    this.#root = root;
    this.#host = host;
    this.#ring = Object.assign(document.createElement('div'), { className: 'tx-ring', hidden: true });
    this.#tag = Object.assign(document.createElement('div'), { className: 'tx-tag', hidden: true });
    this.#tag.setAttribute('role', 'status');
    root.append(this.#ring, this.#tag);
    this.#resume();
  }

  // After a write that reloaded the page: blueprint, if it was on, comes back with it.
  #resume() {
    let saved;
    try { saved = JSON.parse(sessionStorage.getItem(RESUME) ?? 'null'); sessionStorage.removeItem(RESUME); } catch { return; }
    if (saved && Date.now() - saved.at < 15000 && saved.blueprint) this.#host.blueprint?.();
  }

  get editing() { return !!this.#edit; }

  // A double-click at a point on the page. True when it was taken (the words are being edited or explained).
  async dblclick(event) {
    if (this.#edit) return false;
    const hit = caretAt(event.clientX, event.clientY);
    const node = hit?.node;
    if (node?.nodeType !== Node.TEXT_NODE || !norm(node.data)) return false;
    const el = node.parentElement;
    if (!el || el.closest('plumb-overlay') || ownEditing(el)) return false;
    return this.start(node, hit.offset);
  }

  // Edit one text node: resolve it, then make it editable where it is.
  async start(node, offset = null) {
    const el = node.parentElement, words = norm(node.data);
    const target = await this.#resolve(el, words).catch((error) => ({ editable: false, reason: error?.message ?? "React Plumber couldn't read this text." }));
    if (!node.isConnected) return false;
    if (!target.editable) { this.#refusal(node, target); return true; }
    this.#begin(node, target, offset);
    return true;
  }

  // The string in source that renders these words.
  async #resolve(el, words) {
    const found = await locate(el);
    if (!found?.file) return { editable: false, reason: 'Can’t find this text in your code.' };
    const at = { file: found.file, line: found.line, column: found.column };
    const owners = (found.chain ?? []).filter((c) => c?.file).map((c) => `${c.file}:${c.line}:${c.column}`).join(',');
    try {
      const r = await request('text-at', { ...at, text: words, owners });
      if (r) return r.editable ? { ...r, via: 'text-at' } : r;
    } catch (error) {
      if (error?.status !== 404 && !/unknown|not found|404/i.test(error?.message ?? '')) throw error;
    }
    // an older server: the element's own JSX text
    const t = await request('text', at);
    if (!t?.editable) return { editable: false, reason: t?.reason ?? 'This text is built by code, so it can’t be edited here.', where: at };
    const run = t.runs.find((r) => norm(r.text) === words);
    if (!run) return { editable: false, reason: 'This text is written in another component, not here.', where: at };
    return { editable: true, via: 'text', file: at.file, line: at.line, hash: t.hash, id: run.id, from: run.text };
  }

  #begin(node, target, offset) {
    const el = node.parentElement;
    const leaf = [...el.childNodes].every((n) => n === node || (n.nodeType === Node.TEXT_NODE && !n.data.trim()));
    const lead = node.data.match(/^\s*/)[0], trail = node.data.match(/\s*$/)[0];
    const ed = { node, el, target, leaf, lead, trail, before: node.data, area: null, done: false, prior: el.getAttribute('contenteditable') };
    this.#edit = ed;
    this.#host.editing?.(true, () => this.#rect());
    if (leaf) {
      el.setAttribute('contenteditable', 'plaintext-only');
      el.addEventListener('keydown', this.#key);
      el.addEventListener('blur', this.#blur);
      el.addEventListener('input', this.#input);
      el.focus({ preventScroll: true });
      // the word that was double-clicked stays selected, the way the page's own double-click selects it
      const sel = getSelection(), range = document.createRange();
      const text = node.data, at = Math.max(0, Math.min(text.length, offset ?? text.length));
      let a = at, b = at;
      while (a > 0 && /\S/.test(text[a - 1])) a--;
      while (b < text.length && /\S/.test(text[b])) b++;
      if (a === b) (a = lead.length), (b = text.length - trail.length);
      range.setStart(node, a); range.setEnd(node, b);
      sel.removeAllRanges(); sel.addRange(range);
    } else {
      const cs = getComputedStyle(el);
      const area = document.createElement('textarea');
      area.className = 'tx-area';
      area.value = node.data.trim();
      area.spellcheck = false;
      area.setAttribute('aria-label', `Edit “${norm(node.data)}”`);
      for (const k of ['font', 'letterSpacing', 'textTransform', 'wordSpacing', 'lineHeight', 'textAlign']) area.style[k] = cs[k];
      this.#root.append(area);
      ed.area = area;
      area.addEventListener('keydown', this.#key);
      area.addEventListener('blur', this.#blur);
      area.addEventListener('input', () => { node.data = lead + area.value + trail; });
      area.focus({ preventScroll: true });
      area.select();
    }
    this.#say('edit');
    this.#follow();
  }

  // The words' box on the page.
  #rect() {
    const ed = this.#edit;
    if (!ed?.node.isConnected) return null;
    if (ed.leaf) return ed.el.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(ed.node);
    return range.getBoundingClientRect();
  }

  // Ring, tag and textarea follow the words while the page scrolls or re-flows.
  #follow = () => {
    const ed = this.#edit;
    if (!ed) return;
    const r = this.#rect();
    if (r) {
      Object.assign(this.#ring.style, { left: `${r.left - 3}px`, top: `${r.top - 2}px`, width: `${r.width + 6}px`, height: `${r.height + 4}px` });
      this.#ring.hidden = false;
      const tagTop = r.bottom + 8 + 22 > innerHeight ? r.top - 8 - 22 : r.bottom + 8;
      Object.assign(this.#tag.style, { left: `${Math.max(8, Math.min(innerWidth - this.#tag.offsetWidth - 8, r.left))}px`, top: `${tagTop}px` });
      if (ed.area) Object.assign(ed.area.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${Math.max(24, r.width + 2)}px`, height: `${r.height}px` });
    }
    requestAnimationFrame(this.#follow);
  };

  #say(kind, text) {
    const ed = this.#edit, t = this.#tag;
    t.dataset.kind = kind;
    const where = ed ? `<code>${esc(short(ed.target.file))}:${ed.target.line}</code>` : '';
    t.innerHTML = kind === 'edit' ? `${where}<span><kbd>↵</kbd> apply · <kbd>Esc</kbd> cancel</span>`
      : kind === 'saving' ? `${where}<span>Applying…</span>` : esc(text ?? '');
    t.hidden = false;
  }

  #input = () => {
    // plaintext-only keeps it to text, but a paste can still carry line breaks: words are one line in JSX
    const ed = this.#edit;
    if (ed?.leaf && /\n/.test(ed.el.textContent)) ed.el.textContent = ed.el.textContent.replace(/\s*\n\s*/g, ' ');
  };

  #key = (e) => {
    e.stopPropagation();
    // in a button or a link, Space presses it rather than typing: the space is put in by hand
    if (e.key === ' ' && this.#edit?.leaf && !e.metaKey && !e.ctrlKey) { e.preventDefault(); document.execCommand('insertText', false, ' '); return; }
    if (e.key === 'Enter') { e.preventDefault(); if (!e.shiftKey) this.#finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); this.#finish(false); }
  };
  #blur = () => { if (this.#edit && !this.#edit.done) this.#finish(true); };

  // Save or cancel. Saving writes at once; the words stay as typed while the write runs and come back if it is refused.
  async #finish(save) {
    const ed = this.#edit;
    if (!ed || ed.done) return;
    ed.done = true;
    const typed = norm(ed.leaf ? ed.el.textContent : ed.area.value);
    // put the element back the way it was, then show the words that stand
    if (ed.leaf) {
      ed.el.removeEventListener('keydown', this.#key); ed.el.removeEventListener('blur', this.#blur); ed.el.removeEventListener('input', this.#input);
      if (ed.prior === null) ed.el.removeAttribute('contenteditable'); else ed.el.setAttribute('contenteditable', ed.prior);
      // the browser may have split or replaced the text node while editing: the original node carries the words again
      if (!ed.node.isConnected || ed.el.childNodes.length !== 1 || ed.el.firstChild !== ed.node) ed.el.replaceChildren(ed.node);
    } else ed.area.remove();
    getSelection()?.removeAllRanges();
    const keep = save && typed && typed !== norm(ed.target.from);
    ed.node.data = keep ? ed.lead + typed + ed.trail : ed.before;
    if (!keep) return this.#end();
    this.#say('saving');
    try { sessionStorage.setItem(RESUME, JSON.stringify({ at: Date.now(), blueprint: !!this.#host.inBlueprint?.() })); } catch {}
    try {
      const result = await this.#write(ed.target, ed.target.from, typed);
      this.#end();
      this.#host.wrote?.(result, `${changed(norm(ed.target.from), typed)} in ${short(ed.target.file)}`);
      this.#host.announce?.(`Applied in ${short(ed.target.file)}`);
    } catch (error) {
      try { sessionStorage.removeItem(RESUME); } catch {}
      ed.node.data = ed.before;
      const stale = /changed since/i.test(error?.message ?? '');
      this.#say('error', stale ? 'This file changed after we checked it. Double-click to try again.' : (error?.message ?? 'Couldn’t apply the edit.'));
      setTimeout(() => this.#end(), 2400);
    }
  }

  #write(target, from, to) {
    return target.via === 'text-at'
      ? post('apply-text-at', { file: target.file, hash: target.hash, id: target.id, from, to })
      : post('apply-text', { file: target.file, hash: target.hash, run: target.id, from, to });
  }

  #end() {
    this.#edit = null;
    this.#ring.hidden = true;
    this.#tag.hidden = true;
    this.#host.editing?.(false);
    this.#host.changed?.();
  }

  // Words that can't be edited: why, and where to change them, beside the words for a moment.
  #refusal(node, target) {
    const range = document.createRange();
    range.selectNodeContents(node);
    const r = range.getBoundingClientRect();
    const where = target.where?.file ? ` <code>${esc(short(target.where.file))}:${target.where.line}</code>` : '';
    this.#tag.dataset.kind = 'refused';
    this.#tag.innerHTML = `<span>${esc(target.reason ?? 'This text can’t be edited here.')}${where}</span>`;
    this.#tag.hidden = false;
    Object.assign(this.#tag.style, { left: `${Math.max(8, Math.min(innerWidth - 428, r.left))}px`, top: `${r.bottom + 8 + 60 > innerHeight ? r.top - 60 : r.bottom + 8}px` });
    clearTimeout(this.#hideTimer);
    const hide = () => { this.#tag.hidden = true; removeEventListener('pointerdown', hide, true); };
    setTimeout(() => addEventListener('pointerdown', hide, true), 0);
    this.#hideTimer = setTimeout(hide, 4000);
  }

  destroy() {
    if (this.#edit) this.#finish(false);
    clearTimeout(this.#hideTimer);
  }
}
