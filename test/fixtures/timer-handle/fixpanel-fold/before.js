// overlay #1 risk 2: `celebrate()` clears `#foldTimer`, but `fold` returns a timer that is never stored in it.
/** @machine */
export const FIX_PANEL = {
  id: 'fix-panel', owner: 'FixPanel', field: '#phase', initial: 'resting',
  states: {
    resting: { on: { celebrate: 'done' } },
    done:    { on: { fold: 'resting', celebrate: 'done' } },
  },
};
const TIMING = { fold: 2300 };
export class FixPanel {
  #phase = FIX_PANEL.initial;
  #foldTimer = 0;
  #html = '';
  #send(event) {
    const next = FIX_PANEL.states[this.#phase]?.on?.[event];
    if (next) this.#phase = next;
    return !!next;
  }
  celebrate() {
    clearTimeout(this.#foldTimer);
    this.#send('celebrate'); this.#html = ''; this.render();
    const fold = () => setTimeout(() => { this.#send('fold'); this.#html = ''; this.render(); }, TIMING.fold);
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return fold();
    document.body.animate([{ scale: '1' }, { scale: '1.01' }, { scale: '1' }], { duration: 600 });
    fold();
  }
  render() { this.#html = `<p data-phase="${this.#phase}"></p>`; }
}
