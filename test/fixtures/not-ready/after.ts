// The same four, as their fixes left them: the step is waited for before anything reads what it sets.
declare const api: { get(path: string): Promise<any>; post(path: string, body?: unknown): Promise<any> };
declare function redirect(to: string): void;
declare function show(channel: unknown): void;

export class Session {
  user: { name: string } | null = null;

  async fetch() {
    const res = await api.post('/auth.info');
    this.user = res.user;
  }

  async boot() {
    await this.fetch();
    if (!this.user) redirect('/login');
  }
}

export class Documents {
  ordered: string[] = [];

  async refetch() {
    const res = await api.get('/documents.list');
    this.ordered = res.ids;
  }

  async publish(id: string) {
    await api.post('/documents.update', { id });
    await this.refetch();
    return this.ordered.indexOf(id);
  }
}

export class Library {
  items: string[] = [];

  load = async () => {
    const saved = await api.get('/library');
    this.items = saved.items;
  };

  async importFrom(url: string) {
    const incoming = await api.get(url);
    this.load().then(() => {
      this.items.push(...incoming.items);
    });
  }
}

const cache: { channels: Record<string, unknown> } = { channels: {} };

async function loadChannel(id: string) {
  const channel = await api.get(`/channels/${id}`);
  cache.channels[id] = channel;
}

export async function openFirst(ids: string[]) {
  if (ids.length) {
    await loadChannel(ids[0]);
    show(cache.channels[ids[0]]);
  }
}

export async function saveAll(drafts: string[]) {
  const saved: string[] = [];
  await Promise.all(drafts.map(async (draft) => {
    const res = await api.post('/drafts', { draft });
    saved.push(res.id);
  }));
  return saved.length;
}

export const cart = {
  lines: [] as string[],
  async load() {
    const res = await api.get('/cart');
    this.lines = res.lines;
  },
  async open() {
    await this.load();
    return this.lines.length;
  },
};
