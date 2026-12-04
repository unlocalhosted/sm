import { Library } from './Library';

export class RootStore {
  library: Library;
  constructor() {
    this.library = new Library();
  }
}
