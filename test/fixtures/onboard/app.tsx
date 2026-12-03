// Spec 22: an app onboarded without a line of it edited. Two machines (a wizard and a loader), a tab bar that is not
// one, and one known bug (a save that a failure leaves disabled), which the baseline keeps as debt.
import { useState } from 'react';
export function Steps() {
  const [stage, setStage] = useState<'lab' | 'gate' | 'done'>('lab');
  return <div>
    {stage === 'lab' && <button onClick={() => setStage('gate')}>next</button>}
    {stage === 'gate' && <button onClick={() => setStage('done')}>next</button>}
    {stage === 'done' && <p />}
  </div>;
}
export function Loader({ load }: { load: () => Promise<string> }) {
  const [status, setStatus] = useState<'idle' | 'loading' | 'done' | 'error'>('idle');
  async function go() { setStatus('loading'); try { await load(); setStatus('done'); } catch { setStatus('error'); } }
  return status === 'loading' ? <p>…</p> : <button onClick={go}>{status}</button>;
}
export function Tabs() {
  const [tab, setTab] = useState<'a' | 'b' | 'c'>('a');
  return <div><button onClick={() => setTab('a')} /><button onClick={() => setTab('b')} /><button onClick={() => setTab('c')} />{tab === 'a' ? 1 : tab === 'b' ? 2 : 3}</div>;
}
export function Save({ save }: { save: () => Promise<void> }) {
  const [saving, setSaving] = useState(false);
  async function onClick() { setSaving(true); await save(); setSaving(false); }
  return <button disabled={saving} onClick={onClick}>Save</button>;
}
// SAFE
export function Pay({ pay }: { pay: () => Promise<void> }) {
  const [paying, setPaying] = useState(false);
  async function onClick() { setPaying(true); try { await pay(); } finally { setPaying(false); } }
  return <button disabled={paying} onClick={onClick}>Pay</button>;
}
