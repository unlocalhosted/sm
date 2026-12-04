import { useState } from 'react';

// the same copy; the parent hands the element to a call that shows it (a modal's content)
export function ModalField({ name }: { name: string }) {
  const [value, setValue] = useState(name);
  return <input value={value} onChange={e => setValue(e.target.value)} />;
}
