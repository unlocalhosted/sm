import { useState } from 'react';

// copies its prop once; the parent passes its own state and no key
export function PlainField({ name, onSave }: { name: string; onSave: (v: string) => void }) {
  const [value, setValue] = useState(name);
  return <input value={value} onChange={e => setValue(e.target.value)} onBlur={() => onSave(value)} />;
}
