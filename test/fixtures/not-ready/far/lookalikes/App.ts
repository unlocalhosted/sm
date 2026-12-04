import { Library } from './Library';

declare function show(items: string[]): void;
declare const other: { load(): Promise<void>; items: string[] };

export class App {
  library = new Library();
  backup = new Library();

  // the flag is set before the step's first await: ready when the call returns
  spinner() {
    this.library.load();
    return this.library.loading;
  }

  // nothing after the call reads what it sets
  refresh() {
    this.library.load();
    show([]);
  }

  // another object's field
  both() {
    this.library.load();
    return this.backup.items;
  }

  // read in a callback, which runs later
  later() {
    this.library.load();
    setTimeout(() => show(this.library.items), 100);
  }

  // the caller sets the value itself first
  reset() {
    this.library.load();
    this.library.items = [];
    show(this.library.items);
  }

  // said why
  warm() {
    void this.library.load(); // shown from the cache until it lands
    show(this.library.items);
  }

  // an object nothing is known about
  unknown() {
    other.load();
    return other.items;
  }
}
