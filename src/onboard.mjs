// `sm onboard` (spec 26): the setup as steps a coding agent takes. Each run reads the repository and says where the
// setup stands, the next step's commands, what the agent judges and how, and the only questions it puts to the person.
// sm calls no model: the judgement is the agent's, from what is printed here.
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { UsageError } from './config.mjs';

export const RECORD = '.state/onboard.json';
const STEPS = ['setup', 'sources', 'triage', 'tables', 'tests', 'faults'];
const TABLE_RULE = /^sm\/(graph|machine|promise|system)-/;
/** Libraries that draw in a browser; the second list needs its own server (there is no static build to open). */
const UI = /^(react|react-dom|vue|svelte|solid-js|preact|@angular\/core|lit|mithril|@builder\.io\/qwik)$/;
const SERVER = /^(next|nuxt|@remix-run\/react|@sveltejs\/kit|astro|@tanstack\/react-start|gatsby)$/;
const YES = /^\s*(y|yes|ok|okay|sure|go|please)\b/i;

/** @param {string} root @returns {{ schema: number, steps: Record<string, any>, known: Record<string, string>, asked: any[], reviewed: string[] }} */
export function readRecord(root) {
  const path = join(root, RECORD);
  const empty = { schema: 1, steps: {}, known: {}, asked: [], reviewed: [] };
  if (!existsSync(path)) return empty;
  try { return { ...empty, ...JSON.parse(readFileSync(path, 'utf8')) }; } catch (error) {
    throw new UsageError('bad-config', `${RECORD} is not valid JSON: ${/** @type {Error} */ (error).message}`);
  }
}

/** @param {string} root @param {any} record */
function writeRecord(root, record) {
  const path = join(root, RECORD);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(record, null, 2) + '\n');
}

/**
 * @typedef {{ root: string, initialised: boolean, flags: Record<string, string | boolean>,
 *   findings: () => Promise<any[]>, skippedFolders: () => Promise<string[]>,
 *   machines: () => Promise<{ id: string, code: string, file: string, line: number, drafted: boolean, states: string[], flights: string[] }[]> }} Deps
 */

/**
 * Writes what the agent says it did (`--done`, `--skip`, `--known`, `--asked`, `--reviewed`), then answers where the
 * setup stands. A step is done when its files say so: `--done` on a step that is not names what still blocks it.
 * @param {Deps} o
 */
export async function onboard(o) {
  const { root, flags } = o;
  const today = new Date().toISOString().slice(0, 10);
  const str = (/** @type {string} */ k) => typeof flags[k] === 'string' ? /** @type {string} */ (flags[k]) : null;
  const wrote = [];
  if (str('done') || str('skip') || str('known') || str('asked') || str('reviewed')) {
    if (!o.initialised) throw new UsageError('no-config', 'Run `sm init` first: the record is kept in .state/.');
    const record = readRecord(root);
    if (str('known')) {
      if (!str('note')) throw new UsageError('bad-flag', '`--known <key>` needs `--note "<what is wrong, and why it waits>"`.');
      record.known[/** @type {string} */ (str('known'))] = /** @type {string} */ (str('note'));
      wrote.push('known: 1');
    }
    if (str('asked')) {
      if (!str('answer')) throw new UsageError('bad-flag', '`--asked "<question>"` needs `--answer "<what the person said>"`.');
      record.asked.push({ question: str('asked'), answer: str('answer'), at: today, time: new Date().toISOString() });
      wrote.push('asked: 1');
    }
    if (str('reviewed')) {
      for (const id of /** @type {string} */ (str('reviewed')).split(',').map(s => s.trim()).filter(Boolean)) if (!record.reviewed.includes(id)) record.reviewed.push(id);
      wrote.push('reviewed');
    }
    const step = str('done') ?? str('skip');
    if (step) {
      if (!STEPS.includes(step)) throw new UsageError('bad-flag', `No step \`${step}\`. Steps: ${STEPS.join(', ')}.`);
      if (str('skip') && !str('why')) throw new UsageError('bad-flag', '`--skip` needs `--why "<reason>"`: the next person reads it.');
      if (str('done')) {
        const s = (await state(o, { ...record, steps: { ...record.steps, [step]: { status: 'done' } } })).find(x => x.id === step);
        if (s?.blockers?.length) { writeRecord(root, record); throw new UsageError('not-done', `\`${step}\` is not done yet: ${s.blockers.join('; ')}.`); }
      }
      record.steps[step] = str('skip') ? { status: 'skipped', why: str('why'), at: today } : { status: 'done', at: today, ...(str('note') ? { note: str('note') } : {}) };
      wrote.push(`${step}: ${record.steps[step].status}`);
    }
    writeRecord(root, record);
  }
  const record = o.initialised ? readRecord(root) : { schema: 1, steps: {}, known: {}, asked: [], reviewed: [] };
  return answer(await state(o, record), record, wrote, root);
}

/** Every step's status, from the files and the record. @param {Deps} o @param {any} record */
async function state(o, record) {
  const { root } = o;
  /** @type {{ id: string, status: string, blockers?: string[], [k: string]: any }[]} */
  const steps = [];
  const marked = (/** @type {string} */ id) => record.steps[id]?.status;
  const asked = (/** @type {RegExp} */ about) => record.asked.find((/** @type {any} */ q) => about.test(q.question));

  // 1. setup, from the files
  const pkg = (() => { try { return JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')); } catch { return {}; } })();
  const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies });
  const manager = existsSync(join(root, 'pnpm-lock.yaml')) ? 'pnpm' : existsSync(join(root, 'yarn.lock')) ? 'yarn' : existsSync(join(root, 'bun.lockb')) || existsSync(join(root, 'bun.lock')) ? 'bun' : 'npm';
  const hookManager = existsSync(join(root, '.husky')) ? '.husky' : existsSync(join(root, 'lefthook.yml')) ? 'lefthook.yml' : null;
  steps.push({ id: 'setup', status: o.initialised ? 'done' : 'todo', manager, ...(hookManager ? { hookManager } : {}),
    github: existsSync(join(root, '.github/workflows')), claude: existsSync(join(root, '.claude')) });
  if (!o.initialised) return steps;

  // 2. sources: every folder that holds code is read, or the agent said the rest is not app code
  const skipped = await o.skippedFolders();
  steps.push({ id: 'sources', status: marked('sources') ?? (skipped.length ? 'todo' : 'done'), ...(skipped.length ? { notRead: skipped } : {}) });

  // 3. triage: every error fixed, dismissed with a reason, or kept with a note; the baseline holds just the kept ones
  const all = await o.findings();
  const errors = all.filter(f => f.level === 'error' && !TABLE_RULE.test(f.rule) && f.rule !== 'sm/implicit-machine');
  const left = errors.filter(f => !(f.key in record.known));
  /** @type {string[]} */
  let baseline = [];
  try { baseline = JSON.parse(readFileSync(join(root, '.state/baseline.json'), 'utf8')).keys ?? []; } catch { /* none */ }
  const live = new Set(all.map(f => f.key));
  const stale = baseline.filter(k => !live.has(k)).length;
  const unbased = errors.filter(f => !baseline.includes(f.key)).length;
  const edits = asked(/fix/i);
  steps.push({ id: 'triage', status: 'todo', errors: errors.length, kept: errors.length - left.length, left: left.length,
    blockers: [
      ...(left.length ? [`${left.length} finding${left.length === 1 ? '' : 's'} not decided`] : []),
      ...(stale ? [`${stale} baseline key${stale === 1 ? '' : 's'} for findings that are gone: run \`sm baseline write\``] : []),
      ...(unbased ? [`${unbased} finding${unbased === 1 ? ' is' : 's are'} not in the baseline, so commits would fail: run \`sm baseline write --allow-growth\``] : []),
    ],
    editsAllowed: edits ? YES.test(edits.answer) : null,
    ...(left.length ? { findings: left.slice(0, 15).map(f => ({ key: f.key, rule: f.rule, file: f.file, line: f.line, message: f.message })) } : {}) });

  // 4. tables: saved for the flows a user goes through, judged, no table finding left
  const machines = await o.machines();
  const saved = machines.filter(m => !m.drafted && m.file !== m.code).map(m => m.id);
  // a value whose table is only drafted; one that waits on a request (a flight) is a flow first
  const flows = machines.filter(m => m.drafted).sort((a, b) => Number(b.flights.length > 0) - Number(a.flights.length > 0) || b.states.length - a.states.length);
  const tableFindings = all.filter(f => f.level === 'error' && TABLE_RULE.test(f.rule));
  const unreviewed = saved.filter(id => !record.reviewed.includes(id));
  const noFlows = !saved.length && !flows.some(m => m.flights.length);
  steps.push({ id: 'tables', status: 'todo', saved: saved.length, reviewed: saved.length - unreviewed.length, notSaved: flows.length,
    blockers: [
      ...(tableFindings.length ? [`${tableFindings.length} table finding${tableFindings.length === 1 ? '' : 's'} to settle`] : []),
      ...(unreviewed.length ? [`${unreviewed.length} saved table${unreviewed.length === 1 ? '' : 's'} not marked reviewed (--reviewed <id>)`] : []),
      ...(!noFlows && !saved.length ? ['no table saved yet'] : []),
    ],
    noFlows,
    ...(unreviewed.length ? { unreviewed: unreviewed.slice(0, 40) } : {}),
    ...(tableFindings.length ? { findings: tableFindings.slice(0, 15).map(f => ({ key: f.key, rule: f.rule, file: f.file, line: f.line, message: f.message })) } : {}),
    ...(flows.length ? { candidates: flows.slice(0, 15).map(m => ({ id: m.id, file: m.code, line: m.line, message: `${m.states.join(', ')}${m.flights.length ? `; waits on ${m.flights.join(', ')}` : ''}` })) } : {}) });

  // 5. tests: the project's tests run once with the tables recorded (spec 27); every move the code took that a table does
  // not have is settled, and the moves no test takes are put to the person
  const tabled = machines.filter(m => !m.drafted);
  const { tablesId, defaultCommand, LAST } = await import('./record.mjs');
  let rec = null;
  try { rec = JSON.parse(readFileSync(join(root, LAST), 'utf8')); } catch { /* not recorded */ }
  const fresh = !!rec && rec.tables === tablesId(root, tabled);
  const untaken = fresh ? rec.machines.reduce((/** @type {number} */ n, /** @type {any} */ m) => n + m.untaken.length, 0) : 0;
  const differs = fresh ? rec.differs.filter((/** @type {any} */ d) => !(d.key in record.known)) : [];
  // the question is the agent's, in the person's words: matched loosely, the latest one on each topic
  const latest = (/** @type {RegExp} */ about) => [...record.asked].reverse().find((/** @type {any} */ q) => about.test(q.question));
  const writeTests = latest(/\b(write|add|create|cover)\b[^?]*\btests?\b|\btests?\b[^?]*\b(for|cover)\b[^?]*\b(these|them|those)\b/i);
  const runTests = [...record.asked].reverse().find((/** @type {any} */ q) => q !== writeTests && /\b(run|record)\b[^?]*\b(tests?|suite|vitest|jest|playwright)\b/i.test(q.question));
  const crashed = fresh && (rec.timedOut || (rec.exit !== 0 && !rec.steps));
  const unrecorded = fresh && writeTests && YES.test(writeTests.answer) && rec.at < (writeTests.time ?? writeTests.at);
  steps.push(!tabled.length
    ? { id: 'tests', status: 'unavailable', why: 'No table is saved, so there is nothing to record.' }
    : { id: 'tests', status: 'todo', command: defaultCommand(root)?.join(' ') ?? null, permission: runTests ? YES.test(runTests.answer) : null,
      writeTests: writeTests ? YES.test(writeTests.answer) : null,
      blockers: [
        ...(!fresh ? [rec ? 'the tables or their code changed since the tests were recorded: run `sm record`' : 'the tests have not been recorded: run `sm record`'] : []),
        ...(crashed ? [`the tests did not run through (${rec.timedOut ? 'stopped at the time limit' : `exit ${rec.exit}, no step recorded`}): read .state/runs/last.log, fix the command, and run \`sm record\` again`] : []),
        ...(unrecorded ? ['the person agreed to new tests: write them, then run `sm record` again'] : []),
        ...differs.map((/** @type {any} */ d) => `a move the code took that the table lacks: ${d.key} (fix the table or the code, or --known <key> --note)`),
        ...(untaken && !writeTests ? [`${untaken} move${untaken === 1 ? '' : 's'} no test takes: tell the person and ask (below)`] : []),
      ],
      ...(rec ? { lastRun: { at: rec.at, tests: rec.tests, passed: rec.exit === 0, steps: rec.steps, current: fresh, edges: rec.machines.reduce((/** @type {number} */ n, /** @type {any} */ m) => n + m.edges, 0), taken: rec.machines.reduce((/** @type {number} */ n, /** @type {any} */ m) => n + m.taken, 0), notRecorded: rec.notRecorded } } : {}),
      ...(fresh && untaken ? { untaken: rec.machines.filter((/** @type {any} */ m) => m.untaken.length).map((/** @type {any} */ m) => ({ id: m.id, moves: m.untaken })) } : {}),
      ...(differs.length ? { differs: differs.map((/** @type {any} */ d) => ({ key: d.key, why: d.why, fix: d.fix, before: d.before })) } : {}) });

  // 6. faults: only with a page to open; the person's yes, a plan with probes, run as it is now, nothing left unrun
  const ui = deps.filter(d => UI.test(d)), server = deps.filter(d => SERVER.test(d));
  const plan = join(root, '.state/fault/plan.json');
  let probes = 0;
  try { probes = JSON.parse(readFileSync(plan, 'utf8')).probes?.length ?? 0; } catch { /* no plan */ }
  let last = null;
  try { last = JSON.parse(readFileSync(join(root, '.state/fault/last.json'), 'utf8')); } catch { /* not run */ }
  let playwright = false, chromium = !!process.env.SM_CHROMIUM;
  try {
    const at = createRequire(join(root, 'package.json')).resolve('playwright');
    playwright = true;
    // Playwright is there; its browser is a separate download
    if (!chromium) { const pw = await import(at); chromium = existsSync(pw.chromium.executablePath()); }
  } catch { /* not installed */ }
  let planHash = null, leaks = 0;
  if (probes) {
    const { scrub, planId } = await import('./fault/index.mjs');
    planHash = planId(readFileSync(plan, 'utf8'));
    try { leaks = scrub(plan, { check: true }, root).code; } catch { leaks = 1; }
  }
  const current = !!last && last.plan === planHash;
  const permission = asked(/browser/i);
  steps.push(!ui.length
    ? { id: 'faults', status: 'unavailable', why: 'No browser front end in package.json (React, Vue, Svelte and the like): there is no page to open.' }
    : { id: 'faults', status: 'todo', playwright, chromium, probes, ui, server, permission: permission ? YES.test(permission.answer) : null,
      blockers: [
        ...(!probes ? ['no plan with probes in .state/fault/plan.json'] : []),
        ...(probes && !current ? ['the plan has not been run as it is now: run `sm fault run`'] : []),
        ...(current && last.notRun ? [`${last.notRun} probe${last.notRun === 1 ? '' : 's'} did not run`] : []),
        ...(leaks ? ['the plan still holds something secret-like: run `sm fault scrub`'] : []),
        ...(current ? (last.findings ?? []).filter((/** @type {string} */ k) => !(k in record.known)).map((/** @type {string} */ k) => `a finding not decided: ${k} (fix it, or --known <key> --note)`) : []),
      ],
      ...(last ? { lastRun: last } : {}) });

  // the status of each judged step: skipped, done (the agent said so and nothing blocks), or still to do
  for (const s of steps) {
    if (s.status === 'unavailable' || s.id === 'setup' || s.id === 'sources') continue;
    if (marked(s.id) === 'skipped') { s.status = 'skipped'; continue; }
    const clear = !s.blockers?.length;
    // triage needs no word from the agent: nothing left to decide is done; tables with no flow to save are done too
    s.status = clear && (s.id === 'triage' || (s.id === 'tables' && s.noFlows) || marked(s.id) === 'done') ? 'done' : 'todo';
  }
  return steps;
}

/** @param {any[]} steps @param {any} record @param {string[]} wrote @param {string} root */
function answer(steps, record, wrote, root) {
  const next = steps.find(s => s.status === 'todo');
  const setup = steps.find(s => s.id === 'setup');
  const all = [...steps, ...STEPS.filter(id => !steps.some(s => s.id === id)).map(id => ({ id, status: 'todo' }))];
  return {
    command: 'onboard', schema: 1, done: !next, root,
    ...(wrote.length ? { wrote } : {}),
    steps: all,
    ...(next ? { next: { id: next.id, ...GUIDE[next.id]({ ...next, manager: setup?.manager, hookManager: setup?.hookManager, github: setup?.github, claude: setup?.claude }) } } : { summary: summary(steps, record) }),
    asked: record.asked,
  };
}

/** @param {any[]} steps @param {any} record */
function summary(steps, record) {
  const by = Object.fromEntries(steps.map(s => [s.id, s]));
  const n = (/** @type {number} */ k, /** @type {string} */ one, /** @type {string} */ many) => `${k} ${k === 1 ? one : many}`;
  const parts = [
    `sm is set up: ${n(by.triage.kept, 'finding is', 'findings are')} kept for later with a note, the rest were fixed or dismissed with a reason`,
    by.tables.saved ? `${n(by.tables.saved, 'flow is', 'flows are')} written down as tables and checked for dead ends and broken promises` : 'no flow that waits on a request was found to write down',
    by.tests.status === 'skipped' ? `the tests were not recorded (${record.steps.tests?.why})` : by.tests.status === 'unavailable' ? 'no table is saved, so no test run was recorded' : `the tests take ${by.tests.lastRun?.taken ?? 0} of the ${by.tests.lastRun?.edges ?? 0} moves the tables allow${by.tests.writeTests ? ', and tests were written for the ones that matter' : ''}`,
    by.faults.status === 'skipped' ? `failures in the browser were not tried (${record.steps.faults?.why})` : by.faults.status === 'unavailable' ? 'there is no browser front end, so no failures were tried in a browser' : `${n(by.faults.probes, 'control was', 'controls were')} tried with failed, slow and doubled requests`,
  ];
  return `${parts.join('; ')}. Tell the person this in plain words: what you fixed, what is kept for later and why, and anything they still need to decide. Then commit .state/ (the config, the baseline, the record, the tables and the scrubbed fault plan), if they agreed to commits.`;
}

const PLAIN = 'Put questions in the person\'s words, never sm\'s (no rule names, keys, "flight", "binding"). Ask all of a step\'s questions in one message, and only what you can\'t settle from the code.';

/** @type {Record<string, (s: any) => { why: string, do: string[], judge: string[], ask: string[], finish: string }>} */
const GUIDE = {
  setup: (s) => ({
    why: 'sm keeps its settings, the list of findings already known (the baseline) and its hooks in .state/. Nothing in the app\'s code changes.',
    do: [
      `${s.manager === 'npm' ? 'npm install --save-dev' : s.manager === 'yarn' ? 'yarn add --dev' : `${s.manager} add -D`} @unlocalhosted/sm   (if it is not installed yet)`,
      `npx @unlocalhosted/sm init${s.claude ? ' --claude' : ''} --git${s.github ? ' --ci' : ''}   (--claude if you are Claude Code: it adds the edit hook; --git adds a pre-commit check; --ci adds a GitHub workflow that fails a pull request with a new finding)`,
      ...(s.hookManager ? [`This repository runs its hooks through ${s.hookManager}, so --git writes nothing: add \`sh .state/hooks/pre-commit\` to its pre-commit.`] : []),
      'If you are not Claude Code, add to the project\'s agent instructions (AGENTS.md, .cursor/rules): "Before editing a file, run `npx @unlocalhosted/sm contract <file>`; after editing, run `npx @unlocalhosted/sm check <file> --text` and fix what it reports."',
    ],
    judge: ['Read the `found` list `init` prints: those are the bugs the next steps go through. Fix nothing yet.'],
    ask: [`Before running init, if you haven't been told: "May I add sm's checks to this repository: a check before each commit${s.github ? ', and one on pull requests' : ''}? They fail only on new state bugs, never on the ones there today." ${PLAIN}`],
    finish: 'npx @unlocalhosted/sm onboard --text',
  }),
  sources: (s) => ({
    why: 'sm reads only the folders listed under `include` in .state/config.json.',
    do: [`These folders hold code sm does not read: ${s.notRead.join(', ')}. Look at each.`,
      'For each one with app code, add `<folder>/**/*.{ts,tsx,js,jsx,mjs,cjs}` to `include`, then `npx @unlocalhosted/sm baseline write --allow-growth`, so the findings already in it count as known.'],
    judge: ['App code (components, stores, server routes): add it. Scripts, generated code, examples and vendored code: leave it out.'],
    ask: [],
    finish: 'npx @unlocalhosted/sm onboard --done sources --note "<which folders you added and why>"',
  }),
  triage: (s) => ({
    why: `${s.left} finding${s.left === 1 ? '' : 's'} not decided yet. Each is a state bug sm is sure of, with a fix. The baseline keeps them from failing commits, but nobody has looked at them.`,
    do: [
      'npx @unlocalhosted/sm check --no-baseline --text   the whole list, with each fix',
      'Go through `findings` (up to 15 at a time): open the code at each line and read the handler around it. Decide each one (below).',
      'When none is left: npx @unlocalhosted/sm baseline write   (drops the findings that are gone; the ones kept stay known)',
    ],
    judge: [
      ...(s.editsAllowed === true ? ['Real, and the fix is small and local (a `finally`, a run number, a cleanup): fix it, one finding per commit, run the project\'s type check and tests, then `npx @unlocalhosted/sm check <file>` to see it gone.']
        : s.editsAllowed === false ? ['The person said not to edit the code: keep each real bug with --known and a note that says what the fix would be.']
        : ['Before changing any app code, ask once (below). Until then, decide what is real and what is not, and change nothing.']),
      'Real, but the fix needs a product or design choice, or touches a lot of code: keep it, `npx @unlocalhosted/sm onboard --known <key> --note "<what goes wrong for a user, and what the fix would be>"`.',
      'Not a bug (the state can\'t be reached, or the behaviour is wanted): `npx @unlocalhosted/sm ignore <key> --why "<the reason, in a sentence a teammate understands>"`.',
    ],
    ask: [
      ...(s.editsAllowed === null ? [`Once you know how many are real: "I found <n> state bugs, for example <the clearest one, in a user's words>. May I fix them, one commit each on a new branch, running your tests after each? Or should I leave them listed for you?" Record it: npx @unlocalhosted/sm onboard --asked "<the question>" --answer "<their words>"`] : []),
      `A product choice the code can't settle, with the two behaviours side by side: "When an upload is cancelled and the server answers anyway, should the file show as uploaded, or stay cancelled?" ${PLAIN}`,
    ],
    finish: 'npx @unlocalhosted/sm onboard --text   (triage is done when nothing is left to decide and the baseline is written)',
  }),
  tables: (s) => ({
    why: 'A saved table writes down what a flow is meant to do. With one, sm also finds states with no way out, moves the table does not allow, and broken promises (one save at a time, every request answered). sm drafted these from the code; you judge them against what the app is for.',
    do: [
      ...(s.notSaved ? [`Of the \`candidates\` (those that wait on a request first), pick the flows a user goes through: a form that sends, an upload, a wizard, a connection, a dialog with a request. Skip toggles and tab bars.`,
        'npx @unlocalhosted/sm draft <file> --write   saves every table in that file to .state/machines/; delete the ones you did not pick'] : []),
      'For each saved table: npx @unlocalhosted/sm show <id>, and read the code it came from.',
      'npx @unlocalhosted/sm check --text   then settle each table finding, and npx @unlocalhosted/sm prove',
      'Record each table you judged: npx @unlocalhosted/sm onboard --reviewed <id>[,<id>…]',
    ],
    judge: [
      'Do the states match what a user sees? A state is `"final": true` only when nothing leaves it (no `on`, no `flight`): sent for good, deleted. A state the user can start again from is not final.',
      'A way out the UI offers (Cancel, Close, Retry, Esc) that the table lacks: the code misses it. That is a bug, handled as in triage.',
      'A graph finding on a state that is right as it is (a store that loads again from any state and never goes back to idle): dismiss it with `sm ignore <key> --why "<why that is the design>"`.',
      'Promises, each with a `why`, only where the code means them: `answered` (a request\'s answer is always taken) and `settles` (a wait always ends). `oneAtATime` needs a way to tell two runs apart (`binding.token`, a run number in the code); without one, leave it out.',
    ],
    ask: [`Only when the code and the UI disagree and you can't tell which is meant: "The Retry button shows after a failed save, but nothing clears the error. Should Retry start the save again?" ${PLAIN}`],
    finish: 'npx @unlocalhosted/sm onboard --done tables --note "<which flows you saved, and what you changed>"',
  }),
  tests: (s) => ({
    why: 'A table says what a flow may do; the tests show what was tried. `sm record` runs the project\'s tests once, in a copy of the project with each table recorded (the project\'s files are not changed), then lists the moves no test takes and any move the code made that a table does not allow.',
    do: [
      ...(s.permission === null ? ['Ask the person first (below). On a no: npx @unlocalhosted/sm onboard --skip tests --why "<their reason>"'] : []),
      `npx @unlocalhosted/sm record${s.command ? `   (runs \`${s.command}\`; for another command: sm record -- <command…>)` : ' -- <the command that runs the tests>   (package.json has no test script)'}`,
      'If the test script goes through Turborepo or Nx, it may replay cached results without running anything: record the package\'s own test command, or pass the tool\'s flag to skip its cache (`turbo run test --force`). A suite that runs longer than 30 minutes needs `--timeout <minutes>`.',
      'If the tests failed (`testsPassed` false), read .state/runs/last.log. A failure only the copy has (a path outside the project, a build the tests expect to exist) means the command needs a build step first: `sm record -- sh -c "<build> && <tests>"`.',
      'Each `differs`: the code changed a value in a way the table has no move for. Read the code that wrote it (`before` shows the moves leading there). If users can go that way, add the move to the table and judge it again; if not, it is a bug, handled as in triage. Then run `sm record` again.',
      'Each of `untaken`: a move no test makes. Group them by flow and say each in a user\'s words ("an upload that fails", "cancelling while it sends").',
      ...(s.writeTests === true ? ['Write tests for the moves that matter, in the project\'s own test style, through what a user does (a click, a call the UI makes), not by setting the value. Run them, then `sm record` again to see the moves taken.'] : []),
    ],
    judge: [
      'Moves where bugs live come first: a request that fails, a cancel or close while waiting, a retry, an answer that comes late. A reset or a second load that is never tested matters less.',
      'A table in `notRecorded` changes its value in a way sm cannot follow (through a helper or a library call): say so in the note; its moves stay unknown.',
      'A page test (Playwright and the like) is recorded too: the page sends each step to sm while the tests run. A page served over https, with a Content-Security-Policy that limits `connect-src`, or a test that intercepts every request (`page.route(\'**/*\')`) can keep those steps from arriving: a table with page tests and no step recorded is likely that, so say so in the note.',
      'A table of flags (`binding.flags`) is wrapped but its moves are not read yet: it shows in `notRecorded`.',
    ],
    ask: [
      ...(s.permission === null ? [`"May I run your tests once, in a copy of the project, to see which steps of each flow they actually try? Your files are not changed." Record it: npx @unlocalhosted/sm onboard --asked "<the question>" --answer "<their words>"`] : []),
      ...(s.writeTests === null ? [`After recording, if some moves are untested: "Your tests never try <the moves that matter, in a user's words>. May I write tests for these?" Record it the same way. ${PLAIN}`] : []),
    ],
    finish: 'npx @unlocalhosted/sm onboard --done tests --note "<how many moves the tests take of how many, and the tests you wrote>"',
  }),
  faults: (s) => ({
    why: 'Some state bugs only show when a request fails, answers late, arrives out of order, or is sent twice. `sm fault run` opens the app in a headless browser on this machine, answers every request with made-up data (nothing leaves the machine), and tries each failure on each control.',
    do: [
      ...(s.permission === null ? ['Ask the person first (below). On a no: npx @unlocalhosted/sm onboard --skip faults --why "<their reason>"'] : []),
      ...(s.playwright ? [] : [`${s.manager === 'npm' ? 'npm install --save-dev' : `${s.manager} add -D`} playwright`]),
      ...(s.chromium ? [] : ['npx playwright install chromium   (the browser Playwright runs; a separate download)']),
      s.server.length ? `This app (${s.server.join(', ')}) needs its own server: start its dev server and give the plan its \`url\`.` : 'Build the app with its own build script; the plan\'s `dir` is the folder the build writes (dist, build).',
      'Write .state/fault/plan.json (spec 23.1, in node_modules/@unlocalhosted/sm/docs/spec.md): a route for each request the page makes on its way to the controls, answered with made-up data shaped like the types the code expects; a probe for each control that sends a request (submit, save, delete, a search box) with its `trigger` steps, and `prep` steps to reach it (sign in, open a dialog).',
      'npx @unlocalhosted/sm fault run --format text   A probe that did not run has the wrong selector, a missing prep step or an unanswered request (`unmatched`): fix the plan. After three passes, drop the probes that still don\'t run and say why in the note.',
      'Each finding: fix it if fixes were allowed, else keep it with --known <key> --note.',
      'npx @unlocalhosted/sm fault scrub   before the plan is committed',
    ],
    judge: ['Made-up answers must look like real ones (the same fields and types), or the page fails for the wrong reason, and the finding is the plan\'s, not the app\'s.'],
    ask: s.permission === null ? [`"May I ${s.server.length ? 'start the app\'s dev server' : 'build the app'} and open it in a headless browser on this machine, with every request answered by made-up data, to see what happens when a request fails, answers late, or is sent twice?${s.playwright ? '' : ' It adds Playwright as a dev dependency.'}${s.chromium ? '' : ' It downloads Chromium for Playwright (about 150 MB).'}" Record it: npx @unlocalhosted/sm onboard --asked "<the question>" --answer "<their words>"`] : [],
    finish: 'npx @unlocalhosted/sm onboard --done faults --note "<how many controls, what was found>"',
  }),
};

/** The answer as short text an agent reads. @param {any} a */
export function onboardText(a) {
  const mark = (/** @type {string} */ s) => ({ done: '✓', skipped: '–', unavailable: '·', todo: ' ' })[s] ?? ' ';
  const lines = [`sm onboard: ${a.done ? 'done' : `next is ${a.next.id}`}${a.wrote ? ` (recorded: ${a.wrote.join(', ')})` : ''}`, ''];
  for (const s of a.steps) lines.push(`  [${mark(s.status)}] ${s.id}${s.status === 'unavailable' ? ` (not for this project: ${s.why})` : s.status === 'skipped' ? ' (skipped)' : s.status === 'todo' && s.blockers?.length ? `  (${s.blockers.join('; ')})` : ''}`);
  lines.push('');
  if (a.done) { lines.push(a.summary); return lines.join('\n') + '\n'; }
  const n = a.next, s = a.steps.find((/** @type {any} */ x) => x.id === n.id);
  lines.push(`Why: ${n.why}`, '', 'Do:', ...n.do.map((/** @type {string} */ d) => `  - ${d}`), '', 'Judge:', ...n.judge.map((/** @type {string} */ d) => `  - ${d}`));
  if (n.ask.length) lines.push('', 'Ask the person (only this):', ...n.ask.map((/** @type {string} */ d) => `  - ${d}`));
  const row = (/** @type {any} */ f) => `  ${f.file}:${f.line}  ${f.rule ? `${f.rule.replace('sm/', '')}  ` : ''}${f.id ? `${f.id}  ` : ''}${f.key ? `[${f.key}]\n    ` : ''}${String(f.message).slice(0, 220)}`;
  if (s.findings?.length) lines.push('', 'Findings:', ...s.findings.map(row));
  if (s.differs?.length) lines.push('', 'Moves the code took that a table lacks:', ...s.differs.map((/** @type {any} */ d) => `  [${d.key}]\n    ${d.why}`));
  if (s.untaken?.length) lines.push('', 'Moves no test takes:', ...s.untaken.map((/** @type {any} */ m) => `  ${m.id}: ${m.moves.join('; ')}`));
  if (s.unreviewed?.length) lines.push('', 'Saved tables not yet reviewed:', ...s.unreviewed.map((/** @type {string} */ id) => `  ${id}`));
  if (s.candidates?.length) lines.push('', 'Candidates (no saved table yet):', ...s.candidates.map(row));
  lines.push('', `When finished: ${n.finish}`);
  return lines.join('\n') + '\n';
}
