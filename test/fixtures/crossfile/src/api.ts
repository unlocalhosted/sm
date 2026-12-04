// Helpers a component calls. Their names say little; what they do is in their bodies.
export async function runCheck() {
  const res = await fetch('/api/check');
  return res.json();
}

// catches its own failure: a caller's await cannot throw
export async function saveSafely(body: unknown) {
  try {
    const res = await fetch('/api/save', { method: 'PUT', body: JSON.stringify(body) });
    return res.ok;
  } catch {
    return false;
  }
}

// hands a failure back as a value
export async function saveDraft(body: unknown) {
  try {
    await fetch('/api/draft', { method: 'PUT', body: JSON.stringify(body) });
    return { ok: true };
  } catch (error) {
    return { ok: false, error };
  }
}

// no request at all, whatever the name says
export async function validateForm(values: Record<string, string>) {
  const missing = Object.keys(values).filter(k => !values[k]);
  return missing.length === 0;
}

// posts: pressing twice makes two
export const newThing = (name: string) => fetch('/api/things', { method: 'POST', body: name });

// the name says "create", the body only reads
export const createLabel = (name: string) => fetch(`/api/labels?name=${name}`);

// catches the request, then throws its own error
export async function sendReport(id: string) {
  const res = await fetch(`/api/report/${id}`).catch(() => null);
  if (!res?.ok) throw new Error('report failed');
}
