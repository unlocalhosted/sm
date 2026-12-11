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
  async function handleVerify(data: FormData) {
    setLoading(true);
    try {
      await signIn('password', data);
      setStep('done');
    } finally {
      setLoading(false);
    }
  }
  function goBack() { setStep('request'); }
  // Escape reaches the same way out, with no button to turn off
  function onEscape() { goBack(); }
  return (
    <div onKeyDown={onEscape}>
      {step === 'request' && <form onSubmit={() => handleRequest(new FormData())} />}
      {step === 'verify' && <form onSubmit={() => handleVerify(new FormData())}><button disabled={loading} onClick={goBack}>Send another</button></form>}
    </div>
  );
}
