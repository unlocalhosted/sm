// overlay #11: `elementcard.js:256` listens for Space on the window for the life of the page; the card has no destroy.
export class ElementCard {
  #view = null; #tidy;
  constructor(tidy) {
    this.#tidy = tidy;
    const space = (e) => {
      if (this.#view !== 'tidy' || e.code !== 'Space' || !this.#tidy.changes.length) return;
      e.preventDefault(); e.stopImmediatePropagation();
      if (e.type === 'keydown' && e.repeat) return;
      this.#tidy.hold(e.type === 'keydown');
    };
    addEventListener('keydown', space, true); addEventListener('keyup', space, true);
  }
  show(view) { this.#view = view; }
}
