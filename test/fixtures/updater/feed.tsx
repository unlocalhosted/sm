import { useState } from 'react';
declare function playSound(name: string): void; declare function track(name: string): void;
export function Feed() {
  const [count, setCount] = useState(0);
  const [tweets, setTweets] = useState<number[]>([]);
  const [highest, setHighest] = useState(0);
  const [seen, setSeen] = useState<number[]>([]);
  // doubles: a tweet appended twice under StrictMode (error)
  const post = () => setCount((c) => { setTweets((t) => [c + 1, ...t]); return c + 1; });
  // a report sent twice (advice; a sound is left alone)
  const tap = () => setCount((c) => { track('tap'); return c + 1; });
  // the same twice: a max, a guarded append, a plain value (not reported)
  const climb = () => setCount((c) => { setHighest((h) => Math.max(h, c + 1)); setSeen((s) => (s.includes(c) ? s : [...s, c])); setHighest(3); playSound('up'); return c + 1; });
  return <div onClick={post} onKeyDown={tap} onMouseUp={climb}>{tweets.length}{highest}{seen.length}</div>;
}
