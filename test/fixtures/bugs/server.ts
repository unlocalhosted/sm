// Spec 21.1: a class's flag held across a request, as server code keeps one; and the same with a finally
export class Poller {
  private running = false;
  constructor(private client: { send(): Promise<void> }) {}
  async tick() {
    if (this.running) return;
    this.running = true;
    await this.client.send();
    this.running = false;
  }
}
export class SafePoller {
  private running = false;
  constructor(private client: { send(): Promise<void> }) {}
  async tick() {
    if (this.running) return;
    this.running = true;
    try { await this.client.send(); } finally { this.running = false; }
  }
}
// an early return between the request and the release: a cancelled search leaves the flag set
export class Finder {
  private searching = false;
  constructor(private api: { find(q: string): Promise<string[] | undefined> }) {}
  async search(q: string, token: { cancelled: boolean }) {
    if (this.searching) return;
    this.searching = true;
    const found = await this.api.find(q);
    if (token.cancelled || !found) return;
    this.searching = false;
  }
}
