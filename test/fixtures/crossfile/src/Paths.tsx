import { useState } from 'react';
import { placeOrder } from './lib';
import { runCheck } from '@/api';
import { ping } from './a';
import { useSave } from './hooks/useSave';

// stuck, through a barrel and one more file
export function Order() {
  const [placing, setPlacing] = useState(false);
  const go = async () => {
    setPlacing(true);
    await placeOrder({ items: [] });
    setPlacing(false);
  };
  return <button disabled={placing} onClick={go}>Order</button>;
}

// stuck, through a tsconfig path alias
export function Aliased() {
  const [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true);
    await runCheck();
    setBusy(false);
  };
  return <button disabled={busy} onClick={go}>Check</button>;
}

// a.ts and b.ts call each other: nothing is learned, and the name `ping` says nothing
export function Cycle() {
  const [waiting, setWaiting] = useState(false);
  const go = async () => {
    setWaiting(true);
    await ping(1);
    setWaiting(false);
  };
  return <button disabled={waiting} onClick={go}>Ping</button>;
}

// stuck: the hook's `save` posts and does not catch; `saveQuietly` does
export function Hooked() {
  const { save, saveQuietly } = useSave();
  const [saving, setSaving] = useState(false);
  const [quiet, setQuiet] = useState(false);
  const loud = async () => {
    setSaving(true);
    await save({ a: 1 });
    setSaving(false);
  };
  const soft = async () => {
    setQuiet(true);
    await saveQuietly({ a: 1 });
    setQuiet(false);
  };
  return <><button disabled={saving} onClick={loud}>Save</button><button disabled={quiet} onClick={soft}>Save</button></>;
}
