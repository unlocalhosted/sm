// Two in-file machines on one class (spec 14.1): the lamp's power and its glow, each with its own field and send. Clean.
/** @machine */
export const LAMP = {
  id: 'lamp', owner: 'Lamp', field: '#phase', send: '#sendA', initial: 'off', cancel: ['close'],
  states: {
    off: { on: { toggle: 'on', close: 'off' } },
    on: { on: { toggle: 'off', close: 'off' } },
  },
};
/** @machine */
export const GLOW = {
  id: 'lamp-b', owner: 'Lamp', field: '#glow', send: '#sendB', initial: 'dim',
  states: { dim: { on: { brighten: 'bright' } }, bright: { flight: 'fade', on: { dim: 'dim' } } },
  flights: { fade: { ifLeft: 'drop' } },
};
export class Lamp {
  #phase = LAMP.initial;
  #glow = GLOW.initial;
  #flight = null;
  #sendA(event) {
    const next = LAMP.states[this.#phase]?.on?.[event];
    if (next) this.#phase = next;
    return !!next;
  }
  #sendB(event) {
    const next = GLOW.states[this.#glow]?.on?.[event];
    if (next) this.#glow = next;
    return !!next;
  }
  toggle() { return this.#sendA('toggle'); }
  brighten() { return this.#sendB('brighten'); }
  async fade() {
    if (!this.#sendB('brighten')) return;
    const flight = (this.#flight = {});
    await new Promise(r => setTimeout(r, 10));
    if (this.#flight !== flight) return;
    this.#sendB('dim');
    this.#sendA('toggle');
  }
}
