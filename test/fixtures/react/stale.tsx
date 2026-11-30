// Spec 18.2: decisions on a state variable after an await, in a timer, and the reads that are left alone.
import { useRef, useState } from 'react'

export function Save({ send }: { send: () => Promise<void> }) {
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved'>('idle')
  const [count, setCount] = useState(0)
  const busy = useRef(false)
  const save = async () => {
    if (status === 'saving') return
    setStatus('saving')
    await send()
    if (status === 'saving') setStatus('saved')       // stale: the render before the await
    if (busy.current) return                           // a ref is current
    report(status)                                     // passed on, not decided on
  }
  const later = () => { setTimeout(() => { if (count > 3) setCount(0) }, 1000) }   // stale: a timer
  const frame = () => requestAnimationFrame(() => { if (count > 3) setCount(0) })  // a frame: not counted
  const branch = async (early: boolean) => { if (early) { await send(); return } if (status === 'idle') setStatus('saving') }
  const after = () => { if (count > 0 && !busy.current) setCount(1); if (count < 0 && busy.current) setCount(0) }
  const prop = (w: { status: string }) => w.status === 'idle'
  return <button onClick={save} onBlur={later} onFocus={frame} onKeyDown={() => branch(true)} onKeyUp={after}>{status}{String(prop({ status }))}</button>
}

function report(_: string) {}
