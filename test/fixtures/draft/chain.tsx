// One handler, two steps: an `else if` runs only when the first branch did not, so its test reads the state as it was
// (the first branch's setter call does not make it stale).
import { useState, useCallback } from 'react';
export function Eliminate() {
  const [step, setStep] = useState<'intro' | 'hashmap' | 'sort'>('intro');
  const pick = useCallback((id: string) => {
    if (id === 'hashmap' && step === 'intro') {
      setStep('hashmap');
    } else if (id === 'sort' && step === 'hashmap') {
      setStep('sort');
    }
  }, [step]);
  const back = () => { if (step !== 'sort') return; setStep('intro'); };
  return <div onClick={() => pick('hashmap')} onBlur={back}>{step}</div>;
}
