import { post } from './api';

// reads its prop after a wait; the parent passes its own state for it
export function SaveButton({ draft }: { draft: string }) {
  const save = async () => {
    await post('start');
    await post(draft);
  };
  return <button onClick={save}>Save</button>;
}

// the same read; the parent passes a literal
export function QuietButton({ draft }: { draft: string }) {
  const save = async () => {
    await post('start');
    await post(draft);
  };
  return <button onClick={save}>Save</button>;
}
