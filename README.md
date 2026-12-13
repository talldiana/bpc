# bpc
BizPartnerCheck

## My part

I work on authentication, user management and API security:

- Organisation registration, email verification, password setup, login/logout and password reset
- Login through an external identity provider (Clerk), so the app never handles passwords itself
- API tokens: per-user token authentication, and a web page to create, list and revoke tokens. Tokens are stored hashed, shown only once at creation, and a revoked token stops working within 1 minute.
- User management for organisation admins: removing users and revoking their tokens, making sure every organisation keeps at least one admin and one reviewer
- Start page with register and login

## Setup

The setup script creates the database schema and the one Super Admin account (DI-01).
It runs on Cloudflare D1 through `wrangler`.

Prerequisites: Node.js 22.5 or later, and `npm install`.

```sh
# Local development database (stored in .wrangler/)
SUPER_ADMIN_EMAIL=ops@example.com npm run setup

# Cloudflare D1 (needs `npx wrangler login` and the real database_id in wrangler.toml)
SUPER_ADMIN_EMAIL=ops@example.com npm run setup -- --remote
```

| Variable | Required | Meaning |
| --- | --- | --- |
| `SUPER_ADMIN_EMAIL` | yes | E-mail address of the Super Admin |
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
2. `SUPER_ADMIN_EMAIL=... npm run setup -- --remote` to create the schema and the Super Admin.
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

- Locally: copy `.dev.vars.example` to `.dev.vars`. It already holds the public source URLs; add the Clerk keys. `.dev.vars` is in `.gitignore`. `npm run dev` and `npm run poc` read it.
- On Cloudflare: `npx wrangler secret put <NAME>` for each variable. Secrets stay set across deploys.
- A missing value does not crash the Worker: without `VIES_URL` the VIES result is `UNAVAILABLE`, without `HFU_URL` or `HFU_REQUESTER_UID` the HFU result is `UNAVAILABLE`, without `BMF_FEED_URL` the daily fetch is logged as `FAILED`, and without the Clerk keys sign-in does not work.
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
- `api_tokens` keeps only the SHA-256 hash of a token (`src/api-token.js`). Creating tokens in the web app is SCRUM-59.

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

The Sprint 1 proof of concept (DI-07, SCRUM-25) loads the live BMF feed into a temporary database and runs one check through all adapters:

```sh
npm run poc -- ATU12345678      # real VIES
npm run poc -- AT100 --test     # VIES test service
```

It reads `VIES_URL` (or `VIES_TEST_URL` with `--test`) and `BMF_FEED_URL` from `.dev.vars`.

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
