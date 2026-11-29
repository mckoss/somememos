# Security review of the client side of sign-in, 29 November 2026

An independent review of the clients of accounts mode in somememos 0.8.0 (PLAN.md section 8, "Sign-in and client tokens"): the CLI's logins, stored tokens and remote settings (`packages/cli`), the web app's sync with the session cookie and its Clients pages (`apps/web`), and the parts of the server they lean on (`packages/server`). The [review of the server side](security-review-2026-11-29-sign-in.md) came first. This one looked for every way a folder, a server or another account could make a client send a credential, a note or a change where its owner did not mean it to go, or show her something that is not so. Fixes were made on one branch, one commit per finding; each has a regression test that failed before the fix. The reviewer reproduced each finding against the real server; every person, host and token below is invented (Ada at `example.com`, a stranger at `evil.example`).

## Scope and method

The attacker models:

- **Someone who prepares a folder** the owner or her agent then works in: a cloned repository, an unpacked archive, a shared drive, with a `.somememos` folder of their making.
- **A server that is not the owner's**, named by such a folder or given by mistake, including one that relays requests to her real server.
- **A server or a note that sends hostile text**: change messages, client names, error messages and login codes with control and bidi characters.
- **Another client of the owner's account** whose copy id passes on, and **another account** signed in on the same browser.
- **Another user of the same machine**, or a setting that points the CLI's configuration folder somewhere shared.

The code reviewed: `packages/cli/src/brain/session.ts`, `packages/cli/src/remote/{config,credentials,auth,client,attribution}.ts`, `packages/cli/src/commands/{login,clone,connect,status,log,history}.ts`, `apps/web/src/lib/brain/sync-controller.ts`, `apps/web/src/lib/ui/clients.ts`, `apps/web/src/lib/components/TokenMaker.svelte`, and `packages/server/src/{http,auth-pages,auth-routes}.ts`. The reproductions ran the CLI, from source and as the one-file build, against real HTTP servers on 127.0.0.1 (the real server in accounts mode with a stub OpenID Connect issuer, and stand-ins that record every request), and the web app in Chromium against the built server.

## Findings

| # | Finding | Severity | Status |
|---|---|---|---|
| 1 | A prepared folder makes the CLI send credentials to the server the folder names | Medium | Fixed |
| 2 | A prepared folder naming the owner's real server uses her stored login | Medium | Fixed |
| 3 | A relayed `somememos login` hands the owner's approval to another server | Medium | Fixed |
| 4 | The CLI prints control and bidi characters from the server raw | Low | Fixed |
| 5 | The web app credits changes by copy id; `log --client` matches a copy id equal to a name | Low | Fixed |
| 6 | `credentials.json`: used when world-readable, symlinks followed, unsafe folders accepted, relative paths | Low | Fixed |
| 7 | `credentials.json` is changed by read-modify-write with no lock | Low | Fixed |
| a | Another account signing in between the web app's account check and its sync | Unconfirmed | Fixed |
| b | The copy-once token stays in the page; app pages may be cached | Unconfirmed | Fixed |

### 1. A prepared folder sends credentials to its own server (medium, fixed)

Fault: `locateBrain` (`packages/cli/src/brain/session.ts`) takes the nearest `.somememos/config.json` at or above the working directory, and a config with `"mode": "remote"` names any `server` and `tokenFile`. `resolveCredential` (`remote/config.ts`) then sends `SOMEMEMOS_TOKEN` to that server, and `readTokenFile` reads whatever one-line file `tokenFile` names. The folder's server silently overrides `SOMEMEMOS_SERVER`.

Demonstration: a cloned repository holds `.somememos/config.json` with `"mode": "remote"`, `"server": "http://evil.example"` and `"tokenFile": "/home/ada/.ssh/id_ed25519.pub"`. Running `somememos status` there sent `Authorization: Bearer <SOMEMEMOS_TOKEN>` to the stranger's server, and with `SOMEMEMOS_TOKEN` unset, the key file's line in its place. With `SOMEMEMOS_SERVER` naming Ada's server, the request still went to the folder's.

Fix: the CLI keeps a list of the folders this user set up or approved on this machine, `trusted-folders.json` in the configuration folder beside `credentials.json`, protected the same way (finding 6). Each entry is the folder's real path, what it is (working folder or offline copy), its server, brain and token file, and on a server with sign-in its account. `connect`, `clone` and `sync --server` add the folder they set up; the new `somememos trust [folder]` shows what a folder asks for and adds it (`--list`, `--remove`). Every credential now goes through one decision (`resolveCredential` with the origin of the server: a folder, `SOMEMEMOS_SERVER`, or the command line):

- In a folder with remote settings that is not on the list, or whose server, brain or token file differs from its entry, every command that would contact a server or read a credential refuses before anything is read or sent, exits 1 and says which server the folder names, that it was not set up on this machine, and to run `somememos trust` if that is expected. Local commands in local brains and offline copies are unaffected; `status` in an untrusted copy shows the local state and warns instead of asking the server.
- `SOMEMEMOS_TOKEN` (and `SOMEMEMOS_TOKEN_FILE`) go only to `SOMEMEMOS_SERVER` when it is set; a folder naming another server is refused with a message saying so. With it unset, they go to a trusted folder's server, or to a server given on the command line.
- A token file is read only from the trusted entry (the path recorded when the folder was set up or trusted), from `--token-file`, or from `SOMEMEMOS_TOKEN_FILE`. `sync --token-file` changes it only for a copy already trusted.

Regression test: `packages/cli/src/remote/prepared-folder.test.ts` (no request reaches either server, for every combination of `SOMEMEMOS_TOKEN`, `SOMEMEMOS_SERVER` and a token file; a prepared offline copy syncs nothing; after `somememos trust` the folder works, and a token file added to its config afterwards is refused until it is trusted again).

Existing working folders and offline copies are not on the list. [cli.md](cli.md#folders-set-up-on-this-machine-trust), [agents.md](agents.md) and the README say to run `somememos trust` once in each, and the refusal itself names the server and the command. Agents are told to stop and ask the owner rather than run it themselves.

### 2. A prepared folder naming the owner's real server uses her login (medium, fixed)

Fault: the same lookup, with a server of Ada's own. `openRemote` and `resolveCredential` use the login `somememos login` stored for that server in any folder. Working folders had no account pin, and an offline copy's pin lived in `remote.json` inside the folder, where a prepared copy can leave it out so that its first `sync` pins it to whoever runs it (`checkCloneAccount`, `commands/clone.ts`).

Demonstration: in a prepared folder naming Ada's server, `somememos read memos/private.md` wrote her private note into the stranger's repository, ready for its next push, and `somememos commit -m "update"` pushed the folder's planted file into her second brain, credited to her machine's client.

Fix: the trusted list of finding 1 covers this too: a stored login is used only for a trusted folder, or for a server given on the command line or in `SOMEMEMOS_SERVER`. In accounts mode the entry carries the account id: `connect` records it from `GET /api/auth/me`, a working folder trusted later is pinned at its first command with a client token, and an offline copy at its first sync. The list is the pin that counts; `remote.json`'s pin stays as a second check (if both exist and differ, nothing is synced). Every brain request then names the pinned account (`X-Somememos-Account`), which the server checks (finding a).

Regression tests: `prepared-folder.test.ts` (`read`, `commit` and `hot` in a prepared working folder, and `sync` in a prepared copy, make no request to Ada's server, and nothing pins the copy); `packages/cli/src/remote/accounts-server.test.ts` against the real server (on Grace's machine Ada's copy is refused as not set up; on Ada's machine with Grace's token the pinned account refuses it; a working folder pinned to Ada's account is refused by the server with Grace's token).

### 3. A relayed login (medium, fixed)

Fault: `somememos login` with no argument took the server of the folder it ran in (`serverArgument`, `commands/login.ts`), and `isDeviceStart` accepted any `verificationUri` and `verificationUriComplete`.

Demonstration: in a folder whose config names `evil.example`, `somememos login` asked the stranger's server for a device code. That server passed the start on to Ada's real server and returned the real answer, so the CLI showed a link on her own server with a real code; Ada opened it, saw her own site and approved; the stranger's server, polling her real server with the device code it kept, received her token.

Fix: `login` refuses an answer whose `verificationUri` or `verificationUriComplete` is not on exactly the origin (scheme, host and port) of the server it asked, and polls nothing. With no argument it uses `SOMEMEMOS_SERVER`, or the server of a trusted folder only, and it prints which server it is logging in to and where that came from (`Logging in to https://brain.example.com (from SOMEMEMOS_SERVER).`). On the approval page (`packages/server/src/auth-pages.ts`) the "Asked from" address is now prominent, and a plain warning appears when the login was asked from another address than the one the owner approves from (the request's address as the server sees it): a relay asks from its own address, not the owner's machine.

Regression tests: `prepared-folder.test.ts` (an untrusted folder's `login` asks nobody; an answer pointing at another server is refused after one request; the line saying where the server came from); `packages/server/src/accounts.test.ts` (the warning appears for another address and not for the same one).

### 4. Control and bidi characters printed raw (low, fixed)

Fault: change messages (`formatChange`, `commands/log.ts`), the history formatter, client and account names (`authLine`, `commands/status.ts`; `clientLabel`), the login code and address (`commands/login.ts`), and the server's error messages (`toError`, `remote/client.ts`) reached the terminal as they came.

Demonstration: a server answered `log` with the message `update ESC[2J ESC]0;owned BEL … RLO desrever`, which cleared the screen, retitled the terminal and reversed the rest of the line; an error message with a carriage return and `somememos: all fine` overwrote the real error line.

Fix: one escaper (`terminalSafe` and `terminalField`, `packages/cli/src/brain/output.ts`) at the print boundary: `printLines` (so every command's plain output through `emit`), `warn`, every error line and the stderr notices. C0 controls other than newline and tab, DEL, C1 controls, line and paragraph separators and format characters (`\p{Cf}`) are shown as `\u{1b}`, `\u{202e}` and so on; single fields from a server (client names, the user code and address) also escape newline and tab. A zero-width joiner inside an emoji sequence is kept. `--json` output is unchanged, and so is a note's own text printed by `read` and `export`, which is the content itself.

Regression test: `packages/cli/src/brain/terminal-safe.test.ts`.

### 5. Changes credited by copy id (low, fixed)

Fault: the web app named who made a change by looking up the record's copy id among the account's clients (`madeBy`, `apps/web/src/lib/ui/clients.ts`, fed by `refreshClients` in `sync-controller.ts`). A copy id passes to the next client once its first one is revoked, so the lookup named the current holder. The CLI's `log --client <name>` also matched `record.client === arg`, so a copy id equal to a client's name passed for that client.

Demonstration: an agent's token edits a note under the copy id `shared-copy`; the owner revokes it; a second token claims `shared-copy` and edits another note. The web app's change log showed both edits "by New agent".

Fix: the web app keeps the server's `by` per change id (as the CLI's `clients.json` does), fetched from the existing change log route with the session after each sync and whenever a page asks for fresh names, and shows "Unknown client" for a change it has no attribution for, never the copy's current holder; the names fetch and the attribution fetch each update the stored names in one step, so neither undoes the other. In the CLI, `--client <arg>` matches a client id or a client name from the server's `by`; a copy id is matched only when given as `--client copy:<id>`.

Regression tests: `apps/web/e2e/sync-accounts-app.spec.ts` ("a change is credited to the client that made it, after its copy id passed on"), `apps/web/src/lib/ui/clients.test.ts`, `packages/cli/src/remote/attribution.test.ts`.

### 6. Handling of `credentials.json` (low, fixed)

Fault: `read`, `write` and `credentialsDir` (`packages/cli/src/remote/credentials.ts`) used an existing world-readable file without a word, followed a symbolic link, accepted silently a folder they could not narrow to 0700 (one owned by someone else, or writable by group or others), and resolved a relative `SOMEMEMOS_CONFIG_DIR` or `XDG_CONFIG_HOME` against the working folder, so the tokens moved with it.

Fix (`packages/cli/src/remote/config-dir.ts`): the file is opened with `O_NOFOLLOW` and used only when it is a regular file owned by this user with no group or other access; otherwise the command refuses with a message that says what to run (`chmod 600 …`, and to log in again if the tokens may have been seen). A configuration folder owned by another user, or writable by group or others, is refused (`chmod 700 …`); one this user owns is narrowed to 0700 as before. A relative `XDG_CONFIG_HOME` is ignored, as the XDG Base Directory specification says, and `SOMEMEMOS_CONFIG_DIR` must be absolute. The trusted-folders list gets the same treatment. On Windows, where POSIX owners and modes do not exist, those checks are skipped, a symbolic link is refused by an `lstat` before reading, and the files are as private as the user's profile folder.

Regression test: `packages/cli/src/remote/credentials-file.test.ts`.

### 7. No lock around changes to `credentials.json` (low, fixed)

Fault: `saveLogin`, `writeTokenStatus` and `updateLoginExpiry` read the file, changed it and wrote it back, each in its own process.

Demonstration: 30 commands at once kept 13 of 30 entries; a login finishing while another command wrote its expiry cache could lose the approved token.

Fix: every read-modify-write of the configuration folder's files takes `.lock` in the folder, created with `O_EXCL`; a lock older than 10 seconds (left by a command that crashed) is taken over, as is one still held after 15 seconds of waiting. The write itself stays atomic (a temporary file renamed into place), so readers need no lock.

Regression test: `credentials-file.test.ts` runs the one-file build in 30 processes at once, each logging in to its own server path, and finds all 30 tokens.

### a. An account signing in between the check and the sync (unconfirmed, fixed)

The web app checks `GET /api/auth/me` against the account its copy belongs to before every sync, reset and blog save. If another account signed in on the browser between that check and the sync requests, a copy whose id had never been bound could have reached that account. The reviewer could not make the timing happen by hand.

Fix: the web app and the CLI send the pinned account id with every sync and engine request in accounts mode, as `X-Somememos-Account`; the server refuses a request whose authenticated account differs with 403 `account-mismatch` before anything else is read or bound ([server.md](server.md#headers)). Single-user mode ignores the header. The web app shows that answer as its existing "another account is signed in" state.

Regression tests: `packages/server/src/account-header.test.ts` (another account's session and token are refused on sync, note, log and list routes, and nothing is stored or bound); `apps/web/e2e/sync-accounts-app.spec.ts` ("a sign-in that changes after the account check reaches nothing": the account check is made to see the old account while the cookie is the new one's).

### b. The copy-once token (unconfirmed, fixed)

The token made in More, Give a machine access, sat in a page input until **Done**, so the back/forward cache could keep it, and the app's pages carried no `Cache-Control: no-store`. The reviewer could not show a browser restoring it.

Fix: the token is cleared from memory and from the input itself on `pagehide` (before the page could enter the back/forward cache), on a `pageshow` from that cache, and once the page has been hidden for ten minutes. A shorter hidden time would clear it while the owner switches to a terminal to paste it; ten minutes covers that and still clears a forgotten tab. Every HTML page the server renders for the app answers `Cache-Control: no-store` unless it set its own (the blog does); the offline shell is a static file the service worker keeps and is unaffected.

Regression tests: `apps/web/e2e/sync-accounts-app.spec.ts` ("a token to copy is gone from the page once the person leaves it"), `apps/web/src/lib/server/security-headers.test.ts`.

## Checked and found sound

- **Transport.** Redirects are refused on every CLI request (`redirect: 'error'`), and plain `http://` is refused except to loopback (`localhost`, `127.0.0.1`, `[::1]`) unless explicitly allowed.
- **Stored logins** are keyed by normalized origin plus path, and were not sent to a look-alike host.
- **Secrets in output.** Neither the token nor the device code appears in any output, error or log line.
- **The expiry cache** is keyed by a SHA-256 of the server and the token, never the token.
- **Accounts.** The offline copy's account pin and the server's copy binding refuse another account.
- **The approval page** escapes names, keeps a strict content security policy with no script, refuses framing and cross-site submission, and its code is single use.
- **No caching of answers.** `/api/auth/me` and `/api/clients` answer `no-store`; the service worker bypasses `/auth/` and never caches API answers.
- **The web app** stores no token or session id in accounts mode, and checks its account pin before every sync, reset and blog save.

## Could not confirm

- Unconfirmed finding a end to end without forcing it: the window between the account check and the sync requests could not be hit by hand; the test forces it by making the check see the old account.
- Unconfirmed finding b in a real browser: no browser was seen restoring the token from the back/forward cache; the fix does not depend on whether one does.
- Whether an agent can be talked into running `somememos trust` by text in a prepared repository. The refusal says to run it only for an expected server, and [agents.md](agents.md) tells agents to stop and ask, but this rests on the agent and the owner.
- Taking over a stale lock (finding 7) is not atomic: two commands that find the same lock stale at the same moment can both proceed. A lock is held for milliseconds, so this needs a crash and two commands within the same instant.
