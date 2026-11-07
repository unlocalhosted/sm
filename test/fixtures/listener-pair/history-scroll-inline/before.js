// overlay #12 risk 6: history's scroll and resize listeners (`history.js:244-245`) are never removed; the resize one has no name to remove by.
export class History {
  #marks; #marked = []; #follow = 0;
  constructor(root) {
    this.#marks = Object.assign(document.createElement('div'), { className: 'tt-marks', hidden: true });
    root.append(this.#marks);
    // the marks stay on their elements as the page scrolls or resizes, one read per frame
    const follow = () => { if (this.#follow || !this.#marked.length) return; this.#follow = requestAnimationFrame(() => { this.#follow = 0; this.#place(); }); };
    addEventListener('scroll', follow, { passive: true, capture: true });
    addEventListener('resize', () => follow(), { passive: true });
  }
  #place() { for (const m of this.#marked) m.el.style.top = `${m.target.getBoundingClientRect().top}px`; }
}
