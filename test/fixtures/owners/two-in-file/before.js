// Two in-file machines on one class (spec 14.1): the lamp's power and its glow, each with its own field and send.
// Writes are attributed by field: #sendB writing #phase is lamp's single-writer; #sendA('brighten') is lamp's known-event;
// the glow written after an await names lamp-b.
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
    if (next === 'dim') this.#phase = 'off';          // finding: single-writer on lamp (#phase outside #sendA)
    return !!next;
  }
  toggle() { return this.#sendA('toggle'); }
  brighten() { return this.#sendA('brighten'); }       // finding: known-event on lamp (brighten is lamp-b's)
  async fade() {
    if (!this.#sendB('brighten')) return;
    const flight = (this.#flight = {});
    await new Promise(r => setTimeout(r, 10));
    this.#glow = 'dim';                                // finding: flight-check, machine lamp-b (and single-writer on lamp-b)
    if (this.#flight !== flight) return;
    this.#sendA('toggle');
  }
}
