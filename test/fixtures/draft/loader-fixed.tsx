// The loader of loader.tsx with a run number: an answer whose load was cancelled is ignored.
import { useRef, useState } from 'react';
export function Loader({ load }: { load: () => Promise<void> }) {
  const [status, setStatus] = useState<'idle' | 'loading' | 'done'>('idle');
  const run = useRef(0);
  async function start() {
    const mine = ++run.current;
    setStatus('loading');
    await load();
    if (run.current !== mine) return;
    setStatus('done');
  }
  if (status === 'idle') return <button onClick={start}>Load</button>;
  return status === 'loading' ? <button onClick={() => { run.current++; setStatus('idle'); }}>Cancel</button> : <p>Done</p>;
}
