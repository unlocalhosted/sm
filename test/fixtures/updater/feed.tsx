import { useState } from 'react';
declare function playSound(name: string): void;
export function Feed() {
  const [count, setCount] = useState(0);
  const [tweets, setTweets] = useState<number[]>([]);
  const [highest, setHighest] = useState(0);
  const [seen, setSeen] = useState<number[]>([]);
  // doubles: a tweet appended twice under StrictMode (error)
  const post = () => setCount((c) => { setTweets((t) => [c + 1, ...t]); return c + 1; });
  // a sound played twice (advice)
  const tap = () => setCount((c) => { playSound('tap'); return c + 1; });
  // the same twice: a max, a guarded append, a plain value (not reported)
  const climb = () => setCount((c) => { setHighest((h) => Math.max(h, c + 1)); setSeen((s) => (s.includes(c) ? s : [...s, c])); setHighest(3); return c + 1; });
  return <div onClick={post} onKeyDown={tap} onMouseUp={climb}>{tweets.length}{highest}{seen.length}</div>;
}
