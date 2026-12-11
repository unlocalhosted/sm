// Spec 21 and 18.3: the real CLI on components that each carry one order-of-events bug, beside the same component
// done right; and the values that look like machines but have no history. The shapes come from Twenty, cal.com and
// two of the owner's apps (bench/precision), written fresh here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, remove, repo, sm } from './helpers.mjs';

const config = { schema: 1, include: ['*.tsx'], exclude: [] };

test('bugs with no table: a wait that a failure leaves set, a cancel undone by a late answer, an effect whose old answer lands last, a timer cut short; each fixed twin is clean', () => {
  const root = repo({ 'cases.tsx': fixture('bugs', 'cases.tsx') }, { config });
  try {
    const r = sm(root, ['check', 'cases.tsx']);
    assert.equal(r.code, 1);
    const found = r.json.findings.map((/** @type {any} */ f) => f.key.replace(/^(sm\/[a-z-]+)\|cases\.tsx\|/, '$1 ').replace(/\|1$/, ''));
    assert.deepEqual(found.sort(), [
      'sm/effect-race Profile|user',
      'sm/effect-race Profile3.run|user',
      'sm/implicit-machine Loader|phase:status',
      'sm/implicit-machine Loader2|phase:status',
      'sm/implicit-machine Steps|phase:stage',
      'sm/stale-answer|.state/machines/loader-status.json|machine:loader-status|loader-status', // spec 25: its drafted table is proved
      'sm/stuck-wait Loader2.go|status',
      'sm/stuck-wait Save.onClick|saving',
      'sm/stuck-wait Save4.onClick|saving',
      'sm/timer-overlap Copy.copy|copied',
      'sm/double-submit module.Pay|onClick:pay(…)',
      'sm/double-submit module.Order|onClick:place(…)',
    ].sort());
    const by = (/** @type {string} */ rule) => r.json.findings.find((/** @type {any} */ f) => f.rule === rule);
    assert.match(by('sm/stuck-wait').message, /if `save\(…\)` fails, `saving` stays `true`/);
    // spec 25: the model reads the same race from the drafted table, with the steps
    assert.match(by('sm/stale-answer').message, /^A late answer can move `loader-status` from a state it does not belong to/);
    assert.match(by('sm/effect-race').message, /^When `id` changes while this effect's request is out/);
    assert.match(by('sm/timer-overlap').message, /within 1500 ms/);
    assert.match(by('sm/double-submit').message, /^Pressing `<button>` again before `pay\(…\)` answers sends it again/);
  } finally { remove(root); }
});

test('a class flag held across a request: stuck when the request fails or an early return skips the release; clean with a finally', () => {
  const root = repo({ 'server.ts': fixture('bugs', 'server.ts') }, { config: { schema: 1, include: ['*.ts'], exclude: [] } });
  try {
    const r = sm(root, ['check', 'server.ts']);
    const stuck = r.json.findings.filter((/** @type {any} */ f) => f.rule === 'sm/stuck-wait');
    assert.deepEqual(stuck.map((/** @type {any} */ f) => f.key), ['sm/stuck-wait|server.ts|Poller.tick|running|1', 'sm/stuck-wait|server.ts|Finder.search|searching|1']);
    assert.match(stuck[0].message, /if `this\.client\.send\(…\)` fails, `running` stays `true` for the life of the object/);
    assert.match(stuck[1].message, /the `return` on line \d+ leaves before it is put back/);
  } finally { remove(root); }
});


test('sm init does not hide a bug: a generated table binds the flag, and the stuck wait is still reported', () => {
  const root = repo({ 'src/server.ts': fixture('bugs', 'server.ts') }, { config: null });
  try {
    const init = sm(root, ['init']);
    assert.equal(init.code, 0, init.stdout + init.stderr);
    const r = sm(root, ['check', '--no-baseline', '--no-cache']);
    assert.deepEqual(r.json.findings.filter((/** @type {any} */ f) => f.rule === 'sm/stuck-wait').map((/** @type {any} */ f) => f.key),
      ['sm/stuck-wait|src/server.ts|Poller.tick|running|1', 'sm/stuck-wait|src/server.ts|Finder.search|searching|1']);
    const base = JSON.parse(readFileSync(join(root, '.state/baseline.json'), 'utf8'));
    assert.equal(base.keys.filter((/** @type {string} */ k) => k.startsWith('sm/stuck-wait')).length, 2, 'the baseline records them as known, not as gone');
  } finally { remove(root); }
});

test('a component behind a wrapper is read like any other: observer, connect(…)(…), with*(…), and a default export with no name', () => {
  const root = repo({ 'wrapped.tsx': fixture('bugs', 'wrapped.tsx'), 'default-fn.tsx': fixture('bugs', 'default-fn.tsx'), 'default-wrapped.tsx': fixture('bugs', 'default-wrapped.tsx') }, { config });
  try {
    const r = sm(root, ['check']);
    assert.deepEqual(r.json.findings.filter((/** @type {any} */ f) => f.rule === 'sm/stuck-wait').map((/** @type {any} */ f) => f.key).sort(), [
      'sm/stuck-wait|default-fn.tsx|default.onClick|saving|1',
      'sm/stuck-wait|default-wrapped.tsx|default.onClick|saving|1',
      'sm/stuck-wait|wrapped.tsx|A.onClick|saving|1',
      'sm/stuck-wait|wrapped.tsx|B.onClick|saving|1',
      'sm/stuck-wait|wrapped.tsx|C.onClick|saving|1',
      'sm/stuck-wait|wrapped.tsx|D.onClick|saving|1',
    ]);
  } finally { remove(root); }
});

test('a store flag held across a request: a MobX class, a write inside runInAction, a Zustand store and a React class state are stuck when the request fails; a finally, a release in both branches, and a field that is no wait are clean', () => {
  const root = repo({ 'stores.ts': fixture('bugs', 'stores.ts') }, { config: { schema: 1, include: ['*.ts'], exclude: [] } });
  try {
    const r = sm(root, ['check', 'stores.ts']);
    const stuck = r.json.findings.filter((/** @type {any} */ f) => f.rule === 'sm/stuck-wait');
    assert.deepEqual(stuck.map((/** @type {any} */ f) => f.key).sort(), [
      'sm/stuck-wait|stores.ts|Invite.onSubmit|submitting|1',
      'sm/stuck-wait|stores.ts|MemberStore.load|isLoading|1',
      'sm/stuck-wait|stores.ts|WorkspaceStore.fetchWorkspaces|loader|1',
      'sm/stuck-wait|stores.ts|useProjects.load|loading|1',
    ]);
  } finally { remove(root); }
});

test('a wait put back in one place only: the `.then` of a chain with no `.catch`, the `catch` alone in a dialog that stays mounted, past a return before the request, or in one branch of an if/else; a `.then().catch()` pair, a `.finally`, a success that leaves the page and a return before the set are clean', () => {
  const root = repo({ 'chains.tsx': fixture('bugs', 'chains.tsx') }, { config });
  try {
    const r = sm(root, ['check', 'chains.tsx']);
    const stuck = r.json.findings.filter((/** @type {any} */ f) => f.rule === 'sm/stuck-wait');
    assert.deepEqual(stuck.map((/** @type {any} */ f) => f.key).sort(), [
      'sm/stuck-wait|chains.tsx|Cover.submit|uploading|1',
      'sm/stuck-wait|chains.tsx|Downgrade.submit|isSubmitting|1',
      'sm/stuck-wait|chains.tsx|Refresh.onClick|refreshing|1',
      'sm/stuck-wait|chains.tsx|RolesDialog.onConfirm|saving|1',
      'sm/stuck-wait|chains.tsx|Secrets.load|loadingSecrets|1',
    ]);
    const of = (/** @type {string} */ fn) => stuck.find((/** @type {any} */ f) => f.key.includes(fn)).message;
    assert.match(of('Refresh.onClick'), /put back only in its `\.then`/);
    assert.match(of('RolesDialog.onConfirm'), /put back only in the `catch`/);
    assert.match(of('Secrets.load'), /the `return` on line \d+ leaves before it is put back/);
    assert.match(of('Downgrade.submit'), /the other branch \(line \d+\) ends without putting it back/);
  } finally { remove(root); }
});

test('a promise kept in a field for the next caller: never cleared under a name that says in progress, or cleared only on success, hands a failure to every later call; a clear in finally and a set-up kept for good are clean', () => {
  const root = repo({ 'cache.ts': fixture('bugs', 'cache.ts') }, { config: { schema: 1, include: ['*.ts'], exclude: [] } });
  try {
    const r = sm(root, ['check', 'cache.ts']);
    const stuck = r.json.findings.filter((/** @type {any} */ f) => f.rule === 'sm/stuck-wait');
    assert.deepEqual(stuck.map((/** @type {any} */ f) => f.key), ['sm/stuck-wait|cache.ts|Model.loadRelations|loadingRelations|1', 'sm/stuck-wait|cache.ts|Session.token|refresh|1']);
    assert.match(stuck[0].message, /nothing clears it: if the promise fails, every later call gets the same failure/);
    assert.match(stuck[1].message, /it is cleared on line \d+, which a failure never reaches/);
  } finally { remove(root); }
});

test('double-submit on real shapes: a mutation hook whose pending flag the control never uses, a wrapped form submit, a validation return; fixed twins and look-alikes are clean', () => {
  const root = repo({ 'submit.tsx': fixture('bugs', 'submit.tsx') }, { config });
  try {
    const r = sm(root, ['check', 'submit.tsx']);
    const found = r.json.findings.filter((/** @type {any} */ f) => f.rule === 'sm/double-submit').map((/** @type {any} */ f) => f.key.replace(/^sm\/double-submit\|submit\.tsx\|/, '').replace(/\|1$/, ''));
    assert.deepEqual(found.sort(), [
      'module.DeleteDialog|onConfirm:deleteMutation.mutate(…)',
      'module.CreateTeam|handleSubmit:createTeamMutation.mutate(…)',
      'module.AddTodo|onClick:addTodo(…)',
      'module.Invite|onPress:trigger(…)',
      'module.NewProject|onSubmit:createProject(…)',
      'AddItem|onClick:createItem(…)',
      'Title|onSubmit:onSubmit(…)',
    ].sort());
    const del = r.json.findings.find((/** @type {any} */ f) => /DeleteDialog\|/.test(f.key));
    assert.match(del.message, /^Pressing `<ConfirmDialog>` again before `deleteMutation\.mutate\(…\)` answers sends it again/);
    assert.match(del.fix, /deleteMutation\.isPending/);
  } finally { remove(root); }
});

test('double-submit through a dialog from another file: one that holds its own busy state when confirmed is clean, one that only calls the handler is reported', () => {
  const root = repo(Object.fromEntries(['holds', 'plain', 'a', 'b'].map(n => [`${n}.tsx`, fixture('bugs', `dialog/${n}.tsx`)])), { config });
  try {
    const r = sm(root, ['check', '--no-cache', '--no-log']);
    assert.deepEqual(r.json.findings.filter((/** @type {any} */ f) => f.rule === 'sm/double-submit').map((/** @type {any} */ f) => f.key),
      ['sm/double-submit|b.tsx|module.Remove|onConfirm:deleteMutation.mutate(…)|1']);
  } finally { remove(root); }
});

test('spec 21.5: one handler run twice with nothing to tell its answers apart, an effect whose cleanup only clears a timer, a wait never put back; a run number, an abort, a busy return, local work named like a create, and a release in finally are clean', () => {
  const root = repo({ 'races.tsx': fixture('bugs', 'races.tsx'), 'races-store.ts': fixture('bugs', 'races-store.ts') }, { config: { schema: 1, include: ['*.tsx', '*.ts'], exclude: [] } });
  try {
    const r = sm(root, ['check', '--advice']);
    const found = r.json.findings.filter((/** @type {any} */ f) => /late-answer|effect-race|double-submit|stuck-wait/.test(f.rule)).map((/** @type {any} */ f) => f.key.replace(/\|1$/, ''));
    assert.deepEqual(found.sort(), [
      'sm/late-answer|races-store.ts|List.fetchResults|isFetching:overlap',
      'sm/late-answer|races-store.ts|Issues.fetchIssues|issues:overlap',
      'sm/late-answer|races-store.ts|Board.fetchRows|onFetched:overlap',
      'sm/late-answer|races.tsx|Search.onChange|results:overlap',
      'sm/late-answer|races.tsx|Lookup.fetchPeople|isFetching:overlap',
      'sm/late-answer|races.tsx|Mentions|people:overlap',
      'sm/effect-race|races.tsx|Results|hits',
      'sm/double-submit|races.tsx|module.Invite|onClick:api.createInvite(…)',
      'sm/stuck-wait|races.tsx|Subscribe.handleSubscription|loading',
    ].sort());
    const by = (/** @type {string} */ key) => r.json.findings.find((/** @type {any} */ f) => f.key.includes(key));
    assert.match(by('Search.onChange').message, /^Running `onChange` again while its request on line \d+ is out leaves two answers on the way, and nothing tells them apart/);
    assert.match(by('List.fetchResults').message, /the first to land puts `isFetching` back to `false`/);
    assert.match(by('Subscribe.handleSubscription').message, /nothing in the component sets it back/);
    // measured on seven apps (spec 21.5): the new shapes are advice, the request-like double submit stays an error
    const level = (/** @type {string} */ key) => by(key).level;
    assert.deepEqual(['Search.onChange', 'List.fetchResults', 'races.tsx|Results|hits', 'Subscribe.handleSubscription', 'module.Invite'].map(level), ['advice', 'advice', 'advice', 'advice', 'error']);
  } finally { remove(root); }
});
