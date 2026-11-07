// The fix panel's `MOVES`/`#to` shape (190efd1) written the way code does it without the oracle: the phase is a string the
// methods assign directly, guarded by `if (this.#phase …)`. No #send, no @machine; the table is .state/machines/fix-panel.json.
export class FixPanel {
  #host; #held = null; #last = null; #flight = null;
  #phase = 'closed';
  constructor(host) { this.#host = host; }
  show(on) {
    if (on) { if (this.#phase === 'closed') this.#phase = 'resting'; return; }
    this.#phase = 'closed';
  }
  hold(g) {
    if (this.#phase !== 'resting') return;
    this.#held = g;
    this.#phase = 'holding';
  }
  release() { if (this.#phase === 'holding') this.#phase = 'resting'; }
  async take() {
    if (this.#phase !== 'holding') return;
    this.#phase = 'writing';
    const flight = (this.#flight = {});
    let left;
    try { left = await this.#host.applyAll(this.#held); } catch { left = null; }
    if (this.#flight !== flight) return;
    this.#last = left;
    this.#phase = 'resting';
  }
  close() { this.#phase = 'closd'; }
}
