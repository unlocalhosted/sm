import { useState } from 'react';
import { openModal, useUserQuery } from './api';
import { PlainField, KeyedField, DialogField, WaitedField, FixedField, ModalField } from './fields';
import { Row } from './Row';
import { SaveButton, QuietButton } from './SaveButton';

export function Settings() {
  const [user, setUser] = useState({ id: 1, name: 'Ada' });
  const [open, setOpen] = useState(false);
  const { data, isLoading } = useUserQuery();
  return (
    <section>
      <PlainField name={user.name} onSave={name => setUser({ ...user, name })} />
      <KeyedField key={user.id} name={user.name} />
      {open && <DialogField name={user.name} />}
      {isLoading ? <p>Loading</p> : <WaitedField user={data} />}
      <FixedField name="fixed" />
      <ul>
        <Row title={user.name} />
      </ul>
      <SaveButton draft={user.name} />
      <QuietButton draft="fixed" />
      <button onClick={() => setOpen(!open)}>Edit</button>
      <button onClick={() => openModal({ content: <ModalField name={user.name} /> })}>Rename</button>
    </section>
  );
}
