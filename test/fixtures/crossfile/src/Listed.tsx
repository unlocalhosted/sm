import { useState } from 'react';
import { client } from './sdk';

// what `client` does is not in the code; the project's `calls` list says
export function Persist() {
  const [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true);
    await client.items.persist(1);
    setBusy(false);
  };
  return <button disabled={busy} onClick={go}>Persist</button>;
}

// by its name `save` leaves the page; listed under `safe`, it cannot fail
export function Tracked() {
  const [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true);
    await client.events.save('opened');
    setBusy(false);
  };
  return <button disabled={busy} onClick={go}>Track</button>;
}
