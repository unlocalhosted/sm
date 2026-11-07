// 87fb314's shape: a cancel ends the drag the way an Esc would, and is removed with the others.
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
      removeEventListener('pointermove', move); removeEventListener('pointerup', up); removeEventListener('pointercancel', cancel);
      h.removeAttribute('data-held');
      this.#hand = null;
      if (!keep) { this.#dials = start; }
      this.#draw();
    };
    const up = () => end(true);
    const cancel = () => end(false);
    this.#hand = { cancel };
    addEventListener('pointermove', move);
    addEventListener('pointerup', up);
    addEventListener('pointercancel', cancel);
  }
  #draw() { this.#el.dataset.light = String(this.#dials.light ?? 0); }
}
