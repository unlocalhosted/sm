// A wait that is put back in one place only: the `.then` of a chain with no `.catch`, the `catch` and not the success
// path, or past a `return` that leaves before the request is made. Each beside the same code done right.
import { useState } from 'react';
// stuck-wait: yes (then only)
export function Refresh({ mutate }: { mutate: (key: string) => Promise<void> }) {
  const [refreshing, setRefreshing] = useState(false);
  const onClick = () => { setRefreshing(true); mutate('exports').then(() => setRefreshing(false)); };
  return <button onClick={onClick}>{refreshing ? 'Refreshing' : 'Refresh'}</button>;
}
// stuck-wait: no (then and catch)
export function Refresh2({ mutate }: { mutate: (key: string) => Promise<void> }) {
  const [refreshing, setRefreshing] = useState(false);
  const onClick = () => { setRefreshing(true); mutate('exports').then(() => setRefreshing(false)).catch(() => setRefreshing(false)); };
  return <button onClick={onClick}>{refreshing ? 'Refreshing' : 'Refresh'}</button>;
}
// stuck-wait: no (finally on the chain)
export function Refresh3({ mutate }: { mutate: (key: string) => Promise<void> }) {
  const [refreshing, setRefreshing] = useState(false);
  const onClick = () => { setRefreshing(true); mutate('exports').then(() => console.log('ok')).finally(() => setRefreshing(false)); };
  return <button onClick={onClick}>{refreshing ? 'Refreshing' : 'Refresh'}</button>;
}
// stuck-wait: yes (awaited chain; the release is in a function the `.then` calls)
export function Cover({ uploadAsset, onChange }: { uploadAsset: (f: File) => Promise<{ url: string }>; onChange: (url: string) => void }) {
  const [uploading, setUploading] = useState(false);
  const [image, setImage] = useState<File | null>(null);
  const submit = async () => {
    if (!image) return;
    setUploading(true);
    const uploadDone = (url: string) => { onChange(url); setUploading(false); setImage(null); };
    await uploadAsset(image).then((res) => uploadDone(res.url));
  };
  return <button disabled={uploading} onClick={submit}>Upload</button>;
}
// stuck-wait: yes (put back only in the catch; the dialog stays mounted, hidden, with `saving` on)
export function RolesDialog({ visible, assignRole, onClose }: { visible: boolean; assignRole: () => Promise<void>; onClose: (done?: boolean) => void }) {
  const [saving, setSaving] = useState(false);
  const onConfirm = async () => {
    setSaving(true);
    try { await assignRole(); onClose(true); }
    catch (e) { setSaving(false); }
  };
  return visible ? <button disabled={saving} onClick={onConfirm}>Update</button> : null;
}
// stuck-wait: no (the same with a finally)
export function RolesDialog2({ visible, assignRole, onClose }: { visible: boolean; assignRole: () => Promise<void>; onClose: (done?: boolean) => void }) {
  const [saving, setSaving] = useState(false);
  const onConfirm = async () => {
    setSaving(true);
    try { await assignRole(); onClose(true); }
    finally { setSaving(false); }
  };
  return visible ? <button disabled={saving} onClick={onConfirm}>Update</button> : null;
}
// stuck-wait: no (success leaves the page, so the button rightly keeps waiting)
export function SignIn({ signInWith, router }: { signInWith: () => Promise<void>; router: { push(to: string): void } }) {
  const [loading, setLoading] = useState(false);
  const onClick = async () => {
    setLoading(true);
    try { await signInWith(); router.push('/home'); }
    catch (e) { setLoading(false); }
  };
  return <button disabled={loading} onClick={onClick}>Sign in</button>;
}
// stuck-wait: yes (a return between the set and the request)
export function Secrets({ ready, loadSecrets }: { ready: boolean; loadSecrets: () => Promise<void> }) {
  const [loadingSecrets, setLoadingSecrets] = useState(false);
  const load = async () => {
    setLoadingSecrets(true);
    if (!ready) return;
    await loadSecrets();
    setLoadingSecrets(false);
  };
  return <button disabled={loadingSecrets} onClick={load}>Show</button>;
}
// stuck-wait: no (the return comes before the set)
export function Secrets2({ ready, loadSecrets }: { ready: boolean; loadSecrets: () => Promise<void> }) {
  const [loadingSecrets, setLoadingSecrets] = useState(false);
  const load = async () => {
    if (!ready) return;
    setLoadingSecrets(true);
    try { await loadSecrets(); } finally { setLoadingSecrets(false); }
  };
  return <button disabled={loadingSecrets} onClick={load}>Show</button>;
}
// stuck-wait: yes (the answer says it failed, and that branch ends with the wait still on)
export function Downgrade({ patch, notify }: { patch: () => Promise<{ error?: string }>; notify: (m: string) => void }) {
  const [isSubmitting, setIsSubmitting] = useState(false);
  const submit = async () => {
    try {
      setIsSubmitting(true);
      const res = await patch();
      if (res.error) { notify(res.error); } else { notify('done'); setIsSubmitting(false); }
    } catch (e) { setIsSubmitting(false); }
  };
  return <button disabled={isSubmitting} onClick={submit}>Downgrade</button>;
}
// stuck-wait: no (both branches put it back)
export function Downgrade2({ patch, notify }: { patch: () => Promise<{ error?: string }>; notify: (m: string) => void }) {
  const [isSubmitting, setIsSubmitting] = useState(false);
  const submit = async () => {
    try {
      setIsSubmitting(true);
      const res = await patch();
      if (res.error) { notify(res.error); } else { notify('done'); }
      setIsSubmitting(false);
    } catch (e) { setIsSubmitting(false); }
  };
  return <button disabled={isSubmitting} onClick={submit}>Downgrade</button>;
}
// stuck-wait: no (put back just before the return)
export function SignUp({ ok, signUp }: { ok: boolean; signUp: () => Promise<void> }) {
  const [isLoading, setIsLoading] = useState(false);
  const submit = async () => {
    setIsLoading(true);
    if (!ok) { setIsLoading(false); return; }
    try { await signUp(); } finally { setIsLoading(false); }
  };
  return <button disabled={isLoading} onClick={submit}>Sign up</button>;
}
// stuck-wait: no (a store's bound action answers with its failure; by its name alone it does not throw)
export function Audits({ actions }: { actions: { getAudits(): Promise<{ error?: unknown }> } }) {
  const [isLoadingAudits, setIsLoadingAudits] = useState(false);
  const reload = () => { setIsLoadingAudits(true); actions.getAudits().then(() => setIsLoadingAudits(false)); };
  return <button onClick={reload}>{isLoadingAudits ? 'Loading' : 'Reload'}</button>;
}
// stuck-wait: no (a switch turned on, and back off when it fails: on is where it should stay)
export function KeyPill({ visible, reveal }: { visible: boolean; reveal: () => Promise<void> }) {
  const [show, setShow] = useState(false);
  const toggle = async () => {
    setShow(true);
    try { await reveal(); } catch { setShow(false); }
  };
  return visible ? <button onClick={toggle}>{show ? 'Hide' : 'Show'}</button> : null;
}
// stuck-wait: no (one branch leaves by address, the other puts it back)
export function Login({ post }: { post: () => Promise<{ redirect?: string }> }) {
  const [isSubmitting, setSubmitting] = useState(false);
  const submit = async () => {
    setSubmitting(true);
    try {
      const response = await post();
      if (response.redirect) { window.location.href = response.redirect; } else { setSubmitting(false); }
    } catch { setSubmitting(false); }
  };
  return <button disabled={isSubmitting} onClick={submit}>Continue</button>;
}
// stuck-wait: no (a last state set in a branch that returns: the request further down is not on its way)
export function Form({ valid, send }: { valid: boolean; send: () => Promise<void> }) {
  const [submitState, setSubmitState] = useState<'idle' | 'loading' | 'error' | 'success'>('idle');
  const submit = async () => {
    if (!valid) { setSubmitState('error'); return; }
    setSubmitState('loading');
    try { await send(); setSubmitState('success'); } catch { setSubmitState('error'); }
  };
  return <button disabled={submitState === 'loading'} onClick={submit}>Send</button>;
}
// stuck-wait: no (success calls a function of the file that puts it back)
export function DeleteDialog({ isOpen, remove, onClose }: { isOpen: boolean; remove: () => Promise<void>; onClose: () => void }) {
  const [isDeleteLoading, setIsDeleteLoading] = useState(false);
  const finishDelete = () => { onClose(); setIsDeleteLoading(false); };
  const onDelete = async () => {
    setIsDeleteLoading(true);
    try { await remove(); finishDelete(); } catch { setIsDeleteLoading(false); }
  };
  return isOpen ? <button disabled={isDeleteLoading} onClick={onDelete}>Delete</button> : null;
}
// stuck-wait: no (a last state in a branch whose outer block returns)
export function Form2({ seen, redirect, send }: { seen: boolean; redirect?: string; send: () => Promise<void> }) {
  const [submitState, setSubmitState] = useState<'idle' | 'loading' | 'error' | 'success'>('idle');
  const submit = async () => {
    if (seen) {
      if (redirect) { window.location.href = redirect; } else { setSubmitState('error'); }
      return;
    }
    setSubmitState('loading');
    try { await send(); setSubmitState('success'); } catch { setSubmitState('error'); }
  };
  return <button disabled={submitState === 'loading'} onClick={submit}>Send</button>;
}
