// overlay #20: the 0 ms timer that arms the hint's dismiss listeners (`help.js:122`) is untracked; `#unhint` before it fires leaves them attached.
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
  #hint; #timer = 0; #said = new Set();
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
    // the next thing the person does takes the tip away (after this task, so the key that opened the mode doesn't)
    setTimeout(() => { addEventListener('keydown', this.#unhint, true); addEventListener('pointerdown', this.#unhint, true); }, 0);
  }
  #unhint = () => {
    removeEventListener('keydown', this.#unhint, true);
    removeEventListener('pointerdown', this.#unhint, true);
    clearTimeout(this.#timer);
    this.#send('unhint');
    this.#hint.hidden = true;
  };
}
