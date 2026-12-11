// Spec 21.6: the real CLI on the store and cache shapes (TanStack Query, MobX, Redux thunks), each beside its fix, and
// look-alikes that must stay clean.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, remove, repo, sm } from './helpers.mjs';

const config = { schema: 1, include: ['**/*.ts', '**/*.tsx'], exclude: [] };
// no-rollback and no-failure-action are not shipped (spec 21.6): they run only when asked for
const asked = { env: { ...process.env, SM_EXPERIMENTAL: 'stores' } };
/** The findings of one rule on one file, as `function|detail`. @param {any} json @param {string} rule @param {string} file */
const keys = (json, rule, file) => json.findings.filter((/** @type {any} */ f) => f.rule === rule && f.file === file).map((/** @type {any} */ f) => f.key.split('|').slice(2, 4).join('|'));

test('no-rollback: onMutate writes the cache and nothing puts it back; an onError rollback, an onSettled refetch and handlers written elsewhere are clean', () => {
  const root = repo({ 'rollback.tsx': fixture('stores', 'rollback.tsx') }, { config });
  try {
    const r = sm(root, ['check', '--advice', 'rollback.tsx'], asked);
    assert.deepEqual(keys(r.json, 'sm/no-rollback', 'rollback.tsx'), [
      'useToggleTodo|useMutation:setQueryData',
      'useRenameTodo|useMutation:setQueriesData',
      'StarButton|useMutation:setData',
    ]);
    const first = r.json.findings.find((/** @type {any} */ f) => f.rule === 'sm/no-rollback');
    assert.equal(first.level, 'advice');
    assert.match(first.message, /there is no `onError`/);
    assert.match(first.fix, /onError/);
    // not asked for: neither rule reports
    const quiet = sm(root, ['check', '--advice', 'rollback.tsx', '--no-cache'], { env: { ...process.env, SM_EXPERIMENTAL: '' } });
    assert.deepEqual(keys(quiet.json, 'sm/no-rollback', 'rollback.tsx'), []);
  } finally { remove(root); }
});

test('no-failure-action: a thunk dispatches a request action before an await and no failure; a catch that dispatches, a finally, a failure by value and a .catch are clean', () => {
  const root = repo({ 'thunks.ts': fixture('stores', 'thunks.ts') }, { config });
  try {
    const r = sm(root, ['check', '--advice', 'thunks.ts'], asked);
    assert.deepEqual(keys(r.json, 'sm/no-failure-action', 'thunks.ts'), [
      'loadUsers|USERS_REQUEST',
      'loadUsersAgain|fetchUsersRequest',
      'refreshUsers|setLoading',
    ]);
    const again = r.json.findings.find((/** @type {any} */ f) => f.key.includes('loadUsersAgain'));
    assert.match(again.message, /the `catch` dispatches nothing/);
  } finally { remove(root); }
});

test('not-observed: a component reads a MobX store\'s observable field in render with no observer; an observer, a read in a click handler, an action handed on and a hook with no store are clean', () => {
  const dir = (/** @type {string} */ name) => fixture('stores', 'mobx', name);
  const root = repo(Object.fromEntries(['store.ts', 'useStores.ts', 'useTodos.ts', 'theme.ts', 'views.tsx'].map(n => [`app/${n}`, dir(n)])), { config });
  try {
    const r = sm(root, ['check', '--advice', 'app/views.tsx']);
    assert.deepEqual(keys(r.json, 'sm/not-observed', 'app/views.tsx'), [
      'Sidebar|useStores:sidebarOpen',
      'TodoCount|useTodos:count',
      'TodoList|useStores:todos',
      'SettingsBadge|settings:sidebarOpen',
    ]);
    const first = r.json.findings.find((/** @type {any} */ f) => f.rule === 'sm/not-observed');
    assert.match(first.message, /is not wrapped in `observer\(…\)`/);
    assert.match(first.fix, /observer\(function Sidebar/);
  } finally { remove(root); }
});
