# bpc
BizPartnerCheck

## Setup

The setup script creates the database schema and the one Super Admin account (DI-01).
It runs on Cloudflare D1 through `wrangler`.

Prerequisites: Node.js 22.5 or later, and `npm install`.

```sh
# Local development database (stored in .wrangler/)
npm run setup

# Cloudflare D1 (needs `npx wrangler login` and the real database_id in wrangler.toml)
npm run setup -- --remote
```

The script reads `SUPER_ADMIN_EMAIL` from the shell, or else from `.dev.vars` (see `.dev.vars.example`).
It is only used by the setup script, not by the Worker, so it is not a Wrangler secret.

| Variable | Required | Meaning |
| --- | --- | --- |
| `SUPER_ADMIN_EMAIL` | yes | E-mail address of the Super Admin (shell or `.dev.vars`) |
| `D1_DATABASE` | no | D1 database name, default `bpc` |

What the script does:

1. Applies all migrations in `migrations/` that have not run yet.
2. Creates the Super Admin, without a password. The Super Admin then creates the Clerk account with the same e-mail address on `/signup`; the first sign-in links the two (see Login).

Running it again is safe: already applied migrations are skipped, and if a Super Admin exists it prints its e-mail and creates nothing.
The database also refuses a second Super Admin through a unique index.

Run the tests with `npm test`.

## Deploy

The app runs on Cloudflare Workers at **https://bpc.hsynrsd.dev** (DI-02).
One Worker serves both parts on that domain: the web app as static files from `public/`, and the API under `/api/*` from `src/index.js`.
The workers.dev address is switched off, so every organisation uses the same domain.

```sh
npm run dev      # local server with a local D1 database
npm run deploy   # deploy to https://bpc.hsynrsd.dev (needs `npx wrangler login`)
```

`GET /api/health` returns `{"status":"ok"}` when the Worker and the database are reachable.

First deployment on a new Cloudflare account:

1. `npx wrangler d1 create bpc --location weur` and put the printed `database_id` in `wrangler.toml`.
2. Put `SUPER_ADMIN_EMAIL` in `.dev.vars` and run `npm run setup -- --remote` to create the schema and the Super Admin.
3. Set the configuration as Wrangler secrets (see Configuration below): `npx wrangler secret put <NAME>` for `CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY`, `VIES_URL` and `BMF_FEED_URL`.
4. `npm run deploy`. Wrangler creates the custom domain and its TLS certificate. The zone (`hsynrsd.dev`) must be on the same Cloudflare account.

## Configuration

DI-04 (SCRUM-88): source URLs, keys and passwords are not in the code or in `wrangler.toml`. The Worker reads them from environment variables:

| Variable | Used for |
| --- | --- |
| `CLERK_PUBLISHABLE_KEY` | Clerk sign-in in the browser (see Login) |
| `CLERK_SECRET_KEY` | Clerk session checks in the Worker (see Login) |
| `VIES_URL` | VIES REST endpoint (see VIES check) |
| `BMF_FEED_URL` | BMF fake company feed (see BMF feed) |
| `HFU_URL` | ÖGK AGH web service for the HFU list (see HFU check) |
| `HFU_REQUESTER_UID` | UID sent as the asking party (`uidAuftraggeber`) with every HFU query |
| `GISA_URL` | GISA public interface V2 (business licences, see GISA check) |
| `GISA_API_KEY` | Personal GISA API key, valid one year; every call is logged under its owner |

- Locally: copy `.dev.vars.example` to `.dev.vars`. It already holds the public source URLs; add the Clerk keys. `.dev.vars` is in `.gitignore`. `npm run dev` and `npm run poc` read it.
- On Cloudflare: `npx wrangler secret put <NAME>` for each variable. Secrets stay set across deploys.
- A missing value does not crash the Worker: without `VIES_URL` the VIES result is `UNAVAILABLE`, without `HFU_URL` or `HFU_REQUESTER_UID` the HFU result is `UNAVAILABLE`, without `GISA_URL` or `GISA_API_KEY` the GISA result is `UNAVAILABLE`, without `BMF_FEED_URL` the daily fetch is logged as `FAILED`, and without the Clerk keys sign-in does not work.
- `test/config.test.js` fails if a URL or key is written into `src/`, `scripts/` or `wrangler.toml`.

## Organisation registration

SCRUM-12 (FR-ORG-01): a new organisation registers for free on `/register` with its name, its company register number (Firmenbuchnummer) and the first name, last name and e-mail address of its first Organisation Admin.

- `POST /api/organisations` `{ "organisationName", "organisationNumber", "firstName", "lastName", "email" }` answers 201 `{ "organisationId" }`, 400 `INVALID_INPUT` with an error code per field, or 409 `ORGANISATION_EXISTS` / `EMAIL_IN_USE`.
- The number is accepted as `FN 123456a`, `123456a` or `fn 123456 A` and stored as `FN 123456a`.
- The admin is created as `ADMIN` with status `PENDING`. Right after registering, the page shows Clerk's sign-up with the same e-mail address; once Clerk has verified the address, the first sign-in activates the admin (see Login).

## Login (Clerk)

SCRUM-104 (SI-06, CR-09): the team does not implement authentication itself. Sign-in, sign-up, e-mail verification (with a code) and password reset are handled by **Clerk**; the database holds no passwords (QS-SEC-02).

**Why Clerk:** it runs with Cloudflare Workers (`@clerk/backend` verifies sessions in the Worker, the browser part loads from Clerk's CDN without a build step), its free plan is far more than enough for this project (50,000 monthly users), and it has ready-made sign-in and sign-up forms with e-mail verification and password reset. Data location: Clerk stores user accounts in the US, not the EU; the customer accepted this on 29 Oct 2026 because Clerk is certified under the EU-US Data Privacy Framework.

How it fits together:

- Pages: `/login` (Clerk sign-in), `/register` (organisation registration, then Clerk sign-up), `/signup` (Clerk sign-up for users that already exist here, e.g. the Super Admin), `/app/` (only for signed-in users).
- The Worker checks the Clerk session on `/api/me` and on every page under `/app/`, and maps the Clerk user to our user, organisation and role (`src/auth.js`). Without a session `/app/` redirects to `/login` and `/api/me` answers 401. A Clerk account that belongs to no user here gets 403 `NOT_REGISTERED` on both (the page says so and offers logout).
- First sign-in: when Clerk reports the user's primary e-mail address as verified, the user with that address is linked via `users.external_user_id` and set to `ACTIVE` (`linkExternalUser()` in `src/registration.js`). Deactivated users are never linked and lose access at once.
- Keys: `CLERK_PUBLISHABLE_KEY` (public by design) and `CLERK_SECRET_KEY` are both set with `npx wrangler secret put`, and locally in `.dev.vars` (see Configuration). Never commit them.
- In the Clerk dashboard: sign-in with e-mail address and password only; e-mail verification by **code** (a link opens a new tab and the sign-up was not finished there); user enumeration protection **Strict** (a failed login does not say whether the address exists, SCRUM-14); access mode **Open** (new organisations sign up after registering).
- Secret keys are shown only once in the Clerk dashboard. Copying the masked key (`sk_test_B••••`) does not work; create a new key and copy it right away.

## API tokens

SCRUM-58 (FR-API-03): programs call the API with an API token that belongs to exactly one user.

```sh
curl -X POST https://bpc.hsynrsd.dev/api/requests \
  -H "Authorization: Bearer bpc_..." -H "Content-Type: application/json" \
  -d '{"vat":"ATU12345678"}'
```

- A request with an `Authorization` header is judged by its token only, never by a Clerk cookie. Without the header, the web app's Clerk session is used as before.
- No token and no session: 401 `NOT_SIGNED_IN`. An unknown, revoked or expired token, or one whose user is deactivated: 401 `INVALID_TOKEN` (the same answer for each, so nobody can probe which tokens exist).
- A token user has the same role rules as in the web app, e.g. a Review User's token gets 403 on `POST /api/requests`.
- A request started with a token stores the token's user and `api_token_id` in `requests` and `audit_log` (FR-DOC-01). `last_used_at` is updated on each call.
- `api_tokens` keeps only the SHA-256 hash of a token (`src/api-token.js`).

### Creating a token (shown only once)

SCRUM-69 (FR-API-07): the Organisation Admin creates tokens on **API tokens** (`/app/tokens.html`) or with the API.

- `POST /api/tokens` `{ "userId", "name" }` answers 201 `{ "token": { id, userId, name, prefix, status, ... }, "secret": "bpc_..." }`. `secret` is the full token. This answer is the only time it is ever shown.
- The database stores only the token's SHA-256 hash and its first 12 characters (`prefix`, e.g. `bpc_3fA9kQ2x`). `GET /api/tokens` and the web app list show the name and prefix, never the full token or its hash. A lost token cannot be shown again; create a new one.
- The web page shows the new token once with a Copy button. It is only kept in the open page and is gone after "I have copied it", the next creation or a reload.
- Only the Organisation Admin may create tokens (403 `FORBIDDEN` otherwise), and only for a Request User of their own organisation who is not deactivated. Anything else is 400 `INVALID_INPUT` with `fields.userId` or `fields.name` (`REQUIRED`, `INVALID`, `TOO_LONG`, max. 100 characters). One user may hold several tokens.
- Each creation is written to `audit_log` as `TOKEN_CREATED` with the token ID and its user, never the token.
- SCRUM-60 (FR-API-05): tokens have no expiry. `expires_at` is always NULL for new tokens and cannot be set through the API; a token works until it is revoked or its user is deactivated (`test/token-no-expiry.test.js`).

### Listing and revoking tokens

SCRUM-61 (FR-API-06): the **API tokens** page lists every token of the organisation with its name, prefix, user, creation date, last use and status, and the Organisation Admin can revoke any active token there.

- `POST /api/tokens/<id>/revoke` answers 200 `{ "token" }` with status `REVOKED`. Revoking an already revoked token is also 200 and changes nothing.
- The very next API call with a revoked token gets 401 `INVALID_TOKEN`, because the status is checked on every call. The user's other tokens keep working.
- SCRUM-78 (QS-SEC-05, revocation within 1 minute): tokens are never cached, so revocation takes effect at once. Adding a token cache later would break this unless it expires within a minute (`test/token-revocation-time.test.js`).
- Only the Organisation Admin may revoke (403 `FORBIDDEN` otherwise). A token of another organisation, or an unknown ID, gives 404 `NOT_FOUND`.
- Revoked tokens stay in the list, marked as revoked. Each revocation is written to `audit_log` as `TOKEN_REVOKED`.

## Removing users

SCRUM-111 F11 (SCRUM-36 / FR-USR-02, SCRUM-39 / FR-USR-04): the Organisation Admin removes users of their organisation.

- On the **Users** page (`/app/users.html`) each user who is not removed yet has a Remove button (not on your own row), with a confirmation first.
- `POST /api/users/<id>/remove` answers 200 `{ "user", "revokedTokenIds" }` with the user's status `DEACTIVATED`. Removing an already removed user is also 200 and changes nothing.
- The user is deactivated, not deleted, so they stay visible as the requester of their past requests (FR-DOC-04) and in the user list.
- A removed user cannot sign in (only `ACTIVE` users are accepted), and their Clerk account is banned, which ends its open sessions. All their active API tokens are revoked at once and get 401 `INVALID_TOKEN` from the next call on.
- Every organisation keeps at least one active Organisation Admin. The admin counts as Review User (customer reply of 29 Oct 2026), so that also covers the Review User rule. Removing the last active admin, also yourself, gives 409 `LAST_ADMIN`.
- Only the Organisation Admin may remove users (403 `FORBIDDEN` otherwise). A user of another organisation, or an unknown ID, gives 404 `NOT_FOUND`. If Clerk cannot be reached, nothing changes and the answer is 502 `IDENTITY_FAILED`; try again.
- Each removal is written to `audit_log` as `USER_REMOVED` with the user, their role and the revoked token IDs, in the same transaction as the change (`test/user-remove.test.js`).

## Deleting requests

SCRUM-127 F15 (SCRUM-53 / FR-DOC-07, SCRUM-84 / CMP-02): admins delete a stored request together with its personal data.

- On the **Request details** page (`/app/request.html`) the Organisation Admin has a Delete button, with a confirmation first.
- `DELETE /api/requests/<id>` answers 200 `{ "requestId" }`. The request is deleted for good, and its `check_results` (what the sources returned, e.g. names and GISA persons) go with it through `ON DELETE CASCADE`. Migration 0008 allows this, while still refusing to change a completed request or remove single results.
- The Organisation Admin may delete requests of their own organisation; another organisation's request, or an unknown ID, gives 404 `NOT_FOUND`. The Super Admin may delete requests of any organisation. Request Users and Review Users get 403 `FORBIDDEN`.
- A request whose checks are still running gives 409 `REQUEST_RUNNING`; try again once it is completed.
- Each deletion is written to `audit_log` as `REQUEST_DELETED` with only the request and organisation number, in the same transaction as the delete. Earlier entries of that request hold only its number too.
- `test/request-delete.test.js` checks that no VAT number, FN or source answer of the deleted request is left in any table.

## Tenant isolation (FR-USR-05)

SCRUM-40: a user only sees data of their own organisation, in the web app (Clerk session) and over the API (token).

| Route | Who | Answer |
| --- | --- | --- |
| `GET /api/requests`, `GET /api/requests/<id>` | every role of the organisation | `{ requests: [...] }`, `{ request }` with its checks |
| `GET /api/users`, `GET /api/users/<id>` | Organisation Admin | `{ users: [...] }`, `{ user }` |
| `GET /api/tokens`, `GET /api/tokens/<id>` | Organisation Admin | `{ tokens: [...] }`, `{ token }` (never the secret or its hash) |

- Lists contain only rows of the caller's organisation.
- Opening an ID of another organisation gives 404 `NOT_FOUND`, the same answer as for an ID that does not exist, so nobody can find out which IDs exist elsewhere.
- A role that may not read that kind of data gets 403 `FORBIDDEN`. The Super Admin belongs to no organisation and gets 403 on all of these routes.
- How it works: every query in `src/tenant.js` (and `getRequestRecord()` in `src/check-request.js`) takes the caller's `organisationId` and has it in its `WHERE` clause. New routes that read or change requests, users or tokens must use these functions and never query by ID alone.
- `test/tenant-isolation.test.js` covers requests, users and tokens with two organisations.

## BMF feed (FR-DOC-06)

Once a day at 04:17 UTC (05:17 Vienna time in winter) a Cron Trigger runs the Worker's `scheduled` handler, which fetches the BMF fake company feed (SCRUM-18, `src/bmf-feed.js`).

- Every run adds a row to `bmf_feed_fetches` with the fetch time (UTC) and the feed's own publication date. BMF publishes dates without a time of day, so the publication time is a date, e.g. `2026-10-27`.
- A successful run replaces the copy in `bmf_feed_entries`. Only name, VAT number, FN and publication date are kept for each entry (CMP-01).
- A failed run (no answer within 30 s, an HTTP error, or a broken, empty or incomplete feed) is logged with its error, and the last good copy stays in use.
- Every run is also written to `audit_log` as `BMF_FEED_FETCH`. The job never starts a partner check (FR-CHK-09).

The feed URL comes from the `BMF_FEED_URL` variable (see Configuration), so it can also point at a mock.

Run the job locally without waiting for the schedule:

```sh
npx wrangler d1 migrations apply bpc --local   # creates the new tables
npm run dev
# in a browser: http://localhost:8787/cdn-cgi/local/scheduled
npx wrangler d1 execute bpc --local --command "SELECT * FROM bmf_feed_fetches"
```

## VIES check and proof of concept

The VIES adapter (SCRUM-66, `src/adapters/vies.js`) checks VAT numbers of every EU member state through the European Commission's VIES REST service.

- A valid number is `VALID` with the registered name and address; an invalid one is `INVALID`.
- A number without an EU prefix is `INVALID` without calling VIES. If VIES or a member state's service is down, the result is `UNAVAILABLE`.
- The endpoint comes from the `VIES_URL` variable (see Configuration). It can point at the VIES test service (`VIES_TEST_URL` in `.dev.vars.example`), where `100` is a valid and `200` an invalid number.

The BMF adapter (SCRUM-19, `src/adapters/bmf.js`) looks the partner up in the last good copy of the BMF list, by VAT number, then by FN: listed is `INVALID` with the listed entry, not listed is `VALID`, and no copy yet is `UNAVAILABLE`. Both answers include when the list was fetched and published.

The HFU adapter (SCRUM-67, `src/adapters/hfu.js`) asks the AGH web service of the Dachverband (HFU-Abfrage extern 3.0, SOAP) whether the partner is on the HFU-Gesamtliste today (Stichtag = today in Vienna), by UID only (OI-03).

- On the list as employer (§ 67b ASVG) or as one-person company (§ 67e ASVG) is `VALID`; `details.listedAs` says which.
- Not on the list is `NOT_FOUND` with `reason: "not on the HFU list"`. That is information, not a failed check: most companies are not on the list. A non-Austrian UID is `NOT_APPLICABLE` (SCRUM-42) without calling the service.
- Service down, SOAP fault or an answer we do not understand is `UNAVAILABLE`.
- The service requires the asking party's UID (`uidAuftraggeber`, set in `HFU_REQUESTER_UID`). The customer decided on 17 Nov 2026 to use `ATU12345678`.
- The service rejects requests with a `SOAPAction` header, so none is sent. `HFU_URL` can point at the ÖGK test system (`agh-ws-tt`, see `.dev.vars.example`), which answers fixed test data.

The GISA adapter (SCRUM-44, `src/adapters/gisa.js`) asks the GISA public interface V2 (SOAP, `SearchPersonJur`) which business licences (Gewerbeberechtigungen) the partner holds. GISA cannot be searched by VAT number, so it searches by FN: the one entered with the request, otherwise the one the Firmenbuch check found.

- At least one current licence is `VALID` with the company name and, per licence, the GISA number, the licence wording and the site.
- No licence is `NOT_FOUND` with a reason, and so is a partner without any FN. A non-Austrian partner is `NOT_APPLICABLE` (SCRUM-42).
- A GISA error (e.g. code 300, key unknown or expired), service down or an answer we do not understand is `UNAVAILABLE`. If no FN was entered and the Firmenbuch check did not answer, GISA is `UNAVAILABLE` too.
- SCRUM-109 (CR-13, customer decision at the Sprint 3 review): each licence also lists its responsible persons, by **name and role only** (managing director under trade law, tenant, managing director of the tenant). They come from a second call, `GetGewerbeV2` by GISA number, one per licence, at most 4 at a time. Birth date, person ID, addresses and past persons in that answer are dropped in the adapter and never stored (CMP-01). If a lookup fails or would take too long (all lookups must finish within 8.5 s of the check start), that licence has `persons: null` and the licences stay `VALID`; `persons: []` means GISA names nobody.
- The key in `GISA_API_KEY` is personal and every call is logged under its owner, so it never goes into the code, the chat or a ticket.

The Sprint 1 proof of concept (DI-07, SCRUM-25) loads the live BMF feed into a temporary database and runs one check through all adapters:

```sh
npm run poc -- ATU12345678      # real VIES
npm run poc -- AT100 --test     # VIES test service
```

It reads `VIES_URL` (or `VIES_TEST_URL` with `--test`) and `BMF_FEED_URL` from `.dev.vars`, and the Firmenbuch and GISA settings if they are there.

## Availability

QS-AVL-01: the service is available as far as the hosting provider guarantees.

- **Provider:** Cloudflare Workers (Workers Paid plan) with Cloudflare D1.
- **Guarantee:** none in a contract. On this plan Cloudflare gives no uptime guarantee, so availability is best effort.
  The [Workers SLA](https://www.cloudflare.com/workers-service-level-agreement) (target of 99.99% monthly uptime, service credits as the only remedy) belongs to Cloudflare's Enterprise agreements.
  It covers the Workers runtime only, not D1 or other Cloudflare services.
- **Maintenance windows:** none planned. `npm run deploy` replaces the Worker without downtime.
- **Checking it:** `GET https://bpc.hsynrsd.dev/api/health` returns 200 when the Worker and the database are up, and 503 when the database is unreachable.

## Contributing

Every change must be traceable to a backlog item in Jira (project key `SCRUM`).
`main` is protected: nobody pushes to it directly, all changes go through a pull request.

### Branches

Create one branch per Jira issue, named `<ISSUE-KEY>-<short-description>`:

```
SCRUM-11-setup-script
SCRUM-34-org-profile
```

```sh
git switch main
git pull
git switch -c SCRUM-11-setup-script
```

### Commits

Start every commit message with the issue key followed by a colon:

```
SCRUM-11: Create database schema
SCRUM-11: Add Super Admin seed to setup script
```

### Pull requests

1. Push your branch and open a pull request against `main`.
2. Put the issue key at the start of the PR title, e.g. `SCRUM-11: Setup script for schema and Super Admin`.
3. Fill in the `Jira issue: SCRUM-__` line in the PR template.
4. The **Jira key check** workflow must pass. It fails if the PR title or the branch name has no `SCRUM-<number>` key.
5. Get a review from at least one teammate, then merge.

Because the issue key appears in the branch, commits and PR, the GitHub for Jira integration links all of them to the ticket automatically.
