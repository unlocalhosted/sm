// overlay #1 before 190efd1: the fix panel steered on booleans (`#on #holding #keeping #writing #undoing #done`), each written from several methods.
export class FixPanel {
  #host; #held = null; #last = null;
  #on = false; #holding = false; #keeping = false; #writing = false; #undoing = false; #done = false;
  constructor(host) { this.#host = host; }
  show(on) {
    this.#on = on;
    if (!on) { this.#holding = false; this.#keeping = false; this.#done = false; }
    this.render();
  }
  hold(group) {
    if (!this.#on || this.#writing) return;
    this.#held = group; this.#holding = true; this.#keeping = false; this.#done = false;
    this.render();
  }
  release() { this.#holding = false; this.#keeping = false; this.render(); }
  keep() { if (this.#holding) { this.#keeping = true; this.render(); } }
  async take() {
    if (!this.#holding || this.#writing) return;
    this.#writing = true; this.#keeping = false; this.render();
    try { this.#last = await this.#host.applyAll(this.#held); } finally { this.#writing = false; this.#holding = false; this.render(); }
  }
  async undo() {
    if (this.#undoing || !this.#last) return;
    this.#undoing = true; this.render();
    try { await this.#host.undo(this.#last); } finally { this.#undoing = false; this.#done = false; this.render(); }
  }
  celebrate() { this.#done = true; this.#holding = false; this.render(); }
  key(k) { return this.#on && !this.#writing && !this.#undoing && k === 'Escape' ? (this.#keeping ? (this.keep(), true) : (this.release(), true)) : false; }
  render() { this.#host.render(this.#on ? (this.#writing ? 'writing' : this.#undoing ? 'undoing' : this.#done ? 'done' : this.#holding ? 'holding' : 'resting') : 'closed'); }
}
