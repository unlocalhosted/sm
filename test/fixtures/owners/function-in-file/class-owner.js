// `function` with a class owner is a binding-shape error (spec 14.2): a class has no function scope.
/** @machine */
export const LAMP = {
  id: 'lamp', owner: 'Lamp', function: 'plumb', field: '#phase', initial: 'off',
  states: { off: { on: { toggle: 'on' } }, on: { on: { toggle: 'off' } } },
};
export class Lamp {
  #phase = LAMP.initial;
  #send(event) {
    const next = LAMP.states[this.#phase]?.on?.[event];
    if (next) this.#phase = next;
    return !!next;
  }
}
