// The in-file form on a function-scoped owner (spec 14.2): `plumb()` keeps `mode` in a closure; `send` is a nested function.
// Shadowing is exact: a parameter, a block `let`, a `catch` param and an inner `function mode` named like the field are other
// variables; so is the top-level `let mode` outside plumb.
let mode = 'unrelated';          // not the field: outside plumb()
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
  const releaseHeld = () => { mode = 'idle'; };                       // finding: single-writer, scope plumb.releaseHeld
  const shadowParam = (mode) => { mode = 'holding'; return mode; };    // not a write: the parameter shadows the field
  const shadowBlock = () => { if (run) { let mode = 'x'; mode = 'holding'; } };   // not a write: the block's let
  const shadowCatch = () => { try { send('start'); } catch (mode) { mode = 'idle'; } };   // not a write: the catch param
  const shadowFunction = () => { function mode() {} mode = 1; };     // not a write: the inner function declaration
  const refresh = async () => {
    const r = ++run;
    await Promise.resolve();
    send('end');                                                      // finding: flight-check (send after an await, unguarded)
    if (r !== run) return;
    send('start');
  };
  return { name: 'plumb', configureServer() { releaseHeld(); shadowParam(); shadowBlock(); shadowCatch(); shadowFunction(); return refresh(); } };
}
export function other() { mode = 'also unrelated'; }
