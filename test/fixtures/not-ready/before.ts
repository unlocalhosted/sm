// Minimal versions of mined order-race bugs (bench/recall, class order-race), each as it was before its fix.
declare const api: { get(path: string): Promise<any>; post(path: string, body?: unknown): Promise<any> };
declare function redirect(to: string): void;
declare function show(channel: unknown): void;

// Outline AuthStore: the app acted before auth.info had returned.
export class Session {
  user: { name: string } | null = null;

  async fetch() {
    const res = await api.post('/auth.info');
    this.user = res.user;
  }

  boot() {
    void this.fetch();
    if (!this.user) redirect('/login');
  }
}

// Outline DocumentsStore.update: the list refetch ran unawaited, so the caller got the list from before it.
export class Documents {
  ordered: string[] = [];

  async refetch() {
    const res = await api.get('/documents.list');
    this.ordered = res.ids;
  }

  async publish(id: string) {
    await api.post('/documents.update', { id });
    this.refetch();
    return this.ordered.indexOf(id);
  }
}

// Excalidraw importLibraryFromUrl: the import raced the library's own init.
export class Library {
  items: string[] = [];

  load = async () => {
    const saved = await api.get('/library');
    this.items = saved.items;
  };

  async importFrom(url: string) {
    const incoming = await api.get(url);
    this.load();
    this.items.push(...incoming.items);
  }
}

// Mattermost WorkTemplateModal: switches to a channel that may not be loaded yet.
const cache: { channels: Record<string, unknown> } = { channels: {} };

async function loadChannel(id: string) {
  const channel = await api.get(`/channels/${id}`);
  cache.channels[id] = channel;
}

export async function openFirst(ids: string[]) {
  if (ids.length) {
    loadChannel(ids[0]);
    show(cache.channels[ids[0]]);
  }
}
