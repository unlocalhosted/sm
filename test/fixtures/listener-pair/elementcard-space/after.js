// The handler is a field, so `destroy()` can take both listeners down.
export class ElementCard {
  #view = null; #tidy;
  #space = (e) => {
    if (this.#view !== 'tidy' || e.code !== 'Space' || !this.#tidy.changes.length) return;
    e.preventDefault(); e.stopImmediatePropagation();
    if (e.type === 'keydown' && e.repeat) return;
    this.#tidy.hold(e.type === 'keydown');
  };
  constructor(tidy) {
    this.#tidy = tidy;
    addEventListener('keydown', this.#space, true); addEventListener('keyup', this.#space, true);
  }
  show(view) { this.#view = view; }
  destroy() {
    removeEventListener('keydown', this.#space, true); removeEventListener('keyup', this.#space, true);
  }
}
