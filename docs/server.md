# The somememos server

The server is where a brain lives when it is used from more than one place. It keeps each brain as a git repository on its disk (each note's text stored under its permanent id, and the names of notes and folders in `names.json`), plus an event log, change records, a keyword index and scores in Postgres. The web app syncs with it, the CLI uses it in remote mode, and it serves public blog pages for posts their author has published.

It is one Node process: the SvelteKit app in `apps/web`, which serves the web app itself, the JSON API under `/api`, and the public pages under `/blog`. Deploying it is described in [deploy.md](deploy.md).

## What it is and isn't

It is:

- **A single-user server.** Access is one or more bearer tokens set in the server's environment. Anyone holding a token can read and change every brain on that server. There are no accounts, sign-in pages or per-brain permissions yet.
- **The version store.** Every accepted change is a git commit in that brain's repository, with the change's message and the client that sent it. Notes can be listed by version and restored. A rename or move is a commit that changes only `names.json`.
- **An engine over HTTP.** Search, the activity lists, reading, saving, moving, links and the change log run on the server with the same code as the CLI and the web app, so results are identical everywhere.

It isn't:

- **A git server.** Clients never speak git to it; they send notes with content hashes over its own JSON protocol. A raw copy of a brain's repository is not a readable set of notes (files are named by id, and links inside them are by id); an export is.
- **Multi-user or hosted.** That, real sign-in, and an MCP endpoint are later milestones (PLAN.md section 10). One deployment exists, for the project itself ([deploy.md](deploy.md)).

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
| `Authorization: Bearer <token>` | request | Required on every route but `GET /api/health`. |
| `X-Somememos-Protocol: 2` | request | Required on every `/api/brains…` request. Without it, or with another value, the server answers **426** `protocol-mismatch` (message: update somememos) before it reads the body or the token. |
| `X-Somememos-Client: <client id>` | request | Optional. The client the server's engine records events, name entries and change records under, and authors git commits with. Letters, digits, `.`, `_`, `:` and `-`. Default `server`. |
| `Content-Type: application/json` | request | Required on every request with a body, and on `DELETE` (see below). |
| `X-Somememos-Protocol: 2` | response | On every API response. |
| `X-Somememos-Mutation: <n>` | response | On every response of the sync, names, changes, config and engine routes (everything under `/api/brains/{brain}/` but `blog…`): the brain's mutation number the response reflects (for a pure read, the snapshot it read; for a write, the counter after it). Not on errors. |

### Common rules

- **Errors** are `{"error": {"code", "message", "path"?}}` with a fitting status: 400 `invalid-request` (a body that is not a JSON object, or has a field the route does not know), 400 `invalid-argument` (a bad value), 400 `invalid-path`, 400 `invalid-json`, 401 `unauthorized`, 403 `excluded` (never naming the path), 403 `cross-origin`, 404 `not-found` / `brain-not-found`, 405 `method-not-allowed` (with an `allow` header), 409 `exists`, `cycle`, `not-empty`, `source-immutable`, `since-ahead`, `config-changed`, `config-conflict`, 413 `too-large`, 415 `unsupported-media-type`, 422 `future-event` / `no-dated-pattern`, 426 `protocol-mismatch`, 429 `too-many-attempts` (with `retry-after`), 503 `no-database` / `server-misconfigured`. A `path` is given only where the engine names one, never for an excluded path.
- **Inputs are checked strictly** before anything runs: every body, query string and path parameter has a schema. Only the first problem is reported, naming the field (`op 2, to: …`) but never repeating the refused value. Unknown query parameters are ignored; an empty one counts as not given; numbers are plain decimal integers.
- **Same origin only.** There are no CORS headers, and a request whose `Origin` names another host gets 403.
- **Failed tokens are throttled, never the right one:** after 20 failures from one address within 10 minutes (or once 200 have failed in all, for any address that has failed in that window), that address's requests are answered one per second and its failures get 429 with `Retry-After`.
- **`DELETE` needs `Content-Type: application/json`** (with no body) to get past the web server's cross-site form check; without it the web server answers a plain-text 403.
- **A note reference** `{ref}` (in a URL, or a `note`, `link`, `from` field) is a note **id** (`n_…`) or a brain-relative **path** (`memos/Idea.md`, the `.md` included; a link's path reaches its note). An object reference (`from` of a move, `folder`, `link`) may also be a folder path (`memos/projects`, no `.md`) or a folder or link id. Paths are normalized, NFC, with no `..`, no segment starting with `.`, at most 1024 bytes; notes are at most 2 MiB.
- **Visible text and `asOf`.** Every route but sync takes and returns **visible text**: links by name, as a person typed them (`[[Idea]]`, or `[[memos/Idea]]` when two notes share a name). Every `namesRevision` in a response body is the server's **mutation number** the text was rendered at (equal to `X-Somememos-Mutation`). Send it back as `asOf` with text you edited, so the server reads your links back against the names as they were then: a link typed before a rename still finds its note. Without `asOf`, text is read back at the current names. An `asOf` ahead of the brain's counter is 400 `invalid-argument`.
- **Hashes** (`hash`, `baseHash`, `currentHash`) are SHA-256 hex of the **stored form**, so a rename never changes a linking note's hash. `baseHash: null` means "create: the note must have no text"; leaving `baseHash` out overwrites.
- **Pure reads** (search, list, names, log, status, titles, dangling, links, folders, history, versions, `GET diary`, and a note read with `record=false`) run without the brain's lock on one read-only snapshot, with note text from the commit the database recorded. Everything else is serialized per brain.

### Health

`GET /api/health` needs no token and no protocol header.

```
{ version: string, protocol: 2, status: 'ok' | 'migrations-pending' | 'database-unreachable' | 'misconfigured',
  database: { configured: boolean, connected?: boolean, migration?: { current, expected } }, problems?: string[] }
```

200 when the database is reachable and migrated (or there is no database: `database.configured: false`), 503 otherwise.

### Brains

| Route | Request | Response |
|---|---|---|
| `GET /api/brains` | | `{ brains: BrainInfo[] }`, `BrainInfo = { id, createdAt, mutation }` |
| `POST /api/brains` | `{ id, config? }` | 201 `BrainInfo`. `config` is a brain config without `clientId` (default layout when absent). 409 `brain-exists`, 400 `invalid-brain-id` / `invalid-config` |
| `GET /api/brains/{brain}` | | `BrainInfo & { config, configRevision }` |
| `GET /api/brains/{brain}/config` | | `{ revision, config }` (`sync.ConfigView`) |
| `PUT /api/brains/{brain}/config` | `{ baseRevision, config }` | `{ status: 'saved' \| 'unchanged', revision, config }`; 409 `config-conflict` with `error.config` and `error.revision` when `baseRevision` is stale |

A brain id is 1 to 63 lower-case letters, digits and dashes.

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
| `GET …/notes/{ref}?record=` | `record=false`: log no read | `NoteView` (`id`, `path`, `notePath`, `text` (visible), `hash`, `namesRevision`, `links[]`, `backlinks[]` (`{id, path}`), `aliases[]`, `recorded`, …) |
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
| `GET …/log?note=&op=&q=&since=&until=&limit=&all=` | `note`: a ref; `since`/`until`: Unix seconds; `q`: words of the message | `{ changes: ChangeView[] }` (`notes` by id with `paths`, `conflictOf`, newest first) |
| `GET …/status` | | `EngineStatus`, with `names.revision` = the mutation number |
| `GET …/titles` | | `{ notes: NoteTitle[] }` (`id`, `path`, `title`, `role`, `date`, `published`) |
| `GET …/dangling` | | `{ dangling: DanglingView[] }` (`id`, `name`, `count`) |
| `GET …/diary?date=` | | `DiaryPath` (`path`, `date`, `id`: null when the entry does not exist) |
| `POST …/diary` | `{ date? }` | `DiaryEntry` (`created`) |

(`…` is `/api/brains/{brain}`.)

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
| `GET …/notes/{ref}/history?limit=` (1 to 1000, default 200) | `{ id, path, versions: NoteVersion[], names: NoteNameChange[] }`, newest first. `NoteVersion = { mutation, commit, hash, path, format: 1 \| 2, time, client, message }` (`path` as of that version; `hash` null for the version that deleted the text); `NoteNameChange = { mutation, op, path, time, client }` |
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
- **Single user.** One shared token set; no accounts, no per-brain access.
- **`DELETE` needs a JSON content type** to get past the web server's cross-site check.
- **A folder accepted again after being excluded** does not resend its name entries; copies that synced meanwhile get them by syncing from 0.
- **A config sent with sync ops** is applied, but the response does not carry the new config revision.
- **No screen for blog settings** in the web app; use the API.
- **No images or attachments** on public pages, and **no redirects** after a post is renamed.
- **`robots.txt` lists every enabled blog's sitemap**, so anyone can see which blogs a server hosts.
- **Without `ORIGIN`, public links say `https://`** even when the server is reached over plain HTTP.
