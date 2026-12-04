// `reset` is used under a test of `step` and also with none: nothing says which state it leaves.
import { useState } from 'react';
export function Mixed() {
  const [step, setStep] = useState<'a' | 'b' | 'c'>('a');
  const reset = () => setStep('a');
  return <div>
    {step === 'a' && <button onClick={() => setStep('b')}>Next</button>}
    {step === 'b' && <p><button onClick={() => setStep('c')}>Next</button><button onClick={reset}>Back</button></p>}
    <button onClick={reset}>Start over</button>
  </div>;
}
