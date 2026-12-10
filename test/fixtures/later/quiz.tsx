import { useState } from 'react';
declare function after(ms: number, fn: () => void): void;
type Phase = 'ask' | 'reveal' | 'next' | 'done';
export function Quiz() {
  const [phase, setPhase] = useState<Phase>('ask');
  const answer = () => { setPhase('reveal'); after(800, () => setPhase('next')); };
  const finish = () => { after(500, () => setPhase('done')); };
  return (
    <div>
      {phase === 'ask' && <button onClick={answer}>Answer</button>}
      {phase === 'next' && <button onClick={finish}>Finish</button>}
      {phase === 'reveal' && <button onClick={() => setPhase('ask')}>Back</button>}
    </div>
  );
}
