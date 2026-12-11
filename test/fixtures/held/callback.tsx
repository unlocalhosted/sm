import { useCallback, useState } from 'react';
declare function signIn(kind: string, data: FormData): Promise<void>;
type Step = 'request' | 'verify' | 'done';
export function ResetFlow() {
  const [step, setStep] = useState<Step>('request');
  const [loading, setLoading] = useState(false);
  async function handleRequest(data: FormData) {
    await signIn('password', data);
    setStep('verify');
  }
  async function handleVerify(data: FormData) {
    setLoading(true);
    try {
      await signIn('password', data);
      setStep('done');
    } finally {
      setLoading(false);
    }
  }
  // a second way out, never turned off
  const cancel = useCallback(() => setStep('request'), []);
  return (
    <div>
      {step === 'request' && <form onSubmit={() => handleRequest(new FormData())} />}
      {step === 'verify' && <form onSubmit={() => handleVerify(new FormData())}><button disabled={loading} onClick={() => setStep('request')}>Send another</button><button onClick={cancel}>Cancel</button></form>}
    </div>
  );
}
