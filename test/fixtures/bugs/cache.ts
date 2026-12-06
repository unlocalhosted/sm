// A promise kept in a field so a second caller shares the first request.
// stuck-wait: yes (never cleared: a failed load is handed out for good)
export class Model {
  private loadingRelations: Promise<unknown[]> | undefined;
  constructor(private store: { fetch(id: string): Promise<unknown> }, private ids: string[]) {}
  async loadRelations() {
    if (this.loadingRelations) { return this.loadingRelations; }
    this.loadingRelations = Promise.all(this.ids.map((id) => this.store.fetch(id)));
    return await this.loadingRelations;
  }
}
// stuck-wait: yes (cleared only when it succeeds)
export class Session {
  private refresh: Promise<string> | null = null;
  constructor(private auth: { renew(): Promise<string> }) {}
  async token() {
    if (this.refresh) return this.refresh;
    this.refresh = this.auth.renew();
    const token = await this.refresh;
    this.refresh = null;
    return token;
  }
}
// stuck-wait: no (cleared in finally)
export class Model2 {
  private loadingRelations: Promise<unknown[]> | undefined;
  constructor(private store: { fetch(id: string): Promise<unknown> }, private ids: string[]) {}
  async loadRelations() {
    if (this.loadingRelations) { return this.loadingRelations; }
    this.loadingRelations = Promise.all(this.ids.map((id) => this.store.fetch(id)));
    try { return await this.loadingRelations; } finally { this.loadingRelations = undefined; }
  }
}
// stuck-wait: no (kept for good on purpose: set up once)
export class Engine {
  private initPromise: Promise<void> | null = null;
  constructor(private wasm: { load(): Promise<void> }) {}
  init() {
    if (this.initPromise) return this.initPromise;
    this.initPromise = this.wasm.load();
    return this.initPromise;
  }
}
// stuck-wait: no (the guard asks another flag: a queue, not a cache of one request)
export class Recorder {
  private queued = false;
  private pendingFlush: Promise<void> = Promise.resolve();
  constructor(private sink: { record(): Promise<void> }) {}
  flush() {
    if (this.queued) return this.pendingFlush;
    this.queued = true;
    this.pendingFlush = this.pendingFlush.then(() => this.sink.record());
    return this.pendingFlush;
  }
}
