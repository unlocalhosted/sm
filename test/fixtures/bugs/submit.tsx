// sm/double-submit on the shapes real fixes had (bench/recall: cal.com 7151c65, a7d8f0c, bf9e9b4, d7226fc; outline
// cadbd0d; plane 5e2d93d), written fresh here. Each "yes" has a fixed twin and the look-alikes follow.
import { useRef, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import useSWRMutation from 'swr/mutation';
import { useForm } from 'react-hook-form';
import { trpc } from './trpc';
import { ConfirmDialog, Form, Button } from './ui';

// yes: a delete confirmed in a dialog, the mutation's flag never read
export function DeleteDialog({ id }: { id: number }) {
  const deleteMutation = trpc.viewer.eventTypes.delete.useMutation();
  async function deleteHandler(typeId: number) { deleteMutation.mutate({ id: typeId }); }
  return <ConfirmDialog title="Delete" onConfirm={(e: any) => { e.preventDefault(); deleteHandler(id); }}>Sure?</ConfirmDialog>;
}
// no: the dialog is told the delete is out
export function DeleteDialog2({ id }: { id: number }) {
  const deleteMutation = trpc.viewer.eventTypes.delete.useMutation();
  async function deleteHandler(typeId: number) { deleteMutation.mutate({ id: typeId }); }
  return <ConfirmDialog title="Delete" isLoading={deleteMutation.isPending} onConfirm={(e: any) => { e.preventDefault(); deleteHandler(id); }}>Sure?</ConfirmDialog>;
}
// yes: a create fired from the form wrapper's submit
export const CreateTeam = () => {
  const form = useForm();
  const createTeamMutation = trpc.viewer.teams.create.useMutation();
  return <Form form={form} handleSubmit={(v: any) => createTeamMutation.mutate(v)}>
    <Button type="submit">Continue</Button>
    {createTeamMutation.isError && <p>{createTeamMutation.error.message}</p>}
  </Form>;
};
// no: the handler asks the flag first
export const CreateTeam2 = () => {
  const form = useForm();
  const createTeamMutation = trpc.viewer.teams.create.useMutation();
  return <Form form={form} handleSubmit={(v: any) => { if (!createTeamMutation.isPending) createTeamMutation.mutate(v); }}>
    <Button type="submit">Continue</Button>
  </Form>;
};
// yes: Apollo's tuple; `loading` only changes the label
export function AddTodo({ doc }: { doc: any }) {
  const [addTodo, { loading }] = useMutation(doc);
  return <button onClick={() => addTodo({ variables: { text: 'x' } })}>{loading ? 'Adding…' : 'Add'}</button>;
}
// no: the button is disabled by it
export function AddTodo2({ doc }: { doc: any }) {
  const [addTodo, { loading }] = useMutation(doc);
  return <button disabled={loading} onClick={() => addTodo({ variables: { text: 'x' } })}>Add</button>;
}
// yes: SWR's trigger, awaited
export function Invite({ send }: { send: any }) {
  const { trigger } = useSWRMutation('/api/invite', send);
  return <Button onPress={async () => { await trigger({ email: 'a@b.c' }); }}>Invite</Button>;
}
// no: a ref holds the second press
export function Invite2({ send }: { send: any }) {
  const { trigger } = useSWRMutation('/api/invite', send);
  const out = useRef(false);
  async function invite() {
    if (out.current) return;
    out.current = true;
    try { await trigger({ email: 'a@b.c' }); } finally { out.current = false; }
  }
  return <Button onPress={invite}>Invite</Button>;
}
// no: an update ends where one would
export function Rename({ name }: { name: string }) {
  const updateMutation = trpc.viewer.teams.update.useMutation();
  return <button onClick={() => updateMutation.mutate({ name })}>Save</button>;
}
// no: a read
export function Reload() {
  const list = useQuery({ queryKey: ['list'], queryFn: () => fetch('/list') });
  return <button onClick={() => list.refetch()}>Reload</button>;
}
// no: the parent says when it is out, through a prop named `loading`
export function Publish({ loading }: { loading: boolean }) {
  const publishMutation = useMutation({ mutationFn: (id: number) => api.publishPost(id) });
  return <Button disabled={loading} onClick={() => publishMutation.mutate(1)}>Publish</Button>;
}
// yes: react-hook-form's wrapper around the handler; the disabled field beside the button stops nothing
export function NewProject({ createProject, editable }: { createProject: (d: any) => Promise<void>; editable: boolean }) {
  const { handleSubmit, register } = useForm();
  const onSave = async (data: any) => { await createProject(data); };
  return <form onSubmit={handleSubmit(onSave)}>
    <input {...register('name')} disabled={!editable} />
    <button type="submit">Create</button>
  </form>;
}
// no: the submit button waits
export function NewProject2({ createProject }: { createProject: (d: any) => Promise<void> }) {
  const { handleSubmit, register, formState: { isSubmitting } } = useForm();
  const onSave = async (data: any) => { await createProject(data); };
  return <form onSubmit={handleSubmit(onSave)}>
    <input {...register('name')} />
    <button type="submit" disabled={isSubmitting}>Create</button>
  </form>;
}
// yes: a validation return and a cleared error hold nothing
export function AddItem({ createItem }: { createItem: (n: string) => Promise<void> }) {
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  async function add() {
    if (!name) return;
    setError(null);
    await createItem(name);
  }
  return <div><input value={name} onChange={e => setName(e.target.value)} />{error}<button disabled={!name} onClick={add}>Add</button></div>;
}
// no: a busy state is set first and the handler returns on it
export function AddItem2({ createItem }: { createItem: (n: string) => Promise<void> }) {
  const [name, setName] = useState('');
  const [adding, setAdding] = useState(false);
  async function add() {
    if (!name || adding) return;
    setAdding(true);
    try { await createItem(name); } finally { setAdding(false); }
  }
  return <div><input value={name} onChange={e => setName(e.target.value)} /><button onClick={add}>Add</button></div>;
}
// yes: the parent's submit, awaited, with only a validation return before it (outline cadbd0d)
export function Title({ onSubmit }: { onSubmit: (t: string) => Promise<void> }) {
  const [value, setValue] = useState('');
  const [original, setOriginal] = useState('');
  const save = async (ev: any) => {
    ev.preventDefault();
    if (value.trim() === original) { setValue(original); return; }
    await onSubmit(value.trim());
    setOriginal(value.trim());
  };
  return <form onSubmit={save}><input value={value} onChange={e => setValue(e.target.value)} /></form>;
}
declare const api: any;
