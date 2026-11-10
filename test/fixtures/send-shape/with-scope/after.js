// Spec 3.8: the transition may be followed, in the same block, by what leaving a state means for the owner (ending the
// state's scope and opening the next one). The lookup and the single assignment are still the canonical ones.
import { Scope } from './scope.js';

/** @machine */
export const PANEL = {
  id: 'panel', owner: 'Panel', field: '#phase', initial: 'closed',
  cancel: ['close'],
  states: {
    closed: { on: { open: 'open' }, ignores: ['close'] },
    open:   { on: { close: 'closed' } },
  },
};

export class Panel {
  #phase = PANEL.initial;
  #scope = new Scope();
  #send(event) {
    const next = PANEL.states[this.#phase]?.on?.[event];
    if (next) { this.#phase = next; this.#scope.end(); this.#scope = new Scope(); }
    return !!next;
  }
  open() { if (this.#send('open')) this.#scope.listen(window, 'resize', () => this.close()); }
  close() { this.#send('close'); }
}
