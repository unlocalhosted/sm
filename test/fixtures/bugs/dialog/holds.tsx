import { useState } from 'react';
// a dialog that holds its own busy state once its confirm is pressed (the shape of Supabase's ConfirmationModal)
export function Confirm({ onConfirm, children }: any) {
  const [loading, setLoading] = useState(false);
  const press = () => { onConfirm(); setLoading(true); };
  return <div>{children}<button disabled={loading} onClick={press}>OK</button></div>;
}
