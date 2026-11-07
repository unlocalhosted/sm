// The in-file form on a function-scoped owner (spec 14.2), clean: every write goes through the nested `send`.
/** @machine */
export const HOLD = {
  id: 'hold', owner: 'module', function: 'plumb', field: 'mode', token: 'run', initial: 'idle',
  states: { idle: { on: { start: 'holding' } }, holding: { on: { end: 'idle', start: 'holding' } } },
};
export function plumb() {
  let mode = HOLD.initial;
  let run = 0;
  function send(event) {
    const next = HOLD.states[mode]?.on?.[event];
    if (next) mode = next;
    return !!next;
  }
  const releaseHeld = () => { send('end'); };
  const refresh = async () => {
    const r = ++run;
    await Promise.resolve();
    if (r !== run) return;
    send('start');
  };
  return { name: 'plumb', configureServer() { releaseHeld(); return refresh(); } };
}
