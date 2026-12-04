// The tests are named first (`const isPick = step === 'pick'`), then used in the JSX.
import { useState } from 'react';
export function Alias() {
  const [step, setStep] = useState<'pick' | 'fill' | 'done'>('pick');
  const isPick = step === 'pick';
  const filling = step === 'fill';
  return <div>
    {isPick && <button onClick={() => setStep('fill')}>Next</button>}
    {filling ? <button onClick={() => setStep('done')}>Finish</button> : null}
    {!isPick && !filling && <button onClick={() => setStep('pick')}>Again</button>}
  </div>;
}
