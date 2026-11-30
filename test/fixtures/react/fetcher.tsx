// Spec 18.4: a phase bound from a sidecar, a ref as the flight token, an updater as the guarded landing.
import { useRef, useState } from 'react'

export function Fetcher({ get }: { get: () => Promise<void> }) {
  const [phase, setPhase] = useState<'idle' | 'loading' | 'shown'>('idle')
  const run = useRef(0)
  const load = async () => {
    if (phase !== 'idle') return
    const me = ++run.current
    setPhase('loading')
    await get()
    if (run.current !== me) return
    setPhase(prev => (prev === 'loading' ? 'shown' : prev))
  }
  const sloppy = async () => {
    setPhase('loading')
    await get()
    setPhase('shown')
  }
  const skip = () => setPhase(prev => (prev === 'idle' ? 'shown' : prev))
  const cancel = () => { run.current++; setPhase('idle') }
  return <div onClick={load} onBlur={sloppy} onDoubleClick={skip} onKeyDown={cancel}>{phase}</div>
}
