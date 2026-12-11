// @ts-check
// `sm check`: format, graph and lint findings for a set of files (spec 5.1, 5.2, 13.6), through the cache, into the log.
// A target is a code file in `include` or a sidecar under `.state/machines/`; a sidecar target covers the code file it binds.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { UsageError, BASELINE, discover, readBaseline, readIgnored } from './config.mjs';
import { sortFindings, cmp } from './findings.mjs';
import { checked } from './log.mjs';
import { collect, loadAll } from './collect.mjs';
import { isSidecar } from './sidecar.mjs';
import { isSystem } from './systems.mjs';

/**
 * @param {object} o
 * @param {{ root: string, config: { include: string[], exclude: string[], mode: string }, cache: import('./cache.mjs').Cache, log: import('./log.mjs').Log }} o.env
 * @param {string} o.cwd @param {string[]} o.files @param {Record<string, string | boolean>} o.flags
 * @param {typeof import('./config.mjs').includeMatcher} o.includeMatcher @param {typeof import('./config.mjs').relPath} o.relPath
 * @param {typeof import('node:fs').statSync} o.statSync
 * @param {(env: any, machines: import('./cache.mjs').Slim[], entries: Map<string, string | null>, whole: boolean) => void} o.updateIndex
 */
export async function check({ env, cwd, files, flags, includeMatcher, relPath, statSync, updateIndex }) {
  const { root, config } = env;
  const { included, sidecars, codeMap, orphans } = await loadAll(env);
  /** @type {string[]} */
  let named = files.map(f => relPath(root, cwd, f));
  const outside = named.filter(f => f === '..' || f.startsWith('../') || /^([a-zA-Z]:)?\//.test(f));
  if (outside.length) throw new UsageError('outside-root', `Not under ${root}: ${outside.join(', ')}. Run sm from that file's project, or pass --root.`);
  // --staged and --changed-since name the files, even when they name none: then nothing is checked
  const scoped = files.length > 0 || !!flags.staged || typeof flags['changed-since'] === 'string';
  if (flags.staged || typeof flags['changed-since'] === 'string') {
    const args = flags.staged ? ['diff', '--name-only', '--cached'] : ['diff', '--name-only', String(flags['changed-since'])];
    let out;
    try {
      out = execFileSync('git', args, { cwd: root, env: { ...process.env, LC_ALL: 'C' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      throw new UsageError('bad-ref', `git ${args.join(' ')} failed: ${String(/** @type {any} */ (error).stderr ?? error).trim()}`);
    }
    named.push(...out.split('\n').filter(Boolean));
  }
  named = [...new Set(named)].sort(cmp);
  const isFile = (/** @type {string} */ f) => statSync(join(root, f), { throwIfNoEntry: false })?.isFile();
  const skipped = named.filter(f => !(isSidecar(f) ? sidecars.some(s => s.file === f) : isSystem(f) ? isFile(f) : included(f) && isFile(f)));
  const asked = named.filter(f => !skipped.includes(f));
  /** @type {Set<string>} */
  let codeFiles;
  /** @type {import('./machine.mjs').Machine[]} */
  let orphanSet;
  if (scoped) {
    codeFiles = new Set();
    orphanSet = [];
    for (const f of asked) {
      if (isSystem(f)) continue; // a system is checked below, with the machines it names
      if (!isSidecar(f)) { codeFiles.add(f); continue; }
      const s = /** @type {import('./machine.mjs').Machine} */ (sidecars.find(s => s.file === f));
      if (s.code) codeFiles.add(s.code); else orphanSet.push(s);
    }
  } else {
    codeFiles = new Set(await discover(root, config));
    orphanSet = orphans;
  }
  const { machines, findings, entries, covered } = await collect(env, { files: [...codeFiles].sort(cmp), lint: true, codeMap, orphans: orphanSet });
  if (!scoped) {
    /** @type {Map<string, import('./cache.mjs').Slim[]>} */
    const groups = new Map();
    for (const m of machines) if (m.canonical) groups.set(m.id, [...(groups.get(m.id) ?? []), m]);
    for (const [id, list] of groups) {
      if (list.length < 2) continue;
      for (const m of list) {
        const other = list.find(o => o !== m) ?? m;
        findings.push({
          rule: 'sm/machine-id-duplicate', level: 'error', file: m.file, line: m.line, column: 1, endLine: m.line, endColumn: 1, machine: id,
          key: `sm/machine-id-duplicate|${m.file}|machine:${id}|${id}|1`, message: `Machine id \`${id}\` is also declared in ${other.file}.`, fix: 'Give one of them a new id.',
        });
        m.canonical = null;
      }
    }
  }
  updateIndex(env, machines, entries, !scoped);
  // Spec 15 and 16: the machines of the checked files that start flights or make promises, and the systems they are in
  // (or that were named), are checked by everystate. A late answer that moves a state it does not belong to is
  // sm/stale-answer; a promise that breaks is sm/promise-broken at the promise's own line, with the story.
  /** @type {Map<string, string[]>} a stale-answer's key → the keys of the late-answer findings it stands for */
  const replaced = new Map();
  /** the late-answers a stale-answer stood for, brought back if the project turns stale-answer off @type {Map<string, any[]>} */
  const asides = new Map();
  if (!flags['no-prove']) {
    const { prove } = await import('./tla.mjs');
    const { loadSystems } = await import('./systems.mjs');
    const { filesWithMachines } = await import('./collect.mjs');
    let every = scoped
      ? (await collect(env, { files: filesWithMachines(root, await discover(root, config), codeMap), lint: false, codeMap, orphans })).machines
      : machines;
    // spec 25: a machine with no saved table gets the table its code implies, drafted in memory, so the model checks it
    // with nothing written; only what the model finds is kept from it (its graph and binding notes are a draft's)
    const { draftedMachines } = await import('./virtual.mjs');
    // only tables the model checks (a flight or a promise); every id already in use is taken (saved and in-file)
    const virtual = await draftedMachines(env, findings.filter(f => codeFiles.has(f.file)), codeMap, [...every.map(m => m.id), ...sidecars.map(s => s.name)], undefined, { flightsOnly: true });
    every = [...every, ...virtual];
    /** the drafted machines by id: where their value is in the code, and how the code names it @type {Map<string, { code: string, scope: string, detail: string, ref: string }>} */
    const drafted = new Map(virtual.map(m => {
      const c = /** @type {any} */ (m.canonical);
      const scope = c.function ?? c.owner ?? 'module';
      const names = c.field ? [c.field] : (c.flags ?? []);
      const ref = names.map((/** @type {string} */ n) => c.function ? `${c.function}().${n}` : scope === 'module' ? n : `${scope}.${n}`).join(', ');
      return [m.id, { code: /** @type {string} */ (m.code), scope, detail: c.tag ? `${names.join(',')}:${c.tag}` : names.join(','), ref }];
    }));
    // spec 25.1: systems name saved tables only
    const systems = await loadSystems(root, every.filter(m => m.canonical && !drafted.has(m.id)).map(m => /** @type {import('./machine.mjs').Canonical} */ (m.canonical)));
    const mine = new Set([...machines, ...virtual].filter(m => m.code && codeFiles.has(m.code)).map(m => m.id));
    const inScope = systems.filter(s => !scoped || named.includes(s.file) || s.machines.some(id => mine.has(id)));
    for (const s of inScope) findings.push(...s.findings);
    const checking = [...machines, ...virtual].filter(m => m.canonical && mine.has(m.id) && (m.canonical.states.some(st => st.flight) || m.canonical.promises?.length));
    const ids = [...checking.map(m => m.id), ...inScope.map(s => s.id)];
    const proverName = typeof flags.prover === 'string' ? flags.prover : env.config.prover ?? 'everystate';
    // a checker asked for by name must be there, even when nothing in this run needs it: never a quiet pass
    if (!ids.length && proverName !== 'everystate') { const { loadProver } = await import('./prover/index.mjs'); await loadProver(proverName, root); }
    if (ids.length) {
      // the models go to .state/models/, which a project set up before spec 25 does not ignore yet
      if (!env.setupless && !env.models) {
        const ignore = join(root, '.state', '.gitignore');
        try { const t = readFileSync(ignore, 'utf8'); if (!/^models\/?$/m.test(t)) writeFileSync(ignore, t.replace(/\n?$/, '\n') + 'models/\n'); } catch { /* no ignore file: init writes one */ }
      }
      for (const r of await prove(root, every, ids, inScope, { prover: proverName, cache: !flags['no-cache'] && !env.setupless, ...(env.models ? { models: env.models } : {}) })) {
        for (const ch of r.checks ?? []) {
          // spec 25.6: the model read where the answers land and found that none can land late (a way out turned off while
          // the request is out): its verdict stands over the pattern's late-answer for the same value
          // (only for the answers the model saw land: a late-answer at a line it did not model is not its to clear)
          if (ch.status === 'kept' && ch.kind === 'builtin' && r.kind === 'machine' && r.answers && r.lands?.length) {
            const m = every.find(x => x.id === r.id);
            const c = m?.canonical;
            if (c && c.form === 'config' && m?.code) {
              const names = c.field ? [c.field] : c.flags;
              for (const f of findings.filter(f => f.rule === 'sm/late-answer' && f.file === m.code && r.lands.includes(f.line) && names.includes(f.key.split('|')[3]))) findings.splice(findings.indexOf(f), 1);
            }
          }
          if (ch.status === 'kept') continue;
          const owner = r.kind === 'system' ? `system:${r.id}` : `machine:${r.id}`;
          const story = ch.story?.length ? `: ${ch.story.join('; ')}.` : '.';
          const said = ch.why ? ` (${ch.why})` : '';
          const base = { level: 'error', file: ch.file, line: ch.line, column: 1, endLine: ch.line, endColumn: 1, machine: r.kind === 'machine' ? r.id : null };
          if (ch.status === 'error') {
            // a drafted table's id is this run's choice: keyed by the value in the code, as its stale-answer is (spec 25.1)
            const pd = r.kind === 'machine' ? drafted.get(r.id) : null;
            findings.push({ ...base, rule: 'sm/promise-error', key: pd ? `sm/promise-error|${pd.code}|${pd.scope}|${pd.detail}:${ch.name}|1` : `sm/promise-error|${ch.file}|${owner}|${ch.name}|1`,
              message: `${proverName} could not check \`${ch.name}\` of \`${r.id}\`: ${ch.message}`,
              fix: ch.kind === 'tla' && proverName === 'spock' ? 'Check this promise with `--prover everystate` or `--prover tla-ts`: Spock does not read TLA+.'
                : ch.kind === 'tla' ? 'Fix the TLA+ expression (spec 16.4 lists the names it can use).' : env.setupless ? `Run \`sm init\`, then \`sm prove ${r.id}\`, and read its result.` : `Run \`sm prove ${r.id}\` and read its result.` });
          } else if (ch.kind === 'builtin') {
            // shown at the code's own line when the model found it there; the key stays on the table (the baseline's)
            const c = r.kind === 'machine' ? every.find(x => x.id === r.id)?.canonical : null;
            // spec 25.1: a drafted table has no file and an id of the run's choosing, so its finding is keyed and named by
            // the value in the code (the baseline and the ignore list follow the code, and two files never share a key)
            const draft = r.kind === 'machine' ? drafted.get(r.id) : null;
            const key = draft ? `sm/stale-answer|${draft.code}|${draft.scope}|${draft.detail}|1` : `sm/stale-answer|${r.file ?? ch.file}|${owner}|${r.id}|1`;
            // the flag form is a projection of the code (13.5): what the model finds on it advises, and never blocks
            const flagForm = !!c && c.form === 'config' && !c.field;
            findings.push({ ...base, ...(flagForm ? { level: 'advice' } : {}), rule: 'sm/stale-answer', key,
              ...(draft ? { drafted: true } : {}),
              message: `A late answer can move ${r.kind === 'system' ? `a machine of \`${r.id}\`` : `\`${draft ? draft.ref : r.id}\``} from a state it does not belong to${story}`, fix: ch.fix });
            // Spec 22.5: the model's finding carries the steps, so the pattern's finding for the same value steps aside
            // (`sm/late-answer`, spec 21). Only here, where the model did report: with `--no-prove` the pattern still speaks.
            const code = r.kind === 'machine' ? every.find(x => x.id === r.id)?.code : null;
            if (c && c.form === 'config' && code && !flagForm) {
              // a module machine's late-answers are scoped \`module\` or \`module.<fn>\`, never the file's components
              const names = c.field ? [c.field] : c.flags, scope = c.function ?? c.owner;
              const same = (/** @type {any} */ f) => { const [, , sc, detail] = f.key.split('|'); return f.rule === 'sm/late-answer' && f.file === code && names.includes(detail) && (sc === scope || sc.startsWith(`${scope}.`)); };
              const gone = findings.filter(same);
              if (gone.length) { replaced.set(key, gone.map(f => f.key)); asides.set(key, gone); for (const f of gone) findings.splice(findings.indexOf(f), 1); }
            }
          } else {
            findings.push({ ...base, rule: 'sm/promise-broken', key: `sm/promise-broken|${ch.file}|${owner}|${ch.name}|1`,
              message: `\`${r.id}\` breaks its promise \`${ch.name}\`${said}${story}`, fix: ch.fix });
          }
        }
      }
    }
  }
  // Spec 3.12, sm/owner-unused (advice): a machine whose class nothing creates describes code that never runs (plumb's
  // spacing layer, found by a person). Read from the text of every included file: `new Owner`, `extends Owner`, or a
  // custom element defined with it.
  {
    // a whole-repository question (who creates this class?), so asked by a whole check, not by one file's (the edit hook
    // and sync would read every file to answer an advice the hook never shows)
    const classOwned = scoped ? [] : machines.filter(m => m.canonical && m.owner && m.owner !== 'module' && m.code);
    if (classOwned.length) {
      const { readFileSync } = await import('node:fs');
      const { basename } = await import('node:path');
      const texts = (await discover(root, config)).map(f => { try { return readFileSync(join(root, f), 'utf8'); } catch { return ''; } }).join('\n');
      // one pass over the text, not one per machine (VS Code: 188 class tables over 8,485 files took 16 s): each import's
      // clause by the stem of the file it names, and every name created, extended or registered
      /** @type {Map<string, string[]>} */
      const importsOf = new Map();
      for (const x of texts.matchAll(/import\s+([^;]*?)\s+from\s+['"]([^'"]*)['"]/g)) {
        const stem = x[2].slice(x[2].lastIndexOf('/') + 1).replace(/\.[mc]?[jt]sx?$/, '');
        importsOf.set(stem, [...(importsOf.get(stem) ?? []), x[1]]);
      }
      const made = new Set();
      for (const x of texts.matchAll(/\b(?:new|extends)\s+([A-Za-z_$][\w$]*)/g)) made.add(x[1]);
      for (const x of texts.matchAll(/\.define\(([^)]*)\)/g)) for (const n of x[1].matchAll(/[A-Za-z_$][\w$]*/g)) made.add(n[0]);
      for (const m of classOwned) {
        const o = /** @type {string} */ (m.owner);
        // only a live file's unused class: the file is imported somewhere (a one-file repo, or a library's class made by
        // its users, is not this), and the class is never named in an import, created, extended or registered
        const stem = basename(/** @type {string} */ (m.code)).replace(/\.(m?[jt]sx?|cjs)$/, '');
        const imports = importsOf.get(stem) ?? [];
        if (!imports.length) continue;
        const named = new RegExp(`\\b${o.replace(/[$]/g, '\\$')}\\b|\\*`);
        if (imports.some(clause => named.test(clause))) continue;
        if (made.has(o)) continue;
        findings.push({ rule: 'sm/owner-unused', level: 'advice', file: m.file, line: m.line, column: 1, endLine: m.line, endColumn: 1, machine: m.id,
          key: `sm/owner-unused|${m.file}|machine:${m.id}|${m.owner}|1`,
          message: `Nothing in the code creates \`${m.owner}\` (no \`new ${m.owner}\`), so machine \`${m.id}\` describes code that never runs.`,
          fix: `Remove \`${m.owner}\` and its table, or create it where it belongs.` });
      }
    }
  }
  // The baseline (spec 8.2): `--baseline <path>` names one; otherwise the committed `.state/baseline.json` applies when it
  // exists, so existing debt passes and only new findings fail; `--no-baseline` shows everything.
  // spec 22: a table sync generated and no person has edited describes what the code does; its shape is not yet a
  // decision, so the graph checks on it advise rather than block (a wizard's last step has no way back, and is meant to)
  {
    const { untouched } = await import('./sync.mjs');
    const generated = untouched(root);
    if (generated.size) for (const f of findings) if (f.machine && generated.has(f.machine) && f.level === 'error' && /^sm\/graph-/.test(f.rule)) f.level = 'advice';
  }
  // spec 24.1: with no .state/ the person has written no tables yet, so a value with no table is news, not a failure
  if (env.setupless) for (const f of findings) if (f.rule === 'sm/implicit-machine') f.level = 'advice';
  // spec 24.2: the project's own level for a rule
  // (not for sm's own reads, \`sync\` and \`ignore\`: they need every finding there is)
  // spec 25: a value with no saved table is drafted and checked in memory, so by default it is not reported; a project that
  // wants every machine written down sets \`sm/implicit-machine\` to \`error\` or \`advice\`
  const levels = /** @type {Record<string, string>} */ (env.raw ? {} : { 'sm/implicit-machine': 'off', .../** @type {any} */ (config).rules ?? {} });
  /** @type {any[]} */
  let all = [];
  /** @type {any[]} */ const back = [];
  for (const f of findings) {
    const level = levels[f.rule];
    // a stale-answer turned off gives back the late-answer it stood for (spec 22.5: that one steps aside only for it)
    if (level === 'off') { if (f.rule === 'sm/stale-answer') { back.push(...(asides.get(f.key) ?? [])); replaced.delete(f.key); } continue; }
    if (level) f.level = level;
    all.push(f);
  }
  for (const f of back) { const level = levels[f.rule]; if (level === 'off') continue; if (level) f.level = level; all.push(f); }
  // spec 24.3: a finding dismissed with its reason, and a stale-answer that stands for a dismissed late-answer
  // A key's last part counts findings of the same rule, owner and detail; it shifts when one before it comes or goes, so a
  // dismissal is matched by the rest of the key, one finding each, and a new finding of the same kind still shows. A
  // dismissal whose file is gone matches the same rule, owner and detail in another file (moved with its code, as 22.4).
  // Each dismissal keeps the line of code it was about (\`code\`), and matches a finding of the same rule, owner and detail
  // on that same line of code, wherever it now is: in another file when its own is gone, or after the key's count moved.
  // An edited line no longer matches, so the finding comes back rather than another being hidden in its place.
  const ignoredList = env.setupless || env.raw ? [] : readIgnored(root);
  const what = (/** @type {string} */ k) => { const [rule, , scope, detail] = k.split('|'); return `${rule}|${scope}|${detail}`; };
  /** @type {Map<string, string[]>} */ const texts = new Map();
  const lineOf = (/** @type {any} */ f) => {
    if (!texts.has(f.file)) { let t = []; try { t = readFileSync(join(root, f.file), 'utf8').split('\n'); } catch { /* gone */ } texts.set(f.file, t); }
    return (/** @type {string[]} */ (texts.get(f.file))[f.line - 1] ?? '').trim();
  };
  const open = ignoredList.map(x => ({ ...x, used: false }));
  const dismissed = (/** @type {any} */ f) => {
    const keys = [f.key, ...(replaced.get(f.key) ?? [])];
    // in its own file while that file is there; in another only once its file is gone (moved with its code)
    const fileOf = (/** @type {string} */ k) => k.split('|')[1];
    const hit = open.find(x => !x.used && keys.some(k => x.code === undefined ? x.key === k
      : what(x.key) === what(k) && x.code === lineOf(f) && (fileOf(x.key) === fileOf(k) || !existsSync(join(root, fileOf(x.key))))));
    if (hit) hit.used = true;
    return !!hit;
  };
  const before = all.length;
  all = sortFindings(all).filter(f => !dismissed(f));
  const ignored = before - all.length;
  let suppressed = 0;
  let kept = all;
  /** @type {string | null} */
  let baseline = null;
  if (typeof flags.baseline === 'string') {
    if (!existsSync(join(root, flags.baseline))) throw new UsageError('bad-flag', `No baseline at ${flags.baseline}.`);
    baseline = flags.baseline;
  } else if (!flags['no-baseline'] && !env.setupless && existsSync(join(root, BASELINE))) baseline = BASELINE;
  if (baseline) {
    const keys = new Set(readBaseline(join(root, baseline), baseline));
    // spec 22.4: a known finding in a file that moved is still known. A key names its file; when that file is gone, the
    // same rule, owner and detail in another file is the same finding, moved with its code (a rename never re-raises
    // the debt the team already accepted)
    /** @type {Map<string, number>} */
    const moved = new Map();
    for (const k of keys) {
      const [rule, file, scope, detail] = k.split('|');
      if (file && !existsSync(join(root, file))) { const m = `${rule}|${scope}|${detail}`; moved.set(m, (moved.get(m) ?? 0) + 1); }
    }
    kept = all.filter(f => {
      // the baseline holds errors: a finding the project turned down to advice shows as advice
      if (f.level !== 'error') return true;
      // a stale-answer that stands for a late-answer the team already accepted is the same known finding
      if (keys.has(f.key) || (replaced.get(f.key) ?? []).some(k => keys.has(k))) { suppressed++; return false; }
      const [rule, , scope, detail] = f.key.split('|');
      const m = `${rule}|${scope}|${detail}`;
      if (moved.get(m)) { moved.set(m, /** @type {number} */ (moved.get(m)) - 1); suppressed++; return false; }
      return true;
    });
  }
  if (!flags.advice && flags.advice !== undefined) kept = kept.filter(f => f.level !== 'advice');
  const sorted = sortFindings(kept);
  const targets = scoped ? asked : [...new Set([...codeFiles, ...sidecars.map(s => s.file)])].sort(cmp);
  checked(env.log, covered, sorted);
  const summary = { advice: sorted.filter(f => f.level === 'advice').length, error: sorted.filter(f => f.level === 'error').length };
  return {
    code: summary.error ? 1 : 0,
    answer: { baseline, command: 'check', files: targets, findings: sorted, ignored, schema: 1, ...(env.setupless ? { setup: false } : {}), skipped, suppressed, summary },
    replaced,
  };
}
