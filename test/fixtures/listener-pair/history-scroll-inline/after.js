// Both listeners share one named handler, and `destroy()` removes them on the exit path.
export class History {
  #marks; #marked = []; #follow = 0;
  #followHandler = () => { if (this.#follow || !this.#marked.length) return; this.#follow = requestAnimationFrame(() => { this.#follow = 0; this.#place(); }); };
  constructor(root) {
    this.#marks = Object.assign(document.createElement('div'), { className: 'tt-marks', hidden: true });
    root.append(this.#marks);
    addEventListener('scroll', this.#followHandler, { passive: true, capture: true });
    addEventListener('resize', this.#followHandler, { passive: true });
  }
  destroy() {
    removeEventListener('scroll', this.#followHandler, { capture: true });
    removeEventListener('resize', this.#followHandler);
    cancelAnimationFrame(this.#follow);
  }
  #place() { for (const m of this.#marked) m.el.style.top = `${m.target.getBoundingClientRect().top}px`; }
}
