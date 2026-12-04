import { memo, useState } from 'react';

// the same copy; the parent mounts it only while the dialog is open
function DialogFieldInner({ name }: { name: string }) {
  const [value, setValue] = useState(name);
  return <input value={value} onChange={e => setValue(e.target.value)} />;
}
export default memo(DialogFieldInner);
