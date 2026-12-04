import { useState } from 'react';

// the same copy; the parent remounts it with a key
export function KeyedField({ name }: { name: string }) {
  const [value, setValue] = useState(name);
  return <input value={value} onChange={e => setValue(e.target.value)} />;
}
