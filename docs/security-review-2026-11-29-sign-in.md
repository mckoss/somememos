# Security review of sign-in, 29 November 2026

An independent review of the server's accounts mode (PLAN.md section 8, "Sign-in and client tokens": Google sign-in, sessions, client tokens, device approval, copies and limits per account), reviewed on the integration branch before release, against the single-user server it replaces. It looked for every way one account could reach, spend or disturb another's second brains, and every way a stranger could get in, fill the server or get in the owner's way. Fixes were made on the same branch; each has a regression test that failed before the fix (`packages/server/src/signin-review.test.ts` and `limits.test.ts`). Nothing was tested against a deployed server or a real Google account; every example below is invented (Ada, Grace and Eve at `example.com`).

## Scope and method

The attacker models:

- **Anyone on the internet**, with no account: the sign-in pages, the device endpoints and the health check.
- **A signed-in stranger** with an account of their own on a server that lets anyone sign in: after other accounts' data, or after filling the server.
- **A former invitee** of a private server (`SOMEMEMOS_ALLOWED_EMAILS`), taken off the list.
- **A holder of one client token** of an account (a compromised agent or device), after the account's other clients.
- **Someone phishing the owner**: a link that starts a sign-in or a device approval.

The code reviewed is `packages/server/src`: `auth.ts`, `auth-routes.ts`, `auth-pages.ts`, `accounts.ts`, `oidc.ts`, `brains.ts` (limits), `http.ts` (the handler) and migration 7 in pg-store. The reviewer's reproductions ran against the app in accounts mode with a stub OpenID Connect issuer (`oidc-stub.testing.ts`), a throwaway Postgres and temporary repositories.

## Findings

| # | Finding | Severity | Status |
|---|---|---|---|
| 1 | A write refused with `limit-exceeded` stayed on disk for good, pinned by an "unrecorded" ref | Medium | Fixed |
| 2 | Removing an address from `SOMEMEMOS_ALLOWED_EMAILS` ended neither its sessions nor its tokens | Medium | Fixed (account suspension not built) |
| 3 | Any client of an account can take over a copy id that is unbound or whose client ended, and lock the real device out | Low | Accepted; the owner can now see and undo it |
| 4 | The per-address limit on sign-in endpoints became one shared budget when the client address was not configured | Low | Fixed (warning, separate counts, deploy guide) |
| 5 | Limits were checked under each brain's own lock, so concurrent writes to different brains went over them | Low | Fixed |
| 6 | The session cookie had no `__Host-` prefix | Low | Fixed |
| 7 | A copy id was not pinned to an account: one offline copy synced into whichever account was signed in | Low | Fixed on the server; clients pin the account |
| 8 | A `return` path outside Latin-1 made sign-in fail with 500 after a session row was created | Low | Fixed |
| 9 | Machine and client names kept bidi overrides and zero-width characters | Low | Fixed |
| 10 | The same-site check compared hosts, not origins | Info | Fixed |
| 11 | Events were not counted by any limit | Info | Fixed |

### 1. A refused write stayed on disk (medium, fixed)

`BrainService.withBrainAt` committed a request's change set to git, then measured the account's usage and threw 403 `limit-exceeded`. The rollback called `BrainRepo.recover`, which keeps any commit the database never recorded under `refs/somememos/unrecorded/<sha>` (meant for a crash between the git commit and the database commit). That ref pinned every blob, so `git gc` never freed them, while the response said "nothing was changed". Demonstration: with a 100 KB bytes limit, 20 `PUT`s of about 450 KB of random text each all answered 403, the repository grew from 124 KiB to 7,244 KiB (6,428 KiB after `git gc --prune=now`), and 20 refs were left. One sync request may carry 32 MiB and an account may send 600 requests a minute, so a stranger with an account could fill the disk far past the bytes limit.

Fix: the limits are checked before each commit's files are staged (`git add` is what writes blobs), from the sizes the working tree is about to store and the name records accepted so far, and again before the database commit. A request the server refuses itself (an `HttpError`, `BrainError` or engine error answered in the 400s) is put back without keeping an unrecorded ref; only a failure (a crash, a database error) keeps one. The reproduction now leaves no ref and the repository grows by 4 KiB (the index file) over 20 refused writes; the regression test sends 10 refused writes of 270 KB and allows less than 64 KiB of growth.

Unreferenced objects are not pruned. `git prune` walks every object of the repository, which is too costly to run for each refused request (and an account can send 600 a minute); with the check before `git add`, a write refused at a limit writes no object at all, and the rare refusal after a commit in the same request leaves objects that git's own `gc --auto` expires.

### 2. Taking someone off the allowed list did not cut them off (medium, fixed)

Only the sign-in callback checked `SOMEMEMOS_ALLOWED_EMAILS`, and sessions had no absolute lifetime. Demonstration: Ada signs in and approves a token; the server restarts on the same database with only Grace on the list. A new sign-in by Ada is refused (403), but her session and token still work and her session can make new tokens: `{"newSignIn":403,"oldSession":200,"oldToken":200,"mintsNewToken":201}`.

Fix: the accounts authorizer checks the list on every request, by session or token alike, against the address the account last signed in with. An account taken off the list gets 401 `unauthorized` at once (`/api/auth/me` says signed out, the approval page sends it to a sign-in that refuses it); its data stays, and putting the address back restores its access. Sessions now also end **180 days after sign-in** however much they are used (`SOMEMEMOS_SESSION_MAX_DAYS`), beside the 30 days without use, and the session cookie's `Max-Age` is that lifetime. There is still no way to suspend one account while its address stays allowed (see Not built).

### 3. Copy-id takeover (low, accepted)

`Accounts.bindCopies` lets the first client that names a copy id claim it, and passes on an id whose client was revoked, expired or signed out. Copy ids are visible in sync responses, and nothing adopted from the single-user era is bound yet. Demonstration: after adoption, an agent's token pulls the brain, sees the laptop's copy id `ada-laptop` among the records, and claims it; the laptop, re-approved, then gets 403 `client-mismatch`.

Accepted, not redesigned. A client that can do this can already read and write every note of the account, so locking a device out gains it little, and the owner undoes it by revoking that client: the copy id then passes to the next client that uses it. To make that possible, each entry of `GET /api/clients` now lists the copy ids the client holds (`copies`), and [server.md](server.md#clients-and-copies) describes the behaviour and the remedy. Binding a copy id at approval or sign-in, as the reviewer suggested, is left for later.

### 4. One shared sign-in budget behind a proxy (low, fixed)

`AuthRoutes.admit` counts requests per client address. Without `ADDRESS_HEADER` (which the deploy guide only recommended), every visitor behind the host's proxy has the proxy's address. Demonstration: 31 `POST /api/auth/device` requests from one address, after which Ada cannot start a sign-in from it: `{"last":429,"signInStart":429}`. The "Asked from" line of the approval page, meant to help the owner spot a phishing request, then shows the proxy too.

Fix: in accounts mode the server logs a start-up warning when `ADDRESS_HEADER` is unset, saying that the rate limits and the "asked from" line will see the proxy. The sign-in callback and the owner's approval page are counted apart from the sign-in and device starts, so a flood of starts cannot stop a sign-in already under way. [deploy.md](deploy.md#behind-a-proxy) now says what to set behind any proxy, and, for Railway, what this project uses and how to check it, since the guide cannot confirm how many proxies Railway puts in front of a service. Counting per IPv6 /64 was not done.

### 5. A limit race across brains (low, fixed)

`measure` summed the account's usage over all its brains while holding only the one brain's lock. Demonstration: with a notes limit of 1, a note written to each of six brains at once: `{"limit":1,"accepted":2,"notesStored":2}`.

Fix: a limit check that finds something grown takes an advisory lock per account (`somememos-account:<id>`), held until the transaction ends. The other brains' usage it reads is then committed and cannot change before this request commits, so measuring and committing are one step per account. Locks are always taken brain first, account second, so two requests cannot wait on each other. The regression test writes ten brains at once and accepts exactly one.

### 6. No `__Host-` prefix (low, fixed)

The session cookie was `somememos_session=…; Path=/; HttpOnly; SameSite=Lax; Secure`, and the sign-in cookie had `Path=/auth/google`. A sibling subdomain, or a plain-http answer before the browser knew to use https, could plant a session cookie: that signs the victim in to the attacker's account, which then feeds finding 7.

Fix: over https the cookies are `__Host-somememos_session` and `__Host-somememos_signin`, both `Path=/; Secure` with no `Domain`, which a browser accepts only from this host over https. The plain names stay on plain-http `localhost` (tests) and are never read over https. In accounts mode every https answer of the API and the sign-in pages carries `Strict-Transport-Security: max-age=31536000` (not for subdomains, which are not the server's to promise). A request that carries the session cookie more than once is refused with 400 `duplicate-cookie`.

### 7. Copies not pinned to an account (low, fixed on the server)

`client_copies` was keyed by account and copy id, and every account has a brain named `main`. Demonstration (server side): the copy `web-copy-1` syncs a read event into Ada's `main`, then, signed in as Eve, into Eve's: `{"ada":200,"eve":200}`. A browser whose session changed account would merge one person's offline copy into another's brain.

Fix: migration 8 makes the copy id the table's key, so a copy id belongs to one account on the whole server. Another account naming it, in a sync request or `X-Somememos-Client`, gets the same 403 `client-mismatch` as another client of one's own account, with the same message, revealing nothing about the other account; it stays refused after the holding client ends. Within one account a copy id still passes on as before. The client side, done separately in the same release, has the web app and the CLI store the account id from `GET /api/auth/me` with each copy and refuse to sync it into another account.

### 8. A return path outside Latin-1 (low, fixed)

`safeReturn` allowed any path on the site. In the callback, `headers.set('location', …)` threw for a character outside Latin-1, after `openSession` had already stored a session. Demonstration: a sign-in started with `return=/notes/café-✓` answered 500 with no cookie, and left a session row and an "active" browser client: `{"status":500,"sessionCookie":null,"sessionRows":1}`.

Fix: `safeReturn` percent-encodes everything outside printable ASCII (`/notes/café-✓` becomes `/notes/caf%C3%A9-%E2%9C%93`) and refuses control characters (C1 included), backslashes and text that cannot be encoded (a lone surrogate). The callback makes its redirect's headers, and checks the stored return path again, before it stores anything, so a bad header can never leave a session behind.

### 9. Bidi and zero-width characters in names (low, fixed)

`cleanClientName` removed only C0 controls and DEL. Demonstration: a device started with the machine name `ada-laptop`, a zero-width space, a space, a right-to-left override and `evil-box` reached the approval page unchanged, where the override reverses what follows it.

Fix: names lose every format character (`\p{Cf}`: bidi overrides and isolates, zero-width characters, the byte-order mark, soft hyphens), C1 control, line and paragraph separator, private-use and unassigned code point and blank filler, wherever a name enters: device start, approval, rename and a token copied from Settings. An approved name that cleans to nothing takes the machine's name, and the "Approved" page shows the cleaned name. The approval page's restyle, a separate change, also shows names in `<bdi>`.

### 10. Host-only same-site check (info, fixed)

`sameSite()` and the handler's global check compared hosts, so `Origin: http://site` passed for a request to `https://site`. Demonstration: a session-cookie `POST /api/clients` that way answered 201. In deployment SvelteKit's own check and the preflight that JSON needs both stopped it, but the server package mounted on its own did not.

Fix: in accounts mode both compare the whole origin (scheme, host and port); `null` and anything that is not an origin are refused. A single-user server keeps its host comparison, so it behaves exactly as before. Behind a proxy this needs `ORIGIN` set, which the deploy guide already required and now says why.

### 11. Events were unlimited (info, fixed)

Demonstration: an account with every other limit used up stored 20,000 read events about notes that do not exist in one sync: `{"status":200,"eventRows":20000}`. At 600 requests a minute that is up to 12 million rows a minute per account.

Fix: each account brain records its stored events (`usage_events`, name records being counted apart), and a request that would take the account over `SOMEMEMOS_LIMIT_EVENTS` (default 10,000,000) is refused with `limit-exceeded`, checked like the other limits (before the git commit, under the account's lock). A duplicate event stores nothing, so it never counts. Events about notes the server has not seen are still accepted: sync order can deliver them before the note.

## Checked and found sound

- **Ownership on every route.** The cross-account property test passes; another account's client ids get 404 on rename, renew and revoke; repository directories use the generated `b_…` key; the names cache is keyed by brain key.
- **Mode switching.** The environment token gets 401 in accounts mode, and in single-user mode the owner reaches no account's brains. Adoption needs a verified address.
- **OpenID Connect.** State, nonce and PKCE verifier are stored hashed, used once and expire after 10 minutes (a replayed callback gets 400). The state must match the sign-in cookie, so sign-in CSRF is blocked. The ID token's issuer, audience, expiry, nonce and signature are checked. Accounts are identified by `sub`, `email_verified` must be the boolean `true`, and no Google token is stored.
- **Sessions and tokens.** 256-bit secrets stored as SHA-256 and shown once; expiry and the idle timeout work; a request with a token is judged by the token alone (a bad token with a good cookie gets 401); tokens cannot use the clients API (403); sign-out revokes the browser client.
- **CSRF.** A missing `Origin`, `Origin: null` and `Sec-Fetch-Site: same-site` are all refused.
- **Open redirect.** `safeReturn` sends every bypass tried (`//host`, `/\host`, `\\host`, a scheme, tabs and newlines, a leading space) to `/`.
- **Device flow.** The approval page cannot be framed, has no script and is fully escaped; the user code is single use; the token is made only when the CLI polls.
- **Attribution.** Records are attributed to the authenticated client and `id-taken` refusals behave as documented. Error messages name no server paths.

Strangers' blogs now share the app's origin, where every user's offline copy lives, so the blog's no-script rule now protects other accounts too.

## Could not confirm

- How much running several server processes multiplies the in-memory rate limits (the device-code guessing odds stay around one in a million per live code per 10 minutes).
- An end-to-end leak from a real web app for finding 7 (the web app had no sign-in UI yet).
- Planting the session cookie in real browsers for finding 6.
- Revoked tokens keeping access through requests already in flight (none found).
- Harm from the roughly 4 MB unauthenticated bodies the device endpoints accept.
- How many proxies Railway puts in front of a service, and so the right `XFF_DEPTH` there (finding 4): [deploy.md](deploy.md#behind-a-proxy) says how to check.

## Not built

- **Account suspension.** There is no way to shut one account out while its address stays allowed, or on a server that lets anyone sign in. Taking the address off `SOMEMEMOS_ALLOWED_EMAILS` (finding 2) is the only lever, and it needs a list.
- **Rate limits across processes.** Request rates (per account, and per address on the sign-in endpoints) are counted in memory per server process, so with several processes the effective rate is that many times higher, and a restart forgets them.
