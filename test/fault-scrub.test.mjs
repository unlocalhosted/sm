// `sm fault scrub` (spec 23.8) through the real command: a plan made from a recording that holds every kind of secret
// a real answer carries comes out with none of them, and still answers the same routes.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { BIN } from './helpers.mjs';

// One of each kind, made up for this test. Every one must be gone from the written plan.
const SECRETS = {
  jwt: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
  stripe: 'sk_live_' + '4eC39HqLyjWDarjtT1zdp7dc',
  openai: 'sk-proj-' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4',
  github: 'ghp_' + 'x'.repeat(4) + '16C7e42F292c6912E7710c838347Ae178B4a',
  slack: 'xoxb-' + '2048-352-abcDEFghiJKL',
  aws: 'AKIA' + 'IOSFODNN7EXAMPLE',
  google: 'AIza' + 'SyD-9tSrke72PouQMnMX-a7eZSW0jkFMBWY',
  email: 'priya.raman@acme-corp.io',
  email2: 'owner+billing@example.org',
  password: 'correct horse battery staple',
  session: 's%3Aj8Kq2.Lm9',
  hex: 'd41d8cd98f00b204e9800998ecf8427e9a0b1c2d',
  opaque: 'Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MEFCQ0RFRkdISUpLTE1OT1A',
  pin: 482913,
  pem: '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAxyz\n-----END RSA PRIVATE KEY-----',
  dbUrl: 'postgres://admin:hunter2secret@db.internal:5432/app',
  resetPath: 'eyJhbGciOiJIUzI1NiJ9.eyJyZXNldCI6dHJ1ZX0.abcDEF123456',
};
const S = SECRETS;
const PLAN = {
  url: 'http://127.0.0.1:5173/',
  routes: [
    { match: 'GET /api/me', headers: { 'content-type': 'application/json', 'set-cookie': `sid=${S.session}; HttpOnly`, authorization: `Bearer ${S.jwt}`, 'x-api-key': S.stripe, 'x-request-id': 'r-1' },
      json: { id: 7, name: 'Priya', email: S.email, accessToken: S.jwt, refresh_token: S.opaque, profile: { password: S.password, pin: S.pin, apiKey: S.openai, note: `mail ${S.email2} or use ${S.github}` }, keys: [{ secret: S.aws }], teams: ['core'] } },
    { match: 'POST /api/login', status: 200, json: { ok: true, session: { sessionId: S.hex, cookie: S.session }, user: { contact: S.email } } },
    { match: 'GET /api/search', query: { q: 'pa', token: S.slack, owner: S.email }, json: { items: [{ name: 'Paris', webhook: `https://hooks.example.com/${S.slack}`, db: S.dbUrl }] } },
    { match: `GET /api/reset/${S.resetPath}`, body: `<p>Hello ${S.email}, your key is ${S.google}</p>${S.pem}`, headers: { 'content-type': 'text/html' } },
    { match: 'GET /api/raw', body: JSON.stringify({ token: S.opaque, by: S.email2, session_id: S.hex }) },
    { match: 'GET /api/todos', json: [{ id: 1, title: 'Water the plants', done: false }, { id: 2, title: 'Call the bank', done: true }] },
  ],
  probes: [{ kind: 'fail-once', name: 'sign in fails', prep: [{ fill: '#email', value: S.email }, { fill: '#password', value: S.password }], trigger: [{ click: '#go' }] }],
};

/** @param {string[]} args @param {string} cwd */
const sm = (args, cwd) => { const r = spawnSync(process.execPath, [BIN, 'fault', 'scrub', ...args], { cwd, encoding: 'utf8' }); return { code: r.status, out: r.stdout, err: r.stderr }; };

test('a plan full of secrets is written with none of them, and the routes still answer', () => {
  const root = mkdtempSync(join(tmpdir(), 'sm-scrub-'));
  try {
    const file = join(root, 'plan.json');
    writeFileSync(file, JSON.stringify(PLAN));
    // --check writes nothing and says the plan is not safe
    const check = sm(['plan.json', '--check'], root);
    assert.equal(check.code, 1, check.out + check.err);
    assert.equal(readFileSync(file, 'utf8'), JSON.stringify(PLAN));
    assert.ok(JSON.parse(check.out).leaks.length > 10);

    const run = sm(['plan.json'], root);
    assert.equal(run.code, 0, run.out + run.err);
    const answer = JSON.parse(run.out), text = readFileSync(file, 'utf8'), plan = JSON.parse(text);
    const survivors = Object.entries(SECRETS).filter(([, v]) => text.includes(String(v)) || text.includes(encodeURIComponent(String(v))) || text.includes(JSON.stringify(String(v)).slice(1, -1))).map(([k]) => k);
    assert.deepEqual(survivors, [], 'secrets that survived the scrub');
    assert.deepEqual(answer.leaks, []);
    assert.equal(answer.receipt.routes, 6);
    assert.ok(answer.receipt.headersDropped >= 3 && answer.receipt.fieldsRedacted >= 8, JSON.stringify(answer.receipt));
    // what is not a secret is as it was: the shape the page reads, the plain route, the probe's steps
    assert.deepEqual(plan.routes[5], PLAN.routes[5]);
    assert.equal(plan.routes[0].json.name, 'Priya');
    assert.deepEqual(plan.routes[0].json.teams, ['core']);
    assert.equal(typeof plan.routes[0].json.profile.pin, 'number');
    assert.deepEqual(plan.routes[0].headers, { 'content-type': 'application/json', 'x-request-id': 'r-1' });
    assert.deepEqual(plan.routes[2].query, { q: 'pa' });
    assert.equal(plan.routes[3].match, 'GET /api/reset/*');
    assert.equal(plan.probes[0].trigger[0].click, '#go');
    assert.equal(plan.url, PLAN.url);
    // the same address is the same stand-in wherever it was, and another address is another one: rows that join on it still join
    assert.match(plan.routes[0].json.email, /^someone\+[0-9a-f]{6}@example\.com$/);
    assert.equal(plan.routes[1].json.user.contact, plan.routes[0].json.email);
    assert.equal(plan.probes[0].prep[0].value, plan.routes[0].json.email);
    assert.notEqual(JSON.parse(plan.routes[4].body).by, plan.routes[0].json.email);
    // a second pass changes nothing: the plan is safe, and --check agrees
    const safe = sm(['plan.json', '--check'], root);
    assert.equal(safe.code, 0, safe.out);
    assert.equal(JSON.parse(safe.out).changes, 0);
    assert.deepEqual(JSON.parse(safe.out).receipt, { routes: 6, headersDropped: 0, fieldsRedacted: 0, valuesRedacted: {}, queryDropped: 0 });
    sm(['plan.json'], root);
    assert.equal(readFileSync(file, 'utf8'), text);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// What a real GraphQL app's answers are made of (Twenty, 50 answers recorded 2026-12-07: `sm fault scrub` 0.14.0 blanked
// 350 cursors, 113 flag keys, 98 component keys and every `__typename`, and the replayed page crashed). None of these is
// a secret, and the page reads every one. Beside them, in the same answers, what was a secret: it must still go.
const CURSOR = Buffer.from(JSON.stringify({ position: 1, id: '20202020-b305-41e7-8c72-bb1cf690abcd' })).toString('base64');
const END = Buffer.from(JSON.stringify({ position: 60, id: '20202020-b1f5-49c6-8838-0d1f2a3b4c5d' })).toString('base64');
const LOGIN = 'eyJhbGciOiJFUzI1NiIsInR5cCI6IkpXVCJ9.eyJ0eXBlIjoiTE9HSU4iLCJzdWIiOiJ0aW1AYXBwbGUuZGV2In0.c2lnbmF0dXJlLW1hZGUtdXAtZm9yLXRoaXMtdGVzdA';
const REAL = {
  url: 'http://127.0.0.1:3001/objects/people',
  routes: [
    { match: 'GET /client-config', json: { __typename: 'ClientConfig', authProviders: { __typename: 'AuthProviders', google: true, password: true, sso: [] }, signInPrefilled: true, chromeExtensionId: 'bggmipldbceihilonnbpgoeclgbkblkp' } },
    { match: 'POST /graphql', op: 'GetCurrentUser', json: { data: { currentUser: { __typename: 'User', id: '20202020-9e3b-46d4-a556-88b9ddc2b034', email: 'tim@apple.dev', userEmail: 'tim@apple.dev',
      featureFlags: [{ __typename: 'FeatureFlag', key: 'IS_JUNCTION_RELATIONS_ENABLED', value: true }, { __typename: 'FeatureFlag', key: 'IS_AIRTABLE_INTEGRATION_ENABLED', value: false }],
      workspaceMember: { __typename: 'WorkspaceMember', id: '20202020-0687-4c41-b707-ed1bfca972a7', userEmail: 'tim@apple.dev', avatarUrl: 'https://twentyhq.github.io/placeholder-images/workspaces/apple-logo.png' } } } } },
    { match: 'POST /graphql', op: 'FindManyPeople', vars: { filter: { emails: { primaryEmail: { ilike: '%tim@apple.dev%' } } }, lastCursor: CURSOR },
      json: { data: { people: { __typename: 'PersonConnection', totalCount: 1200,
        pageInfo: { __typename: 'PageInfo', hasNextPage: true, startCursor: CURSOR, endCursor: END },
        edges: [{ __typename: 'PersonEdge', cursor: CURSOR, node: { __typename: 'Person', id: '20202020-b305-41e7-8c72-bb1cf690abcd', emails: { __typename: 'Emails', primaryEmail: 'mark.young@example.com' }, createdBy: { handle: 'tim@apple.dev' } } },
          { __typename: 'PersonEdge', cursor: END, node: { __typename: 'Person', id: '20202020-b1f5-49c6-8838-0d1f2a3b4c5d', emails: { __typename: 'Emails', primaryEmail: 'tim@apple.dev' }, createdBy: { handle: 'tim@apple.dev' } } }] } } } },
    { match: 'POST /metadata', op: 'FindManyCommandMenuItems', json: { data: { commandMenuItems: [
      { __typename: 'CommandMenuItem', id: '6f1c8a52-0d3e-4a6b-9b1f-2c7d8e9f0a1b', engineComponentKey: 'NAVIGATE_TO_NEXT_RECORD', key: 'go-to-next', frontComponent: { builtComponentChecksum: 'cb1112843f1237c22ed18d1dc3a419e9', builtComponentPath: 'workspace-20202020-1c25-4d02-bf25-6aeccf7ea419/application-3b8e6458-5fc1-4e63-8563-008ccddaa6db/built-front-component/index.mjs' } },
      { __typename: 'CommandMenuItem', id: '7a2d9b63-1e4f-4b7c-8c2a-3d8e9f0a1b2c', engineComponentKey: 'CREATE_NEW_RECORD', key: 'create-new' }] } } },
    { match: 'POST /graphql', op: 'GetAuthTokensFromLoginToken', json: { data: { getAuthTokensFromLoginToken: { __typename: 'AuthTokens', tokens: { __typename: 'AuthTokenPair',
      accessOrWorkspaceAgnosticToken: { __typename: 'AuthToken', token: LOGIN, expiresAt: '2026-12-07T10:45:29.000Z' }, refreshToken: { __typename: 'AuthToken', token: LOGIN, expiresAt: '2027-02-05T10:15:29.000Z' } } } } } },
    { match: 'GET /files/workspace-logo/a-very-long-file-name-for-the-apple-workspace-logo-2026.png', body: 'png' },
  ],
  probes: [],
};

test('what a real GraphQL answer is made of survives the scrub, and the secrets beside it do not', () => {
  const root = mkdtempSync(join(tmpdir(), 'sm-scrub-'));
  try {
    const file = join(root, 'plan.json');
    writeFileSync(file, JSON.stringify(REAL));
    const run = sm(['plan.json'], root);
    assert.equal(run.code, 0, run.out + run.err);
    const text = readFileSync(file, 'utf8'), plan = JSON.parse(text), r = plan.routes;
    // every part but an email and a token is as it was: put those back and the plan is the recording, value for value
    const me = r[1].json.data.currentUser.email, mark = r[2].json.data.people.edges[0].node.emails.primaryEmail;
    assert.match(me, /^someone\+[0-9a-f]{6}@example\.com$/);
    assert.notEqual(mark, me);
    assert.deepEqual(JSON.parse(text.replaceAll(me, 'tim@apple.dev').replaceAll(mark, 'mark.young@example.com').replaceAll('<redacted>', LOGIN)), REAL);
    // named one by one: the cursors, the flag and component keys, the typenames, the hex checksum, the ids, the long path
    assert.equal(r[2].json.data.people.pageInfo.startCursor, CURSOR);
    assert.equal(r[2].json.data.people.pageInfo.endCursor, END);
    assert.deepEqual(r[2].json.data.people.edges.map((/** @type {any} */ e) => e.cursor), [CURSOR, END]);
    assert.equal(r[2].vars.lastCursor, CURSOR);
    assert.deepEqual(r[1].json.data.currentUser.featureFlags.map((/** @type {any} */ f) => f.key), ['IS_JUNCTION_RELATIONS_ENABLED', 'IS_AIRTABLE_INTEGRATION_ENABLED']);
    assert.deepEqual(r[3].json.data.commandMenuItems.map((/** @type {any} */ c) => c.engineComponentKey), ['NAVIGATE_TO_NEXT_RECORD', 'CREATE_NEW_RECORD']);
    assert.equal(r[0].json.authProviders.__typename, 'AuthProviders');
    assert.equal(r[0].json.authProviders.password, true);
    assert.equal(r[3].json.data.commandMenuItems[0].frontComponent.builtComponentChecksum, 'cb1112843f1237c22ed18d1dc3a419e9');
    assert.equal(r[5].match, REAL.routes[5].match);
    assert.deepEqual(r.map((/** @type {any} */ x) => x.op), REAL.routes.map((/** @type {any} */ x) => x.op));
    // the page's joins: one person's address is one stand-in in every answer, and in the variables a route asks for
    assert.equal(r[1].json.data.currentUser.workspaceMember.userEmail, me);
    assert.equal(r[2].json.data.people.edges[1].node.emails.primaryEmail, me);
    assert.equal(r[2].vars.filter.emails.primaryEmail.ilike, `%${me}%`);
    // the secrets: both tokens gone, no real address left, and the date beside a token is still a date
    assert.ok(!text.includes(LOGIN) && !text.includes('apple.dev') && !text.includes('mark.young'));
    const pair = r[4].json.data.getAuthTokensFromLoginToken.tokens;
    assert.deepEqual([pair.accessOrWorkspaceAgnosticToken.token, pair.refreshToken.token], ['<redacted>', '<redacted>']);
    assert.equal(pair.refreshToken.expiresAt, '2027-02-05T10:15:29.000Z');
    const receipt = JSON.parse(run.out).receipt;
    assert.deepEqual(receipt, { routes: 6, headersDropped: 0, fieldsRedacted: 2, valuesRedacted: { email: 8 }, queryDropped: 0 });
    // --check on the scrubbed plan: nothing to change, nothing reported
    const check = sm(['plan.json', '--check'], root);
    assert.equal(check.code, 0, check.out);
    const said = JSON.parse(check.out);
    assert.equal(said.changes, 0);
    assert.deepEqual(said.leaks, []);
    assert.match(said.said, /nothing secret found/);
    assert.equal(readFileSync(file, 'utf8'), text);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
