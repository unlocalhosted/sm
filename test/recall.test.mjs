// The recall bench (bench/recall, LLD 5): a git repository whose second commit fixes a stuck wait with a `finally`.
// mine.mjs must find that commit by its shape and by its words, and score.mjs must say sm flagged the bug before the
// fix and not after it. Both scripts run as their CLI, on a real repository in a temp folder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const MINE = fileURLToPath(new URL('../bench/recall/mine.mjs', import.meta.url));
const SCORE = fileURLToPath(new URL('../bench/recall/score.mjs', import.meta.url));

const before = `import { useState } from 'react';
export function Save({ api }) {
  const [saving, setSaving] = useState(false);
  async function onSave() {
    setSaving(true);
    await api.save();
    setSaving(false);
  }
  return <button onClick={onSave}>{saving ? 'Saving' : 'Save'}</button>;
}
`;
const after = before.replace(`    await api.save();
    setSaving(false);`, `    try {
      await api.save();
    } finally {
      setSaving(false);
    }`);

test('a stuck wait fixed with a finally is mined, flagged before the fix and clean after it', () => {
  const root = mkdtempSync(join(tmpdir(), 'sm-recall-test-'));
  try {
    const git = (...a) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' });
    git('init', '-q');
    writeFileSync(join(root, 'Save.tsx'), before);
    git('add', '.'); git('commit', '-q', '-m', 'add the save button', '--date', '2024-01-01T00:00:00Z');
    writeFileSync(join(root, 'Save.tsx'), after);
    git('commit', '-q', '-am', 'fix: spinner stuck when saving fails', '--date', '2024-01-02T00:00:00Z');
    const sha = git('rev-parse', 'HEAD').trim();

    const mined = spawnSync(process.execPath, [MINE, root, '--since', '2000-01-01'], { encoding: 'utf8' });
    assert.equal(mined.status, 0, mined.stderr);
    const out = JSON.parse(mined.stdout);
    assert.deepEqual(out.shape.candidates.map(c => [c.sha, c.file, c.rule, c.fn]), [[sha, 'Save.tsx', 'stuck-wait', 'Save.onSave']]);
    assert.deepEqual(out.words.commits.map(c => c.sha), [sha]);

    const c = out.shape.candidates[0];
    const labels = join(root, 'fixes.json');
    writeFileSync(labels, JSON.stringify([{ sha: c.sha, file: c.file, fn: c.fn, class: 'stuck-wait', where: 'useState', is: 'state-bug', sample: 'shape', by: 'test', note: '' }]));
    const resultsFile = join(root, 'results.json');
    const scored = spawnSync(process.execPath, [SCORE, root, labels, '--out', resultsFile], { encoding: 'utf8' });
    assert.equal(scored.status, 0, scored.stderr);
    const { results } = JSON.parse(readFileSync(resultsFile, 'utf8'));
    assert.equal(results.length, 1);
    assert.equal(results[0].checked, true);
    assert.equal(results[0].flaggedBefore, true);
    assert.equal(results[0].flaggedAfter, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
