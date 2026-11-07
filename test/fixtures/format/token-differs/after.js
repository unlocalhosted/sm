// Two machines on one owner, each on its own field with its own send (spec 14.1): clean.
/** @machine */
export const LAMP = {
  id: 'lamp',
  owner: 'Lamp',
  field: '#phase',
  initial: 'off',
  cancel: ['close'],
  states: {
    off: { on: { toggle: 'on', close: 'off' } },
    on: { on: { toggle: 'off', close: 'off' } },
  },
};
/** @machine */
export const LAMP_B = {
  id: 'lamp-b', owner: 'Lamp', field: '#glow', send: '#sendB', initial: 'dim',
  states: { dim: { on: { brighten: 'bright' } }, bright: { on: { dim: 'dim' } } },
};
export class Lamp {
  #phase = LAMP.initial;
  #glow = LAMP_B.initial;
  #send(event) {
    const next = LAMP.states[this.#phase]?.on?.[event];
    if (next) this.#phase = next;
    return !!next;
  }
  #sendB(event) {
    const next = LAMP_B.states[this.#glow]?.on?.[event];
    if (next) this.#glow = next;
    return !!next;
  }
  toggle() { return this.#send('toggle'); }
  brighten() { return this.#sendB('brighten'); }
}
