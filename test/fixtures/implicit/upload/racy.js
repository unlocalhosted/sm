// The same upload with its table: the phase written only by #send, the answer guarded by a token, cancel changing it.
/** @machine */
export const UPLOAD = {
  id: 'upload',
  owner: 'Upload',
  field: '#status',
  token: '#run',
  initial: 'idle',
  cancel: ['cancel'],
  states: {
    idle:    { on: { send: 'sending', resume: 'done' }, ignores: ['cancel'] },
    sending: { flight: 'send', on: { sent: 'done', cancel: 'idle' } },
    done:    { on: { send: 'sending', sent: 'done' }, ignores: ['cancel'] },
  },
  flights: { send: { ifLeft: 'drop' } },
};

export class Upload {
  #status = UPLOAD.initial;
  #run = 0;
  #send(event) {
    const next = UPLOAD.states[this.#status]?.on?.[event];
    if (next) this.#status = next;
    return !!next;
  }
  async send(file) {
    if (!this.#send('send')) return;
    const run = ++this.#run;
    await fetch('/up', { method: 'POST', body: file });
    if (run !== this.#run) return;
    this.#send('sent');
  }
  resume() { this.#send('resume'); }
  cancel() { this.#send('cancel'); } // the token stays: the answer in the air still passes the guard
}
