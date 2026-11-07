// The cancel path is Esc's path: `end(false)`, added with pointerup and removed with it.
const STEP = 12;
export function scrub(event, { el, prop, steps, from, onDone }) {
  let at = 0, travelled = 0;
  const first = at;
  const set = (v) => el.style.setProperty(prop, `${v}px`, 'important');
  const move = (e) => {
    travelled += e.movementX;
    const to = Math.max(0, Math.min(steps.length - 1, first + Math.round(travelled / STEP)));
    if (to !== at) { at = to; set(steps[at].n); }
  };
  const end = (keep) => {
    removeEventListener('pointermove', move, true);
    removeEventListener('pointerup', up, true);
    removeEventListener('pointercancel', cancel, true);
    removeEventListener('keydown', key, true);
    if (keep) set(steps[at].n); else el.style.removeProperty(prop);
    onDone?.(keep ? steps[at] : null);
  };
  const up = (e) => { e.preventDefault(); end(at !== first || steps[first].n !== from); };
  const cancel = () => end(false);
  const key = (e) => { if (e.key === 'Escape') { e.preventDefault(); end(false); } };
  addEventListener('pointermove', move, true);
  addEventListener('pointerup', up, true);
  addEventListener('pointercancel', cancel, true);
  addEventListener('keydown', key, true);
  event.preventDefault();
}
