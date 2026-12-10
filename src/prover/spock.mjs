// @ts-check
// Spock (npm `spock-cli`, by Leo Stera): a model checker with its own typed language, compiled to native code. Optional:
// sm runs it only for `sm prove --prover spock`. sm writes each model in Spock's language (spock-model.mjs) and runs
// every check of one model in a single call, so Spock compiles the file once. SM_SPOCK names a binary to use instead.
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { UsageError } from '../config.mjs';

/** @param {string} root @returns {Promise<import('./index.mjs').Prover>} */
export async function spock(root) {
  let bin = process.env.SM_SPOCK || null;
  if (!bin) for (const from of [import.meta.url, pathToFileURL(join(root, 'package.json')).href]) {
    try {
      const pj = createRequire(from).resolve('spock-cli/package.json');
      const b = join(dirname(pj), JSON.parse(readFileSync(pj, 'utf8')).bin.spock);
      if (existsSync(b)) { bin = b; break; }
    } catch { /* try the next place */ }
  }
  if (!bin) { const w = spawnSync('spock', ['--version'], { encoding: 'utf8' }); if (w.status === 0) bin = 'spock'; }
  if (!bin) throw new UsageError('no-spock', '`--prover spock` needs Spock, which is not installed. Add it: npm i -D spock-cli (or set SM_SPOCK to its binary).');
  const v = spawnSync(bin, ['--version'], { encoding: 'utf8' });
  if (v.error || v.status !== 0) throw new UsageError('no-spock', process.env.SM_SPOCK
    ? `SM_SPOCK names \`${bin}\`, which does not run (\`${bin} --version\` failed). Point it at Spock's binary, or unset it to use spock-cli.`
    : `\`--prover spock\` found Spock at \`${bin}\`, but \`${bin} --version\` failed. Reinstall it: npm i -D spock-cli`);
  const version = /(\d+\.\d+\.\d+)/.exec(v.stdout ?? '')?.[1] ?? '?';
  const [maj, min] = version.split('.').map(Number);
  if (version !== '?' && (maj === 0 && min < 14)) throw new UsageError('spock-version', `sm writes Spock 0.14's language; the installed Spock is ${version}. Update it: npm i -D spock-cli@latest`);
  return {
    name: 'spock', version, ext: '.spock',
    run: async () => ({ status: 'error', message: 'Spock checks a whole model at once' }),
    runAll: async (/** @type {string} */ dir, /** @type {string} */ file) => runSpock(/** @type {string} */ (bin), dir, file),
  };
}

/** Every check model in one file; outcome by model name. @param {string} bin @param {string} dir @param {string} file */
function runSpock(bin, dir, file) {
  const r = spawnSync(bin, ['check', file, '--filter', 'check_', '--json', '--ignore-expect', '--no-cache'], { cwd: dir, encoding: 'utf8', maxBuffer: 1 << 28 });
  /** @type {Map<string, any>} */
  const out = new Map();
  /** @type {string[]} */
  const said = [];
  for (const line of (r.stdout ?? '').split('\n')) {
    let j = null;
    if (line.startsWith('{')) try { j = JSON.parse(line); } catch { /* not a report */ }
    if (j?.model) out.set(j.model, j); else if (line.trim()) said.push(line.trim());
  }
  // what Spock said when it gave no report: its error output, else its other output, else why it did not run
  const stderr = [(r.stderr ?? '').trim(), said.join(' '), r.error ? String(r.error.message) : ''].filter(Boolean).join(' ');
  return { reports: out, stderr };
}
