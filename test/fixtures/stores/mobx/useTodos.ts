import { useStores } from './useStores';
import type { TodoStore } from './store';

export const useTodos = (): TodoStore => useStores().todoStore;
