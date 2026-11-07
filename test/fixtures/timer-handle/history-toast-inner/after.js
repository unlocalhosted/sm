// The hide timer has a field of its own; a new toast clears both before it shows.
/** @machine */
export const TOAST = {
  id: 'toast', owner: 'History', field: '#toastPhase', initial: 'hidden',
  states: {
    hidden: { on: { say: 'shown' } },
    shown:  { on: { say: 'shown', hold: 'fading' } },
    fading: { on: { say: 'shown', hid: 'hidden' } },
  },
};
const HOLD = 4000;
export class History {
  #toast; #timer = 0; #hideTimer = 0;
  #toastPhase = TOAST.initial;
  constructor(root) { this.#toast = Object.assign(document.createElement('div'), { className: 'wt', hidden: true }); root.append(this.#toast); }
  #send(event) {
    const next = TOAST.states[this.#toastPhase]?.on?.[event];
    if (next) this.#toastPhase = next;
    return !!next;
  }
  #say(text) {
    clearTimeout(this.#timer); clearTimeout(this.#hideTimer);
    this.#send('say');
    this.#toast.textContent = text;
    this.#toast.hidden = false;
    this.#timer = setTimeout(() => {
      this.#send('hold');
      this.#toast.removeAttribute('data-on');
      this.#hideTimer = setTimeout(() => { this.#send('hid'); this.#toast.hidden = true; }, 160);
    }, HOLD);
  }
  wrote(text) { this.#say(text); }
}
