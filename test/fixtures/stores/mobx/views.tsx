// sm/not-observed: components that read a store's observable field while rendering, with and without `observer`.
import { observer } from 'mobx-react-lite';
import { settings } from './store';
import { useStores } from './useStores';
import { useTodos } from './useTodos';
import { useTheme } from './theme';

// flagged: a part of the root store, read in render, no observer
export function Sidebar() {
  const { ui } = useStores();
  return <aside hidden={!ui.sidebarOpen}>menu</aside>;
}

// flagged: a field taken straight off the store a hook hands back
export function TodoCount() {
  const { count } = useTodos();
  return <span>{count}</span>;
}

// flagged: through the root, inside a list's callback (it runs while rendering)
export const TodoList = () => {
  const stores = useStores();
  return <ul>{stores.todoStore.todos.map(t => <li key={t}>{t}</li>)}</ul>;
};

// flagged: an imported store object
export function SettingsBadge() {
  return <b>{settings.sidebarOpen ? 'open' : 'closed'}</b>;
}

// clean: the fixed twins
export const SidebarFixed = observer(function SidebarFixed() {
  const { ui } = useStores();
  return <aside hidden={!ui.sidebarOpen}>menu</aside>;
});

function TodoCountInner() {
  const { count } = useTodos();
  return <span>{count}</span>;
}
export const TodoCountFixed = observer(TodoCountInner);

// clean: the store is read only in a click handler, and its action is only handed on
export function ToggleButton() {
  const { ui, todoStore } = useStores();
  const onClick = () => { if (!ui.sidebarOpen) todoStore.add('first'); };
  return <button onClick={onClick} onDoubleClick={ui.toggle}>Toggle</button>;
}

// clean: an action called, nothing observable read
export function AddButton() {
  const { todoStore } = useStores();
  return <button onClick={() => todoStore.add('new')}>Add</button>;
}

// clean: a hook that leads to no MobX class
export function Themed() {
  const { count } = useTheme();
  return <i>{count}</i>;
}
