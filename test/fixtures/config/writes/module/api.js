// overlay #16's shape as a module owner (spec 2.5, 13.4): `let mode` is the phase, assigned directly; no send.
let mode = 'batched';
let run = 0;
let queued = [];
export function queue(item) { queued.push(item); if (mode === 'batched') schedule(); }
function schedule() { queueMicrotask(flush); }
export async function flush() {
  if (mode !== 'batched') return;
  const current = ++run;
  const response = await fetch('/batch', { method: 'POST', body: JSON.stringify(queued) });
  if (current !== run) return;
  if (!response.ok) mode = 'direct';          // finding: sm/source-unknown (the guard was before the await)
}
export function serverRestarted() { if (mode === 'direct') mode = 'batched'; }
export function shadow(mode) { mode = 'direct'; }   // the parameter shadows the field: not a write
