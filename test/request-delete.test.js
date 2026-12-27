// SCRUM-127 F15: deleting a request and its personal data.
// SCRUM-53 / FR-DOC-07: the Organisation Admin deletes requests of their own
// organisation, the Super Admin those of any organisation; Request Users and
// Review Users get 403. Each deletion is logged without personal data.
// SCRUM-84 / CMP-02: afterwards no personal data of the request is left in the
// database: not the VAT number or FN, not what the sources returned.

import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { hashToken } from '../src/api-token.js';
import worker from '../src/index.js';
import { d1, migratedDatabase } from './d1.js';

let sqlite;
let env;

const fakeIdentity = {
  async authenticate(request) {
    const externalUserId = request.headers.get('X-Test-Clerk-User');
    return externalUserId ? { externalUserId } : null;
  },
  verifiedEmail: async () => null,
};

const assets = { fetch: async () => new Response('web app') };

// Personal data a check can return, e.g. the GISA licence holder.
const PERSON = 'Erika Musterfrau';
const VAT = 'ATU12345678';
const FN = '987654z';

// Bau (org 1): admin Ana (10), Request User Rita (11), Review User Rudi (12).
// Holz (org 2): admin Otto (20). Super Admin Olga (1) belongs to no organisation.
// Request 1000 (Bau, completed, with check results naming a person),
// 1001 (Bau, still running), 2000 (Holz, completed).
beforeEach(async () => {
  sqlite = migratedDatabase();
  sqlite.exec(`
    INSERT INTO organisations (id, name, fn) VALUES (1, 'Bau GmbH', 'FN 123456a'), (2, 'Holz AG', 'FN 654321b');
    INSERT INTO users (id, organisation_id, email, first_name, last_name, role, status, external_user_id) VALUES
      (1,  NULL, 'olga@ops.example',  'Olga', 'Operator', 'SUPER_ADMIN',  'ACTIVE', 'user_olga'),
      (10, 1,    'ana@bau.example',   'Ana',  'Berger',   'ADMIN',        'ACTIVE', 'user_ana'),
      (11, 1,    'rita@bau.example',  'Rita', 'Rot',      'REQUEST_USER', 'ACTIVE', 'user_rita'),
      (12, 1,    'rudi@bau.example',  'Rudi', 'Roth',     'REVIEW_USER',  'ACTIVE', 'user_rudi'),
      (20, 2,    'otto@holz.example', 'Otto', 'Holzer',   'ADMIN',        'ACTIVE', 'user_otto');
    INSERT INTO requests (id, organisation_id, user_id, input_vat, input_fn, status, summary, started_at, completed_at) VALUES
      (1000, 1, 11, '${VAT}', '${FN}', 'RUNNING', NULL, '2026-12-01T09:00:00.000Z', NULL),
      (1001, 1, 11, 'ATU22222222', NULL, 'RUNNING', NULL, '2026-12-01T10:00:00.000Z', NULL),
      (2000, 2, 20, 'ATU33333333', NULL, 'RUNNING', NULL, '2026-12-01T11:00:00.000Z', NULL);
    INSERT INTO check_results (request_id, source, state, details, queried_at) VALUES
      (1000, 'VIES', 'VALID', '{"name":"Musterfrau Bau e.U."}', '2026-12-01T09:00:01.000Z'),
      (1000, 'GISA', 'VALID', '{"persons":[{"name":"${PERSON}","role":"GEWERBEINHABER"}]}', '2026-12-01T09:00:02.000Z'),
      (2000, 'VIES', 'VALID', '{"name":"Holz AG"}', '2026-12-01T11:00:01.000Z');
    -- Complete 1000 and 2000 after their results are in, like runAndSaveChecks does.
    UPDATE requests SET status = 'COMPLETED', summary = 'COMPLETE', completed_at = '2026-12-01T09:00:03.000Z' WHERE id IN (1000, 2000);
  `);
  sqlite.prepare('INSERT INTO api_tokens (id, user_id, name, secret_hash) VALUES (?, ?, ?, ?)').run(100, 10, 'ERP', await hashToken('bpc_ana'));
  env = { DB: d1(sqlite), ASSETS: assets, IDENTITY: fakeIdentity };
});

const remove = (id, { clerkUser = 'user_ana', token } = {}) =>
  worker.fetch(
    new Request(`https://bpc.test/api/requests/${id}`, {
      method: 'DELETE',
      headers: token ? { Authorization: `Bearer ${token}` } : { 'X-Test-Clerk-User': clerkUser },
    }),
    env,
  );

const requestExists = (id) => sqlite.prepare('SELECT 1 FROM requests WHERE id = ?').get(id) !== undefined;
const resultCount = (id) => sqlite.prepare('SELECT COUNT(*) AS n FROM check_results WHERE request_id = ?').get(id).n;
const deletions = () => sqlite.prepare("SELECT * FROM audit_log WHERE action = 'REQUEST_DELETED' ORDER BY id").all();

// Every text value in every table, to look for leftovers of a request.
function allStoredText() {
  const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all();
  return tables.flatMap(({ name }) => sqlite.prepare(`SELECT * FROM "${name}"`).all().flatMap(Object.values)).join('\n');
}

test('the Organisation Admin deletes a request of their organisation', async () => {
  const response = await remove(1000);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { requestId: 1000 });
  assert.equal(requestExists(1000), false);
  assert.equal(resultCount(1000), 0, 'its check results are deleted with it');
  assert.equal(requestExists(1001), true, 'other requests stay');
  assert.equal(resultCount(2000), 1);
});

test('SCRUM-84: no personal data of the deleted request is left in the database', async () => {
  for (const value of [VAT, FN, PERSON, 'Musterfrau Bau']) assert.ok(allStoredText().includes(value), `${value} is there before`);
  await remove(1000);
  const left = allStoredText();
  for (const value of [VAT, FN, PERSON, 'Musterfrau Bau']) assert.ok(!left.includes(value), `${value} is gone`);
});

test('the deletion is logged with the request number only', async () => {
  await remove(1000);
  const [entry] = deletions();
  assert.equal(entry.user_id, 10);
  assert.equal(entry.api_token_id, null);
  assert.deepEqual(JSON.parse(entry.details), { requestId: 1000, organisationId: 1 });
});

test('with an API token, the log names the token', async () => {
  const response = await remove(1000, { token: 'bpc_ana' });
  assert.equal(response.status, 200);
  assert.equal(deletions()[0].api_token_id, 100);
});

test('the Super Admin deletes a request of any organisation', async () => {
  const response = await remove(2000, { clerkUser: 'user_olga' });
  assert.equal(response.status, 200);
  assert.equal(requestExists(2000), false);
  assert.equal(deletions()[0].user_id, 1);
});

test('Request Users and Review Users cannot delete requests', async () => {
  for (const clerkUser of ['user_rita', 'user_rudi']) {
    const response = await remove(1000, { clerkUser });
    assert.equal(response.status, 403, clerkUser);
    assert.deepEqual(await response.json(), { error: 'FORBIDDEN' });
  }
  assert.equal(requestExists(1000), true);
  assert.equal(deletions().length, 0);
});

test("an Organisation Admin gets 404 for another organisation's request, like for one that does not exist", async () => {
  for (const id of [2000, 9999, 'abc']) {
    const response = await remove(id);
    assert.equal(response.status, 404, String(id));
    assert.deepEqual(await response.json(), { error: 'NOT_FOUND' });
  }
  assert.equal(requestExists(2000), true);
});

test('a request whose checks are still running is not deleted yet', async () => {
  const response = await remove(1001);
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: 'REQUEST_RUNNING' });
  assert.equal(requestExists(1001), true);
});

test('deleting it again gives 404', async () => {
  await remove(1000);
  assert.equal((await remove(1000)).status, 404);
  assert.equal(deletions().length, 1);
});

test('without signing in, nothing is deleted', async () => {
  const response = await worker.fetch(new Request('https://bpc.test/api/requests/1000', { method: 'DELETE' }), env);
  assert.equal(response.status, 401);
  assert.equal(requestExists(1000), true);
});

test('migration 0008 still refuses deleting single results of a completed request', () => {
  assert.throws(() => sqlite.exec('DELETE FROM check_results WHERE request_id = 1000'), /cannot be changed/);
});
