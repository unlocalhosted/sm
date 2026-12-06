// sm/no-rollback (spec 21.6.1): the optimistic update of TanStack's guide with its second half missing, the guide's
// own form, and look-alikes.
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { trpc } from './trpc';

type Todo = { id: string; title: string; done: boolean };
declare function saveTodo(todo: Todo): Promise<Todo>;

// flagged: the cache is changed ahead of the answer and nothing puts it back
export function useToggleTodo() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: saveTodo,
    onMutate: async (next: Todo) => {
      await queryClient.cancelQueries({ queryKey: ['todos'] });
      queryClient.setQueryData(['todos'], (old: Todo[] = []) => old.map(t => (t.id === next.id ? next : t)));
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['todos'] }),
  });
}

// flagged: an `onError` that only shows a message
export function useRenameTodo() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: saveTodo,
    onMutate: (next: Todo) => {
      queryClient.setQueriesData({ queryKey: ['todos'] }, (old: Todo[] = []) => old.map(t => (t.id === next.id ? next : t)));
    },
    onError: (error: Error) => { console.error(error.message); },
  });
}

// flagged: tRPC's helpers, the same cache
export function StarButton({ id }: { id: string }) {
  const utils = trpc.useUtils();
  const star = trpc.todo.star.useMutation({
    onMutate: ({ id }) => {
      utils.todo.byId.setData({ id }, (old) => (old ? { ...old, starred: true } : old));
    },
  });
  return <button onClick={() => star.mutate({ id })}>Star</button>;
}

// clean: the fixed twin, as the guide writes it
export function useToggleTodoFixed() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: saveTodo,
    onMutate: async (next: Todo) => {
      await queryClient.cancelQueries({ queryKey: ['todos'] });
      const previous = queryClient.getQueryData<Todo[]>(['todos']);
      queryClient.setQueryData(['todos'], (old: Todo[] = []) => old.map(t => (t.id === next.id ? next : t)));
      return { previous };
    },
    onError: (_error, _next, context) => { queryClient.setQueryData(['todos'], context?.previous); },
  });
}

// clean: no rollback, but the list is read again whatever happens
export function useArchiveTodo() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: saveTodo,
    onMutate: (next: Todo) => { queryClient.setQueryData(['todos', next.id], next); },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['todos'] }),
  });
}

// clean: `onMutate` that does not touch the cache
export function useDeleteTodo(onStart: () => void) {
  return useMutation({ mutationFn: saveTodo, onMutate: () => { onStart(); } });
}

// clean: the failure handler is written elsewhere, and options spread in may hold one
export function useMoveTodo(rollback: () => void, rest: object) {
  const queryClient = useQueryClient();
  const a = useMutation({ mutationFn: saveTodo, onMutate: (t: Todo) => { queryClient.setQueryData(['todos', t.id], t); }, onError: rollback });
  const b = useMutation({ mutationFn: saveTodo, onMutate: (t: Todo) => { queryClient.setQueryData(['todos', t.id], t); }, ...rest });
  return [a, b];
}
