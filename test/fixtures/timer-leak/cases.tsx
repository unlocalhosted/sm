// Minimal versions of the timer leaks people fixed (bench/recall, class `timer-leak`), each beside its fix, and
// look-alikes that must stay clean (spec 21.3.4).
import { useCallback, useEffect, useRef, useState } from 'react';

declare function load(): Promise<string>;

// a clock whose interval nothing stops
export function Clock() {
  const [now, setNow] = useState(0);
  useEffect(() => {
    setInterval(() => setNow(Date.now()), 1000);
  }, []);
  return <time>{now}</time>;
}

// the cleanup is there, but it clears something else
export function Poll({ onTick }: { onTick: () => void }) {
  const [on, setOn] = useState(true);
  useEffect(() => {
    const id = setInterval(onTick, 1000);
    return () => setOn(false);
  }, [onTick]);
  return <b>{String(on)}</b>;
}

// look-alike: the interval is cleared in the cleanup
export function ClockFixed() {
  const [now, setNow] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  return <time>{now}</time>;
}

// look-alike: kept in a ref, cleared by a function the cleanup calls
export function ClockRef() {
  const [now, setNow] = useState(0);
  const timer = useRef<number>();
  const stop = () => window.clearInterval(timer.current);
  useEffect(() => {
    timer.current = window.setInterval(() => setNow(Date.now()), 1000);
    return () => stop();
  }, []);
  return <time>{now}</time>;
}

// live polling: the cleanup clears the timer, but a fetch that is out starts the next round (Supabase LiveButton)
export function Live({ live }: { live: boolean }) {
  const [rows, setRows] = useState('');
  useEffect(() => {
    let timeoutId: ReturnType<typeof setTimeout>;
    async function fetchData() {
      if (live) {
        setRows(await load());
        timeoutId = setTimeout(fetchData, 10_000);
      }
    }
    fetchData();
    return () => clearTimeout(timeoutId);
  }, [live]);
  return <pre>{rows}</pre>;
}

// fixed: a flag the cleanup sets is asked before starting again
export function LiveFixed({ live }: { live: boolean }) {
  const [rows, setRows] = useState('');
  useEffect(() => {
    if (!live) return;
    let isActive = true;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    async function fetchData() {
      setRows(await load());
      if (isActive) timeoutId = setTimeout(fetchData, 10_000);
    }
    fetchData();
    return () => { isActive = false; clearTimeout(timeoutId); };
  }, [live]);
  return <pre>{rows}</pre>;
}

// a loop with no cleanup at all
export function Loop() {
  const [n, setN] = useState(0);
  useEffect(() => {
    const tick = () => {
      setN(v => v + 1);
      setTimeout(tick, 500);
    };
    tick();
  }, []);
  return <b>{n}</b>;
}

// look-alike: a loop with no wait in it, whose timer the cleanup clears
export function LoopFixed() {
  const [n, setN] = useState(0);
  useEffect(() => {
    let id: ReturnType<typeof setTimeout>;
    const tick = () => {
      setN(v => v + 1);
      id = setTimeout(tick, 500);
    };
    tick();
    return () => clearTimeout(id);
  }, []);
  return <b>{n}</b>;
}

// a spinner shown only when the work is slow: when the work throws, the timer still fires and the spinner stays
export function SaveButton({ onClick }: { onClick: () => Promise<void> }) {
  const [isLoading, setIsLoading] = useState(false);
  const click = async () => {
    const timer = window.setTimeout(() => setIsLoading(true), 50);
    await onClick();
    clearTimeout(timer);
    setIsLoading(false);
  };
  return <button onClick={click} disabled={isLoading}>save</button>;
}

// fixed: cleared in a finally (Excalidraw FilledButton)
export function SaveButtonFixed({ onClick }: { onClick: () => Promise<void> }) {
  const [isLoading, setIsLoading] = useState(false);
  const click = async () => {
    const timer = window.setTimeout(() => setIsLoading(true), 50);
    try {
      await onClick();
    } finally {
      clearTimeout(timer);
      setIsLoading(false);
    }
  };
  return <button onClick={click} disabled={isLoading}>save</button>;
}

// look-alike: a timer after the work that hides a note; nothing is put back after an await
export function Copy({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    await navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };
  return <button onClick={copy}>{copied ? 'copied' : 'copy'}</button>;
}

// an idle timer kept in a ref that is not cleared when the hook goes (Outline useIdle)
export function useIdle(ms: number) {
  const [isIdle, setIsIdle] = useState(false);
  const timeout = useRef<ReturnType<typeof setTimeout>>();
  const onActivity = useCallback(() => {
    if (timeout.current) clearTimeout(timeout.current);
    timeout.current = setTimeout(() => setIsIdle(true), ms);
  }, [ms]);
  useEffect(() => {
    window.addEventListener('click', onActivity);
    return () => window.removeEventListener('click', onActivity);
  }, [onActivity]);
  return isIdle;
}

// fixed
export function useIdleFixed(ms: number) {
  const [isIdle, setIsIdle] = useState(false);
  const timeout = useRef<ReturnType<typeof setTimeout>>();
  const onActivity = useCallback(() => {
    if (timeout.current) clearTimeout(timeout.current);
    timeout.current = setTimeout(() => setIsIdle(true), ms);
  }, [ms]);
  useEffect(() => {
    window.addEventListener('click', onActivity);
    return () => {
      if (timeout.current) clearTimeout(timeout.current);
      window.removeEventListener('click', onActivity);
    };
  }, [onActivity]);
  return isIdle;
}

// look-alike: a count-up that clears its own interval at the last frame
export function CountUp({ to }: { to: number }) {
  const [count, setCount] = useState(0);
  useEffect(() => {
    let frame = 0;
    const counter = setInterval(() => {
      frame++;
      setCount(to * frame / 60);
      if (frame === 60) clearInterval(counter);
    }, 16);
  }, [to]);
  return <b>{count}</b>;
}

// look-alike: every timer is put in a map, and the cleanup clears the map
export function Blink() {
  const [on, setOn] = useState(false);
  const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const map = timers.current;
    function schedule(index: number) {
      const timer = setTimeout(() => { setOn(v => !v); schedule(index); }, 400);
      map.set(index, timer);
    }
    schedule(0);
    return () => { map.forEach(clearTimeout); map.clear(); };
  }, []);
  return <i data-on={on} />;
}

// look-alike: the cleanup is a function of the component, given by name
export function Hover() {
  const [open, setOpen] = useState(false);
  const openTimer = useRef<number>();
  const clearTimers = () => window.clearTimeout(openTimer.current);
  const scheduleOpen = () => { clearTimers(); openTimer.current = window.setTimeout(() => setOpen(true), 300); };
  useEffect(() => clearTimers, []);
  return <span onMouseEnter={scheduleOpen}>{String(open)}</span>;
}

// look-alike: a timer in a ref that only puts a note away; fired late, it changes nothing
export function Copied({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const copy = () => {
    navigator.clipboard.writeText(text);
    setCopied(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 2000);
  };
  return <button onClick={copy}>{copied ? 'copied' : 'copy'}</button>;
}
