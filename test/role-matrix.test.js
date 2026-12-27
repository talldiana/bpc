// SCRUM-77 / QS-SEC-04: every role against every web and API action (SRS 2.4).
// Each API action is tried by every role, once with a web session (Clerk) and
// once with an API token. Allowed actions must work; forbidden ones give 403.
// Each check starts from a fresh database, so the calls cannot affect each other.
//
// Not covered yet, because they are not implemented:
// - report export (SRS 2.4, FR-LOG-05 / FR-LOG-09)
// - every user creating and revoking their own tokens (SRS 2.4); today only
//   the Admin manages tokens, and this file tests that current behaviour.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hashToken } from '../src/api-token.js';
import worker from '../src/index.js';
import { d1, migratedDatabase } from './d1.js';

const assets = { fetch: async () => new Response('web app') };

// One organisation with one user per role, plus the Super Admin outside it.
// Request 1000 was started by Rita (Request User), 1001 by Anna (Admin);
// 1001 is completed, so it can be deleted (SCRUM-127).
// Rita has two tokens: 101 to call the API with, 102 as something to revoke.
async function setup() {
  const sqlite = migratedDatabase();
  sqlite.exec(`
    INSERT INTO organisations (id, name, fn) VALUES (1, 'Muster Bau GmbH', 'FN 111111a');
    INSERT INTO users (id, organisation_id, email, first_name, last_name, role, status, external_user_id) VALUES
      (1,  NULL, 'operator@example.at', 'Olga', 'Operator', 'SUPER_ADMIN',  'ACTIVE', 'clerk_super'),
      (10, 1,    'admin@a.example',     'Anna', 'Admin',    'ADMIN',        'ACTIVE', 'clerk_admin'),
      (11, 1,    'req@a.example',       'Rita', 'Request',  'REQUEST_USER', 'ACTIVE', 'clerk_request'),
      (12, 1,    'review@a.example',    'Rudi', 'Review',   'REVIEW_USER',  'ACTIVE', 'clerk_review');
    INSERT INTO requests (id, organisation_id, user_id, input_vat, status, started_at) VALUES
      (1000, 1, 11, 'ATU11111111', 'RUNNING', '2026-11-02T09:00:00.000Z'),
      (1001, 1, 10, 'ATU11111112', 'COMPLETED', '2026-11-03T09:00:00.000Z');
  `);
  const addToken = sqlite.prepare('INSERT INTO api_tokens (id, user_id, name, secret_hash) VALUES (?, ?, ?, ?)');
  addToken.run(100, 10, 'Admin', await hashToken('bpc_admin'));
  addToken.run(101, 11, 'ERP', await hashToken('bpc_request'));
  addToken.run(102, 11, 'Spare', await hashToken('bpc_spare'));
  addToken.run(103, 12, 'Review', await hashToken('bpc_review'));
  addToken.run(104, 1, 'Super', await hashToken('bpc_super'));
  return d1(sqlite);
}

// How each role signs in: a Clerk session (web app) or an API token (a program).
const ROLES = {
  ADMIN: { session: 'clerk_admin', token: 'bpc_admin' },
  REQUEST_USER: { session: 'clerk_request', token: 'bpc_request' },
  REVIEW_USER: { session: 'clerk_review', token: 'bpc_review' },
  SUPER_ADMIN: { session: 'clerk_super', token: 'bpc_super' },
};

// Sends one request to the Worker as `as` ({ session } or { token }).
async function call(db, method, path, as, body) {
  const identity = {
    authenticate: async () => (as.session ? { externalUserId: as.session } : null),
    verifiedEmail: async () => null,
    invite: async () => {}, // adding a user sends no real e-mail
    disable: async () => {}, // removing a user bans no real Clerk account
  };
  const headers = {};
  if (as.token) headers.Authorization = `Bearer ${as.token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const request = new Request(`https://bpc.hsynrsd.dev${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return worker.fetch(request, { DB: db, ASSETS: assets, IDENTITY: identity });
}

// The matrix: the expected status per role. 403 = refused (SRS 2.4).
const ACTIONS = [
  { name: 'see own profile', method: 'GET', path: '/api/me',
    expect: { ADMIN: 200, REQUEST_USER: 200, REVIEW_USER: 200, SUPER_ADMIN: 200 } },
  { name: 'start a check', method: 'POST', path: '/api/requests', body: { vat: 'ATU12345678' },
    expect: { ADMIN: 202, REQUEST_USER: 202, REVIEW_USER: 403, SUPER_ADMIN: 403 } },
  { name: 'see the request list', method: 'GET', path: '/api/requests',
    expect: { ADMIN: 200, REQUEST_USER: 403, REVIEW_USER: 200, SUPER_ADMIN: 403 } },
  { name: "open Rita's request", method: 'GET', path: '/api/requests/1000',
    expect: { ADMIN: 200, REQUEST_USER: 200, REVIEW_USER: 200, SUPER_ADMIN: 403 } },
  // A Request User gets 404 for a colleague's request, like for another organisation's.
  { name: "open Anna's request", method: 'GET', path: '/api/requests/1001',
    expect: { ADMIN: 200, REQUEST_USER: 404, REVIEW_USER: 200, SUPER_ADMIN: 403 } },
  // SCRUM-127 / FR-DOC-07: Organisation Admin and Super Admin delete, nobody else.
  { name: 'delete a request', method: 'DELETE', path: '/api/requests/1001',
    expect: { ADMIN: 200, REQUEST_USER: 403, REVIEW_USER: 403, SUPER_ADMIN: 200 } },
  { name: 'add a user', method: 'POST', path: '/api/users',
    body: { firstName: 'Neo', lastName: 'New', email: 'new@a.example', role: 'REVIEW_USER' },
    expect: { ADMIN: 201, REQUEST_USER: 403, REVIEW_USER: 403, SUPER_ADMIN: 403 } },
  { name: 'see the user list', method: 'GET', path: '/api/users',
    expect: { ADMIN: 200, REQUEST_USER: 403, REVIEW_USER: 403, SUPER_ADMIN: 403 } },
  { name: 'open a user', method: 'GET', path: '/api/users/11',
    expect: { ADMIN: 200, REQUEST_USER: 403, REVIEW_USER: 403, SUPER_ADMIN: 403 } },
  { name: 'remove a user', method: 'POST', path: '/api/users/12/remove',
    expect: { ADMIN: 200, REQUEST_USER: 403, REVIEW_USER: 403, SUPER_ADMIN: 403 } },
  { name: 'see the token list', method: 'GET', path: '/api/tokens',
    expect: { ADMIN: 200, REQUEST_USER: 403, REVIEW_USER: 403, SUPER_ADMIN: 403 } },
  { name: 'open a token', method: 'GET', path: '/api/tokens/102',
    expect: { ADMIN: 200, REQUEST_USER: 403, REVIEW_USER: 403, SUPER_ADMIN: 403 } },
  { name: 'create a token', method: 'POST', path: '/api/tokens', body: { userId: 11, name: 'New' },
    expect: { ADMIN: 201, REQUEST_USER: 403, REVIEW_USER: 403, SUPER_ADMIN: 403 } },
  { name: 'revoke a token', method: 'POST', path: '/api/tokens/102/revoke',
    expect: { ADMIN: 200, REQUEST_USER: 403, REVIEW_USER: 403, SUPER_ADMIN: 403 } },
];

for (const action of ACTIONS) {
  test(`API: ${action.name}`, async () => {
    for (const [role, signIn] of Object.entries(ROLES)) {
      for (const way of ['session', 'token']) {
        const db = await setup();
        const response = await call(db, action.method, action.path, { [way]: signIn[way] }, action.body);
        const expected = action.expect[role];
        const label = `${role} with ${way}`;
        assert.equal(response.status, expected, label);
        if (expected === 403) assert.deepEqual(await response.json(), { error: 'FORBIDDEN' }, label);
      }
    }
  });
}

// The web pages: only signed in with a session. A page a role may not open
// sends it back to the start page (SCRUM-32) instead of showing it.
const PAGES = {
  '/app/': ['ADMIN', 'REQUEST_USER', 'REVIEW_USER', 'SUPER_ADMIN'],
  '/app/start-check.html': ['ADMIN', 'REQUEST_USER'],
  '/app/requests.html': ['ADMIN', 'REVIEW_USER'],
  '/app/request.html': ['ADMIN', 'REVIEW_USER'],
  '/app/users.html': ['ADMIN'],
  '/app/tokens.html': ['ADMIN'],
};

test('web pages: each role only opens its own pages', async () => {
  const db = await setup();
  for (const [path, allowed] of Object.entries(PAGES)) {
    for (const [role, signIn] of Object.entries(ROLES)) {
      const response = await call(db, 'GET', path, { session: signIn.session });
      const label = `${role} opens ${path}`;
      if (allowed.includes(role)) {
        assert.equal(response.status, 200, label);
      } else {
        assert.equal(response.status, 302, label);
        assert.match(response.headers.get('Location'), /\/app\/\?forbidden/, label);
      }
    }
  }
});