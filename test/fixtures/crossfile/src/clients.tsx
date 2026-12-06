// One component per row of the table of known clients (src/clients.mjs). Each holds a flag across one call. The
// callee's name is chosen to say nothing (`get`, `run`, `rename`, `stat`), or the answer is read in a way that would
// clear the call by its use (`res.errors`), so the table is what decides.
import { useState } from 'react';
import axios from 'axios';
import ky from 'ky';
import got from 'got';
import { GraphQLClient } from 'graphql-request';
import { useLazyQuery, useApolloClient } from '@apollo/client';
import { useMutation } from '@tanstack/react-query';
import { createTRPCReact } from '@trpc/react-query';
import { createClient } from '@supabase/supabase-js';
import { stat } from 'node:fs/promises';

const http = axios.create({ baseURL: '/api' });
const gql = new GraphQLClient('/graphql');
const supabase = createClient('https://example.supabase.co', 'key');

// stuck: fetch rejects when the network fails
export function Fetch() {
  const [busy, setBusy] = useState(false);
  const go = async () => { setBusy(true); await fetch('/api/x'); setBusy(false); };
  return <button disabled={busy} onClick={go}>go</button>;
}

// stuck: axios rejects on a status outside 2xx
export function Axios() {
  const [busy, setBusy] = useState(false);
  const go = async () => { setBusy(true); await axios.get('/api/x'); setBusy(false); };
  return <button disabled={busy} onClick={go}>go</button>;
}

// stuck: an axios instance does the same
export function AxiosInstance() {
  const [busy, setBusy] = useState(false);
  const go = async () => { setBusy(true); await http.get('/x'); setBusy(false); };
  return <button disabled={busy} onClick={go}>go</button>;
}

// stuck: ky throws an HTTPError
export function Ky() {
  const [busy, setBusy] = useState(false);
  const go = async () => { setBusy(true); await ky.get('/api/x'); setBusy(false); };
  return <button disabled={busy} onClick={go}>go</button>;
}

// stuck: got throws an HTTPError or a RequestError
export function Got() {
  const [busy, setBusy] = useState(false);
  const go = async () => { setBusy(true); await got('https://example.com/x'); setBusy(false); };
  return <button disabled={busy} onClick={go}>go</button>;
}

// stuck: a GraphQLClient throws when an error is received. Reading `res.errors` afterwards looks like a call that
// hands its failure back; the table knows this one throws first.
export function Graphql() {
  const [busy, setBusy] = useState(false);
  const go = async () => { setBusy(true); const res: any = await gql.request('{ me { id } }'); setBusy(false); if (res.errors) console.warn(res.errors); };
  return <button disabled={busy} onClick={go}>go</button>;
}

// stuck: the function useLazyQuery returns rejects on an error
export function ApolloLazy({ QUERY }: { QUERY: any }) {
  const [busy, setBusy] = useState(false);
  const [run] = useLazyQuery(QUERY);
  const go = async () => { setBusy(true); await run(); setBusy(false); };
  return <button disabled={busy} onClick={go}>go</button>;
}

// stuck in Apollo Client 4: client.query rejects under the default error policy
export function ApolloClientQuery({ QUERY }: { QUERY: any }) {
  const [busy, setBusy] = useState(false);
  const apollo = useApolloClient();
  const go = async () => { setBusy(true); const res = await apollo.query({ query: QUERY }); setBusy(false); if (res.error) console.warn(res.error); };
  return <button disabled={busy} onClick={go}>go</button>;
}

// stuck: mutateAsync throws on an error
export function ReactQuery() {
  const [busy, setBusy] = useState(false);
  const { mutateAsync: rename } = useMutation({ mutationFn: async (name: string) => name });
  const go = async () => { setBusy(true); await rename('a'); setBusy(false); };
  return <button disabled={busy} onClick={go}>go</button>;
}

// stuck: tRPC's hooks wrap TanStack Query's, so its mutateAsync throws too
const trpc = createTRPCReact<any>();
export function Trpc() {
  const [busy, setBusy] = useState(false);
  const { mutateAsync: rename } = trpc.things.rename.useMutation();
  const go = async () => { setBusy(true); await rename('a'); setBusy(false); };
  return <button disabled={busy} onClick={go}>go</button>;
}

// clean: supabase hands the failure back in the answer
export function Supabase() {
  const [busy, setBusy] = useState(false);
  const go = async () => { setBusy(true); await supabase.from('things').insert({ name: 'a' }); setBusy(false); };
  return <button disabled={busy} onClick={go}>go</button>;
}

// stuck: fs/promises rejects when the file is not there
export function Disk() {
  const [busy, setBusy] = useState(false);
  const go = async () => { setBusy(true); await stat('/tmp/x'); setBusy(false); };
  return <button disabled={busy} onClick={go}>go</button>;
}
