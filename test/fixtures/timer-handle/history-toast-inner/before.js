// overlay #12 risk 1: `#say` tracks the outer hold timer in `#timer`, but the inner 160 ms hide timer is dropped; a toast said within
// 160 ms of the previous one's fade is hidden by the old timer.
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
  #toast; #timer = 0;
  #toastPhase = TOAST.initial;
  constructor(root) { this.#toast = Object.assign(document.createElement('div'), { className: 'wt', hidden: true }); root.append(this.#toast); }
  #send(event) {
    const next = TOAST.states[this.#toastPhase]?.on?.[event];
    if (next) this.#toastPhase = next;
    return !!next;
  }
  #say(text) {
    clearTimeout(this.#timer);
    this.#send('say');
    this.#toast.textContent = text;
    this.#toast.hidden = false;
    this.#timer = setTimeout(() => {
      this.#send('hold');
      this.#toast.removeAttribute('data-on');
      setTimeout(() => { this.#send('hid'); this.#toast.hidden = true; }, 160);
    }, HOLD);
  }
  wrote(text) { this.#say(text); }
}
