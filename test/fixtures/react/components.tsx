// Constructed after the shapes met in a React app (crafting-ui, 2026-11-30): each component is one case of spec 18.3.
import { memo, useEffect, useRef, useState } from 'react'

// phase: a copy button's feedback, idle | copied | failed, back to idle after a moment
export function CopyChip({ text }: { text: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const timer = useRef(0)
  const copy = async () => {
    try { await navigator.clipboard.writeText(text); setState('copied') } catch { setState('failed') }
    clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setState('idle'), 1400)
  }
  return <button onClick={copy}>{state === 'idle' ? text : state === 'failed' ? 'Blocked' : 'Copied'}</button>
}

// flags: a drag and a linger, joined through a call (`release` calls `linger`) and an `||` read; the glide is its own
// toggle, which nothing joins to them, so it stays out
export function useMagnifier() {
  const [dragging, setDragging] = useState(false)
  const [gliding, setGliding] = useState(false)
  const [lingering, setLingering] = useState(false)
  const timer = useRef(0)
  const linger = () => { setLingering(true); clearTimeout(timer.current); timer.current = window.setTimeout(() => setLingering(false), 600) }
  const glide = () => { setGliding(true); timer.current = window.setTimeout(() => setGliding(false), 320) }
  const press = () => setDragging(true)
  const release = () => { setDragging(false); linger() }
  const open = dragging || lingering
  return { open, gliding, press, release, glide }
}

// latch: true before the await, false after it, nothing that says this run is still the current one
export const Refresh = memo(function Refresh({ load }: { load: () => Promise<void> }) {
  const [busy, setBusy] = useState(false)
  const go = async () => { if (busy) return; setBusy(true); await load(); setBusy(false) }
  return <button onClick={go} disabled={busy}>Refresh</button>
})

// not a machine: the same latch with a token check before its release
export function Player({ act }: { act: () => Promise<void> }) {
  const [playing, setPlaying] = useState(false)
  const run = useRef(0)
  const play = async () => { const me = ++run.current; setPlaying(true); await act(); if (run.current === me) setPlaying(false) }
  return <button onClick={play} onBlur={() => { run.current++; setPlaying(false) }}>{playing ? 'Stop' : 'Play'}</button>
}

// not a machine: two toggles that nothing joins (a play state and a mute setting)
export function Controls() {
  const [paused, setPaused] = useState(false)
  const [muted, setMuted] = useState(false)
  return (
    <div>
      <button onClick={() => setPaused(true)} onDoubleClick={() => setPaused(false)}>{paused ? 'Resume' : 'Pause'}</button>
      <button onClick={() => setMuted(true)} onDoubleClick={() => setMuted(false)}>{muted ? 'Unmute' : 'Mute'}</button>
    </div>
  )
}

// not a machine: an effect's "still mounted" flag, and a ref that holds an object
export function Poster({ src }: { src: string }) {
  const [url, setUrl] = useState<string | null>(null)
  const seen = useRef(new Map<string, string>())
  useEffect(() => {
    let live = true
    fetch(src).then(r => r.text()).then(t => { if (live) { seen.current.set(src, t); setUrl(t) } })
    return () => { live = false }
  }, [src])
  return url ? <img src={url} /> : null
}

// flags with inline handlers: over and down, read together (spec 20: reach in the flag form)
export function Key({ label }: { label: string }) {
  const [over, setOver] = useState(false)
  const [down, setDown] = useState(false)
  return (
    <span onPointerEnter={() => setOver(true)} onPointerLeave={() => setOver(false)} onPointerDown={() => setDown(true)} onPointerUp={() => setDown(false)}>
      {over || down ? `${label}!` : label}
    </span>
  )
}

// a drag whose handlers come in a spread object, and reach the write through a call
export function Knob() {
  const [dragging, setDragging] = useState(false)
  const [settled, setSettled] = useState(true)
  const begin = () => { setDragging(true); setSettled(false) }
  const end = () => { setDragging(false); setSettled(true) }
  const dragProps = () => ({ onPointerDown: () => begin(), onPointerUp: end })
  return <div {...dragProps()}>{dragging || !settled ? 'moving' : 'still'}</div>
}

// a handler passed to a child component, and an element that is there only while a list has items
function PressButton({ onPress }: { onPress: () => void }) {
  return <button onClick={(e) => { e.stopPropagation(); onPress() }}>Go</button>
}
export function Launcher() {
  const [phase, setPhase] = useState<'ready' | 'going'>('ready')
  const [notes, setNotes] = useState<string[]>([])
  const go = () => { if (phase === 'ready') setPhase('going') }
  const stop = () => setPhase('ready')
  return (
    <div>
      <PressButton onPress={go} />
      <button onClick={() => setNotes([...notes, 'n'])}>Note</button>
      {notes.length > 0 && <ul>{notes.map((n) => <li key={n} onClick={stop}>{n}</li>)}</ul>}
    </div>
  )
}
