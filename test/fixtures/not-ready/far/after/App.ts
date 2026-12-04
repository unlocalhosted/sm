import { Library } from './Library';
import type { RootStore } from './stores';

declare function show(items: string[]): void;

export class App {
  library = new Library();

  async importFrom(url: string) {
    await this.library.load();
    show(this.library.items.concat(url));
  }
}

export class Sidebar {
  constructor(private root: RootStore) {}

  async open() {
    await this.root.library.load();
    return this.root.library.items.length;
  }
}

export class Shelf extends Library {
  publish() {
    return this.refetch().then(() => this.ordered[0]);
  }
}

export async function firstItem(library: Library) {
  await library.load();
  return library.items[0];
}
