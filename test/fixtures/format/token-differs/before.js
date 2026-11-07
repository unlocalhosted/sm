// A small, valid machine: every format fixture is this file with one thing wrong.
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
  id: 'lamp-b', owner: 'Lamp', field: '#glow', send: '#sendB', token: '#run', initial: 'off',
  states: { off: { on: { toggle: 'off' } } },
};
export class Lamp {
  #phase = LAMP.initial;
  #glow = LAMP_B.initial;
  #flight = null;
  #run = 0;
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
}
