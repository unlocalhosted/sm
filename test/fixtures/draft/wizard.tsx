// A three-step wizard: every write sits under a test of `step` in the JSX, inline or through a named handler.
import { useState } from 'react';
export function Wizard() {
  const [step, setStep] = useState<'pick' | 'fill' | 'review'>('pick');
  const back = () => setStep('pick');
  return <div>
    {step === 'pick' && <button onClick={() => setStep('fill')}>Next</button>}
    {step === 'fill' && <p><button onClick={back}>Back</button><button onClick={() => setStep('review')}>Review</button></p>}
    {step === 'review' && <button onClick={() => setStep('fill')}>Edit</button>}
  </div>;
}
