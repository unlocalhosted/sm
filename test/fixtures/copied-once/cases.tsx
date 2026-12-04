// @ts-nocheck
import { useEffect, useState } from 'react';
import { useForm } from 'react-hook-form';

// cal.com ProfileView (52959fe): the form takes its defaults before the user has loaded, and never again
export function ProfileView() {
  const { data: user, isLoading } = trpc.viewer.me.useQuery();
  const formMethods = useForm({
    defaultValues: {
      username: user?.username || '',
      name: user?.name || '',
    },
  });
  if (isLoading) return <p>Loading</p>;
  return <form onSubmit={formMethods.handleSubmit(save)}><input {...formMethods.register('name')} /></form>;
}

// its fix: the form is reset when the user arrives
export function ProfileViewFixed() {
  const { data: user, isLoading } = trpc.viewer.me.useQuery();
  const formMethods = useForm({ defaultValues: { username: user?.username || '', name: user?.name || '' } });
  const { reset } = formMethods;
  useEffect(() => {
    if (user) reset({ username: user?.username || '', name: user?.name || '' });
  }, [reset, user]);
  if (isLoading) return <p>Loading</p>;
  return <form onSubmit={formMethods.handleSubmit(save)}><input {...formMethods.register('name')} /></form>;
}

// the other fix react-hook-form offers: `values` follows the source
export function ProfileViewValues() {
  const { data: user } = trpc.viewer.me.useQuery();
  const form = useForm({ defaultValues: { name: user?.name || '' }, values: { name: user?.name || '' } });
  return <form onSubmit={form.handleSubmit(save)}><input {...form.register('name')} /></form>;
}

// look-alike for now: a prop copied by a field (Supabase's side panel inputs, f47a738). Followed, not reported: on real
// apps such a field is most often mounted fresh (a dialog, a `key`), 2 real of 20 read
export function RowInput({ row, onSave }) {
  const [value, setValue] = useState(row.value);
  return <input value={value} onChange={e => setValue(e.target.value)} onBlur={() => onSave(value)} />;
}

// fixed with an effect on the source
export function RowInputFixed({ row, onSave }) {
  const [value, setValue] = useState(row.value);
  useEffect(() => {
    setValue(row.value);
  }, [row.value]);
  return <input value={value} onChange={e => setValue(e.target.value)} onBlur={() => onSave(value)} />;
}

// fixed by noticing the change while rendering
export function RowInputDerived(props) {
  const [prev, setPrev] = useState(props.row);
  const [value, setValue] = useState(props.row.value);
  if (prev !== props.row) {
    setPrev(props.row);
    setValue(props.row.value);
  }
  return <input value={value} onChange={e => setValue(e.target.value)} />;
}

// a config value copied through a plain const
export function UnitPicker() {
  const { data } = useStorageConfig();
  const config = data?.config;
  const [unit, setUnit] = useState(config?.unit ?? 'MB');
  return <select value={unit} onChange={e => setUnit(e.target.value)} />;
}

// look-alike: the parent hands over a starting value on purpose
export function Counter({ initialCount, defaultStep = 1 }) {
  const [count, setCount] = useState(initialCount);
  const [step, setStep] = useState(defaultStep);
  return <button onClick={() => setCount(count + step)} onDoubleClick={() => setStep(2)}>{count}</button>;
}

// look-alike: the state starts from a constant and a ref, and the copy of a prop is never edited
const PAGE = 20;
export function List({ items }) {
  const box = useRef(null);
  const [size, setSize] = useState(PAGE);
  const [width, setWidth] = useState(box.current?.offsetWidth ?? 0);
  const [first] = useState(items[0]);
  return <ul ref={box} onClick={() => { setSize(size + PAGE); setWidth(1); }}>{items.slice(0, size).map(i => <li key={i}>{i}{first}{width}</li>)}</ul>;
}
