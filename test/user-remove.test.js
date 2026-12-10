// SCRUM-111 F11: the Organisation Admin removes users.
// SCRUM-36 / FR-USR-02: the removed user cannot sign in, all their API tokens
// stop working, the Clerk account is banned and the removal is in the audit log.
// SCRUM-39 / FR-USR-04: the last Organisation Admin cannot be removed.
// Clerk is replaced by a fake that records which accounts it was asked to ban.

import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { hashToken } from '../src/api-token.js';
import worker from '../src/index.js';
import { d1, migratedDatabase } from './d1.js';

let sqlite;
let env;
let banned;
let banFails;

const fakeIdentity = {
  async authenticate(request) {
    const externalUserId = request.headers.get('X-Test-Clerk-User');
    return externalUserId ? { externalUserId } : null;
  },
  verifiedEmail: async () => null,
  invite: async () => {},
  async disable(externalUserId) {
    if (banFails) throw new Error('Clerk is down');
    banned.push(externalUserId);
  },
};

const assets = { fetch: async () => new Response('web app') };

// Bau (org 1): admin Ana (10), Request User Rita (11) with tokens 101 + 102
// (102 already revoked), Review User Rudi (12), pending Request User Paul (13).
// Rita started request 1000. Holz (org 2): admin Otto (20).
beforeEach(async () => {
  sqlite = migratedDatabase();
  sqlite.exec(`
    INSERT INTO organisations (id, name, fn) VALUES (1, 'Bau GmbH', 'FN 123456a'), (2, 'Holz AG', 'FN 654321b');
    INSERT INTO users (id, organisation_id, email, first_name, last_name, role, status, external_user_id) VALUES
      (10, 1, 'ana@bau.example',   'Ana',  'Berger', 'ADMIN',        'ACTIVE',  'user_ana'),
      (11, 1, 'rita@bau.example',  'Rita', 'Rot',    'REQUEST_USER', 'ACTIVE',  'user_rita'),
      (12, 1, 'rudi@bau.example',  'Rudi', 'Roth',   'REVIEW_USER',  'ACTIVE',  'user_rudi'),
      (13, 1, 'paul@bau.example',  'Paul', 'Pending','REQUEST_USER', 'PENDING', NULL),
      (20, 2, 'otto@holz.example', 'Otto', 'Holzer', 'ADMIN',        'ACTIVE',  'user_otto');
    INSERT INTO requests (id, organisation_id, user_id, input_vat, status, started_at)
      VALUES (1000, 1, 11, 'ATU11111111', 'RUNNING', '2026-12-01T09:00:00.000Z');
  `);
  const addToken = sqlite.prepare('INSERT INTO api_tokens (id, user_id, name, secret_hash, status) VALUES (?, ?, ?, ?, ?)');
  addToken.run(100, 10, 'Admin', await hashToken('bpc_admin'), 'ACTIVE');
  addToken.run(101, 11, 'ERP', await hashToken('bpc_rita'), 'ACTIVE');
  addToken.run(102, 11, 'Old', await hashToken('bpc_rita_old'), 'REVOKED');
  env = { DB: d1(sqlite), ASSETS: assets, IDENTITY: fakeIdentity };
  banned = [];
  banFails = false;
});

const send = (method, path, { clerkUser, token } = {}) =>
  worker.fetch(
    new Request(`https://bpc.test${path}`, {
      method,
      headers: {
        ...(clerkUser ? { 'X-Test-Clerk-User': clerkUser } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    }),
    env,
  );

const remove = (id, as = { clerkUser: 'user_ana' }) => send('POST', `/api/users/${id}/remove`, as);
const statusOf = (id) => sqlite.prepare('SELECT status FROM users WHERE id = ?').get(id).status;
const tokenStatus = (id) => sqlite.prepare('SELECT status FROM api_tokens WHERE id = ?').get(id).status;
const auditEntries = (action) => sqlite.prepare('SELECT * FROM audit_log WHERE action = ? ORDER BY id').all(action);

test('the Organisation Admin removes a user', async () => {
  const response = await remove(11);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.user.id, 11);
  assert.equal(body.user.status, 'DEACTIVATED');
  assert.deepEqual(body.revokedTokenIds, [101]);
  assert.equal(statusOf(11), 'DEACTIVATED');
});

test('the removed user can no longer sign in to the web app', async () => {
  assert.equal((await send('GET', '/api/me', { clerkUser: 'user_rita' })).status, 200);
  await remove(11);
  assert.equal((await send('GET', '/api/me', { clerkUser: 'user_rita' })).status, 403);
});

test('the Clerk account of the removed user is banned', async () => {
  await remove(11);
  assert.deepEqual(banned, ['user_rita']);
});

test('all API tokens of the removed user are revoked and rejected with 401 from the next call on', async () => {
  assert.equal((await send('GET', '/api/me', { token: 'bpc_rita' })).status, 200);
  await remove(11);
  assert.equal(tokenStatus(101), 'REVOKED');
  assert.equal(tokenStatus(102), 'REVOKED');
  const response = await send('GET', '/api/me', { token: 'bpc_rita' });
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: 'INVALID_TOKEN' });
});

test("other users' tokens keep working", async () => {
  await remove(11);
  assert.equal(tokenStatus(100), 'ACTIVE');
  assert.equal((await send('GET', '/api/me', { token: 'bpc_admin' })).status, 200);
});

test('the removal is written to the audit log with UTC time and the admin who did it', async () => {
  await remove(11);
  const [entry] = auditEntries('USER_REMOVED');
  assert.equal(entry.user_id, 10);
  assert.equal(entry.api_token_id, null);
  assert.match(entry.created_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.deepEqual(JSON.parse(entry.details), { removed_user_id: 11, role: 'REQUEST_USER', revoked_token_ids: [101] });
});

test('a removal with an API token logs that token', async () => {
  assert.equal((await remove(11, { token: 'bpc_admin' })).status, 200);
  assert.equal(auditEntries('USER_REMOVED')[0].api_token_id, 100);
});

test('the removed user stays visible as the requester of their past requests', async () => {
  await remove(11);
  const users = await (await send('GET', '/api/users', { clerkUser: 'user_ana' })).json();
  assert.equal(users.users.find((user) => user.id === 11).status, 'DEACTIVATED');
  const { requests } = await (await send('GET', '/api/requests', { clerkUser: 'user_ana' })).json();
  assert.equal(requests[0].requestedBy, 'Rita Rot');
});

test('a pending user without a Clerk account is removed without asking Clerk', async () => {
  assert.equal((await remove(13)).status, 200);
  assert.equal(statusOf(13), 'DEACTIVATED');
  assert.deepEqual(banned, []);
});

test('removing a user twice is not an error and changes nothing', async () => {
  await remove(11);
  const response = await remove(11);
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).revokedTokenIds, []);
  assert.equal(auditEntries('USER_REMOVED').length, 1);
  assert.deepEqual(banned, ['user_rita']);
});

test('SCRUM-39: the last Organisation Admin cannot be removed (409), not even by themselves', async () => {
  const response = await remove(10);
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: 'LAST_ADMIN' });
  assert.equal(statusOf(10), 'ACTIVE');
  assert.equal(tokenStatus(100), 'ACTIVE');
  assert.deepEqual(banned, []);
  assert.equal(auditEntries('USER_REMOVED').length, 0);
});

test('SCRUM-39: an admin can be removed while another active admin remains', async () => {
  sqlite.exec(`INSERT INTO users (id, organisation_id, email, first_name, last_name, role, status, external_user_id)
    VALUES (14, 1, 'berta@bau.example', 'Berta', 'Boss', 'ADMIN', 'ACTIVE', 'user_berta')`);
  assert.equal((await remove(10, { clerkUser: 'user_berta' })).status, 200);
  assert.equal(statusOf(10), 'DEACTIVATED');
  // Now Berta is the last one.
  assert.equal((await remove(14, { clerkUser: 'user_berta' })).status, 409);
});

test('SCRUM-39: a pending second admin does not count, because they cannot sign in yet', async () => {
  sqlite.exec(`INSERT INTO users (id, organisation_id, email, first_name, last_name, role, status)
    VALUES (14, 1, 'berta@bau.example', 'Berta', 'Boss', 'ADMIN', 'PENDING')`);
  assert.equal((await remove(10)).status, 409);
});

test('SCRUM-39: removing the only Review User is fine, because the admin counts as Review User', async () => {
  assert.equal((await remove(12)).status, 200);
});

test('a user of another organisation gives 404, the same as an unknown ID', async () => {
  for (const id of ['20', '999', 'abc', '0']) {
    const response = await remove(id);
    assert.equal(response.status, 404, id);
    assert.deepEqual(await response.json(), { error: 'NOT_FOUND' }, id);
  }
  assert.equal(statusOf(20), 'ACTIVE');
  assert.deepEqual(banned, []);
});

test('Request Users and Review Users cannot remove users (403)', async () => {
  for (const clerkUser of ['user_rita', 'user_rudi']) {
    const response = await remove(13, { clerkUser });
    assert.equal(response.status, 403, clerkUser);
    assert.deepEqual(await response.json(), { error: 'FORBIDDEN' }, clerkUser);
  }
  assert.equal(statusOf(13), 'PENDING');
});

test('without a sign-in the answer is 401', async () => {
  assert.equal((await remove(11, {})).status, 401);
  assert.equal(statusOf(11), 'ACTIVE');
});

test('if Clerk fails, nothing changes and the admin gets 502 to try again', async () => {
  banFails = true;
  const response = await remove(11);
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { error: 'IDENTITY_FAILED' });
  assert.equal(statusOf(11), 'ACTIVE');
  assert.equal(tokenStatus(101), 'ACTIVE');
  assert.equal(auditEntries('USER_REMOVED').length, 0);

  banFails = false;
  assert.equal((await remove(11)).status, 200);
});
