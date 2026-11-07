// A timer whose handle goes somewhere is not dropped: the sleep idiom, an initializer, an assignment, an argument, a return. Must pass.
/** @machine */
export const GLASS = {
  id: 'glass', owner: 'Glass', field: '#phase', token: '#run', initial: 'off',
  states: {
    off: { on: { show: 'fading' } },
    fading: { flight: 'fade', on: { faded: 'on', hide: 'off' } },
    on: { on: { hide: 'off' } },
  },
  flights: { fade: { ifLeft: 'drop' } },
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export class Glass {
  #phase = GLASS.initial;
  #run = 0;
  #frame = 0; #timers = new Set();
  #send(event) {
    const next = GLASS.states[this.#phase]?.on?.[event];
    if (next) this.#phase = next;
    return !!next;
  }
  async show() {
    if (!this.#send('show')) return;
    const run = ++this.#run;
    await sleep(160);
    if (run !== this.#run) return;
    this.#send('faded');
  }
  hide() {
    this.#send('hide');
    cancelAnimationFrame(this.#frame);
    this.#frame = requestAnimationFrame(() => this.#place());
    this.#timers.add(setTimeout(() => this.#place(), 0));
    const keep = window.setTimeout(() => this.#place(), 10);
    this.#timers.add(keep);
    return setInterval(() => this.#place(), 1000);
  }
  #place() {}
}
