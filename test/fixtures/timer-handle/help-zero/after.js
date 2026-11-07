// The arming timer is stored and cleared by `#unhint`, so a hint dismissed in its first task arms nothing.
/** @machine */
export const HINT = {
  id: 'hint', owner: 'Help', field: '#hintPhase', initial: 'hidden',
  states: {
    hidden: { on: { hint: 'shown' } },
    shown:  { on: { unhint: 'hidden' } },
  },
};
const HOLD = 6000;
export class Help {
  #hint; #timer = 0; #armTimer = 0; #said = new Set();
  #hintPhase = HINT.initial;
  constructor(root) { this.#hint = Object.assign(document.createElement('div'), { className: 'hint', hidden: true }); root.append(this.#hint); }
  #send(event) {
    const next = HINT.states[this.#hintPhase]?.on?.[event];
    if (next) this.#hintPhase = next;
    return !!next;
  }
  hint(key, text) {
    if (this.#said.has(key) || !this.#send('hint')) return;
    this.#said.add(key);
    clearTimeout(this.#timer);
    this.#hint.textContent = text;
    this.#hint.hidden = false;
    this.#timer = setTimeout(() => this.#unhint(), HOLD);
    clearTimeout(this.#armTimer);
    this.#armTimer = setTimeout(() => { addEventListener('keydown', this.#unhint, true); addEventListener('pointerdown', this.#unhint, true); }, 0);
  }
  #unhint = () => {
    clearTimeout(this.#armTimer);
    removeEventListener('keydown', this.#unhint, true);
    removeEventListener('pointerdown', this.#unhint, true);
    clearTimeout(this.#timer);
    this.#send('unhint');
    this.#hint.hidden = true;
  };
}
