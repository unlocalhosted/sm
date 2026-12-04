// Calls nobody waits for that are fine: nothing after them needs what they set.
declare const api: { get(path: string): Promise<any>; post(path: string, body?: unknown): Promise<any> };
declare function render(rows: unknown): void;

const seen = { count: 0 };

async function track(name: string) {
  await api.post('/events', { name });
  seen.count += 1;
}

export class Inbox {
  rows: string[] = [];
  loading = false;
  unread = 0;

  async refresh() {
    this.loading = true;
    const res = await api.get('/inbox');
    this.rows = res.rows;
    this.loading = false;
  }

  async countUnread() {
    const res = await api.get('/inbox/unread');
    this.unread = res.count;
  }

  // fire and forget: nothing here reads the rows
  archive(id: string) {
    this.refresh();
    return id;
  }

  // an analytics call, voided
  open(id: string) {
    void track('open');
    render(this.rows);
    return id;
  }

  // the flag is set before the step's first await, so it is ready when the call returns
  reload() {
    this.refresh();
    return this.loading;
  }

  // the caller makes the value its own before reading it
  reset() {
    this.countUnread();
    this.unread = 0;
    return this.unread;
  }

  // a callback reads the rows later, when it is called
  watch(on: (rows: string[]) => void) {
    this.refresh();
    return () => on(this.rows);
  }

  // the comment says the caller chose not to wait
  peek() {
    void this.countUnread(); // the badge updates itself when the count lands
    return this.unread;
  }
}

// a timer is not a step anyone could wait for: the handle is read on purpose
export function debounce(run: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let fired = 0;
  const schedule = () => {
    timer = setTimeout(() => { fired += 1; run(); }, 100);
  };
  schedule();
  return () => { clearTimeout(timer); return fired; };
}

// a router's `push` is not a change to `this.props`
export class Page {
  props!: { history: { push(to: string): void }; id: string };
  async go() {
    await api.get('/me');
    this.props.history.push('/home');
  }
  mount() {
    this.go();
    return this.props.id;
  }
}
