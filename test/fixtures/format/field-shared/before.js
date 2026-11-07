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
  id: 'lamp-b', owner: 'Lamp', field: '#phase', send: '#sendB', initial: 'off',
  states: { off: { on: { toggle: 'off' } } },
};
export class Lamp {
  #phase = LAMP.initial;
  #send(event) {
    const next = LAMP.states[this.#phase]?.on?.[event];
    if (next) this.#phase = next;
    return !!next;
  }
  #sendB(event) { return !!event; }   // lamp-b is not bound (its field is lamp's), so its send is not checked
  toggle() { return this.#send('toggle'); }
}
