// overlay #1 risk 6: `#undo` adds `pagehide` with `leave` and removes it on every path out. Must pass.
export class FixPanel {
  #host; #last = null;
  constructor(host) { this.#host = host; }
  async undo() {
    const last = this.#last;
    if (!last) return;
    let leaving = false;
    const leave = () => { leaving = true; };
    addEventListener('pagehide', leave);
    try {
      await this.#host.undo(last.undo);
    } catch (error) {
      this.#host.notice?.(error?.message ?? 'The undo did not land.');
    }
    removeEventListener('pagehide', leave);
    if (leaving) return;
    this.#last = null;
  }
}
