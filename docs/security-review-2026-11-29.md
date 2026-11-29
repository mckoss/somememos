# Security review, 29 November 2026

An independent review of the identity restructuring (milestone I: permanent ids, a name table, links as second names, protocol 2), reviewed at the merged integration branch before release 0.7.0, with the server still single-user behind a bearer token. It looked for every way the boundary around **excluded folders** and around the **public blog** could be crossed now that notes are named by id and can have more than one name. Fixes were made in the same release; each has a regression test that failed before the fix. Nothing was tested against a deployed server or a real brain; every example below is invented.

## Scope and method

The attacker models were those of the [previous review](security-review-2026-11-27.md): anyone without a token; a token holder after data the brain's config hides (an excluded folder); someone who controls a sync request or a note's content (a compromised device or agent); and an anonymous reader of a public blog.

The fixture for most demonstrations: a brain whose `vault/` folder was a memo folder, holding `vault/zebra-plan.md` with the text "the quokka text". A link `memos/alias.md` (a second name) points at it. Then the brain's config made `vault/` excluded. Reading `vault/zebra-plan.md` by path or by id answered 403, as it should; everything below still leaked.

## Findings

| # | Finding | Severity | Status |
|---|---|---|---|
| 1 | A change set returned an excluded note's text and path as a "conflict" | High | Fixed |
| 2 | Sync rejections carried an excluded note's text and hash; ids are guessable | High | Fixed |
| 3 | A sync name op could move an object out of an excluded folder, and the same response carried its text | High | Fixed |
| 4 | History, versions and restore followed a second name into an excluded note | Medium | Fixed |
| 5 | `GET …/links` and `GET …/folders` listed excluded names | Medium | Fixed |
| 6 | A public post showed a private note's later name | Medium | Fixed |
| 7 | Dangling names had no length limit; the name log was replayed several times per request | Medium | Fixed |
| 8 | Lone surrogates were accepted in dangling names | Low | Fixed |
| 9 | A folder move could give its contents paths over the sync limit | Low | Fixed |
| 10 | Things safe only while there is one user | Info | Recorded for the sign-in milestone |

### 1. Change sets returned excluded text (high, fixed)

`applyBatch` (`packages/server/src/batch.ts`) judged each write and delete against the note's current hash before any role check. Demonstration: `POST /api/brains/b/changes` with `{asOf, ops: [{op: "write", path: "vault/zebra-plan.md", text: "x", baseHash: null}]}` answered 409 with `path: "vault/zebra-plan.md"` and `currentText: "the quokka text"`. A write by the link's path (`memos/alias.md`), a write by id and a delete by id did the same.

Fix: a step before anything else resolves every op's target (by id, by path at `asOf` or now, through links) and refuses the whole set with 403 `excluded` if any of them, or a write's path, or a move's destination, is in excluded territory, giving no id, path, hash or text.

### 2. Sync rejections carried excluded text (high, fixed)

The sync route (`packages/server/src/sync.ts`, `Run.text`) read the note's current text first and attached `currentHash` and `currentText` to every failure, including `rejected`, `excluded`. Demonstration: an op `{op: "write", id: <the excluded note's id>, baseHash: null, text: "x"}` came back `rejected`, `excluded`, with the full text. A failed name op on the same id first, then the write, gave `depends-on-rejected` with the text too.

Ids are not secret. Notes converted from a version 1 brain have ids derived from their old path (`storage.v1NoteId`), so anyone who knows or guesses a path can compute its id. They must stay deterministic, so that a conversion interrupted and run again gives the same ids; the fix instead makes knowing an id worthless.

Fix: an op on an excluded note, an alias of one, or a link to one is refused as `excluded` before anything about the note is read, with no `currentHash` or `currentText`, whatever happened earlier in the request. Other failures still carry the current version, which the client needs. Core's model server (`packages/core/src/testing/sync-server.ts`) follows the same rule, and the real server and the model are still checked to agree on generated requests.

### 3. Moving an object out of an excluded folder (high, fixed)

`Run.name` checked only where a name record put its object (`excludedPath`), not where the object was. Demonstration: a name op `{op: "move", id: <excluded note>, parent: <memos folder>, name: "stolen"}` was applied, and the same response's `notes` carried the note's text.

Fix: a name record is refused as `excluded` when its object is excluded now (aliases resolved), when it is a link whose note is excluded, when it merges into an excluded object, or when it moves, renames or deletes a folder that holds an excluded object anywhere inside it. The one legitimate case, a folder rename that rewrites a role pattern, sends the config in the same request; the config is applied first, so the patterns judged are the new ones. Name entries of links whose note is excluded are no longer sent in `names` either: such a link is the excluded note's second name.

### 4. History through a second name (medium, fixed)

The history, versions and restore routes (`noteIdOf` in `packages/server/src/http.ts`) classified the path given, then followed it: `GET …/notes/memos/alias.md/history` returned the excluded note's path and commits, and `…/versions/<commit>` its text. Restore worked the same way.

Fix: after resolving, the note itself is checked, so a link's path reaches an excluded note nowhere. The engine (`packages/core/src/engine/engine.ts`) also refuses to make a link to an excluded note named by id, and to retarget, move or delete a link whose note is excluded, or delete an excluded folder by id (each of which answered with the excluded path).

### 5. Links and folders listed excluded names (medium, fixed)

`GET …/links` returned `{path: "memos/alias.md", targetPath: "vault/zebra-plan.md"}`, and `GET …/folders` listed `{path: "vault", notes: 1}`. Fix: the routes leave out links whose note is excluded and excluded folders, and count only visible children.

### 6. A private note's later name on a public post (medium, fixed)

A published post's links are stored by id. A link to anything but another published post was shown as the target's bare name from the latest commit's names. Demonstration: a post links `[[Plans]]`, a private memo; the memo is later renamed "Acquisition of Acme" (an invented example); the public page then read "Acquisition of Acme", a name the author never put in the post. The same happened for a note excluded later and for a merged dangling target.

Fix (`packages/server/src/blog.ts`): such a link shows its label when it has one, and otherwise the name the post's own latest version saw, read from `names.json` at the last commit that changed the post (found with git, at or before the recorded commit). A later rename, exclusion or merge changes nothing on the public page. While fixing it, a second fault showed: a commit that renamed something and changed no note had no row in the version table, so every post's dates fell back to that commit's time; the latest version now comes from git as well.

### 7. Unbounded dangling names, replay per request (medium, fixed)

A dangling name (an unplaced note) had no length limit, and the server's storable-path check skipped unplaced records. Demonstration: a sync name op creating an unplaced note named with 5,000,001 characters was applied; one 32 MiB request could add that much to every later `names.json` commit and every sync response. Separately, every request rebuilt the server's name table from every accepted entry, four times in a sync request (about 25 ms each on a brain with 5,000 notes).

Fix: a new name for an unplaced note may be at most 255 UTF-8 bytes (`names.newNameProblem`, the longest file name, so a dangling target can always become a note). The server refuses a longer one per op (`rejected`, `invalid`), and clients never make one: a link whose target is longer is kept as typed. Names already in a log are still read, so no existing brain breaks. The server now caches its name table per brain, checked against the database on every use and extended with only new entries (see [server.md](server.md#how-a-brain-is-stored)); measured on 5,000 notes, `GET …/names` went from 28 to 5 ms. Measuring also found the names-chain query in pg-store taking 2 to 3 seconds per change set on that brain whenever Postgres planned it badly; it is now one range scan. Per-brain quotas belong to the sign-in milestone.

### 8. Lone surrogates in dangling names (low, fixed)

A dangling name with a lone UTF-16 surrogate passed validation; Postgres (through node-pg) stored it as U+FFFD, so the client and the server held different names for one object. Placed names were already refused (no syncable path can carry one). Fix: `names.newNameProblem` refuses a lone surrogate in any new name; the server refuses it per op, and clients keep such a link as typed.

### 9. Folder moves past the path limit (low, fixed)

`storable` checked only the moved object's own path. Moving a folder holding a deep subtree under a deep folder gave its contents paths over 1024 bytes, which file-based clients cannot create. Fix: a folder move or rename is checked for the longest path inside it, in sync (`rejected`, `invalid`), in change sets and in `POST …/move` (400 `invalid-path`).

### 10. Safe only with one user (info, recorded)

Brain ids are one namespace, so `POST /api/brains` answers 409 `brain-exists` for another user's id; repositories are keyed by brain id alone; the `client` of a sync request, of events and change records and of `X-Somememos-Client` is self-asserted; a name op reusing another client's entry id comes back `duplicate`; and the `repository` error passes git and file system error text to the caller. None of this matters while one person holds every token. It is recorded for the sign-in milestone (PLAN.md section 8).

## Could not confirm, now settled

- **Could a `name-taken` rejection return an excluded object's name?** No. The `name` returned is the op's own object's name on the server, and an op on an excluded object is refused before that (finding 3); a destination in excluded territory is refused before the name check, and a folder outside it never holds an excluded child. A regression test pins the shape of a `name-taken` result.
- **Did converting a version 1 brain drop non-syncable files from the head?** Yes: the conversion cleared the whole working tree and wrote back only the notes it read, so a file no client could have sent (a non-markdown file, say, put there by hand) vanished from the head, though not from git history. It now removes only the files it converted, and folders left empty; anything else stays where it was. The conversion test now includes such a file.

## The excluded boundary as a property

Besides one test per finding, `packages/server/src/excluded.test.ts` checks the boundary as a property: for a brain with an excluded folder holding notes and a subfolder, a link into it and a second name pointing at it, random sequences of requests (sync with arbitrary name, write and delete ops naming the excluded ids and paths, change sets, and every engine route: read, save, delete, move, links, folders, history, versions, restore, log) are sent, and no response body or header contains the excluded notes' text, hashes, names, folder names, paths or ids unless the request itself contained them. Afterwards every read route (links, folders, titles, dangling, log, search, lists, status, names, config, a fresh sync from 0) is checked the same way, and the excluded notes must still be where they were. It ran 300 cases while the fixes were made, and runs 20 in the suite (`SOMEMEMOS_EXCLUDED_RUNS` for more). The public blog's snapshot is checked to carry no id.

## Checked and found sound

Ids are pattern-checked before they become file names; notes are flat `<id>.md` files; git is called as before (no injection); placed names are validated; SQL is parameterized and filtered by brain; alias chains are bounded; request bodies and op counts are limited; the token comparison is constant-time; every new route needs the token; sync pages and `GET …/names` left excluded entries out; the blog serves only published posts of the blog folder and never shows an id or a path.
