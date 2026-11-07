// overlay #24: the marks layer follows the pointer to place its hint; a hover tracks move alone, so no cancel is owed.
export class Marks {
  #svg; #hint; #hand = null; #hinted = null;
  constructor(layer) {
    this.#svg = layer.querySelector('svg');
    this.#hint = document.createElement('div');
    layer.append(this.#hint);
    this.#svg.addEventListener('pointerover', (e) => { const hit = e.target.closest?.('.hit'); if (hit) this.#showHint(hit.dataset.id); });
    this.#svg.addEventListener('pointermove', (e) => { this.#hand = { x: e.clientX, y: e.clientY }; if (this.#hinted) this.#placeHint(); });
    this.#svg.addEventListener('pointerout', () => { this.#hand = null; this.#showHint(null); });
  }
  #showHint(id) { this.#hinted = id; this.#hint.hidden = !id; }
  #placeHint() { Object.assign(this.#hint.style, { left: `${this.#hand.x}px`, top: `${this.#hand.y}px` }); }
}
