# The somememos server

The server is where a brain lives when it is used from more than one place. It keeps each brain as a git repository on its disk (each note's text stored under its permanent id, and the names of notes and folders in `names.json`), plus an event log, change records, a keyword index and scores in Postgres. The web app syncs with it, the CLI uses it in remote mode, and it serves public blog pages for posts their author has published.

It is one Node process: the SvelteKit app in `apps/web`, which serves the web app itself, the JSON API under `/api`, and the public pages under `/blog`. Deploying it is described in [deploy.md](deploy.md).

## What it is and isn't

It is:

- **Single-user or accounts, by configuration.** Without a Google OAuth client configured, the server is single-user: access is one or more bearer tokens set in its environment, and anyone holding one can read and change every brain on it. With `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` set it runs in **accounts mode**: people sign in with Google, every second brain belongs to one account and is reachable only by it, and agents use client tokens their owner approved ([Accounts mode](#accounts-mode)).
- **The version store.** Every accepted change is a git commit in that brain's repository, with the change's message and the client that sent it. Notes can be listed by version and restored. A rename or move is a commit that changes only `names.json`.
- **An engine over HTTP.** Search, the activity lists, reading, saving, moving, links and the change log run on the server with the same code as the CLI and the web app, so results are identical everywhere.

It isn't:

- **A git server.** Clients never speak git to it; they send notes with content hashes over its own JSON protocol. A raw copy of a brain's repository is not a readable set of notes (files are named by id, and links inside them are by id); an export is.
- **A finished hosted service.** Accounts mode is new; account deletion, a data policy and an MCP endpoint are later milestones (PLAN.md section 10). One deployment exists, for the project itself ([deploy.md](deploy.md)).

Without `DATABASE_URL`, the same process still serves the offline web app, and the API answers 503.

## Running it locally

From a built checkout, with a throwaway Postgres (it needs the Postgres 16 server binaries installed, and runs the cluster as the `postgres` user when you are root):

```sh
eval "$(packages/pg-store/scripts/dev-postgres.sh)"     # prints export lines for a temporary cluster
npm run build
DATABASE_URL="$SOMEMEMOS_TEST_DATABASE_URL" \
SOMEMEMOS_DATA_DIR="$(mktemp -d)" \
SOMEMEMOS_TOKEN=local-dev-token-0123456789abcdef \
ORIGIN=http://localhost:3000 \
BODY_SIZE_LIMIT=34M PORT=3000 node apps/web/build
```

It prints `somememos <version>: database ready` and `Listening on http://0.0.0.0:3000`. Stop it with Ctrl-C, and the database with `packages/pg-store/scripts/stop-dev-postgres.sh` (it finds the cluster from `$SOMEMEMOS_DEV_PG_DIR`). Set `ORIGIN` locally too: without it the public pages' canonical and feed links say `https://`. Never put a data directory holding a real brain inside the checkout: the repository is public.

## How a brain is stored

- **Notes by id.** Each note with text is the file `<note id>.md` at the root of the brain's repository, holding its **stored form**: markdown whose `[[wiki-links]]` and `![[embeds]]` name their target by id (`[[id:n_4k2m…#Heading|label]]`). Ids are `n_` (notes), `f_` (folders) or `l_` (links: a second name for a note) and 16 lower-case Crockford base-32 characters; the root folder is `f_root`.
- **Names.** Every create, rename, move, retarget, delete and merge of a note, folder or link is a **name entry** in the event log, accepted with a mutation number. The name table is their replay. `names.json` in the repository is the table at each commit (one object per line, sorted by id: `{id, object, parent, name, target?}`, plus the aliases of merged ids), so history and the public blog can show the names as of any commit.
- **The mutation counter** numbers everything the server accepts: name entries, note versions, events and change records. A request's name entries always take smaller numbers than the texts that need them.
- **Version 1 brains** (stored by path, before 0.7). Migration 6 marks every brain that exists when it runs as log format 1. Each is converted the first time it is used, under the brain's lock, in a transaction of their own: every path in its history gets an id (derived from the data, so a retried conversion gives the same ids), rename records become name records, the files become `<id>.md` plus `names.json`, and `v1-paths.json` records the path each note had in the version 1 commits, so their history can still be read. Every version 1 event keeps its id and time and folds to the same scores, note by note; a note that is no longer in the tree becomes an unplaced note under its last name. The conversion is one commit by `server` with one mutation number, idempotent, and safe to interrupt (a crash before the database commit leaves the brain in version 1, and it is converted again, with the same ids). Files no client could have sent are left in place. Upgrading a deployed server: [deploy.md](deploy.md#upgrading-a-deployed-server-to-07-identity-by-id).
- **The server's names are cached per process**, per brain, and checked against the database on every use (the count, highest mutation and last id of accepted name entries), so two processes sharing one database stay correct; a request's additions are cached only once its transaction commits.

## The API

Every route is under `/api` and takes and returns JSON. The code is [packages/server/src/http.ts](../packages/server/src/http.ts); the wire shapes of sync and change sets are core's ([packages/core/src/sync/schema.ts](../packages/core/src/sync/schema.ts), types in `protocol.ts` and `batch.ts`), and the engine's results are core's types in [packages/core/src/engine/types.ts](../packages/core/src/engine/types.ts). Types below are written TypeScript-style; `?` means the field may be left out.

### Headers

| Header | Direction | Meaning |
|---|---|---|
| `Authorization: Bearer <token>` | request | Required on every route but `GET /api/health`: the environment token (single-user mode), or a client token (accounts mode, where a session cookie may be sent instead; see [Accounts mode](#accounts-mode)). |
| `X-Somememos-Protocol: 2` | request | Required on every `/api/brains…` request. Without it, or with another value, the server answers **426** `protocol-mismatch` (message: update somememos) before it reads the body or the token. |
| `X-Somememos-Client: <client id>` | request | Optional. The client the server's engine records events, name entries and change records under, and (single-user mode) authors git commits with. Letters, digits, `.`, `_`, `:` and `-`. Default `server` (accounts mode: the authenticated client's id). In accounts mode it must be a copy id of the authenticated client ([Clients and copies](#clients-and-copies)). |
| `X-Somememos-Account: <account id>` | request | Optional, accounts mode only. The account the copy making the request belongs to (the web app and the CLI send it with every `/api/brains…` request once they know it). When the authenticated account is another one, the server answers **403** `account-mismatch` before it reads anything else, so a copy never reaches an account that signed in after the client last checked. Single-user mode ignores it. |
| `Content-Type: application/json` | request | Required on every request with a body, and on `DELETE` (see below). |
| `X-Somememos-Protocol: 2` | response | On every API response. |
| `X-Somememos-Mutation: <n>` | response | On every response of the sync, names, changes, config and engine routes (everything under `/api/brains/{brain}/` but `blog…`): the brain's mutation number the response reflects (for a pure read, the snapshot it read; for a write, the counter after it). Not on errors. |

### Common rules

- **Errors** are `{"error": {"code", "message", "path"?}}` with a fitting status: 400 `invalid-request` (a body that is not a JSON object, or has a field the route does not know), 400 `invalid-argument` (a bad value), 400 `invalid-path`, 400 `invalid-json`, 401 `unauthorized`, 403 `excluded` (never naming the path), 403 `cross-origin`, 404 `not-found` / `brain-not-found`, 405 `method-not-allowed` (with an `allow` header), 409 `exists`, `cycle`, `not-empty`, `source-immutable`, `text-absent`, `since-ahead`, `config-changed`, `config-conflict`, 413 `too-large`, 415 `unsupported-media-type`, 422 `future-event` / `no-dated-pattern`, 426 `protocol-mismatch`, 429 `too-many-attempts` (with `retry-after`), 500 `repository` (the brain's stored history could not be read; the message never names a server path, the log has the detail), 503 `no-database` / `server-misconfigured`. Accounts mode adds the codes in [Errors in accounts mode](#errors-in-accounts-mode). A `path` is given only where the engine names one, never for an excluded path.
- **Inputs are checked strictly** before anything runs: every body, query string and path parameter has a schema. Only the first problem is reported, naming the field (`op 2, to: …`) but never repeating the refused value. Unknown query parameters are ignored; an empty one counts as not given; numbers are plain decimal integers.
- **Same origin only.** There are no CORS headers, and a request whose `Origin` names another host gets 403 (in accounts mode, another origin: the scheme, host and port must all match).
- **Failed tokens are throttled, never the right one:** after 20 failures from one address within 10 minutes (or once 200 have failed in all, for any address that has failed in that window), that address's requests are answered one per second and its failures get 429 with `Retry-After`.
- **`DELETE` needs `Content-Type: application/json`** (with no body) to get past the web server's cross-site form check; without it the web server answers a plain-text 403.
- **A note reference** `{ref}` (in a URL, or a `note`, `link`, `from` field) is a note **id** (`n_…`) or a brain-relative **path** (`memos/Idea.md`, the `.md` included; a link's path reaches its note). An object reference (`from` of a move, `folder`, `link`) may also be a folder path (`memos/projects`, no `.md`) or a folder or link id. Paths are normalized, NFC, with no `..`, no segment starting with `.`, at most 1024 bytes; notes are at most 2 MiB.
- **Visible text and `asOf`.** Every route but sync takes and returns **visible text**: links by name, as a person typed them (`[[Idea]]`, or `[[memos/Idea]]` when two notes share a name). Every `namesRevision` in a response body is the server's **mutation number** the text was rendered at (equal to `X-Somememos-Mutation`). Send it back as `asOf` with text you edited, so the server reads your links back against the names as they were then: a link typed before a rename still finds its note. Without `asOf`, text is read back at the current names. An `asOf` ahead of the brain's counter is 400 `invalid-argument`.
- **Hashes** (`hash`, `baseHash`, `currentHash`) are SHA-256 hex of the **stored form**, so a rename never changes a linking note's hash. `baseHash: null` means "create: the note must have no text"; leaving `baseHash` out overwrites.
- **Pure reads** (search, list, names, log, status, titles, dangling, links, folders, tree, history, versions, `GET diary`, and a note read or the guide with `record=false`) run without the brain's lock on one read-only snapshot, with note text from the commit the database recorded. Everything else is serialized per brain.

### Health

`GET /api/health` needs no token and no protocol header.

```
{ version: string, protocol: 2, status: 'ok' | 'migrations-pending' | 'database-unreachable' | 'misconfigured',
  database: { configured: boolean, connected?: boolean, migration?: { current, expected } }, problems?: string[],
  auth?: { mode: 'single' | 'accounts' } }
```

200 when the database is reachable and migrated (or there is no database: `database.configured: false`), 503 otherwise. `auth` is there whenever the database answered: `single` (the environment token) or `accounts` (sign-in and client tokens). It names no secret.

### Brains

| Route | Request | Response |
|---|---|---|
| `GET /api/brains` | | `{ brains: BrainInfo[] }`, `BrainInfo = { id, createdAt, mutation }` |
| `POST /api/brains` | `{ id, config? }` | 201 `BrainInfo`. `config` is a brain config without `clientId` (default layout when absent). 409 `brain-exists`, 400 `invalid-brain-id` / `invalid-config` |
| `GET /api/brains/{brain}` | | `BrainInfo & { config, configRevision }` |
| `GET /api/brains/{brain}/config` | | `{ revision, config }` (`sync.ConfigView`) |
| `PUT /api/brains/{brain}/config` | `{ baseRevision, config }` | `{ status: 'saved' \| 'unchanged', revision, config }`; 409 `config-conflict` with `error.config` and `error.revision` when `baseRevision` is stale |

A brain id is 1 to 63 lower-case letters, digits and dashes. It is the brain's **name**, unique per owner: in accounts mode every route resolves it within the authenticated account, so another account's brain of the same name answers exactly as a brain that does not exist (`404 brain-not-found`), and `POST /api/brains` answers `409 brain-exists` only for the account's own brains. Internally a brain has a key that rows and its repository directory use: a single-user brain's key is its name; a brain created for an account gets a generated key (`b_` and 26 characters), never derivable from a name.

### Sync (offline copies: the web app, `somememos clone`)

`POST /api/brains/{brain}/sync` is the whole sync protocol in one request (PLAN.md section 7, "Sync protocol, version 2"). Notes travel **in stored form, by id**; the copy holds the name table and renders locally. Requests up to 32 MiB.

Request (`sync.SyncRequest`, strict):

```
{ since: number,                      // the last mutation number this copy applied (0: none)
  client?: string,                    // the copy's client id: the client of its name entries
  configRevision?: number,            // the shared-config revision the copy has; stale → 409 config-changed, nothing applied
  config?: SharedConfig,              // a config change travelling with the ops (needs configRevision); applied first, in the same transaction
  ops?: SyncOp[],                     // the copy's queue, seq strictly increasing (at most 2000)
  events?: SyncEvent[],               // { id, kind: 'read'|'edit'|'mention', item: note id, time, client } (at most 20000)
  changes?: SyncChange[] }            // { id, time, client, message?, op?, notes?: note id[], conflictOf?: note id } (at most 5000)

SyncOp =
  | { seq, op: 'name',   id: entry id, time, record: NameRecord }   // never a 'merge'
  | { seq, op: 'write',  id: note id, baseHash: hash | null, text: stored form }
  | { seq, op: 'delete', id: note id, baseHash: hash }
NameRecord = { op: 'create'|'rename'|'move'|'retarget'|'delete'|'merge', id, object: 'note'|'folder'|'link',
               parent: folder id | null, name: string | null, target?: note id, into?: object id }
```

Response (`sync.SyncResponse`):

```
{ protocol: 2,
  mutation: number,                   // store as the next since
  more: boolean,                      // true: ask again with since = mutation
  results: SyncOpResult[],            // one per op, in request order, matched by seq
  names: SyncName[],                  // name entries with since < mutation ≤ response.mutation, in mutation order,
                                      //   this copy's own included (settle pending entries from it), excluded objects left out
  notes: SyncNote[],                  // { id, hash, text } | { id, deleted: true }: each note's state at the window's end
  events: SyncEvent[], changes: SyncChange[] }   // everything numbered in the window, from any client (this copy's own included)

SyncOpResult = { seq, status: 'applied' | 'duplicate' | 'conflict' | 'rejected', reason?, mutation?, name?,
                 mergedInto?, hash?, currentHash?, currentText? }
SyncName     = { mutation, id: entry id, time, client, record: NameRecord }   // the record the server applied
```

How each op is judged, in seq order, against the server's names (with the request's earlier records applied) and its notes. This is the reference model's rule set (`ModelSyncServer` in `packages/core/src/testing/sync-server.ts`); the server is tested to give the same results on generated requests:

| Op and case | Result |
|---|---|
| A `name` op whose entry id the server already accepted (a retry) | `duplicate`, with its `mutation` |
| A rename or move of an object another copy renamed or moved | `applied`: the later arrival wins |
| A rename or move to a name taken in that folder (case-insensitive, NFC; a note `x` is the file `x.md`) | `rejected`, `name-taken`, `name` = the object's name on the server |
| A folder moved into itself | `rejected`, `cycle` |
| A new note whose name is taken in its folder | `applied` as `<name>.conflict-<client>-<YYYY-MM-DD>` (`-2`, … if taken): `name` says so, and `names` carries the record applied |
| A new folder whose name another folder has | `applied` as a merge: `mergedInto` is the existing folder; the new id is an alias of it from now on |
| A new dangling target (a note with no folder) whose name matches an unplaced note | merged the same way (`mergedInto`) |
| Placing a note another copy already placed, or an alias | `rejected`, `claimed` |
| A name in excluded territory, or a record acting on an excluded object from outside: its object (or, for a link, its note) is excluded, or it moves, renames or deletes a folder that holds an excluded object | `rejected`, `excluded` |
| A name no syncable path can carry (a lone surrogate, a segment starting with `.`, a path or segment too long; for a folder moved or renamed, any path inside it), or a new unplaced name over 255 bytes or with a lone surrogate | `rejected`, `invalid` |
| Anything else the name table refuses (unknown id, missing folder, non-empty folder deleted, …), or an entry id the log already holds as an event | `rejected`, `invalid` |
| A `write` whose text the server already has | `duplicate`, `hash` |
| A `write` or `delete` whose `baseHash` is not the server's current hash (`null`: no text) | `conflict`, `currentHash`, `currentText` (null when the server has none); keep yours as a conflict copy |
| A `write` to an existing `source` note | `rejected`, `source-immutable` |
| A `write` or `delete` of an excluded note (named by its id, an alias of it, or after an earlier op on it failed) | `rejected`, `excluded`, with no `currentHash` or `currentText` |
| A `write` or `delete` of an alias | `rejected`, `claimed` |
| A `write` to a placed note whose path has no role in this brain (or no syncable path) | `rejected`, `invalid` (a server rule) |
| A `delete` of text already gone | `duplicate` |
| Any op on an object whose earlier op in this request failed (rejected or stale), or whose folder or link target failed | `rejected`, `depends-on-rejected` |
| `applied` | `mutation` (and `hash` for a write) |

Every other failed `write` or `delete` carries `currentHash` and `currentText`. Knowing an id never yields anything about an excluded note: a version 1 brain's ids are derived from its old paths, so they can be guessed, and that is harmless. Events and change records are deduplicated by id; the server logs nothing of its own for what arrives through sync. Events and change records about excluded notes are dropped silently. An event, change record or `name` op dated more than 300 seconds ahead of the server's clock refuses the whole request (422 `future-event`). Malformed requests: 400 `invalid-request` (shape), `invalid-event` (a bad event or change record field), `too-large` (a list over its limit; 413 for a note over 2 MiB); 409 `since-ahead` when `since` is above the brain's counter.

**Paging.** A response covers the window `(since, mutation]`: at most `pageSize` (`SOMEMEMOS_MAX_PAGE`, default 2000) mutation numbers that carry something, and about 16 MiB of note text (always at least one note). Within a request, texts take their mutation numbers after every name of the request, and the engine routes accept their name entries before their texts, so every name a note needs has a smaller number than the note's text: **no page gives a note before the names that place it.** With `more: true`, send the next request with `since` = this `mutation`. Ops are sent once: results come with the first page; a copy's own name entries may arrive on a later page, which is when it settles them (until then a resend is answered `duplicate`).

**Excluded objects** are left out of `names`: an entry whose object is excluded now, or that put it in excluded territory, and a link whose note is excluded (it is that note's second name). Their notes, events and change records are left out too, and so are placed notes whose path has no role. (A folder accepted again after being excluded sends its notes, events and change records again with new numbers, but not its name entries: a copy that synced while it was excluded gets them only by syncing from 0.)

**A config with the ops.** When a folder move rewrote a role pattern, send `config` with `configRevision`: it is applied like a `PUT …/config` before the ops, in the same transaction. The response does not carry the new revision; the next request with the old one gets 409 `config-changed` with the config (which then equals the copy's).

**What a version 1 client sees.** Every API request without `X-Somememos-Protocol: 2` gets 426 `protocol-mismatch` and changes nothing. A version 2 copy whose sync state was version 1 starts again from `since: 0`.

### Names (the remote CLI's copy of the name table)

`GET /api/brains/{brain}/names?since=<n>` (default 0) → `sync.NamesResponse`:

```
{ protocol: 2, mutation: number,      // the brain's counter: the names revision of the whole table
  names: SyncName[] }                 // accepted entries with since < mutation ≤ mutation, in mutation order, excluded objects left out
```

Replay `record`s in `mutation` order (seq = mutation) to build the table; the table as of mutation `m` is the replay up to `m`. 409 `since-ahead` when `since` is above the counter.

### The engine over HTTP (the remote CLI)

These routes map onto core's engine (`engine.Engine`); results are its types, with every `namesRevision` set to the server's mutation number. The server's engine records the read, edit and mention events, name entries and change records under the request's client.

| Route | Request | Response |
|---|---|---|
| `GET …/search?q=&mode=&limit=&since=&until=` | `mode`: `hot` (default), `trending`, `neglected`, `all`; `since`/`until`: `YYYY-MM-DD` | `SearchResponse` (`results[].item` is the note id, `path` its current path or null) |
| `GET …/list?mode=&limit=` | | `SearchResponse` |
| `GET …/notes/{ref}?record=` | `record=false`: log no read | `NoteView` (`id`, `path`, `notePath`, `text` (visible), `hash`, `namesRevision`, `links[]`, `backlinks[]` (`{id, path}`), `aliases[]`, `recorded`, …). 409 `text-absent` for a note whose name the server has and whose text it does not (see below) |
| `PUT …/notes/{ref}` | `{ text, baseHash?, asOf?, message? }` | `SaveResult`: `saved` (200, `id`, `path`, `hash`, `created`, `namesRevision`, `change`), `unchanged` (200), `conflict` (409: `id`, `currentHash`, `currentText` visible at `namesRevision`). A path that names nothing creates the note (and its folders), taking the id of a dangling target of that name |
| `DELETE …/notes/{ref}?message=` | | `DeleteResult` (`id`, `path`, `change`) |
| `POST …/move` | `{ from: ref, to: path, asOf?, message? }` | `MoveResult` (`status: 'moved'`, `id`, `object`, `from`, `to`, `namesRevision`, `rolePatterns`, `change`). A note or link `to` ends in `.md`; a folder `to` does not. Missing folders are created. 409 `exists` / `cycle`, 403 `excluded`, 400 `invalid-path` |
| `POST …/changes` | `BatchRequest` (below) | `BatchResult` |
| `GET …/links?broken=` | `broken=true`: only links whose note is not placed | `{ links: LinkObjectView[] }` (`id`, `path`, `target`, `targetPath`, `broken`); links whose note is excluded are left out |
| `POST …/links` | `{ note: ref, path, message? }` | `LinkResult` (`status: 'linked'`, `link`, `namesRevision`, `change`); 409 `exists`; 403 `excluded` for an excluded note, by path or id (a link whose note is excluded cannot be retargeted, moved or deleted either) |
| `POST …/links/retarget` | `{ link: ref, note: ref, message? }` | `LinkResult` (`retargeted`) |
| `POST …/links/delete` | `{ link: ref, message? }` | `LinkResult` (`unlinked`) |
| `GET …/folders` | | `{ folders: FolderView[] }` (`id`, `path`, `notes`, `folders`; empty folders included, excluded ones left out and not counted) |
| `POST …/folders/delete` | `{ folder: ref, message? }` | `{ id, path }`; 409 `not-empty` |
| `GET …/tree?folder=&depth=` | `folder`: a folder id or path (default the root); `depth`: levels of entries below it (default all; `1` lists what is directly inside, with subfolders' counts but `entries: null`) | `TreeView`: `{ namesRevision, root }`, where a folder is `{ kind: 'folder', id, name, path, role, notes, total, folders, entries }` (`notes` directly inside, `total` at any depth, second names not counted; `role` from the role patterns, null when none names it), a note `{ kind: 'note', id, name, path, role, title, absent? }` (`absent: true` when the server has its name but not its text) and a second name `{ kind: 'link', id, name, path, target, targetPath, broken, title, role }`. Folders come first, then notes and second names, each by the case-folded name. Empty folders are included. Excluded folders, the notes in them and second names for those notes are left out and not counted; a `folder` in excluded territory, by path or id, is 403 `excluded`; one that names nothing is 404 |
| `GET …/guide?record=false` | `record=false`: don't log a read | `GuideView` (`somememos guide`): `{ namesRevision, instructions, preferences, skills, looseSkillFiles, status }`. `instructions` is the root note the guide role names (`AGENTS.md` when it is one, else the first by name), `{ id, path, title, text, absent, hash, recorded }` with its visible text, or null when there is none; when the server has its name but not its text, `text` and `hash` are null and `absent` is true. `preferences` lists the guide notes in `preferences/` (any depth) as `{ id, path, title, description, absent? }`; `skills` lists each folder in `skills/` with a `SKILL.md` as that note's entry plus `{ name, folder, files }` (`files`: the other markdown in the folder, by path); `looseSkillFiles` is markdown in `skills/` that belongs to no skill. `description` is one line derived on read: the front matter's `description` (or `summary`), else the first paragraph's first sentence, at most 200 characters; never more of the note. `status` is `Engine.guidance()`'s (which places and patterns exist). Reading the instructions logs one `read` event for that note, as `GET …/notes/{ref}` does; the lists log nothing. Excluded notes never appear |
| `GET …/log?note=&op=&q=&since=&until=&limit=&all=&client=` | `note`: a ref; `since`/`until`: Unix seconds; `q`: words of the message; `client` (accounts mode): a client id, only that client's changes | `{ changes: ChangeView[] }` (`notes` by id with `paths`, `conflictOf`, newest first). In accounts mode each change also has `by: { id, name } \| null`: the authenticated client that sent it, by its current name (`name` null if it is not the account's), null for changes made before accounts mode or by the server itself |
| `GET …/status` | | `EngineStatus`, with `names.revision` = the mutation number |
| `GET …/titles` | | `{ notes: NoteTitle[] }` (`id`, `path`, `title`, `role`, `date`, `published`) |
| `GET …/dangling` | | `{ dangling: DanglingView[] }` (`id`, `name`, `count`) |
| `GET …/diary?date=` | | `DiaryPath` (`path`, `date`, `id`: null when the entry does not exist) |
| `POST …/diary` | `{ date? }` | `DiaryEntry` (`created`) |

(`…` is `/api/brains/{brain}`.)

**A note whose name the server has but whose text it does not** (`text-absent`). A client keeps a note over 2 MB to itself and sends only its name, and a sync that stopped part way can leave a name whose text comes in the next request. The server never treats such a note as empty: reading it is 409 `text-absent` (the message says why), and so is saving, restoring or deleting it by any route, change sets included, since no version of a text the server never had may be made; a move or rename is accepted. `GET …/status` lists such notes in `absent` (`[{ id, path, file }]`), and `GET …/tree` marks them. Search and the activation lists leave them out. The sync protocol is unchanged: the notes list simply has no version of the note, and the client that holds it reports it as too large to sync (`Engine.syncStatus().tooLarge`).

#### Change sets: `POST …/changes`

The remote CLI's commit: several writes, deletes and moves, applied all together or not at all, as **one change record, one git commit and one range of mutation numbers**. Requests up to 32 MiB.

```
BatchRequest = { asOf: number,        // the mutation number the client's files were rendered at
                 message?: string | null,
                 ops: BatchOp[] }     // 1 to 1000; an id (or a new note's path) in at most one op
BatchOp =
  | { op: 'write',  id: note id, text: visible, baseHash: hash | null }
  | { op: 'write',  path: note path, text: visible, baseHash: hash | null }   // a path that named a note at asOf (or now) writes that note
  | { op: 'delete', id: note id, baseHash: hash }
  | { op: 'move',   id: object id, to: path }                                 // a folder's to has no .md

BatchResult =
  | { status: 'saved', change: ChangeRecord | null, results: BatchOpResult[], mutation: number }   // 200; change null when every op was unchanged
  | { status: 'conflict', conflicts: BatchConflict[], mutation: number }                          // 409; nothing applied
BatchOpResult = { op, id, path: string | null, status: 'applied' | 'unchanged', hash: string | null }
BatchConflict = { index, id: string | null, path: string | null, status: 'stale' | 'rejected',
                  reason: RejectReason | null, currentHash: string | null, currentText: string | null }
```

- Links in each write are read back at `asOf`. `mutation` is the names revision after the request: fetch `names?since=` and respell.
- A write whose text the server's note already renders to at `asOf` (a retry) is `unchanged`; so is the delete of a note already gone.
- Every stale `baseHash` is listed (status `stale`, with the server's `currentHash` and `currentText` as visible text at the response's `mutation`). A move the names refuse, or a write to a source, refuses the whole set with that one op (`rejected`, `reason` `name-taken`, `cycle`, `source-immutable` or `invalid`). `mutation` on a 409 is the brain's counter.
- An op naming anything excluded (by path, by id, or a link whose note is excluded) refuses the whole set with 403 `excluded` before anything about that note is read: no id, path, hash or text. A path with no role or a missing note is 404 `not-found`, as for the single-note routes.
- A folder move whose contents would get a path over 1024 bytes (or a segment over 255) is 400 `invalid-path`; so is the same move through `POST …/move`.

#### History and restore

| Route | Response |
|---|---|
| `GET …/notes/{ref}/history?limit=&client=` (1 to 1000, default 200) | `{ id, path, versions: NoteVersion[], names: NoteNameChange[] }`, newest first. `NoteVersion = { mutation, commit, hash, path, format: 1 \| 2, time, client, message }` (`path` as of that version; `hash` null for the version that deleted the text; `client` the commit's author); `NoteNameChange = { mutation, op, path, time, client }`. In accounts mode both carry `by: { id, name } \| null` as in the change log, and `client=<client id>` keeps only that client's entries |
| `GET …/notes/{ref}/versions/{commit}` | `PastVersion = { id, commit, hash, format, stored, text, textAtCommit, path }`: `stored` is the stored form (null for a `format: 1` version, from before the brain's conversion); `text` is visible text at the current names (`X-Somememos-Mutation`); `textAtCommit` as it read at that commit (its `names.json`); `path` at that commit |
| `GET …/notes/{ref}/versions?hash=` | The latest `PastVersion` with that hash |
| `POST …/notes/{ref}/restore` `{ commit, baseHash?, message? }` | `SaveResult`: the version's stored form saved as a new version (a `format: 1` version is read back at the current names) |

`{ref}` may be the id of a deleted note (its history stays, and a deleted note has no path). Restoring a deleted note places it back at its last path, keeping its id. A link's path does not reach an excluded note here either (403). A rename is a name change, never a version.

### Blog settings

| Route | Does |
|---|---|
| `GET …/blog` | `BlogSettingsView`: `{ enabled, slug, title, description, author, language, url }` |
| `PUT …/blog` `BlogSettings` | Replace all the settings: `enabled` (required), `slug`, `title`, optionally `description` (300 characters), `author` (100), `language` (default `en`). 409 `slug-taken`, 400 `invalid-slug` |
| `GET …/blog/slug?slug=` | `{ slug, available, taken, problem }` |
| `GET …/blog/address?path=` | `{ url }`: the post's public address, null unless the blog is on and the path is a post |

A blog needs a slug and a title to be turned on. The slug is 2 to 40 lower-case letters, digits and single hyphens, unique on the server, and not a reserved word such as `blog`, `api` or `admin`.

## Accounts mode

PLAN.md section 8, "Sign-in and client tokens". The code is [packages/server/src/auth-routes.ts](../packages/server/src/auth-routes.ts) (routes), [accounts.ts](../packages/server/src/accounts.ts) (records) and [oidc.ts](../packages/server/src/oidc.ts) (the OpenID Connect client). Setting it up: [deploy.md](deploy.md#accounts-mode-sign-in-with-google). Its security review: [security-review-2026-11-29-sign-in.md](security-review-2026-11-29-sign-in.md).

### The two modes

| | Single-user mode | Accounts mode |
|---|---|---|
| On when | `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` are both unset | both are set |
| A request is authorized by | `Authorization: Bearer <SOMEMEMOS_TOKEN>` | a client token (`Authorization: Bearer smm_…`), or the session cookie (`__Host-somememos_session`) |
| `SOMEMEMOS_TOKEN` | required | not accepted (the start-up log says so) |
| Brains reached | every brain without an account | the authenticated account's brains only |
| `GET /api/health` → `auth.mode` | `single` | `accounts` |

A request with an `Authorization` header is judged by it alone: a bad token never falls back to a cookie. Failed credentials (a bad token, an ended session) count towards the per-address throttle of [Common rules](#common-rules), in both modes.

**How the web app learns the mode and whether it is signed in:** `GET /api/auth/me` (below), with the browser's cookies, answers `{ mode, signedIn, … }` in both modes and never answers 401 for a missing credential. `GET /api/health` also gives `auth.mode` without any credential.

### Cookies

| Cookie | Set by | Attributes | Value |
|---|---|---|---|
| `__Host-somememos_session` | the sign-in callback | `Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=15552000` (the session's absolute lifetime) | 32 random bytes, base64url (43 characters); stored only as its SHA-256 |
| `__Host-somememos_signin` | `GET /auth/google` | `Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=600` | the sign-in's `state` |

The `__Host-` prefix means a browser accepts the cookie only from this host over https, with `Path=/` and no `Domain`, so a sibling subdomain or a plain-http answer cannot plant one. On plain-http `localhost`, `127.0.0.1` or `[::1]` (tests) the cookies are named `somememos_session` and `somememos_signin`, without `Secure`; the plain names are never read over https. A request that carries the session cookie (or the sign-in cookie) more than once is refused: 400 `duplicate-cookie` (a page, on the sign-in pages). Over https in accounts mode every answer of the API and the sign-in pages carries `Strict-Transport-Security: max-age=31536000` (not for subdomains). A session ends after **30 days without use** (any authorized request uses it), **180 days after sign-in** however much it is used (`SOMEMEMOS_SESSION_MAX_DAYS`), and at sign-out; the server no longer accepts its cookie after that. Sign-out clears the cookie (`Max-Age=0`).

**Same origin.** A request authorized by the session cookie whose method is not `GET` or `HEAD` must carry an `Origin` header with this site's origin (the same scheme, host and port; `http://site` is not `https://site`), or `Sec-Fetch-Site: same-origin`; otherwise it is refused with 403 `cross-origin`. (Every `/api/brains…` request also needs `X-Somememos-Protocol: 2`, which a cross-site page cannot send without a preflight the server never grants.) Requests with a client token are not checked this way: a bearer header is never sent by a browser on its own.

### Accounts and second brains

- An account is its Google subject id. Its address (verified, required) and display name are updated at each sign-in and never identify it. Nothing else from Google is kept, and no Google token is stored.
- `SOMEMEMOS_ALLOWED_EMAILS`, when set, lets only those addresses sign in (compared case-insensitively); anyone else gets a plain page saying the server is private. It is checked on **every request** too, against the address the account last signed in with: taking an address off the list cuts that account off at once (its sessions and tokens answer 401 `unauthorized`), and its data stays; putting the address back restores its access. There is no other way to suspend an account.
- The first sign-in of an account creates its first second brain, named `main`, with the default folder layout.
- Brains that a single-user server left (with no account) are unreachable in accounts mode, except that the account whose verified address equals `SOMEMEMOS_OWNER_EMAIL` adopts them at each of its sign-ins (keeping their keys, repositories and history). A left brain whose name that account already uses stays where it is.
- The public blog is unchanged: blog slugs are unique on the whole server (they are public addresses), and the slug check (`GET …/blog/slug`) says only whether a slug is taken, never by which brain or account.

### Clients and copies

- Every browser that signs in is a client of kind `browser`, named from its user agent ("Firefox on Mac"). Every token is a client of kind `token`, named by the owner. **Names are cleaned wherever they enter** (the machine name of a device start, the name given at approval, a rename, a token made in Settings): control characters (C0, DEL, C1) become spaces; format characters (`\p{Cf}`: bidi overrides and isolates, zero-width characters, the byte-order mark, soft hyphens), line and paragraph separators, private-use and unassigned code points and blank fillers are removed; white space is collapsed; at most 100 characters. An approved name that cleans to nothing takes the machine's. Client ids are `c_` and 26 lower-case base-32 characters.
- **Client tokens** are `smm_` and 43 base64url characters (256 random bits), shown once, stored only as their SHA-256, and accepted only in the `Authorization` header. Each expires 30, 90 (default) or 365 days after it was handed out or last renewed. A token reaches every second brain of its account.
- **Everything a request writes is attributed to its authenticated client**: every event, name entry, change record and note version the server numbers records it, git commits are authored by its client id, and the client's last change (time and brain) is kept. A request can never produce a record attributed to another client.
- **Copy ids.** An offline copy (the web app, `somememos clone`) and the remote CLI keep their own client id: the `client` of their records and sync requests, and `X-Somememos-Client`. It drives their local sequence and conflict names, so it stays as they chose it. The server binds each copy id to one client of the account: the first client that uses it claims it, and any other client naming it gets 403 `client-mismatch`. A copy id whose client was revoked, expired or signed out passes to the next client that uses it (a re-approved CLI or a browser signed in again keeps its copy); records already stored keep their attribution. **A copy id belongs to one account on the whole server:** another account naming it (in a sync request's records or `X-Somememos-Client`) gets the same 403 `client-mismatch`, even after the client that held it ended, so one offline copy can never sync into two accounts. (A copy whose id is refused this way starts again under a new id. Clients also pin the account a copy syncs with, from `GET /api/auth/me`, refuse to sync it into another, and name it in `X-Somememos-Account` on every brain request, which the server checks.) A request may not name another client's id (`c_…`) or `server`. **Taking a copy id over:** any active client of the account that names an unclaimed copy id, or one whose client ended, claims it, and the device that really uses that copy then gets 403 `client-mismatch` until the owner acts. A client that can do this can already read and write every note of the account, so this is accepted, not prevented. The Clients API lists each client's copy ids (`copies` below), so the owner can see which client holds which copy; **the remedy is to revoke the client holding it**, and the copy id passes to the next client that uses it. A request without `X-Somememos-Client`, or a sync request without `client`, uses the authenticated client's id. The list also lets an offline copy label the records it holds (whose `client` is a copy id or a client id) with client names while it is offline; a copy id that passed to another client is listed under that one only.
- **In a sync request**, the request's `client` and the header are bound first; the `client` of each event and change record is bound only for records the brain does not hold yet (a record it holds under the same client is a duplicate, whoever sends it again, as when an export is imported on another device). An event or change record whose id the brain holds **under another client** refuses the whole request: 409 `id-taken`. A `name` op whose entry id the brain holds under another client is `rejected`, `invalid`, never `duplicate`. Core's model server follows the same rules with `bindClients: true`.

### Limits

Per account, over all its brains, each configurable ([deploy.md](deploy.md#variables)): second brains (default 100), notes with text (100,000), accepted name records (1,000,000), bytes of note text (5 GiB), stored events (10,000,000: reads, edits and the other events, not name records) and API requests per minute (600). Events about a note the server has not seen are accepted as before (sync order can deliver them first); a duplicate event stores nothing, so it never counts. A request that would take the account over a limit it grows is refused whole with 403 `limit-exceeded` and changes nothing; changes that do not grow a quantity still work at the limit. The check runs before each git commit, from the sizes about to be stored, so a refused write leaves nothing in the brain's repository either; and it holds a lock per account until the request's transaction ends, so writes to several brains of one account at once cannot pass a limit together. Over the request rate: 429 `rate-limited` with `Retry-After`. The sign-in endpoints are limited per address (default 30 a minute each): the starts (`GET /auth/google` and `POST /api/auth/device`) share one count, and the callback (`/auth/google/callback`), the approval page (`/auth/device`) and the device polls (`POST /api/auth/device/token`) are each counted apart, so a flood of starts cannot stop a sign-in under way. Over: 429 `too-many-requests` with `Retry-After`. These counts are per address, so the server must see each client's own address: behind a proxy set `ADDRESS_HEADER` ([deploy.md](deploy.md#behind-a-proxy)); in accounts mode the start-up log warns when it is unset. Codes typed on the approval page that name nothing are limited to 10 per 10 minutes per account and per address (then a 429 page). Rates are counted per server process. Single-user mode has none of these limits.

### Sign-in pages

Browser navigations, answered with redirects or plain HTML pages (no script, `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`, never cached). They are styled like the web app (its palette in light and dark, following the device), with an inline style sheet, and names a machine or person chose are shown in `<bdi>`. In single-user mode every `/auth/…` address is a 404 page.

| Route | Does |
|---|---|
| `GET /auth/google?return=<path>` | Starts a sign-in: 302 to Google's authorization address (scope `openid email profile`, PKCE `S256`, `state`, `nonce`, `prompt=select_account`) and sets the sign-in cookie. `return` is a path on this site (starting with one `/`); anything else, or a path with a control character or a backslash, becomes `/`. Characters outside printable ASCII are percent-encoded (`/notes/café` returns to `/notes/caf%C3%A9`). 503 page when Google cannot be reached |
| `GET /auth/google/callback?code=&state=` | Google's redirect back. The `state` must equal the sign-in cookie and name a sign-in started here less than 10 minutes ago and not used yet; the code is exchanged with the PKCE verifier, and the ID token's issuer, audience, expiry, nonce and signature are checked. Then: 303 to the `return` path with the session cookie set. Otherwise a page: 400 (cancelled, a used, forged or expired sign-in, a refused ID token), 403 ("Email address not verified", or "This server is private" for an address not on the allowed list) |
| `POST /auth/sign-out` | A form for pages without script: ends the session (from this site only) and 303 to `/` |
| `GET /auth/device?code=XXXX-XXXX` | The device approval page. Signed out: 303 to `/auth/google?return=…` and back. Without `code`: a form to type it. With a code that names no waiting request: 404 page (and counts as a guess). Otherwise the request: its code, the address it asked from (shown prominently) and when, with a plain warning when that is not the address the owner is approving from (a server relaying someone else's login asks from its own address), the name the machine gave itself (marked unverified), and a form to name the client (default: the machine's name), pick the expiry (30, 90, 365 days; 90 checked) and approve or refuse |
| `POST /auth/device` | The owner's decision, `application/x-www-form-urlencoded`: `code`, `decision` (`approve` \| `refuse`), `name`, `days`. Signed in, from this site only (403 page otherwise). 200 page "Approved" or "Refused"; 404 page when the code no longer waits |

The redirect address registered with Google is `https://<site>/auth/google/callback`; the server builds it from the request's origin, so set `ORIGIN` behind a proxy ([deploy.md](deploy.md)).

### JSON routes

Under `/api`, JSON as every route; **no `X-Somememos-Protocol` header needed.** In single-user mode only `GET /api/auth/me` exists; the others answer 404 `single-user`.

| Route | Credential | Request | Response |
|---|---|---|---|
| `GET /api/auth/me` | any, or none | | `Me` (below), always 200 |
| `POST /api/auth/sign-out` | session cookie (same origin) | | `{ signedOut: boolean }`; clears the cookie. 200 even when there was no session |
| `POST /api/auth/device` | none | `{ machine?: string }` (at most 100 characters: what the CLI says it is) | `DeviceStart` (below) |
| `POST /api/auth/device/token` | none | `{ deviceCode: string }` | 200 `{ token, client: ClientInfo, account: Account }` once approved; otherwise 400 with `error.code` as below |
| `GET /api/clients` | session cookie | | `{ clients: ClientView[] }`, newest first |
| `POST /api/clients` | session cookie (same origin) | `{ name: string, expiresInDays?: 30 \| 90 \| 365 }` | 201 `{ token, client: ClientInfo }`: a token to copy, shown once |
| `POST /api/clients/{id}/rename` | session cookie (same origin) | `{ name: string }` | `ClientView` |
| `POST /api/clients/{id}/renew` | session cookie (same origin) | `{ expiresInDays?: 30 \| 90 \| 365 }` (default 90) | `ClientView`: its token now expires that many days from now |
| `POST /api/clients/{id}/revoke` | session cookie (same origin) | (no body needed) | `ClientView` with `status: 'revoked'`; its token or sessions stop working at once |

```
Me = { mode: 'single' | 'accounts', signedIn: boolean,
       via?: 'session' | 'token',                      // accounts mode, signed in
       account?: Account, client?: ClientInfo }
       // single-user mode with the environment token: { mode: 'single', signedIn: true }
Account    = { id: string, email: string, name: string | null }
ClientInfo = { id: string, name: string, kind: 'browser' | 'token',
               expiresAt: number | null }              // Unix seconds; null for browsers
ClientView = ClientInfo & {
  current: boolean,                                    // the client making this request
  status: 'active' | 'expired' | 'signed-out' | 'revoked',
  createdAt: number, approvedAt: number,
  lastUsedAt: number | null, lastUsedFrom: string | null,   // when and from which address
  lastChange: { at: number, brain: string | null } | null,  // its last change: when, and the brain's name
  renewedAt: number | null, revokedAt: number | null,
  copies: string[] }                                   // the copy ids this client holds, sorted
DeviceStart = { deviceCode: string,                    // secret: only the CLI ever holds it
                userCode: string,                      // 'XXXX-XXXX', letters from BCDFGHJKLMNPQRSTVWXZ
                verificationUri: string,               // https://<site>/auth/device
                verificationUriComplete: string,       // …/auth/device?code=XXXX-XXXX
                expiresIn: 600, interval: 5 }          // seconds
```

Only a signed-in browser (the session cookie) manages clients and makes tokens: a request with a client token gets 403 `session-required`, so **no client can renew or otherwise manage itself**. A session cannot renew its own browser client either (403 `self-renewal`); a browser has no expiry to renew (409 `not-renewable`), and a revoked client cannot be renewed (409 `revoked`; approve a new one). A client id of another account, or one that does not exist, is 404 `client-not-found`.

### The device flow, for `somememos login`

In the spirit of RFC 8628 (device authorization grant), with the codes in camelCase JSON:

1. `POST /api/auth/device` with `{ "machine": "<host name>" }`. Keep `deviceCode` secret (memory only); show the owner `userCode` and `verificationUri` (or `verificationUriComplete`, which fills the code in). Both are on this server's origin; a client should refuse an answer whose addresses are on any other (the CLI does), since a server that relays the start to another would send the owner to approve there and keep the token.
2. Every `interval` seconds, `POST /api/auth/device/token` with `{ "deviceCode": … }`:
   - 400 `authorization-pending`: keep waiting.
   - 400 `slow-down` (`error.interval`: the new interval, 5 seconds longer): you polled too soon; wait that long from now on.
   - 400 `access-denied`: the owner refused. Stop.
   - 400 `expired-token`: the 10 minutes ran out. Start again at step 1.
   - 400 `invalid-grant`: the code is unknown or its token was already handed out. Stop.
   - 200 `{ token, client, account }`: done. The token is never shown again; store it (the CLI's credential file) and send it as `Authorization: Bearer <token>`. `client.expiresAt` says when it stops working; warn in its last 14 days, and when it has expired, run the flow again (the owner can also renew it on the Clients page).
3. Meanwhile the owner, signed in, opens the address, checks that the code and machine match, names the client, picks the expiry and approves.

A device code is good for 10 minutes and one token. Polls are limited per address (30 a minute by default; a poll every 5 seconds fits).

### Errors in accounts mode

| Status | Code | When |
|---|---|---|
| 400 | `authorization-pending`, `slow-down`, `access-denied`, `expired-token`, `invalid-grant` | device token polls (above) |
| 400 | `duplicate-cookie` | the request carries the session cookie more than once (clear the site's cookies and sign in again) |
| 401 | `unauthorized` | no valid client token or session ("sign in, or send a valid client token") |
| 403 | `account-mismatch` | a brain request whose `X-Somememos-Account` is not the authenticated account; nothing was read or changed |
| 403 | `client-mismatch` | the request names a copy id or client id of another client of the account, or a copy id of another account |
| 403 | `cross-origin` | a cookie-authorized request that changes state, from another site or without `Origin` |
| 403 | `session-required` | the clients API with a client token |
| 403 | `self-renewal` | renewing the client making the request |
| 403 | `limit-exceeded` | over a limit per account; nothing was changed |
| 404 | `client-not-found` | a client id that is not the account's |
| 404 | `single-user` | an accounts route on a single-user server |
| 409 | `id-taken` | a sync event or change record whose id another client's record has |
| 409 | `not-renewable`, `revoked` | renewing a browser, or a revoked client |
| 429 | `rate-limited` | over the account's requests per minute (`Retry-After`) |
| 429 | `too-many-requests` | over the per-address limit of the sign-in endpoints (`Retry-After`) |

### Environment

| Variable | Meaning |
|---|---|
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | The Google OAuth client. Both set: accounts mode; neither: single-user mode; one alone: misconfigured (503). |
| `SOMEMEMOS_ALLOWED_EMAILS` | Optional, comma-separated addresses: only they can sign in. |
| `SOMEMEMOS_OWNER_EMAIL` | Optional, one address: the account with this verified address adopts the brains a single-user server left. |
| `SOMEMEMOS_SESSION_MAX_DAYS` | Optional: days a browser session lasts from sign-in, however much it is used (default 180; 1 to 3650). Sessions also end after 30 days without use. |
| `SOMEMEMOS_LIMIT_BRAINS`, `SOMEMEMOS_LIMIT_NOTES`, `SOMEMEMOS_LIMIT_NAME_RECORDS`, `SOMEMEMOS_LIMIT_BYTES`, `SOMEMEMOS_LIMIT_EVENTS`, `SOMEMEMOS_LIMIT_REQUESTS`, `SOMEMEMOS_LIMIT_AUTH_REQUESTS` | The limits above (positive integers): 100, 100000, 1000000, 5368709120, 10000000, 600 (per minute per account), 30 (per minute per address). |
| `SOMEMEMOS_OIDC_ISSUER` | **Test only.** An OpenID Connect issuer in place of Google's (`https://accounts.google.com`), such as the stub in [packages/server/src/oidc-stub.testing.ts](../packages/server/src/oidc-stub.testing.ts); `http` is allowed only for `localhost`. The start-up log warns while it is set. Never set it in production. |

## Blogs

A brain's `blog` folder holds posts, written and edited like any other note. A blog is the one public part of an otherwise private brain, so its rules are strict.

**Turning one on.** A blog is off until its owner sets `enabled`, a slug and a title through the API above. The slug names the blog in public addresses and is never the brain's id.

**Publishing a post.** A post is public only when its front matter says `published: true`:

```markdown
---
title: First frost
published: true
---

The first frost came early. See [[compost-tea]] and [[winter-prep]].
```

Anything else in the blog folder is a draft and stays private. Removing the line, or setting it to `false`, takes the post down. The web app's editor has a Publish control that writes or removes exactly that line. Saving the note on the server (by sync, the CLI or the API) is what publishes it: the public pages read the brain's git repository (its `names.json` and `<id>.md` files) at the commit the database has recorded, so a change shows on the next request.

**Addresses.**

| Address | What |
|---|---|
| `/blog/{slug}/` | The index, newest first (`?page=2` and so on) |
| `/blog/{slug}/{YYYY}/{MM}/{DD}/{post}` | A post dated by its path, such as `blog/2026/2026-11-20-first-frost.md` → `/blog/garden-notes/2026/11/20/first-frost` |
| `/blog/{slug}/p/{post}` | A post without a date in its path |
| `/blog/{slug}/feed.xml` | An Atom feed |
| `/blog/{slug}/sitemap.xml` | A sitemap |
| `/robots.txt` | Allows `/blog/`, disallows everything else, and lists each enabled blog's sitemap |

An address depends only on the post's current path, so editing a post never moves it. Renaming a post makes its old address a 404; there are no redirects.

**What is public.** Only published posts in the blog folder of a blog that is turned on: their title, date, text and the blog's own settings. Front matter is never shown. A `[[link]]` to another published post becomes a link, shown by that post's current name (or the link's label). A link to anything else (a memo, a draft, a dangling target) is shown as plain text: its label if it has one, else the note's bare name as it was when the post was last saved (the names of the post's own latest version), never a name the note got later, and never its folder, path, id or content. So renaming a private note "Plans" to "Planting the north field" leaves a post that linked `[[Plans]]` reading "Plans". In the example above, `[[compost-tea]]` is a private memo and appears only as the words "compost-tea". No stored id (`id:…`) ever reaches a public page. Images and attachments are not served: an image shows its alt text.

**What is not.** Everything else. A draft, a private note, an excluded file, a post in a disabled blog and an address that never existed all get the same 404 page, with the same headers. Public page views are not events and never change a score. Pages are plain server-rendered HTML with no script, raw HTML in markdown is switched off, HTML comments (`<!-- … -->`, including multi-line ones; not inside code) are left out of the page, its title and its summary, and a strict content security policy is sent. Public requests are rate-limited (240 a minute per address).

**Caching.** Pages may stay in a browser or proxy cache for up to a minute, so an unpublished post can remain visible that long.

## Known limitations

- **A new deployment.** It has not held a real brain for long; expect small fixes (QUESTIONS.md).
- **Single-user mode** has one shared token set and no per-brain access. Accounts mode has no account deletion or export of an account's clients yet, and its rate limits are counted per process.
- **`DELETE` needs a JSON content type** to get past the web server's cross-site check.
- **A folder accepted again after being excluded** does not resend its name entries; copies that synced meanwhile get them by syncing from 0.
- **A config sent with sync ops** is applied, but the response does not carry the new config revision.
- **No screen for blog settings** in the web app; use the API.
- **No images or attachments** on public pages, and **no redirects** after a post is renamed.
- **`robots.txt` lists every enabled blog's sitemap**, so anyone can see which blogs a server hosts.
- **Without `ORIGIN`, public links say `https://`** even when the server is reached over plain HTTP.
