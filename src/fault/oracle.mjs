// @ts-check
// The verdict of `sm fault` (spec 23.5): a run with a fault is compared with a run of the same steps without one. Only
// what the fault changed is reported, so a button that was already disabled or an error the page always logs is not.

/**
 * @typedef {ReturnType<typeof import('./probe.mjs').snapshot>} Snapshot
 * @typedef {import('./controller.mjs').Recorded} Recorded
 * @typedef {{ t0: Snapshot, mid: Snapshot | null, end: Snapshot, second: 'pressed' | 'refused' | null, settled: boolean, records: Recorded[], unmatched: string[], failed?: string }} Run
 * @typedef {{ rule: string, level: 'error' | 'advice', endpoint: string, message: string, fix: string }} Detection
 */

/** @param {string} s */
const flat = s => s.replace(/\s+/g, ' ').trim();
/** @param {string} s @param {number} [n] */
const quote = (s, n = 60) => JSON.stringify(flat(s).slice(0, n));

/** Every word or number an answer carries, as the page would print it. @param {unknown} value @param {Set<string>} [into] */
export function leaves(value, into = new Set()) {
  if (typeof value === 'string' || typeof value === 'number') { if (String(value).length >= 3) into.add(String(value)); }
  else if (Array.isArray(value)) for (const v of value) leaves(v, into);
  else if (value && typeof value === 'object') for (const v of Object.values(value)) leaves(v, into);
  return into;
}

/**
 * @param {{ kind: string, times?: number }} probe @param {Run} base the steps with no fault @param {Run} run the same steps with the fault
 * @returns {{ detections: Detection[], note: string | null }}
 */
export function judge(probe, base, run) {
  /** @type {Detection[]} */
  const out = [];
  const faulted = run.records.filter(r => r.faulted);
  const first = faulted[0];
  if (!first) return { detections: out, note: 'no request met the fault: the steps started none it applies to' };
  const endpoint = first.endpoint;

  for (const message of new Set(run.end.errors.filter(e => !base.end.errors.includes(e)))) {
    out.push({ rule: 'sm/runtime-crash', level: 'error', endpoint,
      message: `With \`${endpoint}\` ${how(probe.kind)}, the page threw an error nothing caught: ${quote(message, 120)}. The same steps with no fault threw nothing.`,
      fix: 'Handle this case where the answer is read: check the response before using it, and render the failed or not-yet-loaded state.' });
  }

  if (probe.kind === 'fail-once') {
    const stuck = run.end.busy.filter(b => !run.t0.busy.some(x => x.at === b.at) && !base.end.busy.some(x => x.at === b.at));
    if (stuck.length && run.settled) {
      const b = stuck[0];
      const times = faulted.filter(r => r.endpoint === endpoint).length;
      // the control by its own words; its place in the page only when that starts at an id, which a person can search for
      const tag = (b.at.split('>').at(-1) ?? '').replace(/[#:].*$/, '');
      const what = b.text ? `the ${tag === 'button' || tag === 'input' ? 'button' : `\`${tag}\``} ${quote(b.text, 40)}${b.at.includes('#') ? ` (${b.at})` : ''}` : b.at;
      out.push({ rule: 'sm/runtime-stuck-busy', level: 'error', endpoint,
        message: `After \`${endpoint}\` failed${times > 1 ? ` ${times} times in a row` : ''}, ${what} stayed ${b.why === 'disabled' ? 'disabled' : `busy (${b.why})`} with no request left to wait for. With no failure the same steps leave it free.`,
        fix: 'Put the waiting flag back when the request fails too: reset it in `finally`, or in the `catch` as well as after the `await`.' });
    }
    const uncaught = run.end.rejections.filter(e => !base.end.rejections.includes(e));
    if (uncaught.length) {
      const silent = flat(run.end.text) === flat(run.t0.text) && !run.end.alerts.some(a => !run.t0.alerts.includes(a));
      out.push({ rule: 'sm/runtime-unhandled-failure', level: silent ? 'error' : 'advice', endpoint,
        message: `After \`${endpoint}\` failed, the rejection was caught by nothing (${quote(uncaught[0], 100)})${silent ? ', and the page looks exactly as it did before the press: the person is not told it failed' : ''}.`,
        fix: 'Catch the failure where the request is awaited and show it: an error message, a toast, or the form left open with the reason.' });
    }
    if (flat(base.end.text).length >= 20 && flat(run.end.text).length === 0 && !run.end.alerts.length) {
      out.push({ rule: 'sm/runtime-blank-on-fail', level: 'advice', endpoint,
        message: `After \`${endpoint}\` failed, the page is blank. With no failure the same steps show ${quote(base.end.text, 40)}.`,
        fix: 'Render a failed state: keep a flag for "the request failed" and show the error with a way to try again.' });
    }
  }

  if (probe.kind === 'double-trigger') {
    /** @param {Recorded[]} records */
    const groups = records => {
      /** @type {Map<string, Recorded[]>} */
      const by = new Map();
      for (const r of records) if (r.mutation) by.set(`${r.endpoint}|${r.bodyHash}`, [...(by.get(`${r.endpoint}|${r.bodyHash}`) ?? []), r]);
      return by;
    };
    const before = groups(base.records);
    for (const [key, list] of groups(run.records)) {
      const keys = new Set(list.map(r => r.idempotencyKey));
      if (list.length < 2 || (keys.size === list.length && !keys.has(null))) continue;   // each carries its own idempotency key: the server drops the copy
      const once = before.get(key)?.length ?? 0;
      if (once >= 2) continue;
      out.push({ rule: 'sm/runtime-duplicate-mutation', level: 'error', endpoint: list[0].endpoint,
        message: `A second press ${run.records.some(r => r.held) ? 'while the first request was still out' : 'right after the first answer, before the form closed,'} sent \`${list[0].endpoint}\` again with the same body: ${list.length} requests, where one press sends ${once || 1}. The control was still enabled.`,
        fix: 'Disable the control while its request is out (and until the form has closed), or return early from the handler when a request is already in flight.' });
    }
    for (const [key, list] of before) {
      if (list.length >= 2 && !list.every(r => r.idempotencyKey)) out.push({ rule: 'sm/runtime-duplicate-mutation', level: 'error', endpoint: list[0].endpoint,
        message: `One press sent \`${list[0].endpoint}\` ${list.length} times with the same body (${key.split('|')[1]}), with no fault applied.`,
        fix: 'Find the second caller: a handler bound twice, or a submit that also runs from an effect.' });
    }
  }

  if (probe.kind === 'reverse-order' && run.mid) {
    const newest = run.records.filter(r => r.endpoint === endpoint && r.seq > first.seq && !r.faulted).at(-1);
    if (!newest) return { detections: out, note: 'only one request to this endpoint: there was no order to reverse' };
    const older = leaves(first.answer), newer = leaves(newest.answer);
    const onlyNew = [...newer].filter(t => !older.has(t)), onlyOld = [...older].filter(t => !newer.has(t));
    const shown = onlyNew.filter(t => run.mid?.text.includes(t));
    const gone = shown.length > 0 && shown.every(t => !run.end.text.includes(t));
    const back = onlyOld.find(t => run.end.text.includes(t) && !run.mid?.text.includes(t));
    if (!onlyNew.length || !onlyOld.length) return { detections: out, note: 'the two answers carry the same words: nothing on the page can tell them apart' };
    if (gone && back && shown.some(t => base.end.text.includes(t))) {
      out.push({ rule: 'sm/runtime-stale-view', level: 'error', endpoint,
        message: `Two \`${endpoint}\` requests were out at once (${first.url} then ${newest.url}). The newer one answered first and the page showed ${quote(shown[0], 40)}; when the older answer arrived the page went back to ${quote(back, 40)}. In order, the same steps end on ${quote(shown[0], 40)}.`,
        fix: 'Ignore an answer that is no longer the latest: a `cancelled` flag set in the effect\'s cleanup, an AbortController, or a request id compared before the state is set.' });
    }
  }
  return { detections: out, note: null };
}

/** @param {string} kind */
function how(kind) {
  return kind === 'fail-once' ? 'failing' : kind === 'slow' ? 'answered late' : kind === 'reverse-order' ? 'answered out of order' : 'pressed twice';
}
