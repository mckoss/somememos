# Concepts

This page explains the ideas behind somememos, briefly and with examples. The design record, with the reasons for each decision, is [PLAN.md](../PLAN.md); this page describes what the software does today (the version in the root `package.json`).

## A brain is a folder of markdown

A **brain** is a folder of ordinary markdown files. Notes link to each other with `[[wiki-links]]`, such as `[[compost-tea]]` or `[[compost-tea#Recipe|the recipe]]`. somememos never rewrites what you wrote: any editor can read and change the files. The one thing it changes on its own is the spelling of a link target when the note it points to is renamed (see [Identity](#identity-ids-and-names) below).

Beside the notes, somememos keeps a small amount of data of its own. In a local folder this lives in `.somememos/`:

```
garden/
  memos/compost-tea.md
  diary/2026/11/2026-11-27.md
  .somememos/
    config.json     folder roles, half-lives, weights (can be committed to git)
    events.sqlite   the event log: original data, keep a backup
    index.sqlite    keyword index and scores: derived, safe to delete
```

The web app keeps the same data inside the browser, and the server keeps it in Postgres plus a git repository per brain.

## Folder roles

A brain's config maps **roles** to folders or path patterns. A file takes the first role that matches, and `excluded` is always checked first.

| Role | Typical folder | What it means |
|---|---|---|
| `memo` | `memos/` | A lasting note. Scored, searchable, and the only kind (with blog posts) that appears in the hot, trending and neglected lists. |
| `dated` | `diary/{YYYY}/{MM}/{YYYY}-{MM}-{DD}.md` | One entry per day. The date comes from the path. Searchable, and its links count as mentions of the notes they point to, but it is not scored itself. |
| `source` | `sources/` | Material kept as it is. Searchable; the CLI and server refuse to save a changed source, and the web app won't edit one. |
| `blog` | `blog/{YYYY}/{YYYY}-{MM}-{DD}-*.md` and `blog/` | A post you can publish. Scored like a memo, with its date from the path. Private until its front matter says `published: true`. |
| `guide` | `AGENTS.md`, `preferences/`, `skills/` | Guidance for agents: your standing instructions, one note per tool or topic you have preferences about, and one folder per skill with a `SKILL.md`. Searchable, with history like any note, but kept out of the hot, trending and neglected lists: agents read their instructions every session, and counting that would fill the lists. Reads of guide notes are still logged (so an experiment can revisit this); edits and links to them log nothing, and search ranks them by relevance alone. Agents receive them with `somememos guide` at the start of a session: the instructions in full, and the preferences and skills one line each. |
| `excluded` | for example `private/` | Never read, indexed, logged or shown. Use it for private folders. |

Patterns: `memos/` means everything in that folder, `*` matches within one name, `**` matches any number of folders, and `{YYYY}`, `{MM}`, `{DD}` mark the date in a dated pattern. A brain that declares no roles at all treats every markdown file as a memo. When roles are declared, a file that matches none of them is left out.

A lasting note is called a **memo**, in keeping with the name. Elsewhere in these docs, "note" means any markdown file in a brain.

## Events: read, edit, mention

Every interaction with a scored note is recorded as an **event** with a unique id, the note, the kind, the time and the client that recorded it.

| Kind | When it is recorded |
|---|---|
| `read` | The note is read through somememos: `somememos read`, opening it in the web app, or the server's note route. |
| `edit` | The note's content changes: a commit in the CLI, a save in the app, a save through the server. Dated at the file's modification time, never in the future. |
| `mention` | An edit adds a `[[link]]` to the note, or to a note that doesn't exist yet. |

Renames, moves and deletes are not events: they are name records (below), and a note's events stay with it through any of them.

Some things are deliberately **not** events:

- Appearing in search results or in the hot, trending and neglected lists. Counting those would make popular notes more popular.
- Reading a file with `cat` or another tool. somememos cannot see it, which is why agents are told to use `somememos read`.
- A change that arrives through sync. The client that made the edit recorded it; the one that receives it does not record it again.
- A visit to a public blog page.
- A dated entry or a source being read. Only memos and blog posts are scored.

Search query text is never logged.

## Half-lives and scores

somememos scores notes with Mike Koss's **TimeScore** algorithm, described in full at <https://mckoss.com/posts/timescore/>. Each event is worth 1 when it happens and loses half its value every **half-life**. A note keeps one score per half-life:

| Name | Half-life | Roughly answers |
|---|---|---|
| day | 1 day | what am I doing right now? |
| week | 7 days | what is my current focus? |
| month | 30 days | what are my ongoing projects? |
| year | 365 days | what matters to me over the long run? |

So a note edited once today has a week score of 1.0; a week from now, with no more activity, its week score is 0.5. A note read yesterday and again today has a day score of about 1.5 today (1 for today's read, 0.5 for yesterday's) and a week score of about 1.9.

Two properties make this cheap. Scores are stored in a form that never needs updating as time passes, so the order of notes only changes when a new event arrives. And combining two scores is commutative and associative, so events from several devices can be merged in any order, as long as each event is counted once.

Scores are stored per event kind, without weights. The weights (all 1 today) are applied when scores are read, so changing a weight needs no rebuild.

## Hot, trending and neglected

The three lists rank memos, blog posts and dangling links by activity alone:

- **Hot** ranks by the week score: what you have been using most lately. `somememos hot` shows it as `week 2.40`, meaning the note's activity, faded, is worth 2.4 fresh events today.
- **Trending** compares the week score with the month score, among the notes with the most recent activity. It is shown as a pace: `pace 1.0x` is a note's usual rate for steady daily activity; `2.2x` means it is heating up.
- **Neglected** compares the year score with the month score, among the notes with the most activity over a year: notes that used to matter and have gone quiet. It is shown as `year 3.32 month 0.42`.

**Search** combines the two signals. Each match gets a keyword relevance score (BM25F over the title, `##` headings and body, computed by somememos itself so every client ranks identically), and the rank is `ln(relevance) + α × activation`, with α = 0.5. In effect: relevance times the square root of activation. Search has four modes: hot (the default), trending, neglected, and all (keywords only). With no keywords, a search is simply the list for its mode.

Every result can be explained: the CLI's `--json` output and the web app's "Why this rank" panel show the relevance, the score at each half-life and the split between reads, edits and mentions.

## The burst rule

Saving a note ten times in a quarter of an hour is one piece of work, not ten. Of one note's events of one kind, an event counts only if it is at least one hour after the last one that counted. The rule is applied when the event log is folded into scores, so every event is still kept in the log, and the window can be changed (`burstWindow` in the config, in seconds; 0 turns it off) by rebuilding the scores.

## Identity: ids and names

Every note, folder and link has a **permanent id**, made when it is created: `n_` (a note), `f_` (a folder) or `l_` (a link) and 16 letters and digits, such as `n_4k2m8q1z7c3x9v5b`. An id never changes and is never reused. Events, scores, change records, history and sync all refer to ids, never to paths.

A note's **name** is separate from it. Each object has one current place, a folder and a name (`memos` and `compost-tea` for `memos/compost-tea.md`), kept in a **name table**. Every create, rename, move and delete is a **name record** in the event log, and the name table is what replaying them gives, so it can always be rebuilt and read as of any earlier moment. Within one folder, names are unique, ignoring case.

**Names are lower-case words joined by hyphens** (`compost-tea`, `2026-11-29`; letters of any language): no spaces, capitals or punctuation, which keeps paths easy to type, link and share. `AGENTS`, `CLAUDE`, `GEMINI`, `SKILL` and `README` are allowed as they are. The rule is checked only where someone gives a name: the web app's name field turns what you type into such a name as you type, and `somememos mv` refuses a new name that isn't one, showing one it would take. A name that came from elsewhere (an import, a folder of files, another device, a note named before the rule) is kept as it is, opens and saves as before, and is held to the rule only when someone renames it; sync and the server never refuse or change a name for this. `somememos commit` warns about a new note or folder whose name doesn't follow it, and commits it all the same.

**Stored text and visible text.** somememos keeps a note in its **stored form**, where every link names its target by id: you type `[[compost-tea#Recipe|the recipe]]`, and it is stored as `[[id:n_4k2m8q1z7c3x9v5b#Recipe|the recipe]]`. Headings, labels and everything else are kept exactly as typed. Wherever you see a note (the editor, `somememos read`, a working folder, an export, a blog post) it is **rendered**: each id is shown as the note's name, its bare name when no other note shares it, else its path (`[[memos/compost-tea]]`). Saving reads the visible text back into the stored form. The round trip is exact except for the spelling of a target: `[[Compost-Tea]]` and `[[memos/compost-tea]]` both come back as the note's current name.

**What a rename changes, and what it doesn't.** Renaming or moving a note or a folder (`somememos mv`, or Rename in the web app) writes name records and nothing else:

- It changes the name table, and so the path you see, and the way links to the object are spelled when they are rendered.
- In a folder of plain files (the CLI, a working folder, a clone), somememos rewrites the link targets that name it, so `[[compost-tea]]` becomes `[[worm-tea]]` in the files that link to it. That is a change of spelling only: the stored form, the content hash and the note's history do not change, and it is not an edit.
- It does not change any note's text, any score or any event: they were never attached to a name. A note keeps its activity, its history and its backlinks through any number of renames.
- Renaming a folder moves everything in it at once, as one change; a folder role that names the folder follows it.

Renames are never guessed. A file renamed or deleted with another tool is reported as one missing and one unknown file, and nothing changes until you say which it was with `mv`, `rm` or `commit`.

**Links: a second name for a note.** A note can have more than one name: `AGENTS.md` and `CLAUDE.md` can be one note that never drifts apart. A **link** is an object of its own, with an id, a folder and a name, that points at a note's id. Reading, editing, history and events through the link's name all act on its note: one text, one history, one score. Deleting a link leaves the note; deleting the note leaves a broken link, listed until it is deleted or pointed elsewhere. In a plain folder a link is a symbolic link. Make one with `somememos ln <note> <new name>`, or "Add another name" in the web app.

**Dangling links.** A link to a note that doesn't exist yet, such as `[[candy-board]]`, is a **dangling target**: a note object with a name and no text or folder. It is scored like a note, by the mentions it collects, so an idea you keep linking to rises in the hot list before you have written it. The CLI shows it as `(not written yet) candy-board`, and the web app lists them under "Not written yet". When you create a note of that name, it takes the dangling target's id, so its history and every link to it carry over. A deleted note keeps its id and its last name, unplaced, so links to it still render and its history can still be read and restored.

Links resolve, in order, to an exact path, a path relative to the linking note, then a unique name anywhere in the brain, ignoring case. A resolved link stays resolved: creating another note of the same name later never re-points it. A link to a non-markdown file, such as `![[photo.png]]`, is ignored. Links in an excluded note, and links into excluded folders, are kept as typed and never become ids, so the names of excluded notes never reach another device.

**When two devices disagree.** Each device works offline and syncs later; the server takes changes in the order they arrive, and nothing is lost:

| What happened | What you get |
|---|---|
| Both devices renamed or moved the same note or folder | The one that syncs later wins; both are in the history. |
| A rename or move to a name already taken in that folder | Refused; the device is told and takes the server's name. |
| A folder moved inside itself (on one device, after a move on another) | Refused the same way. |
| Two new notes with the same name in one folder | The later one is kept as `name.conflict-<device>-<date>`, beside the first. |
| Two new folders with the same name in one folder | Merged into one: the later folder's id becomes another name for the first, and what was in it moves across. |
| Both devices edited the same note | The server's version keeps the name; the other is kept as a new note beside it, `name.conflict-<device>-<date>`, until someone merges it. |
| A change that depends on a refused one (a note created in a folder whose creation was refused) | Refused with it, and reported together. |

## The change log

Every commit records one **change record**: the time, the client, the notes that changed, and the message given with it. Agents don't write changelog files; they give the reason as the commit message:

```sh
somememos commit -m "update add the winter check"
```

The optional first word is an operation tag (`ingest`, `update`, `session`, `query`, `lint` by default). `somememos log` shows the change log newest first, can be narrowed to one note, an operation, a date range or words in the message, and by default hides changes that touch only dated entries. On the server, each change record is also the message of that change's git commit.

## The event log is the source of truth

The event log (with the change records) is the one part of a brain that cannot be rebuilt from the markdown: nothing in the files says which notes were read. It is append-only, and every record has a unique id, so importing the same records twice adds nothing.

Everything else is derived. The keyword index is built from the markdown; the scores are folded from the event log. Both can be deleted and rebuilt at any time (`somememos index --rebuild`). A full backup of a brain is therefore the markdown plus the exported event log (`somememos export`, or "Export events.jsonl" in the web app).

## What is and isn't synced

Between the web app or a `somememos clone` copy and a server, sync sends and receives:

- notes, in stored form by id (new versions and deletes, each with the version it was based on),
- name records (creates, renames, moves, links and deletes), so every copy holds the same name table and renders the same text,
- events (reads, edits and mentions),
- change records, and
- the brain's shared config: folder roles, half-lives and weights. A change on one device reaches the others; if two devices change it at once, sync stops and asks which to keep.

It never sends scores or the index: each copy computes its own from the same events and gets the same result. Also not synced:

- **Excluded folders' notes**, names and events. They stay on the device that has them.
- **The access token.** It stays on the device that holds it.
- **Unsaved drafts** in the web app's editor.
- **Blog settings**, which live only on the server.
- **The text of a note over 2 MB.** It stays on the device that has it, which lists it (CLI `status` and `sync`, the web app's sync details). Its name syncs, so other devices know the note is there, but they never show it as empty: reading it says its text is not on this device, and saving or deleting it there is refused, since that device never had the text it would replace. Search and the Hot, Trending and Neglected lists on those devices leave it out. Split it into smaller notes to sync it.

A note changed on two devices at once is a conflict. Nothing is overwritten: the server's version keeps the name, and the other version is kept beside it as `name.conflict-<client>-<date>.md` until someone merges it. The table above lists the other cases.

## Set by experiment

somememos does not pick its ranking parameters by intuition. `somememos eval` replays a brain's own history: it rewinds to a past moment, folds only the events before it, and checks whether the notes that were actually used next ranked near the top. Each parameter setting gets a recall and mean reciprocal rank score, and the best measured setting becomes the default. See [the CLI guide](cli.md#evaluating-ranking-settings-eval) for how to run it.

The first run, on one real vault with about seven months of history (247 search cases and 272 orientation cases), found that activation clearly helps search (mean reciprocal rank 0.43 with keywords alone, 0.59 with activation), that activation should count less than relevance (α = 0.5), that counting a burst of edits once helps, and that spreading activation along links hurts. Those choices are the defaults in the code. The read weight is still unmeasured, because imported history contains no reads. The full table and its caveats are in [PLAN.md section 5](../PLAN.md#5-ranking-and-search).
