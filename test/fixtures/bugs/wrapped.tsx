// Components behind a wrapper are components too: MobX's observer, connect(…)(…), with*(…), and a default export
// with no name. Each carries the plain stuck wait; the last is the same code with a finally.
import { useState } from 'react';
import { observer } from 'mobx-react';
export const A = observer(function A({ save }: { save: () => Promise<void> }) {
  const [saving, setSaving] = useState(false);
  async function onClick() { setSaving(true); await save(); setSaving(false); }
  return <button disabled={saving} onClick={onClick}>Save</button>;
});
export const B: React.FC<P> = observer((props) => {
  const [saving, setSaving] = useState(false);
  const onClick = async () => { setSaving(true); await props.save(); setSaving(false); };
  return <button disabled={saving} onClick={onClick}>Save</button>;
});
const C = connect(mapState)(function ({ save }) {
  const [saving, setSaving] = useState(false);
  async function onClick() { setSaving(true); await save(); setSaving(false); }
  return <button disabled={saving} onClick={onClick}>Save</button>;
});
export const D = withRouter(({ save }) => {
  const [saving, setSaving] = useState(false);
  async function onClick() { setSaving(true); await save(); setSaving(false); }
  return <button disabled={saving} onClick={onClick}>Save</button>;
});
export const E = observer(function E({ save }: { save: () => Promise<void> }) {
  const [saving, setSaving] = useState(false);
  async function onClick() { setSaving(true); try { await save(); } finally { setSaving(false); } }
  return <button disabled={saving} onClick={onClick}>Save</button>;
});
