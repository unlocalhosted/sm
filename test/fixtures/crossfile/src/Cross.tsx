import { useState } from 'react';
import { runCheck, saveSafely, saveDraft, validateForm, sendReport } from './api';

// stuck: runCheck awaits fetch and does not catch
export function Check() {
  const [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true);
    await runCheck();
    setBusy(false);
  };
  return <button disabled={busy} onClick={go}>Check</button>;
}

// clean: saveSafely catches its own failure
export function Safe() {
  const [saving, setSaving] = useState(false);
  const go = async () => {
    setSaving(true);
    await saveSafely({ a: 1 });
    setSaving(false);
  };
  return <button disabled={saving} onClick={go}>Save</button>;
}

// clean: saveDraft hands the failure back as a value
export function Draft() {
  const [saving, setSaving] = useState(false);
  const go = async () => {
    setSaving(true);
    await saveDraft({ a: 1 });
    setSaving(false);
  };
  return <button disabled={saving} onClick={go}>Draft</button>;
}

// clean: validateForm makes no request
export function Form() {
  const [checking, setChecking] = useState(false);
  const go = async () => {
    setChecking(true);
    await validateForm({ a: 'x' });
    setChecking(false);
  };
  return <button disabled={checking} onClick={go}>Validate</button>;
}

// stuck: sendReport catches the request and then throws its own error
export function Report() {
  const [sending, setSending] = useState(false);
  const go = async () => {
    setSending(true);
    await sendReport('r1');
    setSending(false);
  };
  return <button disabled={sending} onClick={go}>Report</button>;
}
