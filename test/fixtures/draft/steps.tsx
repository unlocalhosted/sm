import { useState } from 'react';
export function Steps() {
  const [step, setStep] = useState(0);
  return (
    <div>
      {step === 0 && <button onClick={() => setStep(1)}>start</button>}
      {step === 1 && <button onClick={() => setStep(s => s + 1)}>next</button>}
      {step === 2 && <button onClick={() => setStep(0)}>again</button>}
    </div>
  );
}
