// A walkthrough that starts where it was left: its first state depends on a prop. A table has one start, so the draft
// takes the last arm and says the other; nothing leaves `laid`, so it is the end.
import { useState } from 'react';
export function Ratchet({ finished }: { finished: boolean }) {
  const [stage, setStage] = useState<'predict' | 'drive' | 'laid'>(finished ? 'laid' : 'predict');
  if (stage === 'predict') return <button onClick={() => setStage('drive')}>Predict</button>;
  if (stage === 'drive') return <button onClick={() => setStage('laid')}>Lay it</button>;
  return <p>Laid</p>;
}
