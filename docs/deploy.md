# Deploying the somememos server

The server is the SvelteKit app in `apps/web`, built with `adapter-node`. One process serves the offline web app and the API under `/api`. These notes are for Railway (PLAN.md section 9), but nothing in them is Railway-only: any host that runs a container, gives it a Postgres database and a persistent disk will do. The project's own server runs this way at https://web-production-04386931.up.railway.app (first deployed 2026-11-27, v0.6.2).

## What the server stores, and where

- **Postgres** holds the event log, change records, the keyword index and scores (`@somememos/pg-store`), and the server's own tables: `server_brains` (each brain's owner, name, config, and the git commit the database has recorded), `note_versions` (every note version by mutation number and commit) and, in accounts mode, `accounts`, `sessions`, `clients`, `device_codes`, `sign_ins` and `client_copies`. Secrets (session ids, client tokens, device codes) are stored only as SHA-256 digests. Migrations run at start-up, safely from several processes at once.
- **The data directory** (`SOMEMEMOS_DATA_DIR`) holds one git repository per brain, at `brains/<key>/`. A brain made by a single-user server has its name as its key; a brain made for an account has a generated key (`b_…`), so no directory can be derived from a name. Its working tree is the brain's notes; git is the only copy of note text. Every accepted change set is one commit, authored by the client that sent it (in accounts mode, the authenticated client's id).
- The database transaction is the single commit point of every write. If the process dies after a git commit but before the database commit, the next request for that brain resets the repository to the commit the database recorded, and keeps the unrecorded commit under `refs/somememos/unrecorded/` (nothing is deleted). The client never got a response, so it retries. A request the server refuses itself (an answer in the 400s, such as `limit-exceeded`) keeps no such ref, and the limits per account are checked before git sees anything, so a refused write leaves nothing in the repository.

## Railway setup

1. **Service.** Create a service from this repository. `railway.json` selects the `Dockerfile` build (Node 26 with `git`, the whole workspace built, `node apps/web/build`) and sets the health check. The container starts as root only long enough to give the volume to the unprivileged `node` user, then runs the server as that user (`scripts/docker-start.sh`); no `RAILWAY_RUN_UID` setting is needed.
2. **Postgres.** Add Railway's managed Postgres to the project. In the service's variables, set `DATABASE_URL` to a reference to it: `${{Postgres.DATABASE_URL}}`. Railway backs the database up.
3. **Volume.** Attach a volume to the service, mounted at `/data` (the Dockerfile sets `SOMEMEMOS_DATA_DIR=/data`). This is where the brains' repositories live; without a volume they are lost on every deploy.
4. **Access.** For a single-user server, set `SOMEMEMOS_TOKEN` (below); every API request needs it as `Authorization: Bearer <token>`. For accounts mode (people sign in with Google), set the Google variables instead: see [Accounts mode](#accounts-mode-sign-in-with-google).
5. **Proxy headers.** Set `ADDRESS_HEADER=X-Forwarded-For`, `XFF_DEPTH=1` and `ORIGIN=https://<your domain>`, and check them as [Behind a proxy](#behind-a-proxy) says. In accounts mode they are required, not optional.
6. **Health check.** `GET /api/health` (no token). It answers 200 with `{ version, status: "ok", database: { configured, connected, migration: { current, expected } } }` (or `database: { configured: false }` when `DATABASE_URL` is unset, since the web app still works), and 503 when the database is unreachable, migrations are pending, or the configuration is invalid (with the problems listed). A deploy whose configuration is wrong therefore fails its health check instead of going live.
7. **Create a brain** (single-user mode; in accounts mode each account gets `main` at its first sign-in). `curl -X POST https://<domain>/api/brains -H "Authorization: Bearer $TOKEN" -H 'X-Somememos-Protocol: 2' -H 'Content-Type: application/json' -d '{"id":"main"}'`. Pass `"config": { "roles": { ... } }` to use folder roles other than the default layout; clients must use the same roles.

8. **Domain port.** Railway sets `PORT` itself (8080 on the first deploy), overriding the Dockerfile's 3000. A generated domain must target the port the start log reports (`Listening on http://0.0.0.0:<port>`), or it answers 502 while the health check passes.
9. **Deploy after CI.** In the service's settings, connect the repository's `main` branch and turn on **Wait for CI**. A push to `main` then deploys only once its GitHub Actions run has passed; a failed run deploys nothing.

Do not use the Railway CLI for any of this; the dashboard (or Railway's API) is enough, and GitHub is the control plane: merging to `main` is how a release ships. After a merge, check that `/api/health` reports the new version before calling it live.

The Postgres service runs the Postgres 16 image (`ghcr.io/railwayapp-templates/postgres-ssl:16`), the version CI tests against.

## Variables

| Variable | Required | Meaning |
|---|---|---|
| `DATABASE_URL` | for the API | `postgres://…` URL of the server's database. Unset: the app serves the offline web app and the API answers 503. |
| `SOMEMEMOS_DATA_DIR` | with `DATABASE_URL` | Absolute path of the directory holding the brains' repositories; on a persistent volume. |
| `SOMEMEMOS_TOKEN` | single-user mode, with `DATABASE_URL` | Bearer token(s), comma-separated. Each is a raw token of at least 24 characters, or `sha256:<64 hex digits>`, the SHA-256 of one, so the raw token need not be stored in the environment. Ignored in accounts mode (the start-up log says so). |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | for accounts mode | The Google OAuth client ([below](#accounts-mode-sign-in-with-google)). Both set: accounts mode. Neither: single-user mode. One alone: the configuration is invalid. |
| `SOMEMEMOS_ALLOWED_EMAILS` | no | Accounts mode: comma-separated addresses; only they can sign in, and only their accounts' sessions and tokens are accepted (taking an address off cuts its account off at the next deploy; its data stays). Unset: anyone with a Google account. |
| `SOMEMEMOS_OWNER_EMAIL` | no | Accounts mode: the account with this verified address adopts the brains a single-user server left. |
| `SOMEMEMOS_SESSION_MAX_DAYS` | no | Accounts mode: days a browser session lasts from sign-in, however much it is used (default 180). |
| `SOMEMEMOS_LIMIT_BRAINS` | no | Accounts mode: second brains per account (default 100). |
| `SOMEMEMOS_LIMIT_NOTES` | no | Accounts mode: notes with text per account, over all its brains (default 100000). |
| `SOMEMEMOS_LIMIT_NAME_RECORDS` | no | Accounts mode: accepted name records (creates, renames, moves, deletes) per account (default 1000000). |
| `SOMEMEMOS_LIMIT_BYTES` | no | Accounts mode: bytes of note text per account (default 5368709120, 5 GiB). |
| `SOMEMEMOS_LIMIT_EVENTS` | no | Accounts mode: stored events (reads, edits and the other events, not name records) per account, over all its brains (default 10000000). |
| `SOMEMEMOS_LIMIT_REQUESTS` | no | Accounts mode: API requests per minute per account (default 600). |
| `SOMEMEMOS_LIMIT_AUTH_REQUESTS` | no | Accounts mode: requests per minute per address to the sign-in and device endpoints, which need no credential (default 30). |
| `SOMEMEMOS_OIDC_ISSUER` | **tests only** | Replaces Google's issuer with another OpenID Connect issuer (a local stub). Never set it in production. |
| `PORT` | no | The HTTP port; Railway sets it. The Dockerfile defaults to 3000. |
| `BODY_SIZE_LIMIT` | no | adapter-node's request size limit. The Dockerfile sets `34M`, since a sync request may carry up to 32 MiB. |
| `ADDRESS_HEADER`, `XFF_DEPTH`, `ORIGIN` | behind a proxy; required in accounts mode | adapter-node's proxy settings ([below](#behind-a-proxy)). In accounts mode the start-up log warns when `ADDRESS_HEADER` is unset. |
| `SOMEMEMOS_MAX_PAGE` | no | Mutations per sync response page (default 2000). |

To make a token and its hashed form:

```sh
TOKEN=$(openssl rand -base64 33 | tr -d '/+=')
printf 'sha256:%s\n' "$(printf %s "$TOKEN" | sha256sum | cut -d' ' -f1)"
```

Give clients `$TOKEN`; put the `sha256:…` line in `SOMEMEMOS_TOKEN`. The configuration is checked at start-up and every problem is logged; the API answers 503 until it is fixed.

## Behind a proxy

A host such as Railway puts a proxy in front of the server, so every connection the server accepts comes from the proxy. Two adapter-node settings make it see the request as the visitor sent it:

- **`ORIGIN=https://<your domain>`**: the public origin. Request URLs then carry `https` and your domain, which the server needs for the Google redirect address, for its same-origin checks (the scheme, host and port must all match the browser's `Origin`), for the `__Host-` cookie names and for `Strict-Transport-Security`. Without it, a browser's requests that change something are refused with 403 `cross-origin`.
- **`ADDRESS_HEADER`** (and **`XFF_DEPTH`** for `X-Forwarded-For`): where the visitor's address is. The server limits the sign-in endpoints per address, shows the address a device asked from on the approval page (to help spot a phishing request), and records where each client was last used. Without it, every visitor has the proxy's address: everyone shares one sign-in budget, so a stranger can use it up for everyone, and the approval page shows the proxy. In accounts mode the start-up log warns: `accounts mode without ADDRESS_HEADER: …`.

`XFF_DEPTH` is the number of trusted proxies in front of the server: adapter-node takes the address that many entries from the right of `X-Forwarded-For`. Too small and you get a proxy's address; too large and you get an entry the visitor can write themselves.

**On Railway** this project uses `ADDRESS_HEADER=X-Forwarded-For` and `XFF_DEPTH=1`, with `ORIGIN` set to the service's public domain. This guide cannot confirm how many proxies Railway puts in front of a service, so **check after deploying**: from a device on a network you know (a phone on mobile data, say), run `somememos login` and look at the "asked from" line of the approval page, or sign in and look at the Clients page's "last used from". It must be that device's public address. A private address (`10.…`, `100.64.…`, `172.16.…`) means `XFF_DEPTH` is too small, or the header is not the one the proxy sets; an address you can change by sending your own `X-Forwarded-For` header (`curl -H 'X-Forwarded-For: 192.0.2.1' https://<domain>/api/auth/device -X POST -H 'content-type: application/json' -d '{}'`, then look at the approval page for that code) means it is too large.

## Accounts mode: sign in with Google

In accounts mode people sign in with Google, each account has its own second brains, and agents use client tokens their owner approves ([server.md](server.md#accounts-mode) is the contract). It needs a Google OAuth client.

**Create the OAuth client** in the Google Cloud console, in a project of your own:

1. **Google Auth Platform → Branding** (the OAuth consent screen): an app name, a support address, and your site under authorized domains. The server asks only for `openid`, `email` and `profile`, which need no Google review.
2. **Audience:** *External*. While the app is in *Testing*, only the test users you list can sign in; publish it when other people should.
3. **Clients → Create client:** type *Web application*. Under **Authorized redirect URIs** add exactly `https://<site>/auth/google/callback` (your public domain; add `http://localhost:3000/auth/google/callback` too if you run it locally). No JavaScript origins are needed: the sign-in runs on the server.
4. Copy the client ID and secret into the service's variables as `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, and set `ORIGIN=https://<site>`: the server builds the redirect address from the request's origin, and it must match what Google has.

Optionally set `SOMEMEMOS_ALLOWED_EMAILS` for a private server, and `SOMEMEMOS_OWNER_EMAIL` (below). After the deploy, `/api/health` reports `"auth": { "mode": "accounts" }` and the start-up log says that `SOMEMEMOS_TOKEN` is not accepted.

**Switching a server from single-user to accounts mode.**

1. Back up the database and the volume as a pair (below), after every device has synced.
2. Set the Google variables (and `SOMEMEMOS_OWNER_EMAIL` to your Google address). You may leave `SOMEMEMOS_TOKEN` in place for now; it is ignored.
3. Deploy. Migrations 7 (`accounts`) and 8 (`accounts-review`) run at start-up: they give every existing brain a name (its id) and leave it without an account. `/api/health` reports `migration: { current: 8, expected: 8 }`.
4. Sign in at `https://<site>/auth/google`. If your verified address equals `SOMEMEMOS_OWNER_EMAIL`, your account adopts every brain without an account (unless it already has one of that name), keeping its history and repository. Without `SOMEMEMOS_OWNER_EMAIL`, those brains are unreachable in accounts mode: nobody can see or change them, but nothing is deleted. Adoption happens at each sign-in of that account, so the variable can also be set later.
5. Reconnect each device: the web app signs in instead of using the token, and each CLI runs `somememos login`. A copy keeps its notes and its own id.
6. Remove `SOMEMEMOS_TOKEN` from the variables.

**Back to single-user mode:** unset the Google variables and set `SOMEMEMOS_TOKEN`. The server then reaches only brains without an account; brains an account owns (including adopted ones) are unreachable until accounts mode is on again. Nothing is deleted.

**Limits.** Each account is limited to 100 second brains, 100,000 notes, 1,000,000 name records, 5 GiB of note text and 10,000,000 stored events over all its brains, and 600 API requests a minute; the sign-in endpoints allow 30 requests a minute per address. A request over a limit is refused whole and changes nothing. Change them with the `SOMEMEMOS_LIMIT_*` variables. Request rates are counted per server process, so with several processes the effective rate is that many times higher.

**Testing.** `SOMEMEMOS_OIDC_ISSUER` points the server at another issuer, such as the stub in `packages/server/src/oidc-stub.testing.ts` that the tests and the Playwright sync suite use. It is for tests only: never set it on a real server.

## Backups

Two things need backing up, and they must be restored as a pair.

- **The database:** Railway's managed Postgres backups.
- **The volume:** Railway volume backups (scheduled in the volume's settings), or a copy of each repository, for example `git -C /data/brains/<id> bundle create /somewhere/<id>.bundle --all` from a one-off command.

Restore a volume backup **at least as new as** the database backup. A repository ahead of the database is fine (the server resets it to the recorded commit and keeps the extra commits under a ref). A repository behind the database is missing commits the database refers to: requests for that brain then fail with a clear error instead of guessing.

The event log is the brain's original data; the index and scores can always be rebuilt from it and the notes. A user's own export (the markdown plus `events.jsonl`) is a third copy.

## Upgrading a deployed server to 0.7 (identity by id)

Version 0.7 stores every note under a permanent id, with names in a name table (see [concepts.md](concepts.md#identity-ids-and-names)). The upgrade changes the database schema and, brain by brain, the data, so take it deliberately.

**Back up first, as a pair.** Take a database backup and a volume backup (or a `git bundle` of each brain's repository, as above) after the old server stopped accepting writes, so the two match. Before the upgrade, have every device sync, and export the event log (`somememos export`, or More → Export events.jsonl in the web app) from any device that cannot sync. The conversion keeps the version 1 history in git and the version 1 rows aside in the database, but a backup taken before it is the only way back to 0.6.

**What happens when the new version starts.**

1. **Migration 6** (`identity`) runs at start-up. It marks every existing brain as log format 1, adds name entries to the event log, keys change records and note versions by id, and moves the version 1 tables aside (`content_v1`, `note_versions_v1`). It deletes all derived data (the keyword index and scores), which every brain rebuilds from its event log. It takes seconds and is safe to run from several processes at once.
2. **Each brain converts on first use.** The first request for a version 1 brain converts it, under the brain's lock, in one transaction: every path that appears in its history gets an id, rename records become name records, the notes are rewritten in the repository as `<id>.md` with `names.json`, and `v1-paths.json` records the old paths so history before the conversion still reads. It is one commit by `server`, with one mutation number. The first request for a large brain is slow; later ones are not. A crash before the database commit leaves the brain in version 1, and the next request converts it again with the same ids. Files in a repository that no client could have sent (not markdown, or at a path sync refuses) are left where they are.
3. **Old clients are refused plainly.** Every `/api/brains…` request needs the header `X-Somememos-Protocol: 2`. A 0.6 web app or CLI gets 426 `protocol-mismatch` ("update somememos") and changes nothing. Update the CLI, and reload the web app (it then starts its sync again from the server, keeping its notes; a copy with changes it never sent is told to export them first).

After the upgrade, `/api/health` reports the new version and `migration: { current: 6, expected: 6 }`. Check one brain's titles and a note's history before calling it done.

## Running it locally

```sh
eval "$(packages/pg-store/scripts/dev-postgres.sh)"     # a throwaway Postgres 16
npm run build
DATABASE_URL="$SOMEMEMOS_TEST_DATABASE_URL" \
SOMEMEMOS_DATA_DIR="$(mktemp -d)" \
SOMEMEMOS_TOKEN=local-dev-token-0123456789abcdef \
ORIGIN=http://localhost:3000 \
BODY_SIZE_LIMIT=34M PORT=3000 node apps/web/build
curl localhost:3000/api/health                          # in another shell
packages/pg-store/scripts/stop-dev-postgres.sh          # after stopping the server; uses $SOMEMEMOS_DEV_PG_DIR
```

Without `ORIGIN`, adapter-node assumes HTTPS, so the public blog pages' canonical and feed links say `https://` even over plain HTTP. [server.md](server.md) describes the API and blogs.

Never put a data directory that holds a real brain inside this checkout: this repository is public.
