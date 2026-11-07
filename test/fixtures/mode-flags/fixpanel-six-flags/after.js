// 190efd1 and after: one phase field with a table; the flags are states, and every write goes through `#send`.
/** @machine */
export const FIX_PANEL = {
  id: 'fix-panel', owner: 'FixPanel', field: '#phase', token: '#flight', initial: 'closed',
  cancel: ['close'],
  states: {
    closed:  { on: { open: 'resting' }, ignores: ['close'] },
    resting: { on: { hold: 'holding', undo: 'undoing', celebrate: 'done', close: 'closed' } },
    holding: { on: { keep: 'keeping', release: 'resting', take: 'writing', undo: 'undoing', close: 'closed' } },
    keeping: { on: { release: 'resting', take: 'writing', close: 'closed' } },
    writing: { flight: 'write', on: { landed: 'resting', close: 'closed' } },
    undoing: { flight: 'undo', on: { landed: 'resting', close: 'closed' } },
    done:    { on: { hold: 'holding', fold: 'resting', close: 'closed' } },
  },
  flights: { write: { ifLeft: 'handOff' }, undo: { ifLeft: 'drop' } },
};
export class FixPanel {
  #host; #held = null; #last = null;
  #phase = FIX_PANEL.initial;
  #flight = null;
  constructor(host) { this.#host = host; }
  #send(event) {
    const next = FIX_PANEL.states[this.#phase]?.on?.[event];
    if (next) this.#phase = next;
    return !!next;
  }
  show(on) { this.#send(on ? 'open' : 'close'); this.render(); }
  hold(group) { if (!this.#send('hold')) return; this.#held = group; this.render(); }
  release() { this.#send('release'); this.render(); }
  keep() { this.#send('keep'); this.render(); }
  async take() {
    if (!this.#send('take')) return;
    const flight = (this.#flight = {});
    this.render();
    let left;
    try { left = await this.#host.applyAll(this.#held); } catch (error) { left = { why: error?.message }; }
    if (this.#flight !== flight) { this.#host.handOff?.(left); return; }
    this.#flight = null;
    this.#last = left;
    this.#send('landed'); this.render();
  }
  async undo() {
    if (!this.#last || !this.#send('undo')) return;
    const flight = (this.#flight = {});
    this.render();
    try { await this.#host.undo(this.#last); } catch {}
    if (this.#flight !== flight) return;
    this.#flight = null;
    this.#send('landed'); this.render();
  }
  celebrate() { this.#send('celebrate'); this.render(); }
  key(k) { return k === 'Escape' ? this.#send('release') : false; }
  render() { this.#host.render(this.#phase); }
}
