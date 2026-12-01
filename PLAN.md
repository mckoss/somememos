# somememos — Plan

This is the working plan for somememos. It is self-contained: everything decided so far is written here, so a new session (human or agent) can start from this file without any earlier conversation. When a decision changes, update this file in the same change.

Task-level steps for each milestone are in [IMPLEMENTATION.md](IMPLEMENTATION.md).

Origin: a design discussion on 2026-11-26 between Mike Koss and Claude (revised 2026-11-27), also recorded in Mike's private second-brain vault (`mckoss/2nd-brain`, `wiki/ideas/timescore-working-memory.md`).

## 1. What it is

somememos is a second brain made of plain markdown files, plus a **sidecar database** that adds:

- a **keyword index** for full-text search over the notes,
- an **event log** of interactions with the notes (reads, edits, mentions), and
- **TimeScore activation scores** computed from that log, a working memory that says which notes are active now, which are heating up, and which used to matter but have gone quiet.

The notes live on the **server's filesystem**, in one git repository per brain, which gives every note a version history. Git stays inside the server: clients never speak the git protocol. Agents reach it through a CLI that talks to the server directly and fetches only the notes it reads. The web app keeps a full **offline copy** and syncs with the server. All of a person's agents share this one durable memory. An **MCP server** comes later, for clients without a shell and for the hosted service.

**Primary purpose:** a more relevant memory for agents. Views for people (what am I neglecting?) matter too, but agent relevance decides the defaults.

The first user is Mike, dogfooding on his own vault. The goal after that is a hosted website at **somememos** (Mike owns the domain) that hosts brains for other users.

### Why it exists

- Mike's second brain is a git repo of markdown notes that AI agents maintain. Agents start each session from zero and orient themselves with `grep` and by tailing changelogs. They have no sense of what is active now.
- Mike stopped using Obsidian because he didn't like its subscription model for sync. He wants to keep plain markdown files, with sync he controls.
- Most RAG and "AI memory" products have no notion of time. Activation that builds with use and fades at several speeds is the distinguishing feature.

### Is this RAG?

Only in the broad sense of retrieval for an AI. Classic RAG chunks documents into embeddings and automatically pastes the most similar fragments into a model's prompt. somememos differs:

- **The agent drives the search.** It calls `search` as a tool, then reads whole files (agentic retrieval).
- **Ranking is keyword relevance plus activation**, so every result can be explained.
- **Markdown files are the content's source of truth.**
- **Time awareness** (working memory, trending, neglect) is the novel part.

Embeddings may be added later as one more ranking signal (section 12), never as a replacement for reading files.

## 2. Principles

1. **Plain markdown is the content.** Notes are ordinary `.md` files with `[[wiki-links]]`, readable and editable with any tool. What is stored refers to link targets by permanent id and what anyone sees uses current names (section 4, Identity); the two differ only in how a link's target is spelled.
2. **The sidecar has two kinds of data, treated differently:**
   - The **event log** is original information: one record per interaction with a note (which note, what kind, when). The most useful signals, such as what was read, never appear in the files. The log cannot be rebuilt from the markdown, so it is backed up, synced and exported.
   - Everything else is **derived**. The keyword index is built from the markdown, and the TimeScore scores are built from the event log. Both can be deleted and rebuilt at any time.
3. **Keep the event log.** (Decided 2026-11-27. The earlier plan forbade storing any raw activity, as a privacy feature; Mike dropped that rule.) Keeping events means scores can be rebuilt, weights and half-lives can change, experiments can replay real history, and sync stays simple. Search query text is not logged for now, only because scoring doesn't use it. How long a hosted service keeps other people's logs is decided at milestone 5.
4. **Offline where it matters.** The web app works fully on a local copy and syncs when it can, because a person needs their notes on a plane. Agents are almost always online, so the CLI talks to the server and keeps only the notes it has read. A full local copy is an option for local or offline model use.
5. **You own your brain.** An export is the user's markdown plus the event log as a plain-text file. Together they rebuild everything.
6. **Agents read files.** The index exists to point agents at the right files, not to replace reading them. Agents read them through `somememos read`, so each read is recorded.
7. **Git on the server only.** Each brain is one git repository on the server's filesystem. The server commits every accepted change, so git supplies version history, diffs and the base for merges. No git interface is exposed for now: clients use somememos's own lighter protocol (section 7), and a hosted user never needs to know git is there. Exposing the git protocol to agents later remains possible.

## 3. TimeScore: the algorithm

> **Canonical description:** Mike's blog post **"TimeScore"** at <https://mckoss.com/posts/timescore/>. Read it before implementing or changing anything in this section. It explains the motivation, derives the time-invariant log form, gives the SQL update, and compares TimeScore with Reddit's and Hacker News's rankings. If this section and the post ever disagree, the post wins and this section should be fixed.

TimeScore is Mike's algorithm (public domain, credit requested: "TimeScore algorithm courtesy Mike Koss"). Mike holds US Patent 8,140,541 on it and has said he won't enforce it. Working code accompanies the post at <https://github.com/mckoss/timescore-demos> (`site/timescore.js`, `collect/timescore.py`). The demo code is MIT-licensed; somememos carries its own implementation under Apache 2.0.

The summary below is a condensed restatement of the post, plus the choices somememos makes on top of it (time units, half-lives, derived signals).

### Definition

An event with value `s > 0` at time `t` is worth `s` at that moment and halves every half-life `h`. An item's score at time `now` is:

```
S(now) = Σ s_i · 2^(-(now − t_i) / h)
```

### Time-invariant storage

Decay is never applied to stored data. Each event is scaled up by `2^(t_i / h)` when added, so every item shares the same time-dependent factor `2^(-now/h)`:

```
Ŝ = Σ s_i · 2^(t_i / h)          (stored)
S(now) = 2^(-now/h) · Ŝ           (read)
```

Ŝ doubles every half-life and would overflow, so only its natural log is stored: the **log score** `L = ln Ŝ`. An item with no events has `L = −∞` (`NULL` in SQL).

### Operations (reference implementation)

```ts
const LN2 = Math.LN2;
export const EMPTY = -Infinity;

// Log contribution of one event. Throws unless value > 0.
export function eventScore(value: number, time: number, halfLife: number): number {
  if (!(value > 0)) throw new RangeError("value must be > 0");
  return Math.log(value) + (time * LN2) / halfLife;
}

// Log-sum-exp: ln(e^a + e^b) without overflow. Commutative and associative.
export function combine(a: number, b: number): number {
  const high = Math.max(a, b), low = Math.min(a, b);
  if (low === -Infinity) return high;
  return high + Math.log1p(Math.exp(low - high));
}

export function addEvent(L: number, value: number, time: number, halfLife: number): number {
  return combine(L, eventScore(value, time, halfLife));
}

// Decayed score at time `now`.
export function scoreAt(L: number, now: number, halfLife: number): number {
  return Math.exp(L - (now * LN2) / halfLife);
}
```

Properties the design relies on:

- **Order never changes as time passes.** Every item fades at the same rate, so a sorted index on `L` stays valid. Order changes only when events arrive.
- **Adding an event is O(1).** There is no rescoring.
- **`combine()` is commutative and associative**, so activity from separate replicas can be merged, as long as each event is counted exactly once (section 7).
- Two simultaneous events of value 1 add exactly `ln 2` to an item's log score.

### Time units and precision

- somememos measures time in **seconds since the Unix epoch**, with half-lives in seconds. The epoch must never change, or stored scores become meaningless.
- Precision: for a one-day half-life, `L` today is about `1.78e9 / 86400 · ln 2 ≈ 14,300`. IEEE doubles carry about 15–16 significant digits, so roughly 11–12 digits of score precision remain. The blog reports about eleven digits for an 8-hour half-life measured in milliseconds. Shorter half-lives lose precision faster; treat about one hour as the minimum.

### Half-lives

Each item keeps one log score per half-life:

| Name  | Half-life | Meaning                    |
|-------|-----------|----------------------------|
| day   | 1 day     | what I'm doing right now   |
| week  | 7 days    | current focus              |
| month | 30 days   | ongoing projects           |
| year  | 365 days  | the long-term self         |

### Derived signals

- **Trending (heating up):** `D = L_week − L_month`. D does not depend on `now`, so it can be indexed directly. (The demos build their "Weekly trending" lists this way.)
- **Neglected (cooling but important):** a high year score with a low month score, for example ranked by `L_year − L_month`.
- **Guidance from the blog post on trending.** One recent event on an otherwise quiet item is "all trend", so rank trending only among items with enough recent activity (for example the top 100 by week score), then order those by D. Dividing the ratio by its steady value (about 0.24 for week over month with daily activity) makes 1.0 mean an item's usual pace.
- An item with no events in either half-life has no derived signal and sorts last.

## 4. Data model

### Items, events and kinds

- **Items are notes** (one markdown file each). Search works on **sections**; activation is scored per note. Whether to score sections too is an experiment (section 5).
- **Dangling links** (`[[links]]` to notes that don't exist yet) are items too, from M1, keyed by the link's target text. Emerging topics surface before a note exists. When the note is created, the dangling item's history carries over to it.
- **Events** are interactions with a note. There are three kinds, each recorded by the client that sees it happen:

  | Kind      | What happened                                                                  | Event time                                   |
  |-----------|--------------------------------------------------------------------------------|----------------------------------------------|
  | `read`    | The note was read through somememos (`somememos read`; later MCP and the PWA)  | when it was read                             |
  | `edit`    | The note's content changed (committed through the CLI, or saved in the PWA)    | the file's modification time, at most now    |
  | `mention` | An edit added a `[[link]]` to the note (or to a dangling target)               | the same time as that edit                   |

- **An event is dated when the interaction happens.** A date written inside a note (a deadline, a meeting next week) is content, not an event time. Writing about next week's meeting is an event today.
- **Weights and every other ranking parameter are set by experiment, not by intuition** (section 5, Evaluation). Until an experiment has measured them, every weight is 1. That is a placeholder, not a choice.
- **Link spreading is not stored.** If activation should spread across links, it is computed at query time from neighbors' scores, so its strength, direction and depth can be tuned by experiment. It starts switched off.

### Identity: permanent ids and names

Decided 2026-11-28, replacing identity by path, and built in 0.7.0. Wherever this section and older text in this plan disagree, this section is the design. "As built" at the end of this section lists where the code differs from the text.

**Why.** With identity by path, renaming a folder is one rename per note. A replica that was offline at the time can then create a note in the old folder, edit a note at its old path, or log reads against it, and each of those has to be guessed at. Git has the same problem and answers it with heuristics. somememos records the rename instead, and makes names a property of an object that never changes identity.

**Objects.** Every note and every folder is an object with a permanent id, made by the client that creates it (`n_` or `f_` plus 16 random base-32 characters; the root folder is `f_root`). An id is never changed and never reused.

- A **dangling link target** is a note object with no text and no folder. When a note of that name is created, it takes that id, so nothing that links to it changes.
- A **deleted** note keeps its id. If anything still links to it, it is a dangling target again.
- Events, scores, change records, the keyword index, backlinks, version history and sync all refer to ids. Rename records disappear from scoring: a rename never moves a score, because the score was never attached to a name.

**The name table.** Each object has one current `(parent folder, name)`. Every change to that pair (create, rename, move, delete) is a **name record** in the event log: `{ id, object, parent, name, time, client }`. The name table is derived by replaying name records in order, so it can always be rebuilt, and it can be read as of any earlier point.

- Within one folder, names are unique, compared case-insensitively and Unicode-normalized.
- A folder can never be moved inside itself.
- Empty folders are kept but not shown.
- Folder roles are still path patterns in the config. Renaming or moving a folder that a role pattern names rewrites the pattern in the same change.

**Stored text and visible text.** The stored form of a note is its markdown with every `[[wiki-link]]` and `![[embed]]` target replaced by the target's id: `[[id:n_4k2m…#Heading|label]]`. Heading anchors, labels, and everything inside code are kept exactly as typed. (`:` cannot appear in a file name, so the stored form cannot collide with a typed name. Markdown links `[text](path)` are not wiki-links and are left alone.)

- **Rendering** turns the stored form into what every consumer sees: the web app's editor and note view, `somememos read`, working folders, exports, the public blog. An id renders as the note's bare name when no other note shares it, and as its full path from the root otherwise.
- **Reading back** turns visible text into the stored form, resolving each link by the rules under "Link resolution" against the name table *as of the version the text was rendered at*. A link that matches nothing creates a dangling object.
- The round trip is exact except for the spelling of a link target: `[[topic]]` and `[[wiki/Topic]]` both come back as the current name. Rendering then reading back, under one name table, always returns the same stored text (a property test).
- **A resolved link stays resolved.** Resolution happens once, when the text is saved. Creating another note of the same name later never re-points an existing link.
- Content hashes are taken over the stored form, so a rename does not make any linking note look changed.
- The keyword index is built from visible text. A note that links to a renamed object is reindexed; backlinks say which.

**Links: a second name for a note.** Decided 2026-11-28. A note can be reached by more than one name, so that `AGENTS.md` and `CLAUDE.md` are one note and can never drift apart.

- A link is a third kind of object in the name table, with its own id (`l_…`), its own folder and name, and a target note id. It has no text of its own.
- Reading, editing, history and events through a link's name all act on the target note. There is one text, one history and one score.
- A `[[link]]` typed with a link's name is stored as the target note's id, and renders as the note's own name.
- Renaming or moving a link, or the note, never breaks the other: the link points at an id.
- Deleting a link leaves the note. Deleting the note leaves a broken link, which is listed and resolves to nothing until it is deleted or retargeted. A link cannot point at a folder or at another link.
- In a plain folder a link is a relative symbolic link (a copy kept in step where the filesystem has none). `import-git` and folder import turn a symbolic link to a note into a link.
- Made with `somememos ln <note> <new name>` or "Add another name" in the web app.

**Renames and moves go through somememos only** (`somememos mv`, or Rename in the web app). A rename or move writes name records and nothing else: no note gets a new version. No client ever infers a rename. In a folder of plain files, a file renamed or deleted with another tool is reported (a missing file and an unknown file) and changes nothing until the person uses `mv`, `rm`, or commits the unknown file as a new note.

**Working copies hold visible text.** A plain folder (the CLI's local mode, a remote working folder, a clone) holds rendered files, all rendered at one names revision, which the sidecar records.

- When names change, locally or through sync, somememos rewrites link targets in those files, including files with uncommitted edits: read back with the old names, written with the new. It changes only links that would otherwise point somewhere else or nowhere. This is the one case where somememos edits a file on its own, and it is not an edit event: the stored form does not change.
- A file is "modified" when its stored form differs from the recorded hash, so respelling a link is not a change.
- The server's git repository and the web app's local database hold the stored form, one file per note id. A raw copy of the repository is therefore not a readable set of notes; an export is.

**Sequencing.** Order comes from counters, never from clocks.

- The server stamps every accepted change, name records included, with the mutation counter.
- A client keeps two counters: the server's value at its last sync (its **base**), and a **local sequence** for what it has done since. Every local operation is queued with both.
- On sync the server takes the queue in local order, on top of the names as of the base, so a queued rename changes how the next queued operation's names are read. Each accepted operation gets a mutation number.
- A brain with no server uses its local sequence alone.

**When two replicas disagree,** the server decides by order of arrival, and nothing is lost:

| Case | Outcome |
|---|---|
| The same object renamed or moved by both | The later arrival wins; both are in the history. |
| A rename or move to a name already taken in that folder | Rejected. The client is told and takes the server's name. |
| A move that would put a folder inside itself | Rejected, the same way. |
| Two new notes with the same name in one folder | The later one is accepted as `name.conflict-<client>-<date>`. |
| Two new folders with the same name in one folder | Merged: the later id becomes an alias of the first, and its children move across. |
| An edit whose base hash is stale | A conflict copy, as before, now a new note beside the current one. |
| An operation that depends on a rejected one | Rejected with it, and reported together. |

**Migration.** The log format goes from 1 to 2. A version 1 log is converted once: every path that ever appears gets an id, following its rename records in time order, and rename records become name records. `import-log` accepts both formats. Scores are rebuilt from the converted log. `import-git` assigns ids as paths appear and turns git's renames into name records.

**Details settled after mapping the code (2026-11-28).** These refine the text above and win where they differ.

- **Name records** say what happened and the whole new state: `{ op: "create" | "rename" | "move" | "retarget" | "delete" | "merge", id, object: "note" | "folder" | "link", parent, name, target?, into? }`, where `id` is the permanent id of the thing named. In the log each is wrapped with its own record id, time and client, like every log entry. A deleted note keeps its last name with no folder, which is the same state as a dangling target. They are deduplicated by record id, travel in the sync response's `names` (never in `events`), and carry the server's mutation number once accepted.
- **Ids** use Crockford's base-32 alphabet in lower case (no `i`, `l`, `o` or `u`): `n_`, `f_` or `l_` and 16 characters, plus `f_root`.
- **Note and link names are stored without `.md`.** Uniqueness within a folder compares file names, so a note `x` (the file `x.md`) and a folder `x` can sit side by side, while a folder `x.md` clashes with the note. The old name-clash handling goes away.
- **Replay order on a syncing client** is: accepted records by mutation number, then its own pending records by local sequence, skipping rejected ones. Because a sync can put another replica's rename ahead of a pending local one, each client keeps a local **names revision** that only ever grows, and every change to its effective table, including such a reorder, is a new revision. Working folders record that revision. The revision history is kept with the event log, not with the derived index, so rebuilding the index never strands a working folder.
- **Merged ids are aliases.** When the server merges two folders, or two dangling targets created on different replicas for the same name, the later id stays valid as an alias of the first. Stored text is never rewritten for a merge.
- **Dangling targets** have no folder and are matched by their normalized name. Reading text back reuses an existing one before making a new one. Creating a note whose name matches claims it, in any folder; if two replicas claim the same one, the later gets a fresh id and the ordinary same-name rule.
- **Excluded notes and attachments keep their links as typed.** They are never turned into ids, so the names of excluded objects never reach another replica, and the server leaves excluded objects out of `names`.
- **"Names change" includes creates and deletes,** because a note renders by bare name only while that name is unique. The index pass reindexes the notes that link to any id whose name collides with a created, renamed or deleted object.
- **A new file in a plain folder is still picked up automatically** as a new note, as today. Only when a known file is missing at the same time, which may be a rename done with another tool, are both reported and left alone until `mv`, `rm` or `commit` says which it was.
- **Respelling never looks like an edit.** After rewriting a working file, its new fingerprint is recorded with the unchanged stored hash in the same step. A journal written before the first file lets an interrupted respell finish on the next start.
- **The remote CLI keeps a copy of the name table** in its working folder (`GET /api/brains/{brain}/names?since=`), since it must read files back to tell whether they changed.
- **The server commits the name table** (`names.json`) to the brain's repository with every name change, so history, restore and the public blog can show the names as they were at any commit, and a rename is still one commit.
- **Rejections** use one status, `rejected`, with a reason: `name-taken`, `cycle`, `claimed`, `source-immutable`, `excluded` or `depends-on-rejected`.
- **A conflict copy records the id of its original** in its change record, in place of naming it in the message.
- **A folder rename that rewrites a role pattern** sends the config with the name operations, applied in one transaction. Whether a note is excluded is judged by its path as of each operation.
- **Upgrading.** A brain with no server converts in place. A server on protocol 2 refuses protocol 1 clients plainly. A synced copy with nothing waiting to send starts again from the server; one with unsent changes is told to export them first. No brain is on the production server yet, so nothing more elaborate is built.

**As built (0.7.0).**

- **Merged ids and stored text.** Stored text is never rewritten *by* a merge, but text that names a merged id would hash differently on different replicas. So the replica that wrote such a version corrects its own: after a sync it maps the alias to the survivor, stores that without an event, and sends it as an ordinary write next round.
- **Merged ids and scores.** Events logged under an alias count for the survivor. Scores are folded together with the names; when the set of merges changes, the log is refolded, so the result depends only on the events and the merges, never on the order they arrived. The burst rule treats both ids as one note.
- **A reset re-sends names.** After "Compare again", or connecting to a different second brain, a client sends every name it holds again. The same server answers "duplicate"; another applies the ordinary rules.
- **A delete racing an edit after a reset** (0.10.2). After "Compare again" a copy has no base versions, so its unsent delete goes by name only. A copy now records the hash of the text it removed, and that record survives a reset. If the server holds different text for the note when the delete is sent, that text is kept as a conflict copy before the delete goes through; the same text is deleted as before. Before this, an edit made on another device in that window was deleted everywhere without a word. A copy also sends text it still holds for a note another copy deleted, and never rewrites a version it cannot send. The server's rules are unchanged.
- **A move or link never commits an edit.** A note with uncommitted changes stays uncommitted through a rename.
- **Activity counts** (`status().activity`) leave name records out; `status().events` counts every log entry.
- **Speed** (SQLite, 5,000 notes, medians): a save 12 ms, a read 2.7 ms, a create 15 ms, renaming a folder of 500 notes 226 ms, all nearly independent of size. Opening and the first read take 126 ms, about 2.5 times the time before ids, because the name log is replayed once; a saved snapshot of the name table would remove that.
- **Not built:** a role pattern rewritten by a folder move is sent through the shared-settings step, not in the same request as the rename. Two edge cases around excluded folders need a full resync of other replicas: a folder excluded and later included again, and an object created inside an excluded folder and later moved out.
- **The CLI** reads a note in local mode exactly as it is on disk, runs `import-git` best before anything else has indexed the folder (only then is the full history of names recorded), and refuses to sync a clone that was converted from the old format, explaining how to start a fresh copy.
- **Converting the old format.** A note whose first place was still taken when it was created (a same-second rename chain) and which no longer exists becomes an unplaced note under its name, so every converted event and change record lands on a note in the name table. Files in a version 1 server repository that no client could have sent are left in place.
- **Restore by id.** `history` and `restore` accept a note id, because a deleted note has no path. Restoring a deleted note puts it back at its last path with the same id.
- **The server keeps each second brain's name table in memory**, checked against the log inside every request's transaction and extended, never trusted blindly; two server processes on one database stay correct. At 5,000 notes an empty sync takes about 430 ms and a save about 430 ms on the test machine.
- **Excluded folders are a boundary on every route** (second security review, docs/security-review-2026-11-29.md). The server refuses any operation that acts on an excluded object before reading anything about it, sends no text, hash or name for one, and does not follow a second name into one. New names are limited to 255 bytes. A public blog post names a private note by the link's label, or else by the note's name when the post was last changed, never by a later name.
- **A note whose text is not on this device** (0.10.1). A note over 2 MB stays on the device that has it while its name syncs, and a sync stopped part-way can also leave a name ahead of its text. Every host now tells that state from an empty note: reading it says the text is not on this device, saving, restoring and deleting it there are refused (a device can never make a version of a note it never had), and search and the activation lists leave it out. Renaming and moving it are allowed. The device that has a too-large note lists it, with its size, in `status`, in the result of `sync` and in the web app's sync panel. In a working folder, a file written at such a note's path is kept out of the index and becomes a conflict copy when the text arrives.
- **The web app** names files that clash only by case `name (2).md` on import, and names the kept copy of a conflict `name (copy <date>).md`.

**Choices made while writing this, for Mike to confirm** (QUESTIONS.md): the `id:` link syntax and id format; working folders holding visible text with no stored copy beside them; notes stored by id in the server's repository; folders merging on a name clash; the stored form in an export being visible text (so an export stays a plain folder of notes, with the name records in `events.jsonl`).

### The event log

The event log is the source of truth for all scores.

- It is **append-only**. Each record has a unique id, the item, the kind, the time, and the client that recorded it.
- A note that is renamed gets a **rename record** (old path, new path), so its history follows it. The index pass detects a rename when a path disappears and a new path appears with the same content. *(Superseded by Identity above: name records replace rename records, and renames are never detected, only recorded.)*
- Every event is logged as it happened. Rules that treat events differently, such as counting a burst of saves to one note as a single edit, are applied when the log is folded into scores. That keeps them tunable by experiment.
- **Scores are folded from the log, per kind and unweighted.** Each event adds value 1 to the log score for its `(item, kind, half-life)`. Weights are applied when scores are read:

  ```
  L(item, h) = logsumexp over kinds k of ( ln w_k + L_k(item, h) )
  ```

  So changing a weight needs no rebuild. Changing a half-life, or a folding rule, needs a rebuild from the log, which is always possible.
- Excluded folders never appear in the log.
- Search query text is not logged.

### The change log

somememos keeps the change log itself. Agents are not asked to write changelog files. (Decided 2026-11-27, replacing the vault's rule that agents append to `logs/` by hand.)

- Every `commit` makes one **change record**: the time, the client, the notes that changed, and the message the agent gave.
- The agent supplies only what it alone knows, the reason, as the commit message: `somememos commit -m "<op> <summary>"`. The optional first word is an operation tag (`ingest`, `update`, `session`, `query`, `lint`, as the vault uses today). Further lines can give per-note reasons and sources.
- A message is expected but not required. A commit without one still works and still records what changed.
- `somememos log` shows the change log, newest first. It can be narrowed to one note (that note's history, with reasons and sources), to an operation, or to a date range. By default it hides changes that touch only `dated` files, so routine diary and todo maintenance doesn't crowd out changes to memos.
- Change records are original data. They are stored beside the event log, exported with it, and on the server each one is also the message of that change's git commit.
- Messages can be searched (`somememos log --query`), and they are the best source of queries for the experiments (section 5).
- Because the log is no longer a note full of links, a change no longer counts twice, once as an edit and once as a mention from its log entry.

### Storage as built

Implemented in `packages/core/src/storage` (interfaces, folding, an in-memory reference) and `packages/cli/src/store` (SQLite). The table sketches below are illustrative; the code is the reference. Points that differ from the sketches:

- Notes are keyed by path. A section's id is its note's path plus its position, so ids stay the same across rebuilds.
- The term index stores each term's positions as well as its counts, which is what makes quoted phrases work.
- Change records have their own tables beside the event log.
- **Scores are combined in application code**, not with the SQL statement shown below. SQLite and Postgres would each round that statement slightly differently; doing it in core makes every store agree exactly. Scores rebuilt from the log agree with incrementally folded ones to within rounding in the last digits.
- **Renames apply by time.** An event dated at or before a rename counts toward the new name, following chains of renames. An event dated after it stays with the old name. So a late-arriving event from before the rename follows the note, while a new note that later reuses the old path starts fresh.
- **Ties are part of the rule** (settled 2026-11-27, after a property test found arrival order leaking into scores). Renames dated the same second are simultaneous: a chain only continues with a rename dated strictly later, so `a→b` and `b→c` in one second move `a`'s history to `b` and `b`'s to `c`, and `a→b` with `b→a` swaps them. Of several renames of one item in one second, the one with the smallest id applies. An event at exactly a rename's second counts toward the new name. Nothing depends on a copy's own arrival sequence, so every copy holding the same entries computes the same scores. An incremental fold that receives same-second renames that interact in another order than this rule refolds from the log.
- Folding is safe when several processes run at once: a fold that loses the race is recomputed, never double-counted. Every committed state is the canonical fold of the log up to its cursor, so once every process has folded to the end the scores equal a rebuild. A refold (after a late rename or event, or a changed half-life or burst window) replaces the scores in one atomic batch checked against the cursor, never in steps another process could interleave with.
- Every implementation must pass one shared conformance test suite, which the Postgres implementation will also run.

### One engine for every host

The CLI, the web app and the server all run the same code (restructured 2026-11-27):

- **`packages/core/src/engine`** is the single interface a host calls: index, search, list, read a note, save, rename, delete, commit, show the change log, status, and export or import the log. Calls are serialized. Results are plain data that can cross a worker or network boundary, and a refused request raises a typed error that never names an excluded path.
- **`packages/core/src/indexing`** holds every rule about how a changed note becomes index entries and events.
- **A content store** is where note text lives: files on disk for the CLI, a table beside the event log for the browser. A note's content hash is the SHA-256 of its UTF-8 text.
- **`packages/sqlite-store`** is the one SQLite implementation of storage, written against a small synchronous driver interface. `node:sqlite` is one driver; SQLite compiled for the browser is another.
- **Saving through the engine carries the hash the edit was based on.** If the stored note has changed since, the save is refused and the current text is returned to merge against. This is the same check sync will use.
- A link or embed of a file that isn't markdown (for example `![[photo.png]]`) is ignored unless it resolves to a note.

### One-time import from git

An existing vault that has lived in git (Mike's has) carries years of history. `somememos import-git` reads that history once and writes it into the event log: an `edit` event for each commit that changed a note, and a `mention` event for each `[[link]]` a commit added, both at the commit's time, following renames. Imported events get ids derived from the commit, so running the import twice adds nothing. After the import, clients have no further use for git. When the vault moves to the server, its repository becomes the brain's version store (section 7).

### Folder roles and the default layout

A brain's config maps **roles** to path patterns. somememos works with whatever a brain declares, and a brain that declares nothing treats every file as a memo.

| Role       | Default folder | Treatment                                                                          |
|------------|----------------|------------------------------------------------------------------------------------|
| `memo`     | `memos/`       | A lasting note. Scored and searchable; what `hot`, `trending` and `neglected` show |
| `dated`    | `diary/`       | An entry for one day, with the date known from the path. Searchable and a source of mentions. Whether dated entries are scored is an experiment |
| `source`   | `sources/`     | Immutable source material. Searchable; a commit that changes one is refused        |
| `blog`     | `blog/`        | A dated post the owner can publish on the somememos website (section 8). Scored and searchable like a memo, with its date known from the path |
| `guide`    | `AGENTS.md`, `preferences/`, `skills/` | Guidance for agents (below). Searchable, kept out of the activation lists |
| `excluded` | (none)         | Never indexed, logged or shown                                                     |

- **The product calls the whole thing a "second brain"** in everything a person reads (decided 2026-11-28); "brain" remains the short name in code, the API and this plan.
- **A lasting note is called a memo**, in keeping with the name somememos. (Elsewhere in this plan, "note" means any markdown file in a brain.)
- **New brains start with `memos/`, `diary/`, `blog/` and `sources/`.** The layout is a default, not a requirement: any brain can map the roles to its own folders.
- **A dated entry's date is content, not an event time.** It is used to filter and display (for example, "what did I write last week"). The TimeScore event is still dated when the entry was actually written.
- `somememos diary` prints the path of today's dated entry, creating it if needed, so agents always write to the right place.

### Guidance for agents: instructions, preferences and skills

Decided 2026-11-28; in the backlog as milestone G (IMPLEMENTATION.md), after sign-in. A second brain also holds what its owner wants every agent to know, so that it is written once and reaches every machine an agent runs on.

- **A new role, `guide`,** for notes that tell agents how to work rather than recording what the owner knows. By default it covers:
  - `AGENTS.md` at the root (with `CLAUDE.md` and the like as links to it; see Identity, Links): the owner's standing instructions;
  - `preferences/`: one note per application, tool or topic (for example how the owner likes commit messages written, or which calendar to use);
  - `skills/`: one folder per skill, each with a `SKILL.md`, shared by every agent connected to the second brain.
- **Guide notes are searchable and have history like any note, but stay out of `hot`, `trending` and `neglected`.** Agents read their instructions at the start of every session; counted as activity, that would fill the hot list with them. Their reads are still logged, so an experiment can revisit this.
- **Agents get them through the CLI:** `somememos guide` prints the instructions and lists preferences and skills; `somememos read` fetches one. A later command installs the `skills/` folder into the place an agent looks for skills on that machine, and keeps it in step.
- **`somememos guide` as built (0.11.0).** It prints the instructions note in full, then the preferences and the skills one line each, with the command to read one. `engine.guide()` returns the same on every host, and the remote CLI reads it from `GET /api/brains/{b}/guide`.
    - The instructions note is the root note the guide role names: `AGENTS.md` when it is one, otherwise the first by name. A root `AGENTS.md` that no guide pattern covers (a second brain from before the role existed) is not taken as instructions; `guide` says so and points to `somememos init --guidance`.
    - A note's one line is its `description` (or `summary`) property when it has one, otherwise its first sentence, cut to 200 characters. It is worked out on each call and never stored.
    - A skill is a folder directly in `skills/` with a `SKILL.md`; other markdown beside it is listed by path.
    - Reading the instructions this way logs one read of that note, as `somememos read` would; the lists log nothing. `--no-record` skips the read.
    - `somememos help agents` tells an agent to run `somememos guide` first. Nothing is installed into an agent's own settings: an agent runs it because its instructions say to.
- **Open:** a skill is often more than markdown (scripts, templates). somememos stores only markdown today, so files of other kinds in `skills/` wait on the attachments question (section 12, item 0). Until then a skill is its `SKILL.md` and any other markdown beside it.

### What does *not* count

- **Search results and activation lists are not events.** Appearing in `search`, `hot`, `trending` or `neglected` output never adds to the log. Counting them would make popular results more popular.
- **Reads that bypass somememos are invisible.** Agents are told to read notes with `somememos read`, never `cat`.
- **Changes that arrive through sync are not new events.** The client that made an edit records it; a client that receives it does not.
- **Future-dated events are rejected.** A future event's contribution today already exceeds its full weight, and it grows the further out it is.
- **A known risk to measure:** an agent that reads what the hot list shows it feeds the hot list. The read weight experiment must check for this loop.

### Sidecar layout

Every brain is a directory of markdown files plus a `.somememos/` directory:

```
my-brain/
  notes...md
  .somememos/
    config.json     folder roles, exclusions, half-lives, weights
    events.sqlite   the event log: original data, backed up and synced
    index.sqlite    derived: keyword index, links and scores; safe to delete
```

### SQLite schema (first draft)

```sql
CREATE TABLE notes (
  id          INTEGER PRIMARY KEY,
  path        TEXT NOT NULL UNIQUE,   -- relative to brain root, '/' separators
  title       TEXT,
  content_sha TEXT NOT NULL,          -- for change detection and sync
  mtime       INTEGER NOT NULL
);

CREATE TABLE links (                  -- from [[wiki-links]]
  src_id  INTEGER NOT NULL REFERENCES notes(id),
  target  TEXT NOT NULL,              -- resolved path, or raw text if dangling
  PRIMARY KEY (src_id, target)
);

-- One row per '##' section (plus the preamble before the first heading).
CREATE TABLE sections (
  id          INTEGER PRIMARY KEY,
  note_id     INTEGER NOT NULL REFERENCES notes(id),
  heading     TEXT,
  body        TEXT NOT NULL,
  title_len   INTEGER NOT NULL,       -- field lengths in tokens, for BM25
  heading_len INTEGER NOT NULL,
  body_len    INTEGER NOT NULL
);

-- The term index: how often each term occurs in each field of each section.
CREATE TABLE postings (
  term       TEXT NOT NULL,
  section_id INTEGER NOT NULL REFERENCES sections(id),
  title_tf   INTEGER NOT NULL,
  heading_tf INTEGER NOT NULL,
  body_tf    INTEGER NOT NULL,
  PRIMARY KEY (term, section_id)
) WITHOUT ROWID;

CREATE TABLE scores (
  item       TEXT NOT NULL,           -- note path, or dangling link target
  kind       TEXT NOT NULL,           -- 'read' | 'edit' | 'mention'
  half_life  TEXT NOT NULL,           -- 'day' | 'week' | 'month' | 'year'
  log_score  REAL NOT NULL,           -- no row means no events (−∞)
  PRIMARY KEY (item, kind, half_life)
);

CREATE TABLE meta (                   -- schema version, last event folded into scores
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
```

Those tables are all derived and, in an offline client, live in `index.sqlite`. The event log lives in `events.sqlite`. The server keeps the same tables in Postgres, with a brain id on every row (section 9). The schema uses only plain tables and ordinary SQL so it works in both databases.

```sql
CREATE TABLE events (
  seq     INTEGER PRIMARY KEY,        -- local arrival order
  id      TEXT NOT NULL UNIQUE,       -- globally unique; sync ignores an id it has seen
  item    TEXT NOT NULL,              -- note path, or dangling link target
  kind    TEXT NOT NULL,              -- 'read' | 'edit' | 'mention' | 'rename'
  time    INTEGER NOT NULL,           -- Unix seconds, when the interaction happened
  client  TEXT NOT NULL,              -- which client recorded it
  detail  TEXT                        -- for 'rename': the new path
);
```

Folding one event into the scores is a single atomic statement, following the TimeScore blog (`:e` is the event's log contribution):

```sql
INSERT INTO scores (item, kind, half_life, log_score)
VALUES (:item, :kind, :hl, :e)
ON CONFLICT (item, kind, half_life) DO UPDATE SET
  log_score = max(log_score, :e) + ln(1 + exp(-abs(log_score - :e)));
```

(`ln`/`exp` need SQLite's math functions. If the chosen driver lacks them, compute in application code inside a transaction.)

`index.sqlite` records the `seq` of the last event it folded, so folding catches up after a crash without counting an event twice. Deleting `index.sqlite` and folding the whole log again gives the same scores.

The weighted total per item is computed in application code when a query runs. A personal brain has a few thousand notes, so scanning every score is fast. A hosted service with large brains can cache the totals for the current weights.

### Export format

`somememos export` writes the event log as `events.jsonl`, one JSON record per line in time order. The markdown plus this file rebuilds the whole sidecar.

## 5. Ranking and search

- **Keyword relevance is computed in somememos's own code**, in `packages/core`, not by a database's full-text search. The server uses Postgres and offline clients use SQLite, and their built-in search engines rank differently, so relying on them would order results differently online and offline. Core tokenizes and stems the text, the database stores only a term index (which terms occur in which section, and how often), and core computes a BM25 score `r` (higher is better) with separate weights for a match in the title, the heading and the body. Ranking is therefore identical in the CLI, on the server and in the PWA, and every part of it can be tuned by experiment.
- **Combined rank key:** `ln(r) + α · L_h`, where `h` is the chosen half-life and `L_h` is the item's weighted total across event kinds (section 4). With `α = 1` this ranks by relevance × activation.
- **Keyword search only, for now.** No embeddings. Semantic search may come back later if an experiment shows keyword search misses notes that agents can't find by rephrasing (section 12).
- **Time-invariance survives.** Converting `L` to "now" subtracts the same `now · ln2 / h` from every item, so the order is the same at any time. Nothing is recomputed as the clock moves.
- Query modes:

  | Mode        | Ranks by                                       |
  |-------------|------------------------------------------------|
  | `hot`       | relevance × day or week activation             |
  | `trending`  | relevance, then `L_week − L_month`             |
  | `neglected` | relevance, then high `L_year`, low `L_month`   |
  | `all`       | keyword relevance only                         |

- **Search covers everything that is indexed**: memos, dated entries and sources. Only excluded folders are left out. The activation lists show only memos and dangling links, since those are the only scored items.
- With no keywords, each mode ranks by activation alone. That's the "what's on my mind" view an agent reads at session start.
- Results return note path, section heading, a snippet, and the score components, so a ranking can always be explained.

### Evaluation: experiments decide the scoring

No ranking parameter is chosen by intuition. `somememos eval` replays the brain's own event log, and the measured winner becomes the default.

- **Orientation cases (no keywords).** At a past moment, fold only the events before it. Does the `hot` list contain the notes that were read or edited in the following day or week? This tests activation alone, which is what an agent reads at session start. It needs only the event log, so it works for every kind of event, reads included.
- **Search cases.** A query, a time, and the notes that were the right answers. Two sources:
  - *From imported git history:* the query is a commit's message plus any changelog text it added, and the answers are the existing notes that commit changed. The keyword index is rebuilt as of the commit's parent, so the answer isn't leaked by later text.
  - *Hand-written:* a file of questions, each with the notes that answer it. Whether the vault's changelog entries are descriptive enough to skip this is an open question (section 12).
- **Metrics.** *Recall@k*: the share of right notes that appear in the top k. *MRR* (mean reciprocal rank): 1 divided by the position of the first right note, averaged over cases. These only compare setups offline. They never touch a score.
- **What gets compared:** per-kind weights, `α`, half-lives and which of them drive each mode, how bursts of edits are counted, the keyword scoring parameters (title, heading and body weights, and BM25's `k1` and `b`), link spreading (off, outgoing, backlinks; strength), and note-level vs section-level scoring.
- **Limits.** Imported history holds edits and mentions but no reads. The read weight can be measured once the log has collected reads from real use.
- **Privacy.** Evaluation cases come from private notes, and this repository is public. Nothing from a real brain may reach it:
  - Case files and per-case output are written only inside the brain's own `.somememos/` directory. `eval` refuses to write anywhere inside a somememos source checkout.
  - What may be recorded here is aggregate numbers only: a metric per parameter setting, and the number of cases. No query, path, title or name, and no example drawn from a real case.
  - Tests and documentation use a synthetic brain made by a generator script, never a sample of real notes.
  - The repo's `.gitignore` covers every sidecar file, and CI fails if a database or an event log export is committed.

### First experiment results (2026-11-27)

Run with `somememos eval` on one real vault: about seven months of history, imported from git. Only aggregate numbers are recorded here. There were 247 search cases (each commit's message as the query, the memos it changed as the answers, the index rebuilt as of the commit's parent) and 272 orientation cases (which memos have activity in the following week). MRR is mean reciprocal rank; R@10 is recall in the top ten.

| Question | Result |
|---|---|
| Does activation help search? | **Yes.** Keyword only: MRR 0.43, R@10 0.60. Keyword plus activation: MRR 0.59, R@10 0.77 |
| How strongly should activation count (`α`)? | **Less than 1.** MRR 0.51 at `α` = 2, 0.59 at 1, 0.62 at 0.5, 0.64 at 0.25 |
| Which half-life drives `hot`? | **Week** for search (MRR 0.59, against 0.57 day, 0.53 month, 0.45 year). For orientation, day has the best MRR (0.72 against 0.64) and week the best R@20 |
| Count a burst of events on one note as one? | **Yes.** With a one-hour window, orientation MRR rises from 0.64 to 0.75 and search from 0.59 to 0.61 |
| Weight of a mention against an edit | **No clear winner.** 0.5 and 1 are within noise; 0 hurts orientation (MRR 0.61 against 0.64 to 0.66); 2 is slightly worse |
| Keyword parameters | **Title weight 5 and body `b` 0.5** are best (keyword-only MRR 0.46, against 0.43 at the placeholders). `k1` makes no measurable difference |
| Link spreading | **It hurts in every form tried.** Search MRR falls from 0.59 to between 0.30 and 0.51. Stays off |

**These defaults are in the code as of v0.4.0.** **Defaults chosen from this:** `α` 0.5, a one-hour burst window, title weight 5, body `b` 0.5, `hot` on the week half-life, mention weight 1, link spreading off. With `α` 0.5, the burst window and the keyword changes together, search MRR is 0.64 and R@10 0.81.

**How far to trust it:** this is one vault and one kind of query, the settings were chosen and measured on the same cases, and differences under about 0.02 are noise. The read weight is unmeasured, because imported history has no reads. Section-level scoring has not been tried. Rerun as real use accumulates.

### The burst rule

Of one item's events of one kind, taken in time order, an event counts only if it is at least the burst window after the last one that counted. The default window is one hour, chosen by the experiments above; 0 switches the rule off. History follows a renamed note. The rule is applied when the log is folded into scores, identically in every store, and its result depends only on the set of events, never on the order they arrived in: an event that arrives late, or a rename that merges two histories, triggers a refold from the log. Changing the window rebuilds the scores, as changing a half-life does.

### Keyword scoring details

Implemented in `packages/core/src/keyword`. Title weight and body `b` below were measured on 2026-11-27 (see the results above). The heading weight, the title and heading `b`, and `k1` are still placeholders.

- **Tokens:** text is lower-cased and stripped of diacritics, and a token is a run of letters and digits. `snake_case`, `kebab-case` and dotted names split at the punctuation; `camelCase` does not split. No stop words are removed.
- **Stemming:** the Porter stemmer, on by default and switchable off. An index records whether it was built with stemming, and a query must use the same setting.
- **Scoring:** BM25F over three fields, with an inverse document frequency that is never negative. Defaults: `k1` 1.2; `b` 0.5 for title, heading and body; field weights title 5, heading 2, body 1.
- **Queries:** a section matches when it contains any query term (an option requires all of them). Quoted phrases match consecutive words within one field, which needs term positions in the index.
- **Storage keeps counts, never scores.** Per section: the three field lengths. Per term and section: the term's frequency in each field, and its positions. Scores are computed at query time so the parameters stay tunable.

### Link resolution

Under the identity design these rules run once, when text is saved, to turn a typed target into an id; they no longer run at index time.

Implemented in `packages/core/src/markdown`. A `[[target]]` resolves, in order, to: an exact path (with or without `.md`); a path relative to the linking note's folder; then a unique file name anywhere in the brain, case-insensitively. When several notes share the name, the one in the linking note's folder wins, then the shortest path. Anything else is a dangling link, keyed by the target trimmed, lower-cased and without `.md`. A link to a heading in the same note (`[[#heading]]`) is not a link. Only `##` headings written with hashes start a section.

## 6. Interfaces

### CLI (`somememos`)

```
somememos init [dir]                 create .somememos/ with default config
somememos search <words> [--mode hot|trending|neglected|all] [--limit N]
somememos hot | trending | neglected list notes by activation only
somememos read <path>                place the note in the working folder, print it, log a read event
somememos commit [-m msg] [paths]    send edited notes to the brain; log the edits and a change record
somememos log [path] [--op x]        show the change log, newest first
somememos status                     edited notes not yet committed; counts; config in effect
somememos diary                      print the path of today's dated entry, creating it if needed
somememos index [--rebuild]          update the derived index and scores (local mode)
somememos import-git                 one-time: write a vault's git history into the event log
somememos export                     write the event log as events.jsonl
somememos eval [--cases file]        run the ranking experiments (section 5)
```

**The agent's flow is search, read, edit, commit.**

- `search` and the activation lists only list notes: path, heading and a snippet. They place nothing and log nothing.
- `read` is the selection step. It puts the note into a **working folder** that mirrors the brain's paths (so relative links and ordinary tools work), prints it, and logs the read.
- The agent edits the file in the working folder with its ordinary text tools.
- `commit` sends each changed file together with the content hash it had when it was fetched. If that is still the brain's current version, the edit is stored and its `edit` and `mention` events are logged. If someone else changed the note meanwhile, the commit is refused for that file and the current version is saved beside it, so the agent can merge and commit again. New notes are created in the working folder and committed the same way. The `-m` message says why, and becomes the change log entry (section 4).
- **Forgotten commits.** Every command checks the working folder for files edited since they were fetched and not yet committed, and prints a reminder naming them. `status` lists them on request. Whether the client should commit them itself instead of reminding is an open question (section 12).

**Two modes, one flow.**

- *Local mode* (milestones 1 and 2): the brain's directory is on this machine and is its own working folder. `read` prints and logs; `commit` runs the index pass that finds changed files and logs their edits. Every command also runs that pass first, so a forgotten commit is picked up by the next command.
- *Remote mode* (from milestone 3): the brain is on the server. Each command is a request to the server, the working folder holds only the notes this agent has read, and a new machine needs just the CLI and a credential.

**Agents use the CLI.** It costs an agent no context until it is used, composes with other shell commands, and is the same interface Mike tests by hand. To serve agents well:

- Output is short, predictable plain text by default: one result per line with path, heading and a snippet. `--json` gives the full record, including score components.
- Exit codes are conventional (0 success, 1 error, 2 usage), and `--help` is complete enough to learn the tool from.
- The repo ships a short `AGENTS.md` snippet (and a skill) to paste into a brain: run `somememos hot` to orient, `somememos search` before grep, `somememos log` to see what changed recently, `somememos read` in place of `cat`, and `somememos commit -m` with a reason after editing.
- somememos requires no other structure from agents. There is no citation step and no handle to pass back.

### Additions in v0.6.0

- **The CLI refuses to send its token to a plain `http` server,** unless the host is this machine or the person passes `--allow-insecure`.
- **`connect --name` and `clone --name`** give a device a readable name, which is what `history` shows.
- **`somememos eval` with no options** compares the half-lives when there are no search cases, since keyword settings can't differ on cases that have no keywords.
- **`somememos diary`** no longer counts a new entry that holds only its heading as an uncommitted change.

### Additions in v0.5.0

- **One remote commit is one change.** `somememos commit` in remote mode sends all its files as one change set: one change-log entry and one commit on the server, or nothing if any file is stale.
- **`somememos config`** shows a brain's shared settings; `config pull` and `config push` settle a disagreement with the server.
- **`history` and `restore` work from a clone** as well as from a working folder.
- **A working folder's bookkeeping is locked,** so several agents can use one folder at once.

### The CLI as built (v0.4.0)

- **Choosing the mode.** A folder whose `.somememos/config.json` says `"mode": "remote"` is a working folder for a brain on a server; any other brain folder is local. With no folder at all, setting `SOMEMEMOS_SERVER`, `SOMEMEMOS_BRAIN_ID` and `SOMEMEMOS_TOKEN` runs in remote mode, with fetched notes kept under `~/somememos/<brain-id>` (never the current directory, so notes can't land in an unrelated repository).
- **The token is never stored.** It comes from `SOMEMEMOS_TOKEN` or a token file outside the folder, and is never printed or put in an error message.
- **`somememos connect <server> <brain>`** sets up a working folder. **`somememos clone <server> <brain>`** makes a full offline copy, and **`somememos sync`** keeps it in step.
- **A stale commit in remote mode** is refused for that file only, and the server's version is saved beside it as `<name>.server.md`. Deleting that copy tells the CLI the merge is done.
- **Deletes and renames are explicit:** `somememos rm` and `somememos mv`. A file deleted from a working folder deletes nothing on the server.
- **`somememos history <path>`** and **`somememos restore <path> <commit>`** use the server's git history.
- **One-file build:** `npm run bundle -w @somememos/cli` writes a single JavaScript file that needs only Node 22.13 or later.
- **`somememos help agents`** and **`somememos help setup`** are the guides to paste into a brain's instructions and to set up a cloud session.

### MCP server

Deferred to milestone 5, where it arrives as a remote endpoint with authentication, plus local stdio (`somememos mcp`) for clients without a shell. It is a thin adapter over the same `packages/core` functions the CLI calls: `search`, `hot`/`trending`/`neglected` and `read` (which records a read event, as in the CLI). How MCP clients write notes is settled with the edit sync design.

### Web app

**The web app is the main product for people** (decided 2026-11-27): an installable, offline-first progressive web app that works on a phone and on a desktop browser.

- **It runs on local data.** The browser holds a full copy of the brain in SQLite (compiled for the browser, running in a background worker, stored in the browser's private storage for the app). Search, ranking, the activation views, editing and saving all run on the device with no network. The server is where it syncs (section 7).
- **Editor:** a markdown *source* editor (CodeMirror 6). What the person types is stored byte for byte; the editor highlights markdown but never rewrites it. A live preview updates as they type, with `[[links]]` rendered as links and links to notes that don't exist yet shown differently.
- **Layout:** on a desktop, editor and preview sit side by side. On a phone there is one pane at a time with a toggle. Every screen is designed for a phone width first.
- **Features:** create, open, edit and save notes; keyword search in the hot, trending, neglected and keyword-only modes, with each result showing why it ranked where it did (relevance, activity at each half-life, and the split between reads, edits and mentions); the hot, trending and neglected lists and dangling links worth writing; backlinks; each note's change history.
- **Events:** opening a note logs a read, and saving logs an edit, with an optional reason for the change log. Both are recorded locally and synced later.
- **Getting notes in before a server exists:** import a folder of markdown files from the device.
- **Installable:** a web app manifest and a service worker cache the app, so it opens offline from the home screen.

**Browse: the whole second brain as an outline** (asked for 2026-11-29; milestone B in IMPLEMENTATION.md, built after the web app's sign-in work).

- **One tree of everything.** A Browse screen shows the folders and the notes in them as an outline that opens and closes, at phone and desktop width. Each folder says what it is for (memos, diary, blog, sources, guidance) and how many notes it holds; a second name for a note is marked as one. Excluded folders are not shown.
- **Act where you are.** Each row offers what applies to it: open, rename, move, delete, and for a folder "new note here" and "new folder here". Renames and moves are the name records of section 4, so nothing here is a new mechanism. Browse replaces the separate Folders page.
- **A new note starts from a folder, not from a kind.** The New screen asks where the note goes (the folder you were browsing, else the memos folder) and for a title. Notes are not typed: what a note *is* comes only from the role of the folder it is in. The screen says what that folder gives you: in a dated folder, today's entry, named by its date, one per day; in a blog folder, a post named by date and title that can be published; in a sources folder, a source that cannot be changed once committed; anywhere else, a memo named from its title.
- **The CLI gets the same view:** `somememos tree` prints the outline, with roles, for agents and people.

**Revised 2026-11-29 (Mike, after seeing 0.9.0's screens): create from Browse, straight into the editor, with slug names.** Milestone B2 in IMPLEMENTATION.md, for 0.10.0. It replaces the "new note starts from a folder" screen above.

- **No New entry in the bar and no New screen.** Every folder row in Browse has a plus sign. It opens the full editor for a note in that folder at once: a name field, then the text. Nothing exists until the first save. The bar becomes Search, Browse, Hot, More.
- **The name is the file name.** There is no separate title to turn into a name. What shows as a note's title elsewhere is still its first heading when it has one, otherwise its name.
- **Names are slugs.** A new or changed name of a note or a folder is lower-case letters and digits joined by single hyphens: no spaces, capitals or punctuation. The field turns what is typed into a slug as it is typed (a space becomes a hyphen) and shows the path the note will get.
    - The rule is in core, so every host applies the same one. The web app enforces it on create and rename, and `somememos mv` on the new name.
    - **Existing names are never changed by the rule.** A note imported or synced with another kind of name keeps it, opens and saves as before, and is only held to the rule when someone renames it. The server and sync never refuse a name for not being a slug.
    - Names that tools look for by convention are allowed as they are: `AGENTS`, `CLAUDE`, `GEMINI`, `SKILL`, `README`.
    - In a dated folder the plus sign opens today's entry, whose name is its date, so no name is asked. In a blog folder the date is put before the name typed.
- **A quick way to start a memo stays:** the `N` key and the address `/new` open the editor for a new note in the memos folder.
- **An empty folder can be made** (B.6): "New folder here" asks for a slug and makes the folder at once.

**As built (0.10.0):**

- The rule is `names.isSlug` and `names.slugify` in core. Spaces and common separators become hyphens, other punctuation is dropped, accents are removed from Latin letters, and a name is at most 80 characters.
- The editor is one component behind `/edit/<path>` and `/new`. Opening a note that does not exist (a link to a missing note, "Write it") opens new-note mode with the slug of that name proposed.
- **Writing a missing note under a slug name changes how links to it read.** The new note takes over the missing target's id, so every link to it resolves, and a link written `[[Compost Tea]]` then shows as `[[compost-tea]]`, because a link shows its target's current name. A link with a label (`[[compost-tea|Compost Tea]]`) keeps its label.
- `engine.createFolder(parent, name)` makes an empty folder with one name record and no change record.
- `somememos mv` refuses a new name that is not a slug and shows the one it would accept. `somememos commit` warns about new names that are not slugs and commits them all the same.
- "Add another name" in the web app and the folders `somememos mv` makes on the way to a destination follow the rule too (0.10.1).
- **Guidance folders come with it** (milestone G.1 brought forward): a second brain made by `somememos init` starts with `AGENTS.md`, `preferences/` and `skills/` beside `memos/`, `diary/`, `blog/` and `sources/`. Everywhere else (an existing second brain, and one started in the web app, which may be about to import a folder that has its own) they are offered on the Browse screen and by `somememos init --guidance`, never made unasked.
- **The bottom bar becomes Search, Browse, Hot, New, More.** Trending and Neglected become tabs of the Hot screen; their addresses keep working. (Chosen 2026-11-29 to make room for Browse; the alternative was Browse at the top of More.)

**As built in core and the CLI** (29 November):

- `engine.tree()` returns the outline: folders (role, notes directly inside, notes at any depth), notes and second names, folders first, in the order that makes names unique. A start folder and a depth limit are options. At 5,000 notes it takes 16 ms in memory, 29 ms on SQLite and 26 ms on Postgres. The remote CLI reads it from `GET /api/brains/{b}/tree`.
- `somememos tree [folder]` prints it, with `--depth`, `--folders`, `--empty` and `--json`. Empty folders are hidden unless asked for.
- **The `guide` role.** A guide note is searchable and its reads are logged, but it is left out of hot, trending and neglected, and its edits and links to it log nothing. In search it ranks on its words alone. A folder's role is that of the deepest pattern naming it or a folder above it.
- **The Browse screen** (web app, 0.9.0) follows the standard tree keyboard pattern, keeps closed folders unrendered, shows a large folder 200 rows at a time, and remembers which folders are open on the device. With 5,000 notes it appears in about a second and the outline call takes 120 to 200 ms in the browser. A folder can be deleted only when it is empty. "New folder here" asks for a name and goes to the New screen, because the engine cannot yet make an empty folder; the folder is made with its first note. A skill made in `skills/` becomes `skills/<name>/SKILL.md`.
- `engine.guidance()` reports which of the three places exist; `engine.createGuidance()` adds the missing ones with one change record. A place claimed by another role or excluded is left alone and reported as blocked. `CLAUDE.md` is not made as a second name of `AGENTS.md`; that is a choice for the owner (`somememos ln`).

## 7. Clients, sync and offline use

The server's filesystem is the home of the notes. Clients come in two shapes.

### Remote clients (the CLI for agents)

- Each command is a request to the server. Search and ranking run there, and events are logged there directly, so nothing is lost when a disposable session ends.
- The only local state is the working folder: the notes this agent has read, plus a manifest of each one's path and the content hash it had when fetched.
- A repeated `read` fetches the note again if the server has a newer version and the local file is untouched.
- Edits go back through `commit` with the base hash (section 6).

### The mutation counter

The server keeps one counter that never decreases. Every change, whether a new version of a note, a delete, a rename or a logged event, takes the next number. A client that keeps a copy remembers the last number it has seen and asks for everything after it. That makes catching up cheap however large the brain is.

### Offline copies (the PWA, and an optional `somememos clone`)

A client that must work offline holds a full local copy: the markdown, the event log, and the derived index and scores.

- **Catching up:** it asks the server for all changes after its last counter value and applies them.
- **Events: send the log, never the scores.** The client pushes the events it logged while offline. Every event has a globally unique id, and the server ignores any id it already has, so a retried push counts nothing twice. Score tables are never merged or sent; each copy derives its scores from the log. Folding is order-independent (`combine()` is commutative and associative), so every copy that holds the same events computes the same scores.
- **Edits** made offline are sent like a commit, each with its base hash.
- A change that arrives from the server is not a new event on the receiving client.

### Sync protocol (first version)

Written 2026-11-27 so the server and the app can be built against one description. It follows the rules above and adds the concrete shapes.

**One request does a whole sync.** An offline copy sends `POST /api/brains/{brain}/sync` with what it has to push and the last mutation number it has seen, and gets back everything newer.

```
request:  { since,                       // last mutation number this client has applied
            events:  [...],              // event log entries logged locally (with their ids)
            changes: [...],              // change records written locally (with their ids)
            edits:   [ { id, op: "write" | "delete" | "rename", path, to?, baseHash, text? } ] }

response: { mutation,                    // the server's counter after this request
            results: [ { id, status: "applied" | "duplicate" | "conflict", hash?, currentHash?, currentText? } ],
            notes:   [ { path, hash, text } | { path, deleted: true } | { path, renamedTo } ],
            events:  [...], changes: [...] }      // everything after `since`, from any client
```

- **Order on the server:** edits first, then events and change records, all for one brain inside one lock, so the counter and the git history agree.
- **An edit is applied only if `baseHash` matches** the note's current hash (`null` means "create; the note must not exist"). An applied edit becomes one git commit, whose message is the change record that names it, and takes the next mutation number.
- **Events and change records are deduplicated by id.** The client that made an edit logged its own `edit` and `mention` events and its change record, and pushes them. The server does not log events for edits that arrive through sync, or they would be counted twice.
- **Applying what comes back:** the client writes the returned notes into its content store and indexes them *without logging events*, appends the returned events and change records (ignoring ids it has), folds, and stores `mutation` as its new `since`.
- **A conflict never loses text.** For an edit refused as stale, the client keeps its own version as `name.conflict-<client>-<date>.md`, takes the server's version at the original path, and tells the person. A later version can offer a three-way merge using the base version from the server's git history.
- **Retries are safe.** Repeating a request whose response was lost re-sends the same ids: events and changes are duplicates, and an edit whose text already matches the stored note is reported as `duplicate`, not as a conflict.
- **A first sync** is the same request with `since: 0` from an empty copy, or, for a brain that started on the device, a push of everything it has.
- **Large brains:** the response is paged. It carries `more: true` and the client repeats with the new `since` until it is false.

**Remote clients use the engine over HTTP.** An agent's CLI in remote mode holds no copy. It calls routes that map one-to-one onto the engine (`search`, `list`, `readNote`, `saveNote`, `log`, `status`), and for those calls the *server's* engine logs the read, edit and mention events, since no client has.

**Access.** Every request carries a bearer token. The first version is a single-user server with one token set in its environment; real sign-in replaces how a token is obtained, not the protocol.

### Sync protocol, version 2 (ids and names)

Designed 2026-11-28 with the identity design (section 4); it replaces the shapes above when milestone I lands. What stays: one request per sync, paging, ids for deduplication, base hashes, and events never being scores.

```
request:  { since,                       // the client's base: last mutation number applied
            ops: [                       // the local queue, in local sequence order
              { seq, op: "name",   id, object: "note" | "folder", parent, name }   // create, rename, move
              { seq, op: "write",  id, baseHash, text }                            // stored form
              { seq, op: "delete", id, baseHash } ],
            events: [...], changes: [...], config? }

response: { mutation,
            results: [ { seq, status: "applied" | "duplicate" | "conflict" | "rejected",
                         reason?, name?, mergedInto?, hash?, currentHash?, currentText? } ],
            names:   [ { mutation, id, object, parent, name } ],     // every name record after `since`
            notes:   [ { id, hash, text } | { id, deleted: true } ], // stored form
            events:  [...], changes: [...] }
```

- Offline copies send and receive the **stored form**; they hold the name table, so they render and read back locally.
- The engine-over-HTTP routes used by the remote CLI send and receive **visible text**, with the mutation number the text was rendered at (`asOf`), and the server reads it back against the names as of that number.
- Ops are applied in `seq` order inside one transaction per brain. The conflict table in section 4 says what each clash returns.
- A config change that a folder rename caused (a rewritten role pattern) travels in the same request and is applied in the same transaction.

### The server as built

Implemented on 2026-11-27 in `packages/server`, mounted by the web app under `/api`. See `docs/deploy.md` for running it.

- **Git is the only copy of note text on the server.** Postgres holds the event log, change records, scores, the index, and a record of which note version took which mutation number.
- **One request, one transaction.** Each request runs in a single Postgres transaction under a lock for its brain. The git commit is made first and the database commit second, and the database commit is what makes the change real. If the process dies between the two, the next request finds git ahead, sets that commit aside under a ref, and the client's retry is deduplicated.
- **Additions to the sync shapes above:** a request may name its `client`; an edit can come back `refused` with a reason code (for example, changing an immutable source); the response carries `more` when it is paged.
- **The client side of sync lives in core** (`prepareSync`, `applySync`, `runSync`, `applyRemote`), so the browser, the CLI and tests all use the same code. A copy remembers the last mutation number it applied and the hash each note had at the last sync, and works out its edits by comparing.
- **Renames apply by time whatever order entries arrive in.** Two copies that receive the same entries in different orders compute the same scores. A rename that arrives late triggers a refold.
- **Access** is a bearer token from the server's environment, compared in constant time, with failed attempts rate-limited and cross-origin requests refused. Real accounts can replace the token check without changing a route.
- **Without a database** the server still serves the web app, and the API answers 503.
- **Folder roles are set when a brain is created** on the server, and a syncing copy takes them from there.

### Sync in the web app (v0.5.0)

- **Sync runs in the brain's worker, in the tab that owns the brain,** so only one copy ever syncs and the access token never needs to reach the page. Other tabs see its status.
- **The server is the one the app was loaded from.** The settings are an access token and a brain, picked from the brains that token can see or created new.
- **The token is kept on the device only,** with the brain's data. It is never put in a URL, in `localStorage`, in an error message or in the exported log, and is shown masked. Disconnect removes it; a reset wipes it with the notes.
- **Connecting is explicit about what will happen.** An empty device downloads the brain and takes its folder roles. A device with notes creates the brain and uploads. When both sides have notes, the app explains that both sets are combined and that a note differing on both sides is kept twice, and asks before going ahead. Connecting to a different brain than before is never merged silently.
- **When it syncs:** on request; about 3 seconds after a save, rename, delete or import settles; 15 seconds after a read; when the browser comes back online; when the app returns after being hidden; and every 5 minutes while open. Failures back off from 5 seconds up to 5 minutes. A refused token stops automatic sync until the person fixes it.
- **Status** is a small indicator in the header (synced, syncing, changes waiting, offline, needs attention), with detail in More. Not being connected is a normal state with no indicator and no nagging.
- **Conflicts** are listed with both versions side by side, and the person keeps theirs, the server's, or both. The conflict copy syncs like any note, so every device shows it until one resolves it.
- **A blog post's badge** reads "Published, waiting to sync" until the server has the note's current version.
- **A brain's shared settings sync too** (added 2026-11-27): folder roles, half-lives, weights and the other ranking settings, everything except the device's own id. The server keeps them with a revision number. A device that changes them sends the change before anything else; a device whose copy is out of date applies the newer settings and re-indexes before it sends or receives any note. If two devices changed them while offline, the second to sync is stopped and the person chooses which to keep; neither is overwritten silently.
- **Excluding a folder never deletes its notes.** They stay on every device and in the server's repository and history. They leave every index, list, search and public page, and sync stops carrying them. If the folder is accepted again, every copy receives them.

### Additions in v0.6.0

- **Export everything.** The web app can export every note plus the event log as one zip, and import such a zip back, which is what principle 5 promises. The zip holds every file stored on the device, including notes in folders that were excluded after they were stored.
- **Conflict copies remember their original.** A conflict copy can land in a different folder from its note (a diary entry's copy goes to the memos folder). The copy's own change record says which note it belongs to, so every device resolves it into the right note.
- **A note named like a folder** (`a.md` beside a folder `a.md/`) is kept on the device and reported as "rename it to sync it", instead of breaking sync.
- **Words longer than 128 characters are not indexed or searched,** in every store. Existing indexes rebuild once.
- **Wrong tokens are slowed, not locked out.** An address that keeps failing has its requests spaced a second apart; a request with a valid token always passes.
- **Public blog pages drop HTML comments** from a post's body, title and summary.
- **The note page no longer gets stuck** on "No note here yet" when the note arrives after the page opened, and a sync request that never answers now times out.

### Packages in place of bespoke code (v0.6.2)

Mike asked for three hand-written pieces to be replaced by well-known packages.

- **Request validation uses `valibot`.** Every request body, query string and path parameter is checked by a schema before a route runs. The sync protocol's wire shapes are schemas in `packages/core/src/sync/schema.ts`, and their TypeScript types are derived from them, so each shape has one definition. A copy checks the server's sync response with the same schemas. Requests are strict (unknown fields are refused and every limit is enforced); responses are lenient, so a newer server can add fields.
- **Zip export and import use `fflate`.** Exports are now compressed and streamed in the worker. `fflate` cannot write the zip64 format, so an export is still limited to 65,535 files and 4 GB, and it refuses plainly beyond that. Import refuses unsafe archives (path traversal, duplicate names, zip bombs) before unpacking anything. Imported notes are dated at import time, because `fflate` does not expose the times stored in an archive.
- **The shared conformance suites run in the browser under Vitest's browser mode,** inside a dedicated worker on the browser's private file storage, using Vitest's own runner and assertions. The hand-written stand-in for Vitest is gone. Playwright keeps the page-level storage tests.

### Security review (2026-11-27)

An independent review of the server found 11 issues; the write-up is `docs/security-review-2026-11-27.md`. The one high-severity issue, a way to freeze the server with a single specially shaped note, is fixed, as are slow rendering of hostile links, missing security headers, the container running as root, and two inputs that caused server errors. The remaining items are low severity and listed in QUESTIONS.md.

### Edits and conflicts

- Every file version is identified by its content hash. An edit arrives with the **base hash** it was made against.
- If the server's current hash equals the base, the edit applies.
- Otherwise it's a conflict, and nothing is overwritten silently. A remote client gets the commit refused, with the current version to merge against. For an offline copy, the first version keeps both, saving the incoming edit as `name.conflict-<client>-<date>.md` and surfacing it to the user. Later: a three-way merge (diff3) for non-overlapping changes, using the base version from the version history. Whether to eventually use a CRDT is an open question.
- Deletes and renames are explicit operations, so a rename doesn't look like a delete plus a new note. Under the identity design a rename is a name record and touches no note text; see the conflict table in section 4.

### Version history: a git repository per brain

The server stores each brain as its own git repository and makes one commit for every change it accepts (a committed edit, a new note, a delete, a rename), recording which client sent it. This gives:

- **Undo and recovery** of any earlier version of a note, with ordinary git history behind it.
- **The base version** for a three-way merge, and git's own merge machinery to do it.
- **History for experiments:** the keyword index can be rebuilt as of any past commit, the same way the evaluation harness reads imported history.
- **A simple import.** An existing vault's git history becomes the brain's history when the vault moves to the server.

Git is an internal detail of the server. Clients send and receive whole notes with content hashes over the somememos protocol and never run git against the server. Local mode (milestones 1 and 2) doesn't use git either, apart from the one-time `import-git`. Full history stays on the server; offline copies hold only current versions.

## 8. Hosted service direction

- **Where users' files live:** on the server's filesystem, one git repository per brain, with a full export always available. Git is the server's storage format, not an interface: users don't push to it, and the server does not store brains in a user's GitHub repo.
- **One Postgres database for the server**, with a brain id on every row, holding the event log, change records, scores and the term index. Each brain's notes are in its own git repository on the filesystem (section 7).
- **The MCP server is likely the feature people pay for**: every agent a person uses shares one durable, time-aware memory.
- **Privacy.** The server must read plaintext to index it, so client-side encryption like git-crypt doesn't carry over. Encryption at rest, a clear data policy, and possibly a self-hosted option matter from the start. A brain holds the most sensitive text a user has.
- **Exclusions.** Folders can be excluded from indexing and scoring entirely (for example a private journal), configured in `.somememos/config.json`. The event log lists note paths in plaintext, so excluded folders must not appear there either.
- **Export:** the user's markdown plus the event log (`events.jsonl`).
- **Event log retention.** A person's reading history is sensitive. Decide at milestone 5 how long the hosted service keeps it and what control the user gets.

### Sign-in and client tokens

Decided 2026-11-28; milestone S in IMPLEMENTATION.md, built straight after the identity work. It replaces the single access token in the server's environment and brings forward the accounts part of M5.

**People sign in with Google.** "Sign in with Google" is the default and, at first, the only way in.

- OpenID Connect, authorization-code flow with PKCE, handled on the server. The server keeps the Google subject id, email address and display name, and nothing else from Google. No Google token is stored after sign-in.
- A signed-in browser holds a session cookie (`HttpOnly`, `Secure`, `SameSite=Lax`), with the session stored hashed in Postgres. Sessions end after 30 days without use, and on sign-out.
- **Anyone with a Google account can sign in**, and gets their own second brain on first sign-in. A person can only ever reach second brains they own. An optional list of allowed addresses in the server's environment restricts sign-up for a private server.
- The server needs a Google OAuth client (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`) with the site's callback address registered. Without them it runs in single-user mode with the environment token, as today, so a self-hosted server needs no Google project.
- The offline app keeps working signed out; sign-in is needed only to sync.

**Agents and other clients use tokens that the owner hands out.** A token belongs to exactly one named client.

- **Getting one.** On the agent's machine, `somememos login` shows a short code and an address. The owner opens it while signed in, sees which machine is asking, names the client (for example "Hermes on the Mac mini"), and approves; the CLI then receives its token. Nothing is pasted. For machines with no way to wait, Settings can also create a token to copy, shown once.
- **Every token expires** (90 days by default; the owner picks 30, 90 or 365). The CLI warns in its last 14 days.
- **Renewing takes the owner.** The Clients page lists every client with its name, when it was approved, when and from where it was last used, when it expires, and what it last changed. The owner renews a client there with one action, or revokes it. An expired client runs `somememos login` again and is approved again. No client can extend itself, so a forgotten client stops working and the list stays reviewed.
- **Tokens are stored hashed**, are shown once, and are sent only as a bearer header over HTTPS.
- **Every browser that signs in is a client too,** named from its device and browser, so the same list covers phones and laptops.
- **Every change says which client made it.** Events and change records already carry a client; that becomes the client's id from this list. The change log and a note's history show the client by name, and can be filtered by it.

**Before a second person can sign in** (from the security review of 2026-11-29; each is safe today only because there is one user):

- Brain ids are one namespace for the whole server, and creating one that exists answers "exists", so ids can be probed. Scope them to their owner, in the API and in the repository directories.
- The client named on events, change records and commits is whatever the request says. Bind it to the token's client, so one client cannot write as another, and so a name record that reuses another client's record id is refused, not dropped as a duplicate.
- Storage errors pass git and filesystem messages, which may contain server paths, back to the caller. Replace them with a plain message and log the detail.
- Limits per account: notes, name records, bytes and requests.

**As built on the server** (29 November; the contract is docs/server.md, "Accounts mode"):

- **Two modes.** With `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` unset the server is in single-user mode with the environment token, unchanged. With them set it is in accounts mode and the environment token is not accepted. `/api/health` and `GET /api/auth/me` say which.
- **Second brains belong to an account.** A second brain made by an account gets a random internal key (`b_…`) for its rows and its repository directory; its name is unique only within the account, and another account's second brain answers exactly as one that does not exist. The first sign-in makes one called `main`. Blog names stay unique across the server.
- **Switching an existing server.** Second brains from single-user mode have no account. The account whose verified address equals `SOMEMEMOS_OWNER_EMAIL` adopts them when it signs in; otherwise they are out of reach in accounts mode.
- **Clients.** Each browser sign-in is a client; signing out revokes it. A token client is approved through the device flow (`POST /api/auth/device`, the owner's approval page at `/auth/device`, the CLI polling `POST /api/auth/device/token`) or made from Settings and shown once. A token reaches every second brain of its account. Expiry counts from when the token is handed out or renewed. Only a signed-in session can list, rename, renew or revoke clients.
- **Copies and clients.** An offline copy keeps its own id for its local sequence and conflict names. In accounts mode the first client to use a copy id claims it; another active client using it is refused (`client-mismatch`), and it passes on when its client is revoked, expired or signed out. Every event, change record and note version also stores the authenticated client, and commits are authored by it. A record id already held by another client is refused, not treated as a duplicate.
- **Limits per account**, changeable in the environment: 100 second brains, 100,000 notes, 1,000,000 name records, 5 GiB, 600 requests a minute; 30 a minute per address on sign-in routes. Rates are counted in memory per server process.
- **Storage errors** answer with a plain message; the detail is logged on the server.
- **After the security review of sign-in** (docs/security-review-2026-11-29-sign-in.md; ten findings fixed, one accepted):
    - Sessions end after 30 days without use and, whatever their use, 180 days after sign-in.
    - The allowed-addresses list is checked on every request, so removing an address cuts that account off at once; its data stays, and putting the address back restores access.
    - A copy id belongs to one account on the whole server, and the CLI and the web app each remember which account their copy syncs with and refuse another. One offline copy can never sync into two accounts.
    - Within one account, any active client can still claim a copy id that is unclaimed or whose client has ended (accepted: such a client can already read and write everything; the Clients page shows which client holds which copy, and revoking it is the remedy).
    - Limits are checked before anything is stored and atomically per account, and stored events have a limit too (10,000,000 by default).
    - Over https the cookies carry the `__Host-` prefix and answers send `Strict-Transport-Security`.
    - **Not built:** suspending an account, and rate limits shared between server processes.
- **Trusted folders** (from the security review of the CLI and web app, docs/security-review-2026-11-29-clients.md; being built for 0.9.0). A folder's server settings are the folder's word, and the folder may have been prepared by someone else. The CLI honours them, and uses any credential for them, only for a folder set up on this machine by `connect`, `clone`, `init` or `somememos trust`. The list is kept in the user's configuration folder, with the server, the second brain and the account for each folder. Elsewhere the CLI refuses before reading or sending a credential. `SOMEMEMOS_TOKEN` goes only to `SOMEMEMOS_SERVER` when that is set. `somememos login` refuses an approval address that is not on the server it asked.
- **The CLI** keeps a login's token in `credentials.json` in the user's configuration folder (`~/.config/somememos` by default), readable by its owner only. A token given in the environment or a token file is used first.
- **The web app** keeps no token in accounts mode, only the session cookie. Signing out also disconnects the device from the server; the notes stay on it.

**What this changes elsewhere:** every row is already keyed by brain; brains gain an owner account. The public blog address uses the owner's chosen name, as now. Holding other people's notes makes the privacy items of section 8 (data policy, export, account deletion, how long the event log is kept) due before the service is announced, not after.

### Publishing a blog

Decided 2026-11-27: a brain has a `blog/` folder of dated posts that its owner can publish directly on the somememos website.

- **A post is an ordinary note** in `blog/`, with its date in the path (for example `blog/2026/2026-11-27-why-memos.md`). It is written, edited, searched and scored like any memo, in the same editor, online or offline.
- **A post is public only when its front matter says `published: true`** (decided 2026-11-27). Anything else in the blog folder is a draft and stays private, so a half-written post can't go public by accident. Removing the line, or setting it to `false`, takes the post down.
- **The editor has a publish control for blog posts.** When the open note is in the blog folder, the editor shows whether it is a draft or published, and a control that publishes or unpublishes it. The control only writes or removes the `published: true` line in the front matter, which the person can also type by hand, so the markdown stays the single record of the post's state. Publishing asks for confirmation, since it makes the post public. Until the post has synced, the editor says it is waiting to be published.
- **Publishing happens on the server**, when the post syncs. The site serves the rendered post at a public address under the owner's name, with an index of posts and a feed.
- **It is the one public part of an otherwise private brain, so the boundary has to be strict:**
  - Only files in the blog folder can ever be public. Nothing else in a brain is reachable from a public page.
  - A `[[link]]` from a post to another published post becomes a normal link. A link to anything private is shown as plain text and exposes neither the note's content nor its path. An embed of a private note is never inlined.
  - Public page views are not events and never change a score.
- **Still to settle:** images and other attachments in posts (not served at all yet), redirects after a post is renamed, and a custom domain.
- **The app has a Public blog section** in More when connected: turn the blog on or off (both confirmed), choose its public name with a live check, and set the title, description and author. A published, synced post shows its public address.

**Public pages as built (v0.5.0):**

- **Off until turned on.** A brain's blog is served only after its owner enables it and gives it a public name (a slug) and a title. The slug is never the brain's id.
- **Addresses.** `/blog/{slug}/` is the index. A post dated by its path is at `/blog/{slug}/{YYYY}/{MM}/{DD}/{post}`; a post with no date in its path is at `/blog/{slug}/p/{post}`. There is an Atom feed at `/blog/{slug}/feed.xml` and a sitemap. An address depends only on the file's path, so editing a post never moves it; renaming a post makes its old address a 404.
- **Published state is read from the brain's git repository at its recorded commit,** on each request, with no separate table to keep in step. A sync or save moves that commit, so publishing and unpublishing take effect on the next request. Pages may stay in a browser or proxy cache for up to a minute.
- **Every miss is the same 404.** A draft, a private note, an excluded file, a post in a disabled blog and an address that never existed are indistinguishable in status, headers and body.
- **Links resolve among published posts only.** A link to anything else shows its visible text and nothing more, so whether a private note of that name exists cannot change a page. That text is something the author typed into a public post, so showing it is acceptable.
- **Pages are plain server-rendered HTML** with no script, raw HTML in markdown switched off, and a strict content security policy. Public requests log no events, take no lock that could block the owner, and are rate-limited.
- **Search engines** may index published pages only. `robots.txt` lists the sitemap of each enabled blog.

## 9. Technical stack

Decided by Mike on 2026-11-26:

- **TypeScript everywhere,** native ESM.
- **Node 26 LTS** (decided 2026-11-27) for development, CI, the server and the web app, pinned in `.nvmrc`. The CLI and the packages it bundles (core and the SQLite store) also support Node 22.13 or later, because agents run the CLI in environments that may still ship Node 22; a separate CI job on Node 22 runs their unit tests and the one-file bundle. All TypeScript uses only erasable syntax (`erasableSyntaxOnly`), so Node can run sources by stripping types alone.
- **SvelteKit for the server and the PWA client**, as one app. Server routes provide the sync API and, later, the remote MCP endpoint and accounts. The same app serves the offline-first PWA.
- **A Node-based CLI**, the `somememos` command. It is how agents use a brain (section 6). From milestone 5 it also runs the local stdio MCP server (`somememos mcp`).

### Repo layout (npm workspaces)

```
packages/core     TimeScore math, markdown chunker, link parser, ranking, evaluation metrics, sync protocol types
packages/cli      the somememos command (Node): file access, SQLite driver, the git import, later `somememos mcp`
apps/web          SvelteKit app: server routes (sync API, remote MCP, accounts) + PWA client
```

- **`packages/core` must be isomorphic.** It runs in Node (CLI and SvelteKit server) and in the browser (PWA), so it must not import Node-only modules. Storage and file access are passed in as interfaces.
- Bundlers are fine for this project: `apps/web` uses SvelteKit's standard Vite build, and `core` and `cli` may use `tsc`, Vite or another bundler, whichever is simplest.

### Details to confirm at milestone 0

- **Two databases, by role** (decided 2026-11-27): **Postgres on the server**, and **SQLite in offline clients** (the CLI's local mode, `somememos clone` and the PWA). Core defines storage interfaces in terms of operations (append an event, fold scores, read postings for a term), not SQL, with one implementation per database and one shared test suite run against both.
- **SQLite on Node (the CLI):** `node:sqlite` (built in), which keeps the CLI free of native dependencies. **Confirmed on 2026-11-27** (Node 22.23, SQLite 3.54): full-precision values, transactions, the event-fold upsert with `ln` and `exp`, WAL, a busy timeout and concurrent writers in separate processes all pass (`packages/cli/src/sqlite`). Node 22 prints an experimental warning on load, which the CLI's wrapper hides. FTS5 is present but not used.
- **SQLite in the PWA:** the official `@sqlite.org/sqlite-wasm` build, persisted to OPFS from a Web Worker. Prefer the `opfs-sahpool` VFS, which (as far as we know) doesn't need cross-origin isolation (COOP/COEP headers). FTS5 is not needed, because keyword scoring is in core.
- **PWA plumbing:** SvelteKit's built-in service worker support (`src/service-worker.ts`) for offline caching, plus a web app manifest. Add a plugin only if needed.
- **Deployment:** `@sveltejs/adapter-node` on Railway, with Railway's managed Postgres (which handles database backups) and a volume for the brains' git repositories, which need their own backup.
- **MCP:** `@modelcontextprotocol/sdk`, not needed until milestone 5.
- **CLI distribution:** bundle the CLI into one JavaScript file that needs only Node, so an agent's environment (including a cloud session's setup script) can install it in one step. This favors `node:sqlite`, which has no native dependency.
- **Tests:** Vitest, which fits SvelteKit and also works for `core` and `cli`. Playwright for PWA smoke tests, including offline behavior. The TimeScore core needs property tests: order preserved as time advances, `combine` commutative and associative, idempotent batch replay, no double-counting across sync. From milestone 3, CI runs a Postgres service and the storage tests run against both databases.
- **Versioning:** one app version in the root `package.json`, which is the single source of truth. Workspace packages are private and move in lockstep. The PWA shows the version in small text in the header, read from `package.json`. Start at `0.1.0`.

## 10. Milestones

Each milestone should leave something usable. [IMPLEMENTATION.md](IMPLEMENTATION.md) breaks each one into tasks. The order was revised on 2026-11-27 to put the web app ahead of the server, because the app works on local data and needs no server to be useful.

- **M0 — Foundations.** Done. Workspace, CI, the TimeScore math, and the checks in section 9.
- **M1 — Local CLI and evaluation.** `init`, `index`, `search`, `hot`/`trending`/`neglected`, `read`, `commit`, `log`, `status`, `diary`, `import-git`, `export` and `eval` on a brain in a local folder. Done when Mike can index his second-brain vault on one machine, import its git history, get useful hot, trending and neglected lists, and the first experiments have set the default weights.
- **M2 — Web app, local first.** The installable PWA of section 6, working entirely on data in the browser: editor with live preview, search with score breakdowns, activation views, backlinks and folder import, on phone and desktop. Done when Mike can import his vault into the app and use it offline in place of Obsidian for reading, searching and editing.
- **M3 — Server and sync.** A SvelteKit server on Railway with Postgres and one git repository per brain; the app and an optional `somememos clone` sync with it by mutation counter; single-user sign-in. Done when the same brain stays in step across a phone and a desktop.
- **M4 — Agents everywhere.** A one-file CLI build with remote mode (`search`, `read` and `commit` as requests to the server, with a working folder), the `AGENTS.md` snippet and skill, and the vault's instructions amended. Done when Mike's agents on any machine, including disposable cloud sessions, use the brain with only the CLI and a credential, and record their reasons with `somememos commit -m`.
- **I — Identity** (section 4): permanent ids, the name table, links. In progress from 2026-11-28.
- **S — Sign-in and client tokens** (section 8): Google sign-in, per-client tokens that expire. Next after I.
- **G — Guidance for agents** (section 4): the `guide` role, `preferences/` and `skills/`. Backlog, after S.
- **M5 — Hosted multi-user and MCP.** Accounts, per-user storage, published blogs (section 8), remote MCP with authentication plus local stdio MCP, privacy policy, event log retention, and export. Launch at the somememos domain.

## 11. Dogfooding on Mike's vault

- The vault is `mckoss/2nd-brain`: lasting notes in `wiki/`, daily diaries in `diary/YYYY/MM/YYYY-MM-DD.md`, changelogs in `logs/YYYY/MM/YYYY-MM-DD.md`, immutable sources in `raw/`. Its `AGENTS.md` describes the conventions.
- **`wiki/` will be renamed `memos/`** (decided 2026-11-27), before the git history is imported. The rename rewrites links in most files, so the import must not count that one commit as an edit to every memo. The topic folders inside it (`people/`, `projects/` and so on) stay as they are, and `raw/` keeps its name, mapped to the `source` role in config.
- **Must be excluded from indexing and scoring:** `personal.encrypted/` (git-crypt-encrypted private notes) and `personal/` (legacy, local only). Their names must never appear in the event log, the index or any output.
- Roles for the vault: `memos/**` is `memo`; `diary/**`, `todo/**` and `logs/**` are `dated`; `raw/**` is `source`. Diaries and logs are mainly *sources of mention events*, not items to surface.
- The vault's `AGENTS.md` currently says "No RAG pipeline" and still describes Obsidian Sync. It will need a deliberate amendment once somememos is in use. Make that change in the vault, not here.

- The vault's `logs/` folder stops growing once agents use `somememos commit -m` (milestone 2). The existing files stay as dated notes, and their entries can seed the change log during the import.
- The vault lives in git today. Its history is imported once with `somememos import-git`. From milestone 3 the server holds the vault, and git stops being how it moves between machines.
- Agents working in the vault must read notes with `somememos read`, not `cat`, so that reads are recorded. The amended `AGENTS.md` says so.

- **Keep the vault out of this repo.** The vault is private and this repository is public. Work on the vault happens in the vault's own directory and repository. Nothing learned from its contents is written here beyond the general layout above and aggregate experiment numbers (see the privacy rules in section 5 and in `AGENTS.md`).

## 12. Open questions

Settled on 2026-11-27, and removed from this list: the primary purpose (agent memory), dangling links (in from M1), the look-ahead channel (events are dated by interaction, so calendar dates are just content), how scoring choices get made (by experiment), raw activity (an event log is kept), git (the server's version store, one repository per brain, with no git interface exposed), and the change log (kept by somememos from commit messages, not written by agents).

0. **Image and file embeds.** `![[photo.png]]` is not treated as a link to a note, so attachments don't appear as dangling items. Settled as a default on 2026-11-27; revisit if attachments need their own handling.
1. **Evaluation queries.** Changelog entries and commit messages give some usable search cases, but not all of them describe their task well enough, so a hand-written case file is also needed. How many cases are enough for a stable comparison?
2. **Ranking parameters, all to be answered by experiment:** per-kind weights, `α`, half-lives per mode, how bursts of edits count, heading vs body weight, link spreading (whether, which direction, how strong), and section-level vs note-level scoring.
3. **The read feedback loop.** Does counting agent reads make the hot list reinforce itself, and does the read weight need a guard?
4. **Semantic search.** No embeddings for now. Revisit only if experiments show keyword search missing notes that rephrasing doesn't find. If added, it is one more ranking signal (for example with sqlite-vec), with section-level vectors.
5. **Who made the event.** Should a person's read or edit count differently from an agent's? The log records the client, not whether a person or an agent was behind it.
6. **Logging search queries.** Not logged today, because scoring doesn't use them. Would they be worth keeping for building evaluation cases?
7. **Agent citations.** Should somememos ever capture which notes an agent actually used, without requiring structure from agents?
8. **Exposing git.** The server keeps each brain in git but offers no git interface. Would letting agents clone and push directly ever be worth it?
9. **Conflict handling.** After the first "keep both" version, a three-way merge or a CRDT?
10. **Event log retention for hosted users** (milestone 5).
11. **Forgotten commits.** The client reminds the agent about edited files that were never committed. Should it commit them itself instead? That saves work lost at the end of a session, but can store half-finished edits.
