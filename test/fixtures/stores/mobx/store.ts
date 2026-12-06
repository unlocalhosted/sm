// A MobX store, its root, and the hook components reach it by (spec 21.6.2).
import { makeAutoObservable, makeObservable, observable, computed, action } from 'mobx';

export class TodoStore {
  todos: string[] = [];
  filter = '';
  constructor() {
    makeObservable(this, { todos: observable, filter: observable, count: computed, add: action });
  }
  get count() { return this.todos.length; }
  add(title: string) { this.todos.push(title); }
}

export class UiStore {
  sidebarOpen = false;
  constructor() { makeAutoObservable(this); }
  toggle = () => { this.sidebarOpen = !this.sidebarOpen; };
}

export class RootStore {
  todoStore = new TodoStore();
  ui = new UiStore();
}

export const settings = new UiStore();
