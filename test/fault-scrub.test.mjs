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
    { match: 'POST /api/login', status: 200, json: { ok: true, session: { id: S.hex, cookie: S.session }, user: { contact: S.email } } },
    { match: 'GET /api/search', query: { q: 'pa', token: S.slack, owner: S.email }, json: { items: [{ name: 'Paris', webhook: `https://hooks.example.com/${S.slack}`, db: S.dbUrl }] } },
    { match: `GET /api/reset/${S.resetPath}`, body: `<p>Hello ${S.email}, your key is ${S.google}</p>${S.pem}`, headers: { 'content-type': 'text/html' } },
    { match: 'GET /api/raw', body: JSON.stringify({ token: S.opaque, by: S.email2, digest: S.hex }) },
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
    // a second pass changes nothing: the plan is safe, and --check agrees
    assert.equal(sm(['plan.json', '--check'], root).code, 0);
    sm(['plan.json'], root);
    assert.equal(readFileSync(file, 'utf8'), text);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
