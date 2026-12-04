// Minimal versions of real stale-closure bugs (bench/recall, class `stale-closure`) and their fixes, written fresh.
import { useCallback, useEffect, useRef, useState } from 'react';

declare function execute(sql: string): Promise<string>;
declare function addResult(id: string, result: string): void;
declare function upload(file: File): Promise<string>;
declare const store: { get(key: string): number | null; set(key: string, value: number): void };

// the run button: the result is filed under the tab that was open when the function was made (Supabase SQLEditor)
export function Editor({ sql }: { sql: string }) {
  const [snippetId, setSnippetId] = useState('a');
  const run = async () => {
    const result = await execute(sql);
    addResult(snippetId, result);
  };
  return <div><button onClick={() => setSnippetId('b')}>tab</button><button onClick={run}>run</button></div>;
}

// fixed: the id is taken before the wait, so the old one is used on purpose
export function EditorArg({ sql }: { sql: string }) {
  const [snippetId, setSnippetId] = useState('a');
  const run = async (id = snippetId) => {
    const result = await execute(sql);
    addResult(id, result);
  };
  return <div><button onClick={() => setSnippetId('b')}>tab</button><button onClick={() => run()}>run</button></div>;
}

// fixed: the id is read from a ref that is kept current
export function EditorRef({ sql }: { sql: string }) {
  const [snippetId, setSnippetId] = useState('a');
  const idRef = useRef('a');
  idRef.current = snippetId;
  const run = async () => {
    const result = await execute(sql);
    addResult(idRef.current, result);
  };
  return <div><button onClick={() => setSnippetId('b')}>tab</button><button onClick={run}>run</button></div>;
}

// two uploads at once: the second answer is added to the list from before the first landed
export function Uploads() {
  const [files, setFiles] = useState<string[]>([]);
  const add = async (file: File) => {
    const url = await upload(file);
    setFiles([...files, url]);
  };
  return <input type="file" onChange={e => add(e.target.files![0])} data-count={files.length} />;
}

// fixed: the functional form
export function UploadsFn() {
  const [files, setFiles] = useState<string[]>([]);
  const add = async (file: File) => {
    const url = await upload(file);
    setFiles(prev => [...prev, url]);
  };
  return <input type="file" onChange={e => add(e.target.files![0])} data-count={files.length} />;
}

// a counter on a timer that never gets past one
export function Ticker() {
  const [count, setCount] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setCount(count + 1), 1000);
    return () => clearInterval(id);
  }, []);
  return <b>{count}</b>;
}

// look-alike: the effect names `count`, so the timer is made again with the new value each time
export function TickerDeps() {
  const [count, setCount] = useState(0);
  useEffect(() => {
    const id = setTimeout(() => setCount(count + 1), 1000);
    return () => clearTimeout(id);
  }, [count]);
  return <b>{count}</b>;
}

// a hook's own setter runs the caller's updater on the value it captured (Outline usePersistedState)
export function usePersisted(key: string, initial: number) {
  const [stored, setStored] = useState(() => store.get(key) ?? initial);
  const setValue = useCallback((value: number | ((v: number) => number)) => {
    const next = value instanceof Function ? value(stored) : value;
    setStored(next);
    store.set(key, next);
  }, [key, stored]);
  return [stored, setValue] as const;
}

// fixed: the latest value is kept in a ref
export function usePersistedRef(key: string, initial: number) {
  const [stored, setStored] = useState(() => store.get(key) ?? initial);
  const latest = useRef(stored);
  const setValue = useCallback((value: number | ((v: number) => number)) => {
    const next = value instanceof Function ? value(latest.current) : value;
    latest.current = next;
    setStored(next);
    store.set(key, next);
  }, [key]);
  return [stored, setValue] as const;
}

// look-alike: the value was sent with the request, and the answer is filed under the same one
export function Rename() {
  const [name, setName] = useState('');
  const [saved, setSaved] = useState('');
  const save = async () => {
    const answer = await execute(name);
    if (answer) setSaved(name);
  };
  return <form onSubmit={save}><input value={name} onChange={e => setName(e.target.value)} />{saved}</form>;
}

// look-alike: the switch is flipped at once, and a failure puts back the value it had: the old one, on purpose
export function Flags({ save }: { save: (f: { beta: boolean }) => Promise<void> }) {
  const [flags, setFlags] = useState({ beta: false });
  const toggle = async () => {
    setFlags({ ...flags, beta: !flags.beta });
    try {
      await save({ beta: !flags.beta });
    } catch {
      setFlags({ ...flags, beta: flags.beta });
    }
  };
  return <input type="checkbox" checked={flags.beta} onChange={toggle} />;
}

// look-alike: the await sits in a branch that returns; the read below it never follows a wait
export function Draft({ scheduled }: { scheduled: boolean }) {
  const [text, setText] = useState('');
  const send = async () => {
    if (scheduled) {
      await execute('later');
      return;
    }
    addResult('now', text);
  };
  return <form onSubmit={send}><input value={text} onChange={e => setText(e.target.value)} /></form>;
}
