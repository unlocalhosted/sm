// `{ signal }` from an AbortController the exit aborts, and `{ once: true }`: neither needs a removeEventListener. Must pass.
export class Dock {
  #abort = new AbortController();
  constructor(onKey) {
    const { signal } = this.#abort;
    addEventListener('keydown', onKey, { signal });
    window.addEventListener('resize', () => this.#place(), { passive: true, signal: this.#abort.signal });
    document.addEventListener('visibilitychange', () => this.#place(), { once: true });
  }
  #place() {}
  destroy() { this.#abort.abort(); }
}
