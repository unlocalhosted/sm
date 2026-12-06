import { useState } from 'react';
export default function ({ save }: { save: () => Promise<void> }) {
  const [saving, setSaving] = useState(false);
  async function onClick() { setSaving(true); await save(); setSaving(false); }
  return <button disabled={saving} onClick={onClick}>Save</button>;
}
