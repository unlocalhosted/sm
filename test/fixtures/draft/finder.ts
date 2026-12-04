// Two flags a class steers on: a search can only run while the finder is open, and it cannot close while one runs.
export class Finder {
  private active = false;
  private working = false;
  constructor(private api: { find(q: string): Promise<string[]> }) {}
  open() { if (this.active) return; this.active = true; }
  async apply(q: string) {
    if (!this.active || this.working) return;
    this.working = true;
    try { await this.api.find(q); } finally { this.working = false; }
  }
  close() { if (this.working) return; this.active = false; }
}
