// Every guard form of spec 13.4, one method each, against .state/machines/lamp.json. `// finding:` marks the lines the oracle
// reports; every other write is clean. Constructed.
export class Lamp {
  #host;
  #phase = 'off';
  #run = 0;
  constructor(host) { this.#host = host; }
  // `===` block: off → warming is in the table
  turnOn() { if (this.#phase === 'off') { this.#phase = 'warming'; } }
  // `!==` early return, then the write: warming → on
  lit() { if (this.#phase !== 'warming') return; this.#phase = 'on'; }
  // `||` chain with the negative test as a direct operand, with a stop: on → dim
  dim(level) { if (!level || this.#phase !== 'on') return; this.#phase = 'dim'; }
  // `&&` chain with the positive test as a direct operand: dim → on
  brighten(level) { if (level > 0 && this.#phase === 'dim') this.#phase = 'on'; }
  // switch on the field: joined labels are a union; `default` knows nothing
  key(k) {
    switch (this.#phase) {
      case 'on':
      case 'dim':
        if (k === 'Escape') this.#phase = 'off';
        break;
      case 'warming':
        this.#phase = 'dim';          // finding: sm/write-transition warming -> dim
        break;
      default:
        this.#phase = 'off';          // finding: sm/source-unknown
    }
  }
  // a union source: every state in it must reach the target
  reset() { if (this.#phase === 'on' || this.#phase === 'dim') this.#phase = 'warming'; }   // finding: sm/write-transition dim -> warming
  // after an await the guard before it does not count
  async fade() {
    if (this.#phase !== 'on') return;
    const run = ++this.#run;
    await this.#host.wait();
    if (run !== this.#run) return;
    this.#phase = 'off';              // finding: sm/source-unknown
  }
  // re-read after the await: known again (and the token guard keeps flight-check quiet)
  async cool() {
    if (this.#phase !== 'dim') return;
    const run = ++this.#run;
    await this.#host.wait();
    if (run !== this.#run || this.#phase !== 'dim') return;
    this.#phase = 'off';
  }
  // a call of a method that writes the field resets what is known
  cycle() { if (this.#phase === 'off') { this.turnOn(); this.#phase = 'on'; } }   // finding: sm/source-unknown
  // a second write in the same block starts from the first
  twice() { if (this.#phase === 'off') { this.#phase = 'warming'; this.#phase = 'on'; } }
  // not a literal
  set(next) { this.#phase = next; }   // finding: sm/target-unknown
  // a literal that is no state
  broken() { this.#phase = 'of'; }    // finding: sm/write-state
  // a conditional of literals: each arm under its test; the 'off' arm leaves every state but off, and each may
  toggle() { this.#phase = this.#phase === 'off' ? 'warming' : 'off'; }
  // the else of a positive test is every other state: on and dim may go to dim, warming may not
  other() { if (this.#phase === 'off') { this.#phase = 'warming'; } else { this.#phase = 'dim'; } }   // finding: sm/write-transition warming -> dim
  // a nested callback starts unknown (and the timer handle is dropped: sm/timer-handle)
  later() { if (this.#phase === 'on') setTimeout(() => { this.#phase = 'off'; }, 10); }   // finding: sm/source-unknown
}
