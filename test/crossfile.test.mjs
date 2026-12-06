// Spec 21.2: whether an awaited call can fail is read from what the called function does, through imports, the
// project's `calls` list and the table of known clients. The real CLI on a small project (test/fixtures/crossfile)
// whose helpers live in other files and whose names say little.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, remove, repo, sm } from './helpers.mjs';

/** The fixture project as a temp repo. @param {object} [config] merged into `.state/config.json` */
function project(config = {}) {
  /** @type {Record<string, string>} */
  const files = {};
  const walk = (/** @type {string} */ dir) => {
    for (const d of readdirSync(fixture('crossfile', dir), { withFileTypes: true })) {
      const rel = dir ? `${dir}/${d.name}` : d.name;
      if (d.isDirectory()) walk(rel); else files[rel] = fixture('crossfile', rel);
    }
  };
  walk('');
  return repo(files, { config: { schema: 1, include: ['src/**/*.ts', 'src/**/*.tsx'], exclude: [], ...config } });
}
/** The bug findings of one file, as `rule Scope|detail`. @param {any} json @param {string} file */
const bugs = (json, file) => json.findings.filter((/** @type {any} */ f) => f.file === file && /stuck-wait|double-submit/.test(f.rule))
  .map((/** @type {any} */ f) => f.key.replace(`|${file}|`, ' ').replace(/\|1$/, ''));

test('an imported helper that fetches is a stuck wait, with the line it fails on as evidence; one that catches, hands the failure back or makes no request is clean', () => {
  const root = project();
  try {
    const r = sm(root, ['check', 'src/Cross.tsx', '--no-cache', '--no-log']);
    assert.deepEqual(bugs(r.json, 'src/Cross.tsx'), ['sm/stuck-wait Check.go|busy', 'sm/stuck-wait Report.go|sending']);
    const [check, report] = r.json.findings.filter((/** @type {any} */ f) => f.rule === 'sm/stuck-wait');
    assert.deepEqual(check.evidence, [{ file: 'src/api.ts', line: 3, text: '`runCheck` awaits `fetch(…)` and does not catch' }]);
    assert.match(check.message, /if `runCheck\(…\)` fails \(it awaits `fetch\(…\)` in src\/api\.ts:3 and does not catch\), `busy` stays `true`/);
    // a helper that catches its request and then throws its own error still fails
    assert.equal(report.evidence.length, 1);
    assert.equal(report.evidence[0].file, 'src/api.ts');
    assert.match(report.message, /if `sendReport\(…\)` fails \(it throws in src\/api\.ts:\d+ after its request\)/);
    // the agent and the terminal read the same reason
    const text = sm(root, ['check', 'src/Cross.tsx', '--no-cache', '--no-log', '--text']);
    assert.match(text.stdout, /it awaits `fetch\(…\)` in src\/api\.ts:3 and does not catch/);
  } finally { remove(root); }
});

test('followed through a barrel and a second file, a tsconfig path and what a hook returns; two files that call each other end the search', () => {
  const root = project();
  try {
    const r = sm(root, ['check', 'src/Paths.tsx', '--no-cache', '--no-log']);
    // `Cycle` awaits `ping`, which only calls `pong`, which only calls `ping`: nothing is learned and the name says nothing.
    // The hook's `saveQuietly` catches, so `Hooked.soft` is clean.
    assert.deepEqual(bugs(r.json, 'src/Paths.tsx'), ['sm/stuck-wait Order.go|placing', 'sm/stuck-wait Aliased.go|busy', 'sm/stuck-wait Hooked.loud|saving']);
    const by = (/** @type {string} */ scope) => r.json.findings.find((/** @type {any} */ f) => f.key.includes(`|${scope}|`));
    assert.deepEqual(by('Order.go').evidence, [
      { file: 'src/lib/orders.ts', line: 5, text: '`placeOrder` returns `postJson(…)` and does not catch' },
      { file: 'src/lib/http.ts', line: 2, text: '`postJson` awaits `fetch(…)` and does not catch' },
    ]);
    assert.match(by('Order.go').message, /\(it reaches `fetch\(…\)` in src\/lib\/http\.ts:2, and nothing on the way catches\)/);
    assert.deepEqual(by('Aliased.go').evidence, [{ file: 'src/api.ts', line: 3, text: '`runCheck` awaits `fetch(…)` and does not catch' }]);
    assert.deepEqual(by('Hooked.loud').evidence.map((/** @type {any} */ e) => e.file), ['src/hooks/useSave.ts', 'src/lib/http.ts']);
  } finally { remove(root); }
});

test('a class on the server: a flag held across a call into a CommonJS file and into a workspace package', () => {
  const root = project();
  try {
    const r = sm(root, ['check', 'src/Sync.ts', '--no-cache', '--no-log']);
    // `pull` and `push` say nothing by name; `pullQuietly` catches what `pull` throws
    assert.deepEqual(bugs(r.json, 'src/Sync.ts'), ['sm/stuck-wait Sync.down|pulling', 'sm/stuck-wait Sync.up|pushing']);
    const [down, up] = r.json.findings.filter((/** @type {any} */ f) => f.rule === 'sm/stuck-wait');
    assert.deepEqual(down.evidence, [{ file: 'src/legacy.js', line: 3, text: '`pull` awaits `fetch(…)` and does not catch' }]);
    assert.deepEqual(up.evidence, [{ file: 'packages/shared/src/index.ts', line: 3, text: '`push` awaits `fetch(…)` and does not catch' }]);
    assert.match(up.message, /if `push\(…\)` fails \(it awaits `fetch\(…\)` in packages\/shared\/src\/index\.ts:3 and does not catch\), `pushing` stays `true` for the life of the object/);
  } finally { remove(root); }
});

test('the project\'s `calls` list: `request` reports a call nothing else explains, `safe` and `byValue` clear one its name accuses, a bad list is a config error', () => {
  /** @param {object | undefined} calls */
  const run = (calls) => {
    const root = project(calls ? { calls } : {});
    try { return sm(root, ['check', 'src/Listed.tsx', '--no-cache', '--no-log']); } finally { remove(root); }
  };
  // with no list: `client.items.persist` is unknown and its name says nothing; `client.events.save` is accused by its name
  assert.deepEqual(bugs(run(undefined).json, 'src/Listed.tsx'), ['sm/stuck-wait Tracked.go|busy']);
  assert.deepEqual(bugs(run({ request: ['client.**'] }).json, 'src/Listed.tsx'), ['sm/stuck-wait Persist.go|busy', 'sm/stuck-wait Tracked.go|busy']);
  // `safe` wins where both name a call; `client.*` is one name deep, so it does not reach `client.items.persist`
  assert.deepEqual(bugs(run({ request: ['client.**'], safe: ['client.events.*'] }).json, 'src/Listed.tsx'), ['sm/stuck-wait Persist.go|busy']);
  assert.deepEqual(bugs(run({ request: ['client.*'], safe: ['client.events.*'] }).json, 'src/Listed.tsx'), []);
  assert.deepEqual(bugs(run({ byValue: ['client.**'] }).json, 'src/Listed.tsx'), []);
  const bad = run({ requests: ['client.**'] });
  assert.equal(bad.code, 2);
  assert.deepEqual(bad.json.error, { code: 'bad-config', message: '`calls` has the unknown list `requests`; it holds lists of patterns under `request`, `byValue`, `safe` and `change`.' });
});

test('double-submit through an imported helper: one that posts is reported, one whose name says "create" and only reads is not; `calls.change` names one', () => {
  const root = project();
  const listed = project({ calls: { change: ['createLabel'] } });
  try {
    assert.deepEqual(bugs(sm(root, ['check', 'src/Twice.tsx', '--no-cache', '--no-log']).json, 'src/Twice.tsx'), ['sm/double-submit module.Add|onClick:newThing(…)']);
    assert.deepEqual(bugs(sm(listed, ['check', 'src/Twice.tsx', '--no-cache', '--no-log']).json, 'src/Twice.tsx'),
      ['sm/double-submit module.Add|onClick:newThing(…)', 'sm/double-submit module.Label|onClick:createLabel(…)']);
  } finally { remove(root); remove(listed); }
});

test('the cache: a finding that stood on another file is read again when that file changes, and the answer is the same with the cache or without', () => {
  const root = project();
  try {
    const first = sm(root, ['check', 'src/Cross.tsx', '--no-log']);
    assert.deepEqual(bugs(first.json, 'src/Cross.tsx'), ['sm/stuck-wait Check.go|busy', 'sm/stuck-wait Report.go|sending']);
    const cached = sm(root, ['check', 'src/Cross.tsx', '--no-log']);
    assert.equal(cached.stdout, first.stdout);
    assert.equal(sm(root, ['check', 'src/Cross.tsx', '--no-log', '--no-cache']).stdout, first.stdout);
    // the helper learns to catch: the component's file is untouched, and its finding is gone
    const api = join(root, 'src/api.ts');
    const before = readFileSync(api, 'utf8');
    writeFileSync(api, before.replace("const res = await fetch('/api/check');\n  return res.json();", "try {\n    const res = await fetch('/api/check');\n    return await res.json();\n  } catch {\n    return null;\n  }"));
    assert.notEqual(readFileSync(api, 'utf8'), before);
    assert.deepEqual(bugs(sm(root, ['check', 'src/Cross.tsx', '--no-log']).json, 'src/Cross.tsx'), ['sm/stuck-wait Report.go|sending']);
    // and back: the finding returns
    writeFileSync(api, before);
    assert.deepEqual(bugs(sm(root, ['check', 'src/Cross.tsx', '--no-log']).json, 'src/Cross.tsx'), ['sm/stuck-wait Check.go|busy', 'sm/stuck-wait Report.go|sending']);
    // a file that was looked for and not there: once it exists, it is read
    const paths = sm(root, ['check', 'src/Paths.tsx', '--no-log']);
    assert.ok(bugs(paths.json, 'src/Paths.tsx').includes('sm/stuck-wait Aliased.go|busy'));
    writeFileSync(join(root, 'tsconfig.json'), '{ "compilerOptions": {} }');
    assert.ok(!bugs(sm(root, ['check', 'src/Paths.tsx', '--no-log']).json, 'src/Paths.tsx').includes('sm/stuck-wait Aliased.go|busy'), 'the alias no longer leads to api.ts');
  } finally { remove(root); }
});

test('the table of known clients: each row reports or clears a call whose name says nothing; a row for one major version stays out of another', () => {
  const root = project();
  try {
    const r = sm(root, ['check', 'src/clients.tsx', '--no-cache', '--no-log']);
    assert.deepEqual(bugs(r.json, 'src/clients.tsx'), ['Fetch', 'Axios', 'AxiosInstance', 'Ky', 'Got', 'Graphql', 'ApolloLazy', 'ApolloClientQuery', 'ReactQuery', 'Trpc', 'Disk'].map(c => `sm/stuck-wait ${c}.go|busy`));
    // the same code against Apollo Client 3: no page says what `client.query` does on an error there, so its use decides
    const pkg = join(root, 'package.json');
    writeFileSync(pkg, readFileSync(pkg, 'utf8').replace('"@apollo/client": "^4.0.0"', '"@apollo/client": "^3.8.0"'));
    const v3 = sm(root, ['check', 'src/clients.tsx', '--no-cache', '--no-log']);
    assert.deepEqual(bugs(v3.json, 'src/clients.tsx'), ['Fetch', 'Axios', 'AxiosInstance', 'Ky', 'Got', 'Graphql', 'ApolloLazy', 'ReactQuery', 'Trpc', 'Disk'].map(c => `sm/stuck-wait ${c}.go|busy`));
  } finally { remove(root); }
});

test('the edit hook names the reason from the other file', () => {
  const root = project();
  try {
    const r = sm(root, ['check', '--hook'], { input: JSON.stringify({ tool_input: { file_path: join(root, 'src/Cross.tsx') } }) });
    assert.equal(r.code, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /src\/Cross\.tsx:\d+ {2}stuck-wait/);
    assert.match(r.stderr, /it awaits `fetch\(…\)` in src\/api\.ts:3 and does not catch/);
  } finally { remove(root); }
});
