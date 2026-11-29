// An upload with its state in a string and a busy flag: a machine without a table.
export class Upload {
  #status = 'idle';
  #busy = false;
  async send(file) {
    if (this.#status === 'sending') return;
    this.#status = 'sending';
    this.#busy = true;
    await fetch('/up', { method: 'POST', body: file });
    this.#busy = false;
    this.#status = 'done';
  }
  cancel() { if (this.#busy) this.#status = 'idle'; }
}
