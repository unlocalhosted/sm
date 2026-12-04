import { useState } from 'react';

// the same copy; every parent passes a literal
export function FixedField({ name }: { name: string }) {
  const [value, setValue] = useState(name);
  return <input value={value} onChange={e => setValue(e.target.value)} />;
}
