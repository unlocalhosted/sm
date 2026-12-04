// node hook-edits.mjs [--bin <sm bin.mjs>]
// The agent's view: five single-step edits on labelled fixture machines. Each fixture is put in a fresh git repository,
// `sm init` runs, the edit is made, and the edit hook is asked what changed. Prints how many "now lets" statements the
// hook makes and how many name a move the edit really added (read from the edit by hand, below).
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const at = process.argv.indexOf('--bin');
const bin = at === -1 ? fileURLToPath(new URL('../../src/bin.mjs', import.meta.url)) : process.argv[at + 1];
const FIXTURES = fileURLToPath(new URL('../../test/fixtures/', import.meta.url));
/** @type {[string, [string, string][], string[]][]} file, replacements, the moves the edit adds */
const EDITS = [
  ['draft/wizard.tsx', [["{step === 'review' && <button onClick={() => setStep('fill')}>Edit</button>}", "{step === 'review' && <button onClick={() => setStep('fill')}>Edit</button>}\n    {step === 'review' && <button onClick={() => setStep('done')}>Done</button>}"], ["'pick' | 'fill' | 'review'", "'pick' | 'fill' | 'review' | 'done'"]], ['review>done']],
  ['onboard/app.tsx', [["{stage === 'gate' && <button onClick={() => setStage('done')}>next</button>}", "{stage === 'gate' && <button onClick={() => setStage('review')}>next</button>}\n    {stage === 'review' && <button onClick={() => setStage('done')}>next</button>}"], ["'lab' | 'gate' | 'done'", "'lab' | 'gate' | 'review' | 'done'"]], ['gate>review', 'review>done']],
  ['bugs/cases.tsx', [["return status === 'loading' ? <button onClick={cancel}>Cancel</button> : <button onClick={go}>Load</button>;\n}\n// late-answer: no", "return <>{status === 'loading' ? <button onClick={cancel}>Cancel</button> : <button onClick={go}>Load</button>}{status === 'error' && <button onClick={() => setStatus('idle')}>Reset</button>}</>;\n}\n// late-answer: no"]], ['error>idle']],
  ['react/fetcher.tsx', [['  const cancel = ', "  const fail = () => { if (phase === 'loading') setPhase('failed') }\n  const cancel = "], ['onKeyDown={cancel}', 'onKeyDown={cancel} onKeyUp={fail}'], ["'idle' | 'loading' | 'shown'", "'idle' | 'loading' | 'shown' | 'failed'"]], ['loading>failed', 'failed>loading', 'failed>idle']],
  ['draft/loader.tsx', [['<p>Done</p>', "<button onClick={() => setStatus('idle')}>Again</button>"]], ['done>idle']],
];
const run = (/** @type {string} */ cwd, /** @type {string} */ cmd, /** @type {string[]} */ args, input = '') => spawnSync(cmd, args, { cwd, encoding: 'utf8', input });
const git = (/** @type {string} */ cwd, /** @type {string[]} */ args) => run(cwd, 'git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args]);
let said = 0, right = 0;
for (const [file, subs, real] of EDITS) {
  const root = mkdtempSync(join(tmpdir(), 'sm-edit-'));
  try {
    mkdirSync(join(root, 'src'));
    const path = join(root, 'src', basename(file));
    copyFileSync(join(FIXTURES, file), path);
    git(root, ['init', '-q']);
    run(root, process.execPath, [bin, 'init']);
    git(root, ['add', '-A']); git(root, ['commit', '-qm', 'init']);
    let text = readFileSync(path, 'utf8');
    for (const [a, b] of subs) { if (!text.includes(a)) throw new Error(`${file}: the fixture no longer has ${JSON.stringify(a.slice(0, 40))}`); text = text.replace(a, b); }
    writeFileSync(path, text);
    const hook = run(root, process.execPath, [bin, 'check', '--hook'], JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: path } }));
    let context = hook.stdout + hook.stderr;
    try { context = JSON.parse(hook.stdout).hookSpecificOutput.additionalContext; } catch { /* a blocking hook answers in text */ }
    const lets = [...context.matchAll(/now lets `(\w+)` take `(\w+)` to `(\w+)`/g)];
    const ok = lets.filter(m => real.includes(`${m[2]}>${m[3]}`));
    said += lets.length; right += ok.length;
    console.log(`  ${file}: ${lets.length} "now lets" statements, ${ok.length} true (the edit adds ${real.length} move${real.length > 1 ? 's' : ''})`);
  } finally { rmSync(root, { recursive: true, force: true }); }
}
console.log(`edits ${EDITS.length}: ${said} "now lets" statements, ${right} true`);
