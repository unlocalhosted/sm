import { makeAutoObservable } from 'mobx';
export class DocStore {
  status: 'idle' | 'loading' | 'ready' | 'closed' = 'idle';
  doc: any = null;
  constructor() { makeAutoObservable(this); }
  async open(id: string) {
    this.status = 'loading';
    const res = await fetch(`/api/docs/${id}`);
    this.doc = await res.json();
    this.status = 'ready';
  }
  close() {
    this.status = 'closed';
    this.doc = null;
  }
}
