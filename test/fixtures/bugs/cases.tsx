// Spec 21 and 18.3: the order-of-events bugs a component's state can have, each beside the same code done right, and
// values that look like machines but have no history (a tab bar, a value copied from data, a hover and a press).
import { useEffect, useRef, useState } from 'react';
// stuck-wait: yes
export function Save({ save }: { save: () => Promise<void> }) {
  const [saving, setSaving] = useState(false);
  async function onClick() { setSaving(true); await save(); setSaving(false); }
  return <button disabled={saving} onClick={onClick}>Save</button>;
}
// stuck-wait: no (finally)
export function Save2({ save }: { save: () => Promise<void> }) {
  const [saving, setSaving] = useState(false);
  async function onClick() { setSaving(true); try { await save(); } finally { setSaving(false); } }
  return <button disabled={saving} onClick={onClick}>Save</button>;
}
// stuck-wait: no (catch swallows, release after)
export function Save3({ save }: { save: () => Promise<void> }) {
  const [saving, setSaving] = useState(false);
  async function onClick() { setSaving(true); try { await save(); } catch (e) { console.error(e); } setSaving(false); }
  return <button disabled={saving} onClick={onClick}>Save</button>;
}
// stuck-wait: yes (catch returns without release)
export function Save4({ save }: { save: () => Promise<void> }) {
  const [saving, setSaving] = useState(false);
  async function onClick() { setSaving(true); try { await save(); } catch (e) { alert('no'); return; } setSaving(false); }
  return <button disabled={saving} onClick={onClick}>Save</button>;
}
// late-answer: yes
export function Loader({ load }: { load: () => Promise<string> }) {
  const [status, setStatus] = useState<'idle' | 'loading' | 'done' | 'error'>('idle');
  async function go() { setStatus('loading'); try { await load(); setStatus('done'); } catch { setStatus('error'); } }
  function cancel() { setStatus('idle'); }
  return status === 'loading' ? <button onClick={cancel}>Cancel</button> : <button onClick={go}>Load</button>;
}
// late-answer: no (run token)
export function Loader2({ load }: { load: () => Promise<string> }) {
  const [status, setStatus] = useState<'idle' | 'loading' | 'done'>('idle');
  const run = useRef(0);
  async function go() { const mine = ++run.current; setStatus('loading'); try { await load(); if (run.current !== mine) return; setStatus('done'); } finally {} }
  function cancel() { run.current++; setStatus('idle'); }
  return status === 'loading' ? <button onClick={cancel}>Cancel</button> : <button onClick={go}>Load</button>;
}
// effect-race: yes
export function Profile({ id }: { id: string }) {
  const [user, setUser] = useState<string | null>(null);
  useEffect(() => { fetch('/u/' + id).then(r => r.text()).then(t => setUser(t)); }, [id]);
  return <p>{user}</p>;
}
// effect-race: no (ignore flag)
export function Profile2({ id }: { id: string }) {
  const [user, setUser] = useState<string | null>(null);
  useEffect(() => { let ignore = false; fetch('/u/' + id).then(r => r.text()).then(t => { if (!ignore) setUser(t); }); return () => { ignore = true; }; }, [id]);
  return <p>{user}</p>;
}
// effect-race: yes (async function inside)
export function Profile3({ id }: { id: string }) {
  const [user, setUser] = useState<string | null>(null);
  useEffect(() => { async function run() { const r = await fetch('/u/' + id); setUser(await r.text()); } run(); }, [id]);
  return <p>{user}</p>;
}
// timer-overlap: yes
export function Copy({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  function copy() { navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 1500); }
  return <button onClick={copy}>{copied ? 'Copied' : 'Copy'}</button>;
}
// timer-overlap: no (cleared)
export function Copy2({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const t = useRef<number>();
  function copy() { navigator.clipboard.writeText(text); setCopied(true); clearTimeout(t.current); t.current = window.setTimeout(() => setCopied(false), 1500); }
  return <button onClick={copy}>{copied ? 'Copied' : 'Copy'}</button>;
}
// timer-overlap: no (guarded)
export function Copy3({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  function copy() { if (copied) return; setCopied(true); setTimeout(() => setCopied(false), 1500); }
  return <button onClick={copy}>{copied ? 'Copied' : 'Copy'}</button>;
}
// stuck-wait: no (waits for time only)
export function Demo() {
  const [on, setOn] = useState(false);
  async function play() { setOn(true); await wait(300); setOn(false); }
  return <button onClick={play}>{on ? 'on' : 'off'}</button>;
}
declare function wait(ms: number): Promise<void>;
// not machines: a tab bar (any tab from any tab), a value copied from data, hover and press side by side
export function Tabs() {
  const [tab, setTab] = useState<'a' | 'b' | 'c'>('a');
  return <div><button onClick={() => setTab('a')} /><button onClick={() => setTab('b')} /><button onClick={() => setTab('c')} />{tab === 'a' ? <p /> : tab === 'b' ? <i /> : <b />}</div>;
}
export function Picker({ onPick }: { onPick: (v: string) => void }) {
  const [mode, setMode] = useState<'x' | 'y' | 'z'>('x');
  return <select onChange={(e) => { setMode(e.target.value as 'x'); onPick(e.target.value); }}>{mode === 'x' ? 1 : mode === 'y' ? 2 : 3}</select>;
}
export function Pointer() {
  const [over, setOver] = useState(false);
  const [down, setDown] = useState(false);
  return <span onPointerEnter={() => setOver(true)} onPointerLeave={() => setOver(false)} onPointerDown={() => setDown(true)} onPointerUp={() => setDown(false)}>{over || down ? '!' : '.'}</span>;
}
// a machine: each step is reached only from the one before it
export function Steps() {
  const [stage, setStage] = useState<'lab' | 'gate' | 'done'>('lab');
  return <div>
    {stage === 'lab' && <button onClick={() => setStage('gate')}>next</button>}
    {stage === 'gate' && <button onClick={() => setStage('done')}>next</button>}
    {stage === 'done' && <p />}
  </div>;
}
// double-submit: yes (nothing held, nothing disabled)
export function Pay({ pay }: { pay: () => Promise<void> }) {
  async function onPay() { await pay(); }
  return <button onClick={onPay}>Pay</button>;
}
// double-submit: no (the button is disabled while it waits)
export function Pay2({ pay }: { pay: () => Promise<void> }) {
  const [paying, setPaying] = useState(false);
  async function onPay() { setPaying(true); try { await pay(); } finally { setPaying(false); } }
  return <button disabled={paying} onClick={onPay}>Pay</button>;
}
// double-submit: yes, through a fetch POST in a helper with a plain name
export function Order() {
  const place = () => fetch('/order', { method: 'POST' });
  async function go() { await place(); }
  return <button onClick={go}>Order</button>;
}
// double-submit: no, a read
export function Refresh2({ load }: { load: () => Promise<void> }) {
  return <button onClick={async () => { await load(); }}>Reload</button>;
}
