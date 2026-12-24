// API tokens carry exactly their owner's current permissions. Runs the real server on the in-memory
// store against a fake Salesforce, so it never touches real data: npm test

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

const CLINIC_A = '0051n000004X6q1AAC'; // seeded group 2
const CLINIC_B = '0051n000004X6pwAAC'; // seeded group 3
const CASE_A = '5001n000000000AAAA';
const CASE_B = '5001n000000000BAAA';
const cases = { [CASE_A]: CLINIC_A, [CASE_B]: CLINIC_B };
const PORT = 34571;
const base = `http://127.0.0.1:${PORT}`;
const writes = [];
let db; let hashToken; let fake;

function answer(soql) {
  const id = soql.match(/WHERE Id = '(\w+)'/)?.[1];
  if (!id || !soql.includes('FROM Case')) return [];
  const owner = cases[id];
  const allowed = soql.match(/OwnerId IN \(([^)]*)\)/)?.[1];
  if (!owner || (allowed && !allowed.includes(owner))) return [];
  return [{ Id: id, CaseNumber: '1', OwnerId: owner, Status: 'New', LastModifiedDate: '2026-01-01T00:00:00Z' }];
}

before(async () => {
  fake = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const send = (o) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(o)); };
    if (url.pathname.endsWith('/oauth2/token')) return send({ access_token: 'x', instance_url: `http://127.0.0.1:${fake.address().port}` });
    if (req.method === 'PATCH') { writes.push(url.pathname); res.statusCode = 204; return res.end(); }
    if (url.pathname.endsWith('/describe')) return send({ recordTypeInfos: [{ developerName: 'request_RecordType', recordTypeId: '0121n000000000AAAA' }], fields: [{ name: 'Status', label: 'Status', type: 'picklist', updateable: true, createable: true }] });
    if (url.pathname.includes('/picklist-values/')) return send({ picklistFieldValues: { Status: { values: [{ value: 'New', label: 'New' }, { value: 'Closed', label: 'Closed' }] } } });
    const records = answer(url.searchParams.get('q') || '');
    return send({ records, totalSize: records.length, done: true });
  });
  await new Promise((r) => { fake.listen(0, '127.0.0.1', r); });
  for (const k of ['DATABASE_URL', 'XHOSTD_HOSTNAME', 'XHOSTD_HTTP_PORT', 'XHOST_HTTP_PORT', 'NODE_ENV']) delete process.env[k];
  Object.assign(process.env, {
    PORT: String(PORT), SF_LOGIN_URL: `http://127.0.0.1:${fake.address().port}`, SF_CLIENT_ID: 'x', SF_CLIENT_SECRET: 'x', API_TOKEN: 'shared-token-for-tests-only-1234',
    ALLOW_DEV_USER: '1', DEV_USER_EMAIL: 'admin@test', ADMIN_EMAILS: 'admin@test', // requests without a token are this admin's browser
  });
  db = await import('../server/db.js');
  ({ hashToken } = await import('../server/auth.js'));
  await import('../server/index.js');
  await new Promise((r) => { setTimeout(r, 200); });
});
after(() => { setTimeout(() => process.exit(), 100).unref(); fake.close(); });

let n = 0;
async function tokenFor(email, role, groupId, expiresAt = new Date(Date.now() + 86400000)) {
  await db.upsertUser({ email, name: email, role, group_id: groupId, created_by: 'test' });
  const token = `mrt_${String(++n).padStart(43, 'a')}`;
  await db.insertToken({ email, name: 't', hash: hashToken(token), expiresAt });
  return token;
}
const call = (token, path, { method = 'GET', body, headers = {} } = {}) => fetch(`${base}/api${path}`, {
  method,
  headers: { ...(token === null ? {} : { Authorization: `Bearer ${token}` }), ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
  body: body && JSON.stringify(body),
});
const close = { method: 'PATCH', body: { fields: { Status: 'Closed' } } };

test('a student token reads and updates its own clinic only', async () => {
  const t = await tokenFor('student@test', 'student', 2);
  const me = await (await call(t, '/me')).json();
  assert.deepEqual([me.email, me.role, me.group.id, me.seesAll], ['student@test', 'student', 2, false]);
  assert.equal((await call(t, `/requests/${CASE_A}`)).status, 200);
  assert.equal((await call(t, `/requests/${CASE_B}`)).status, 404);
  assert.equal((await call(t, `/requests/${CASE_B}/activity`)).status, 404);
  assert.equal((await call(t, `/requests/${CASE_A}`, close)).status, 200);
  assert.equal((await call(t, `/requests/${CASE_B}`, close)).status, 404);
  assert.equal(writes.length, 1);
  assert.ok(writes[0].endsWith(CASE_A));
  assert.equal((await db.auditFor(CASE_A))[0].email, 'student@test');
});

test('a student token is refused manager and admin calls', async () => {
  const t = await tokenFor('student2@test', 'student', 2);
  for (const p of ['/team/students', '/admin/users', '/admin/groups', '/admin/audit', '/admin/access', '/admin/access.csv']) {
    assert.equal((await call(t, p)).status, 403, p);
  }
  assert.equal((await call(t, '/admin/users', { method: 'POST', body: { email: 'student2@test', role: 'admin', groupId: 2 } })).status, 403);
});

test('a manager token gets manager calls but not admin ones', async () => {
  const t = await tokenFor('manager@test', 'manager', 2);
  assert.equal((await call(t, `/requests/${CASE_B}`)).status, 200);
  assert.equal((await call(t, '/team/students')).status, 200);
  assert.equal((await call(t, '/admin/users')).status, 403);
});

test('role changes and removal apply to existing tokens at once', async () => {
  const t = await tokenFor('mover@test', 'manager', 2);
  await db.upsertUser({ email: 'mover@test', role: 'student', group_id: 3 });
  assert.equal((await call(t, '/team/students')).status, 403);
  assert.equal((await call(t, `/requests/${CASE_A}`)).status, 404);
  await db.deleteUser('mover@test');
  assert.equal((await call(t, '/me')).status, 401);
  await db.upsertUser({ email: 'mover@test', role: 'student', group_id: 3 });
  assert.equal((await call(t, '/me')).status, 401, 'stays dead when the user is added again');
});

test('bad, empty and expired tokens are refused, never falling back to the browser session', async () => {
  const old = await tokenFor('late@test', 'student', 2, new Date(Date.now() - 1000));
  for (const t of ['', 'nope', `mrt_${'z'.repeat(43)}`, old]) {
    assert.equal((await call(t, '/me')).status, 401);
    assert.equal((await call(t, `/requests/${CASE_A}`, close)).status, 401);
  }
});

test('tokens are managed from the browser only, and each user has only their own', async () => {
  const origin = { Origin: base };
  const student = await tokenFor('own@test', 'student', 2);
  assert.equal((await call(student, '/me/tokens')).status, 403);
  assert.equal((await call(student, '/me/tokens', { method: 'POST', body: { name: 'x', days: 30 } })).status, 403);
  assert.equal((await call(null, '/me/tokens', { method: 'POST', body: { name: 'x', days: 30 } })).status, 403, 'cookie writes still need our origin');
  assert.equal((await call(null, '/me/tokens', { method: 'POST', body: { name: 'x', days: 9999 }, headers: origin })).status, 400);

  const res = await call(null, '/me/tokens', { method: 'POST', body: { name: 'x', days: 30 }, headers: origin });
  assert.equal(res.status, 201);
  const { token, info } = await res.json();
  assert.equal((await (await call(token, '/me')).json()).role, 'admin');
  const listed = await (await call(null, '/me/tokens')).text();
  assert.ok(!listed.includes(token) && !listed.includes(hashToken(token)));

  const [other] = await db.listTokens('own@test');
  assert.equal((await call(null, `/me/tokens/${other.id}`, { method: 'DELETE', headers: origin })).status, 404);
  assert.equal((await call(null, `/me/tokens/${info.id}`, { method: 'DELETE', headers: origin })).status, 200);
  assert.equal((await call(token, '/me')).status, 401);
});

test('personal tokens and the shared /api/v1 token do not open each other\'s API', async () => {
  const t = await tokenFor('split@test', 'student', 2);
  assert.equal((await call(t, '/v1/ping')).status, 401);
  assert.equal((await call(t, `/v1/requests/${CASE_B}`)).status, 401);
  assert.equal((await call('shared-token-for-tests-only-1234', '/v1/ping')).status, 200);
  assert.equal((await call('shared-token-for-tests-only-1234', '/me')).status, 401);
});
