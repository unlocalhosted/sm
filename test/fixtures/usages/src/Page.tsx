import { useState } from 'react';

// a page: nothing in the project renders it, so nothing is known about its props
export default function Page({ title }: { title: string }) {
  const [value, setValue] = useState(title);
  return <input value={value} onChange={e => setValue(e.target.value)} />;
}
