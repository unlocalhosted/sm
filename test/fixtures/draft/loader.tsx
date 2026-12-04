// A load with a cancel: the answer's write comes after the await, with no test that the load is still wanted.
import { useState } from 'react';
export function Loader({ load }: { load: () => Promise<void> }) {
  const [status, setStatus] = useState<'idle' | 'loading' | 'done'>('idle');
  async function start() {
    setStatus('loading');
    await load();
    setStatus('done');
  }
  if (status === 'idle') return <button onClick={start}>Load</button>;
  return status === 'loading' ? <button onClick={() => setStatus('idle')}>Cancel</button> : <p>Done</p>;
}
