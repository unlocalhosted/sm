import { Base } from './Base';

export class Library extends Base {
  items: string[] = [];
  loading = false;

  async load() {
    this.loading = true;
    const res = await fetch('/library');
    this.items = await res.json();
    this.loading = false;
  }
}
