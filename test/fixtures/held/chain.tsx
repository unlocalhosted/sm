import { useState } from 'react';
declare function signIn(kind: string, data: FormData): Promise<void>;
type Step = 'request' | 'verify' | 'done';
export function ResetFlow() {
  const [step, setStep] = useState<Step>('request');
  const [loading, setLoading] = useState(false);
  async function handleRequest(data: FormData) {
    await signIn('password', data);
    setStep('verify');
  }
  function handleVerify(data: FormData) {
    setLoading(true);
    // no await: the answer is a promise chain
    signIn('password', data).then(() => setStep('done')).finally(() => setLoading(false));
  }
  return (
    <div>
      {step === 'request' && <form onSubmit={() => handleRequest(new FormData())} />}
      {step === 'verify' && <form onSubmit={() => handleVerify(new FormData())}><button disabled={loading} onClick={() => setStep('request')}>Send another</button></form>}
    </div>
  );
}
