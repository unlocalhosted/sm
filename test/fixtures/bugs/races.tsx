import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api';
import { generateAppleSecretKey, getCroppedImg } from './local';

// ── late-answer in one handler: typing sends a request per key, and the older answer can land last
export function Search() {
  const [results, setResults] = useState<string[]>([]);
  const onChange = async (e: { target: { value: string } }) => {
    const found = await api.search(e.target.value);
    setResults(found.items);
  };
  return <div><input onChange={onChange} />{results.map(r => <p key={r}>{r}</p>)}</div>;
}

// the busy value put back by whichever answer lands first
export function Lookup() {
  const [isFetching, setIsFetching] = useState(false);
  const fetchPeople = async (query: string) => {
    setIsFetching(true);
    try { await api.fetchPeople(query); } finally { setIsFetching(false); }
  };
  return <div><input onChange={e => fetchPeople(e.target.value)} />{isFetching ? 'Searching' : null}</div>;
}

// made from a prop, as `useCallback` says: asked with `search`
export function Mentions({ search }: { search: string }) {
  const [people, setPeople] = useState<string[]>([]);
  const request = useCallback(async () => {
    const res = await api.post('/suggestions', { query: search });
    setPeople(res.data);
  }, [search]);
  return <button onMouseEnter={request}>{people.length}</button>;
}

// fixed: a run number
export function SearchRun() {
  const [results, setResults] = useState<string[]>([]);
  const run = useRef(0);
  const onChange = async (e: { target: { value: string } }) => {
    const mine = ++run.current;
    const found = await api.search(e.target.value);
    if (mine !== run.current) return;
    setResults(found.items);
  };
  return <div><input onChange={onChange} />{results.length}</div>;
}

// fixed: the earlier request is aborted
export function SearchAbort() {
  const [results, setResults] = useState<string[]>([]);
  const controller = useRef<AbortController | null>(null);
  const onChange = async (e: { target: { value: string } }) => {
    controller.current?.abort();
    controller.current = new AbortController();
    const found = await api.search(e.target.value, { signal: controller.current.signal });
    setResults(found.items);
  };
  return <div><input onChange={onChange} />{results.length}</div>;
}

// a second run never asks: a return on the busy value
export function LoadOnce() {
  const [rows, setRows] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const loadPage = async (page: number) => {
    if (loading) return;
    setLoading(true);
    try { const res = await api.fetchRows(page); setRows(res.rows); } finally { setLoading(false); }
  };
  return <button onClick={() => loadPage(2)}>{loading ? '…' : rows.length}</button>;
}

// the same answer from every run: nothing the request is asked with differs
export function Refresh() {
  const [rows, setRows] = useState<string[]>([]);
  const refresh = async () => {
    const res = await api.fetchRows();
    setRows(res.rows);
  };
  return <button onClick={refresh}>{rows.length}</button>;
}

// ── effect-race: the cleanup takes down a timer, and the request's answer still lands
export function Results({ query }: { query: string }) {
  const [hits, setHits] = useState<string[]>([]);
  useEffect(() => {
    const t = setTimeout(() => console.log(query), 100);
    api.search(query).then(res => setHits(res.items));
    return () => clearTimeout(t);
  }, [query]);
  return <p>{hits.length}</p>;
}

// fixed: the cleanup sets a flag the answer asks
export function ResultsFlag({ query }: { query: string }) {
  const [hits, setHits] = useState<string[]>([]);
  useEffect(() => {
    let ignore = false;
    const t = setTimeout(() => console.log(query), 100);
    api.search(query).then(res => { if (!ignore) setHits(res.items); });
    return () => { ignore = true; clearTimeout(t); };
  }, [query]);
  return <p>{hits.length}</p>;
}

// a cleanup that aborts stops the request itself
export function ResultsAbort({ query }: { query: string }) {
  const [hits, setHits] = useState<string[]>([]);
  useEffect(() => {
    const c = new AbortController();
    api.search(query, { signal: c.signal }).then(res => setHits(res.items));
    return () => c.abort();
  }, [query]);
  return <p>{hits.length}</p>;
}

// ── double-submit: work done in the page is no send, whatever its name
export function AppleKey() {
  const [key, setKey] = useState('');
  const onClick = async () => {
    const secret = await generateAppleSecretKey();
    setKey(secret);
  };
  return <button onClick={onClick}>{key}</button>;
}
export function Crop({ src }: { src: string }) {
  const [out, setOut] = useState('');
  return <button onClick={async () => { const img = await getCroppedImg(src); setOut(img); }}>{out}</button>;
}
export function Digest({ text }: { text: Uint8Array }) {
  const [sum, setSum] = useState(0);
  return <button onClick={async () => { const d = await crypto.subtle.sign('HMAC', null as never, text); setSum(d.byteLength); }}>{sum}</button>;
}
// a request by what is called: still a double submit
export function Invite({ email }: { email: string }) {
  return <button onClick={async () => { await api.createInvite(email); }}>Invite</button>;
}

// ── stuck-wait, never put back
export function Subscribe({ id, subscribed }: { id: string; subscribed: boolean }) {
  const [loading, setLoading] = useState(false);
  const handleSubscription = () => {
    setLoading(true);
    if (subscribed) api.removeSubscription(id);
    else api.createSubscription(id);
  };
  return <button onClick={handleSubscription}>{loading ? 'Loading...' : subscribed ? 'Unsubscribe' : 'Subscribe'}</button>;
}

// fixed: put back in finally
export function SubscribeFinally({ id }: { id: string }) {
  const [loading, setLoading] = useState(false);
  const handleSubscription = async () => {
    setLoading(true);
    try { await api.updateSubscription(id); } finally { setLoading(false); }
  };
  return <button disabled={loading} onClick={handleSubscription}>{loading ? 'Loading...' : 'Subscribe'}</button>;
}

// the page is left: the value is not seen again
export function SignOut() {
  const [loading, setLoading] = useState(false);
  const leave = () => {
    setLoading(true);
    api.deleteSession();
    window.location.href = '/';
  };
  return <button onClick={leave}>{loading ? '…' : 'Sign out'}</button>;
}
