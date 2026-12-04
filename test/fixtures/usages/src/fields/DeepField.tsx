import { useState } from 'react';

// the same copy; its parent hands the value down from a grandparent's state
export function DeepField({ label }: { label: string }) {
  const [value, setValue] = useState(label);
  return <input value={value} onChange={e => setValue(e.target.value)} />;
}
