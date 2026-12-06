// @ts-check
// Runs the probes of a plan in Chromium (spec 23.3): for each one, the steps with no fault, the same steps with the
// fault, and, when that shows something, the fault once more in a fresh context. Only what shows both times is kept.
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { UsageError } from '../config.mjs';
import { createController } from './controller.mjs';
import { initScript, sinceChange, snapshot } from './probe.mjs';
import { judge } from './oracle.mjs';

/**
 * @typedef {{ click?: string, fill?: string, type?: string, press?: string, wait?: number, value?: string, timeout?: number }} Step
 * @typedef {{ name?: string, kind: 'fail-once' | 'slow' | 'reverse-order' | 'double-trigger', prep?: Step[], trigger: Step[], endpoint?: string, status?: number,
 *   transport?: 'http' | 'abort', delayMs?: number, after?: 'response', gapMs?: number, file?: string, line?: number }} Probe
 * @typedef {{ url?: string, dir?: string, ready?: string, file?: string, line?: number, busyHoldMs?: number, routes: import('./controller.mjs').Route[], probes: Probe[] }} Plan
 */

export const KINDS = ['fail-once', 'slow', 'reverse-order', 'double-trigger'];

/** Playwright, from sm's own install or the project's. It is an optional peer: nothing but `sm fault` loads it. @param {string} cwd */
export async function loadPlaywright(cwd) {
  for (const from of [import.meta.url, pathToFileURL(join(cwd, 'package.json')).href]) {
    try {
      const mod = await import(pathToFileURL(createRequire(from).resolve('playwright')).href);
      return mod.chromium ? mod : mod.default;
    } catch { /* try the next place */ }
  }
  throw new UsageError('no-playwright', '`sm fault` runs the page in Chromium and needs Playwright, which is not installed. Add it: npm i -D playwright && npx playwright install chromium.');
}

/** @param {number} ms */
const sleep = ms => new Promise(done => setTimeout(done, ms));

/** @param {import('playwright').Page} page @param {Step} step */
async function act(page, step) {
  const timeout = step.timeout ?? 3000;
  if (step.click) await page.locator(step.click).first().click({ timeout });
  else if (step.fill) await page.locator(step.fill).first().fill(step.value ?? '', { timeout });
  else if (step.type) await page.locator(step.type).first().pressSequentially(step.value ?? '', { timeout });
  else if (step.press) await page.keyboard.press(step.press);
  else if (step.wait) await sleep(step.wait);
}

/**
 * Waits until nothing is on its way and the page has stopped changing (spec 23.4). False when it never did.
 * @param {import('playwright').Page} page @param {ReturnType<typeof createController>} ctl
 */
async function settle(page, ctl, quietMs = 250, maxWaitMs = 4500) {
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    if (ctl.quiet(quietMs) && Number(await page.evaluate(sinceChange).catch(() => 0)) >= quietMs) return true;
    await sleep(40);
  }
  return false;
}

/**
 * One run of a probe's steps in a fresh context, with or without its fault.
 * @param {import('playwright').Browser} browser @param {Plan} plan @param {Probe} probe @param {boolean} faulted @param {string | null} [traceTo]
 * @returns {Promise<import('./oracle.mjs').Run>}
 */
async function runOnce(browser, plan, probe, faulted, traceTo = null) {
  // A `.localhost` name is a secure context, so `crypto.randomUUID`, the clipboard and service workers behave as on https. Nothing is asked of DNS: every request is answered here.
  const url = plan.url ?? 'http://sm-fault.localhost/';
  const context = await browser.newContext();
  if (traceTo) await context.tracing.start({ screenshots: true, snapshots: true });
  await context.addInitScript(initScript);
  const ctl = createController({ origin: new URL(url).origin, dir: plan.dir ?? null, routes: plan.routes });
  await ctl.attach(context);
  const page = await context.newPage();
  const snap = () => page.evaluate(snapshot);
  if (process.env.SM_FAULT_DEBUG) page.on('console', m => console.error(`[page ${m.type()}] ${m.text()}`));
  /** @type {any} */
  const empty = { text: '', busy: [], alerts: [], errors: [], rejections: [] };
  let t0 = empty, mid = null, second = null;
  try {
    await page.goto(url, { waitUntil: 'load' });
    if (plan.ready) await page.locator(plan.ready).first().waitFor({ timeout: 10000 });
    await settle(page, ctl);
    for (const step of probe.prep ?? []) { await act(page, step); await settle(page, ctl); }
    t0 = await snap();
    ctl.arm(faulted ? probe : null);
    if (probe.kind === 'double-trigger') {
      for (const step of probe.trigger) await act(page, step);
      const press = probe.trigger.at(-1);
      if (faulted && press?.click) {
        if (probe.after === 'response') {
          for (let i = 0; i < 40 && !ctl.records.some(r => r.faulted && r.tEnd); i++) await sleep(25);
          await sleep(probe.gapMs ?? 30);
        } else if (await ctl.waitHeld(1500)) await sleep(probe.gapMs ?? 50);
        // No `force`: a disabled button, or one under a closing dialog's backdrop, refuses the press as it would a person's.
        try { await page.locator(press.click).first().click({ timeout: 300 }); second = 'pressed'; } catch { second = 'refused'; }
        await sleep(150);
        ctl.release();
      }
    } else if (probe.kind === 'reverse-order') {
      for (const step of probe.trigger) {
        await act(page, step);
        if (!faulted) await settle(page, ctl);
        else if (!ctl.heldCount()) await ctl.waitHeld(1000);
      }
      if (faulted) { await settle(page, ctl); mid = await snap(); ctl.release(); }
    } else {
      // `slow` is the person acting before the answer is back, so under it the steps do not wait for the page.
      for (const step of probe.trigger) { await act(page, step); if (!(faulted && probe.kind === 'slow')) await settle(page, ctl); }
    }
    const settled = await settle(page, ctl);
    let end = await snap();
    if (faulted && probe.kind === 'fail-once' && end.busy.some(b => !t0.busy.some((/** @type {any} */ x) => x.at === b.at))) {
      await sleep(plan.busyHoldMs ?? 2500);   // a retry on a timer may still free it: look again
      end = await snap();
    }
    return { t0, mid, end, second: /** @type {any} */ (second), settled, records: ctl.records.filter(r => r.armed), unmatched: ctl.unmatched };
  } catch (error) {
    if (process.env.SM_FAULT_DEBUG) console.error('[sm fault debug] steps failed', JSON.stringify({ snap: await snap().catch(() => null), records: ctl.records, unmatched: ctl.unmatched }, null, 1));
    return { t0, mid, end: empty, second: null, settled: false, records: ctl.records.filter(r => r.armed), unmatched: ctl.unmatched, failed: String(/** @type {Error} */ (error).message).split('\n')[0] };
  } finally {
    ctl.release();
    if (traceTo) await context.tracing.stop({ path: traceTo }).catch(() => {});
    await context.close();
  }
}

/**
 * @param {Plan} plan @param {{ cwd: string, only?: string[] | null, headed?: boolean, traceDir?: string | null }} options
 */
export async function runPlan(plan, { cwd, only = null, headed = false, traceDir = null }) {
  const { chromium } = await loadPlaywright(cwd);
  const started = Date.now();
  // SM_CHROMIUM names a Chromium to run instead of the one Playwright downloaded (a machine that keeps another build)
  const browser = await chromium.launch({ headless: !headed, executablePath: process.env.SM_CHROMIUM || undefined });
  /** @type {{ probe: Probe, index: number, detection: import('./oracle.mjs').Detection, trace: string | null }[]} */
  const confirmed = [];
  /** @type {Record<string, any>[]} */
  const probes = [];
  const unmatched = new Set();
  let flakySuppressed = 0;
  try {
    for (const [index, probe] of plan.probes.entries()) {
      if (only && !only.includes(probe.kind)) continue;
      const t = Date.now();
      const name = probe.name ?? `${probe.kind} ${index + 1}`;
      const base = await runOnce(browser, plan, probe, false);
      for (const u of base.unmatched) unmatched.add(u);
      // Steps that did not run prove nothing: the probe is `not-run`, with why, and never reads as a pass (23.3).
      /** @param {string} reason @param {import('./oracle.mjs').Run} at */
      const notRun = (reason, at) => { probes.push({ name, kind: probe.kind, status: 'not-run', ms: Date.now() - t, findings: 0, reason, note: reason, unmatched: at.unmatched }); };
      if (base.failed) { notRun(`the steps did not run with no fault: ${base.failed}`, base); continue; }
      const run = await runOnce(browser, plan, probe, true);
      for (const u of run.unmatched) unmatched.add(u);
      if (process.env.SM_FAULT_DEBUG) console.error('[sm fault debug]', name, JSON.stringify({ base: { t0: base.t0, end: base.end, records: base.records }, run: { t0: run.t0, mid: run.mid, end: run.end, records: run.records, second: run.second, failed: run.failed } }, null, 1));
      if (run.failed) { notRun(`the steps ran with no fault and did not run under the fault: ${run.failed}`, run); continue; }
      const first = judge(probe, base, run);
      let kept = 0;
      if (first.detections.length) {
        const trace = traceDir ? join(traceDir, `probe-${index + 1}.trace.zip`) : null;
        const again = await runOnce(browser, plan, probe, true, trace);
        const second = again.failed ? [] : judge(probe, base, again).detections;
        for (const d of first.detections) {
          if (second.some(s => s.rule === d.rule && s.endpoint === d.endpoint)) { confirmed.push({ probe, index, detection: d, trace }); kept++; } else flakySuppressed++;
        }
      }
      probes.push({ name, kind: probe.kind, status: 'ran', ms: Date.now() - t, findings: kept, note: first.note, requests: run.records.length, faulted: [...new Set(run.records.filter(r => r.faulted).map(r => r.endpoint))], secondPress: run.second, settled: run.settled });
    }
  } finally {
    await browser.close();
  }
  return { confirmed, probes, flakySuppressed, unmatched: [...unmatched].sort(), ms: Date.now() - started };
}

/** A plan read from JSON, checked enough that a typo is a usage error and not a crash in the browser. @param {any} raw @param {string} cwd */
export function readPlan(raw, cwd) {
  const bad = (/** @type {string} */ m) => new UsageError('bad-plan', m);
  if (!raw || typeof raw !== 'object') throw bad('The fault plan is not a JSON object.');
  if (!Array.isArray(raw.probes) || !raw.probes.length) throw bad('The fault plan has no `probes`.');
  if (!raw.url && !raw.dir) throw bad('The fault plan needs `dir` (a folder of built files) or `url` (a local server that is running).');
  for (const [i, p] of raw.probes.entries()) {
    if (!KINDS.includes(p?.kind)) throw bad(`probes[${i}].kind is ${JSON.stringify(p?.kind)}; it is one of ${KINDS.join(', ')}.`);
    if (!Array.isArray(p.trigger) || !p.trigger.length) throw bad(`probes[${i}] has no \`trigger\` steps.`);
  }
  for (const [i, r] of (raw.routes ?? []).entries()) if (typeof r?.match !== 'string') throw bad(`routes[${i}] has no \`match\` ("GET /api/items").`);
  for (const [i, r] of (raw.routes ?? []).entries()) {
    if (r.op !== undefined && typeof r.op !== 'string') throw bad(`routes[${i}].op is the name of one GraphQL operation ("CreateOneTask").`);
    if (r.vars !== undefined && (!r.vars || typeof r.vars !== 'object' || Array.isArray(r.vars))) throw bad(`routes[${i}].vars is an object of the variables a request must carry ({ "id": 7 }).`);
  }
  return /** @type {Plan} */ ({ ...raw, routes: raw.routes ?? [], dir: raw.dir ? resolve(cwd, raw.dir) : undefined });
}
