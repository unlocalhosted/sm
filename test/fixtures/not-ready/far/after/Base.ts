export class Base {
  ordered: string[] = [];

  async refetch() {
    const res = await fetch('/list');
    this.ordered = await res.json();
  }
}
