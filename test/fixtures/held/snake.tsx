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
  async function handle_verify(data: FormData) {
    setLoading(true);
    try {
      await signIn('password', data);
      setStep('done');
    } finally {
      setLoading(false);
    }
  }
  return (
    <div>
      {step === 'request' && <form onSubmit={() => handleRequest(new FormData())} />}
      {step === 'verify' && <form onSubmit={() => handle_verify(new FormData())}><button disabled={loading} onClick={() => setStep('request')}>Send another</button></form>}
    </div>
  );
}
