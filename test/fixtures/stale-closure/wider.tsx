// The set shape, wider (spec 21.3.2): one step away, a toggle, a copied Set, a listener an effect adds once, a class
// component and a Zustand action. Each beside its fix; look-alikes at the end.
import React, { useEffect, useState } from 'react';
import { create } from 'zustand';

declare function upload(file: File): Promise<string>;
declare function save(value: unknown): Promise<void>;
declare const socket: { on(name: string, fn: (m: string) => void): void; off(name: string, fn: (m: string) => void): void };

// one step away: the list is rebuilt into a local after the wait
export function Hop() {
  const [files, setFiles] = useState<string[]>([]);
  const add = async (file: File) => {
    const url = await upload(file);
    const next = [...files, url];
    setFiles(next);
  };
  return <input type="file" onChange={e => add(e.target.files![0])} data-count={files.length} />;
}

// fixed
export function HopFn() {
  const [files, setFiles] = useState<string[]>([]);
  const add = async (file: File) => {
    const url = await upload(file);
    setFiles(prev => [...prev, url]);
  };
  return <input type="file" onChange={e => add(e.target.files![0])} data-count={files.length} />;
}

// a toggle after a wait: two presses both flip the same old value
export function Toggle() {
  const [open, setOpen] = useState(false);
  const flip = async () => {
    await save('seen');
    setOpen(!open);
  };
  return <button onClick={flip}>{open ? 'close' : 'open'}</button>;
}

// fixed
export function ToggleFn() {
  const [open, setOpen] = useState(false);
  const flip = async () => {
    await save('seen');
    setOpen(o => !o);
  };
  return <button onClick={flip}>{open ? 'close' : 'open'}</button>;
}

// a Set copied from the old one after the wait
export function Picked() {
  const [picked, setPicked] = useState(new Set<string>());
  const pick = async (id: string) => {
    await save(id);
    const next = new Set(picked);
    next.add(id);
    setPicked(next);
  };
  return <button onClick={() => pick('a')}>{picked.size}</button>;
}

// fixed
export function PickedFn() {
  const [picked, setPicked] = useState(new Set<string>());
  const pick = async (id: string) => {
    await save(id);
    setPicked(prev => new Set(prev).add(id));
  };
  return <button onClick={() => pick('a')}>{picked.size}</button>;
}

// a listener added once: every message is added to the list of the first render
export function Feed() {
  const [messages, setMessages] = useState<string[]>([]);
  useEffect(() => {
    const onMessage = (m: string) => setMessages([...messages, m]);
    socket.on('message', onMessage);
    return () => socket.off('message', onMessage);
  }, []);
  return <ul>{messages.map(m => <li key={m}>{m}</li>)}</ul>;
}

// a key listener written in the call, added once
export function Menu() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    window.addEventListener('keydown', e => { if (e.key === 'm') setOpen(!open); });
  }, []);
  return <nav hidden={!open} />;
}

// look-alike: the effect names the state, so the listener is added again with the new list
export function FeedDeps() {
  const [messages, setMessages] = useState<string[]>([]);
  useEffect(() => {
    const onMessage = (m: string) => setMessages([...messages, m]);
    socket.on('message', onMessage);
    return () => socket.off('message', onMessage);
  }, [messages]);
  return <ul>{messages.map(m => <li key={m}>{m}</li>)}</ul>;
}

// fixed
export function FeedFn() {
  const [messages, setMessages] = useState<string[]>([]);
  useEffect(() => {
    const onMessage = (m: string) => setMessages(prev => [...prev, m]);
    socket.on('message', onMessage);
    return () => socket.off('message', onMessage);
  }, []);
  return <ul>{messages.map(m => <li key={m}>{m}</li>)}</ul>;
}

// a class component: the list is rebuilt from this.state after the wait
export class Gallery extends React.Component<{}, { items: string[]; busy: boolean }> {
  state = { items: [] as string[], busy: false };
  add = async (file: File) => {
    const url = await upload(file);
    this.setState({ items: [...this.state.items, url] });
  };
  addTaken = async (file: File) => {
    const { items } = this.state;
    const url = await upload(file);
    this.setState({ items: items.concat(url), busy: false });
  };
  // fixed: the updater form
  addFn = async (file: File) => {
    const url = await upload(file);
    this.setState(state => ({ items: [...state.items, url] }));
  };
  // look-alike: no wait
  addNow = (url: string) => {
    this.setState({ items: [...this.state.items, url] });
  };
  render() { return <b>{this.state.items.length}</b>; }
}

// a Zustand action: the list is taken from get() before the wait and written back after it
export const useCart = create<{ items: string[]; add(id: string): Promise<void>; addFn(id: string): Promise<void>; addFresh(id: string): Promise<void> }>()((set, get) => ({
  items: [],
  add: async (id) => {
    const { items } = get();
    await save(id);
    set({ items: [...items, id] });
  },
  // fixed: the functional form
  addFn: async (id) => {
    await save(id);
    set(state => ({ items: [...state.items, id] }));
  },
  // fixed: get() again after the wait
  addFresh: async (id) => {
    await save(id);
    const items = get().items;
    set({ items: [...items, id] });
  },
}));

// look-alike: the local was made before the wait and sent with the request; the answer is filed as the same list
export function Sent() {
  const [tags, setTags] = useState<string[]>([]);
  const add = async (tag: string) => {
    const next = [...tags, tag];
    await save(next);
    setTags(next);
  };
  return <button onClick={() => add('x')}>{tags.length}</button>;
}

// look-alike: a toggle with no wait
export function Plain() {
  const [open, setOpen] = useState(false);
  return <button onClick={() => setOpen(!open)}>{String(open)}</button>;
}
