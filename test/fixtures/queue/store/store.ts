// A store whose operations run one at a time through its queue (serialize), as plumb's engine does. Its table lives
// beside it (.state/machines/store.json) and names the queue.
export class Store {
  private saving = false;
  private era = 0;
  private count = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private latest = '';
  private writers = 0;
  private serialize<T>(run: () => Promise<T>): Promise<T> { const next = this.queue.then(run); this.queue = next.catch(() => {}); return next; }
  /** queued: one at a time, so its writes after the await need no token */
  save(value: string): Promise<void> {
    return this.serialize(async () => { this.saving = true; await write(value); this.latest = value; this.saving = false; });
  }
  /** a counter raised before the await and lowered in finally: a bracket, right in any order */
  async flush(): Promise<void> {
    this.writers++;
    try { await write(this.latest); } finally { this.writers--; }
  }
  private timer: ReturnType<typeof setTimeout> | undefined;
  start(): void { this.timer = setTimeout(() => void this.tick(), 100); }
  /** a timer's work, outside the queue: the write after the await is a late answer */
  private async tick(): Promise<void> {
    const value = await read();
    this.count = value.length;
  }
  close(): void { this.era++; }
}
declare function write(value: string): Promise<void>;
declare function read(): Promise<string>;
