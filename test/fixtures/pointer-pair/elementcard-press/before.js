// overlay #6: the element card's handle drag (`elementcard.js` `#press` before 87fb314) tracks move and up on the window but never cancel.
export class ElementCard {
  #el; #hand = null; #dials = {};
  constructor(el) { this.#el = el; this.#el.addEventListener('pointerdown', (e) => this.#press(e)); }
  #press(e) {
    if (e.button !== 0) return;
    const h = e.target.closest('[data-sun], [data-halo]');
    if (!h) return;
    e.preventDefault();
    const start = { ...this.#dials }, x0 = e.clientX;
    const move = (ev) => { this.#dials.light = ev.clientX - x0; this.#draw(); };
    const end = (keep) => {
      removeEventListener('pointermove', move); removeEventListener('pointerup', up);
      h.removeAttribute('data-held');
      this.#hand = null;
      if (!keep) { this.#dials = start; }
      this.#draw();
    };
    const up = () => end(true);
    this.#hand = { cancel: () => end(false) };
    addEventListener('pointermove', move);
    addEventListener('pointerup', up);
  }
  #draw() { this.#el.dataset.light = String(this.#dials.light ?? 0); }
}
