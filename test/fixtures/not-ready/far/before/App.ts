import { Library } from './Library';
import type { RootStore } from './stores';

declare function show(items: string[]): void;

// Excalidraw #5101: the import raced the library's own load
export class App {
  library = new Library();

  importFrom(url: string) {
    this.library.load();
    show(this.library.items.concat(url));
  }
}

// a store reached through the root store, by its type
export class Sidebar {
  constructor(private root: RootStore) {}

  open() {
    this.root.library.load();
    return this.root.library.items.length;
  }
}

// a method the class takes from the one it extends, in another file
export class Shelf extends Library {
  publish() {
    void this.refetch();
    return this.ordered[0];
  }
}

// a typed parameter
export function firstItem(library: Library) {
  library.load();
  return library.items[0];
}
