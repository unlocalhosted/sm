// The same panel with the write after the await re-reading the phase, and `close()` writing from the states the table lets close.
// Together with after.json (which adds `holding.on.take → writing`), `sm check` is clean.
export class FixPanel {
  #host; #held = null; #last = null; #flight = null;
  #phase = 'closed';
  constructor(host) { this.#host = host; }
  show(on) {
    if (on) { if (this.#phase === 'closed') this.#phase = 'resting'; return; }
    this.close();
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
    if (this.#flight !== flight || this.#phase !== 'writing') return;
    this.#last = left;
    this.#phase = 'resting';
  }
  close() { if (this.#phase === 'resting' || this.#phase === 'holding' || this.#phase === 'writing') this.#phase = 'closed'; }
}
