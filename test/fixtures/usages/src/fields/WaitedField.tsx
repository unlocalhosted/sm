import { useState } from 'react';

// the same copy; the parent waits for the data before it renders this
export const WaitedField = (props: { user: { name: string } }) => {
  const [value, setValue] = useState(props.user.name);
  return <input value={value} onChange={e => setValue(e.target.value)} />;
};
