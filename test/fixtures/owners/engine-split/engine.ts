// Cut of plumb's src/session/engine.ts at b403f96 (lines 225–360 and 947–960): the Session class with the two concerns the
// oracle fused before spec 14.1, the analysis-worker lifecycle (lost / starting / closed) and the apply-all transaction.
import { EventEmitter } from 'node:events';
import { Worker } from 'node:worker_threads';
type Recorded = { file: string };
type ApplyAllOptions = { tokens?: unknown[]; css?: unknown[]; swaps?: unknown[]; accepts?: unknown[] };
type ApplyAllResult = { results: Record<string, unknown[]>; undo: Recorded[]; labels: string[] };
class UsageError extends Error {}

export class Session extends EventEmitter {
  private worker!: Worker;
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private id = 0;
  private closed = false;
  private queue: Promise<unknown> = Promise.resolve();
  /** The current worker exited while the Session was open; the next request starts a new one instead of waiting forever. */
  private lost: Error | undefined;
  private starting: Promise<void> | undefined;
  private constructor(private options: object) { super(); }
  static async create(options: object = {}): Promise<Session> {
    const session = new Session(options);
    try { await session.start(); return session; } catch (error) { await session.close(); throw error; }
  }
  private async start(): Promise<void> {
    if (this.closed) throw new UsageError('Session is closed. Start a new session.');
    const worker = this.worker = new Worker(new URL('./worker.js', import.meta.url), { workerData: this.options });
    this.lost = undefined;
    await new Promise<void>((resolveReady, rejectReady) => {
      worker.on('message', message => {
        if (message.ready) { resolveReady(); return; }
        if (message.startupError) { rejectReady(new Error(message.startupError)); return; }
        const pending = this.pending.get(message.id); if (!pending) return;
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(message.error)); else pending.resolve(message.result);
      });
      worker.on('error', error => { rejectReady(error); if (this.worker === worker) this.rejectPending(error); });
      // Any exit of the current worker while the Session is open leaves it lost: what was asked of it fails now, and the
      // next request starts a new one (restart) instead of posting to a dead thread and waiting forever.
      worker.on('exit', code => {
        if (this.worker !== worker) return;
        const error = new Error(`Analysis worker exited with code ${code}.`); rejectReady(error);
        if (!this.closed) { this.lost = error; this.rejectPending(error); }
      });
    });
  }
  /** Starts a new worker, sharing one start between everyone who asks while it boots. */
  private restart(): Promise<void> {
    return this.starting ??= this.start().finally(() => { this.starting = undefined; });
  }
  private rejectPending(error: Error): void { for (const p of this.pending.values()) p.reject(error); this.pending.clear(); }
  private async request<T>(method: string, params: object = {}): Promise<T> {
    if (this.closed) throw new UsageError('Session is closed. Start a new session.');
    if (this.lost || this.starting) await this.restart();
    if (this.closed) throw new UsageError('Session is closed. Start a new session.');
    const id = ++this.id;
    return new Promise<T>((resolveValue, reject) => { this.pending.set(id, { resolve: value => resolveValue(value as T), reject }); this.worker.postMessage({ id, method, params }); });
  }
  private serialize<T>(run: () => Promise<T>): Promise<T> {
    const next = this.queue.then(run); this.queue = next.catch(() => {}); return next;
  }
  async applyAll(options: ApplyAllOptions): Promise<ApplyAllResult> {
    const { tokens = [], css = [], swaps = [], accepts = [] } = options ?? {};
    if (tokens.length + css.length + swaps.length + accepts.length === 0) throw new UsageError('Apply needs at least one token, swap or accept.');
    const result: ApplyAllResult = { results: { tokens: [], css: [], swaps: [], accepts: [] }, undo: [], labels: [] };
    // the host holds hot updates while the transaction is open (hosts/vite.ts), and tells the page once it is done
    this.emit('transaction', { phase: 'start' });
    this.transaction = true;
    try { return await this.applyEach({ tokens, css, swaps, accepts }, result); }
    finally { this.transaction = false; this.emit('transaction', { phase: 'end', ...result }); }
  }
  private transaction = false;
  /** The transaction is alive: the host's dead-transaction timer measures silence, so a long apply is never released mid-write. */
  private progress(): void { if (this.transaction) this.emit('transaction', { phase: 'progress' }); }
  private async applyEach(items: Required<ApplyAllOptions>, result: ApplyAllResult): Promise<ApplyAllResult> {
    for (const item of items.tokens) { await this.request('apply', { item }); this.progress(); }
    return result;
  }
  async close(): Promise<void> {
    if (this.closed) return; this.closed = true;
    this.rejectPending(new Error('Session is closed.')); if (this.worker) await this.worker.terminate(); this.removeAllListeners();
  }
}
