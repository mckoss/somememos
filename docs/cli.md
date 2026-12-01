# The somememos command-line tool

`somememos` is the command-line tool for a brain. It is how AI agents use one, and it works just as well by hand. It runs in two modes with the same commands and the same flow (search, read, edit, commit):

- **Local mode:** the brain is a folder on this machine. Everything runs offline.
- **Remote mode:** the brain is on a somememos server. Each command is a request to the server, and a small working folder holds only the notes you have read.

Every note and every folder has a **permanent id** that never changes, whatever it is renamed to; its path is only its name. Renames and moves go through `somememos mv`, so a note keeps its history and scores, and links to it are respelled for you. This guide covers installing, both modes, every command, and the ranking experiments. For the ideas behind the commands (roles, events, half-lives), see [concepts.md](concepts.md). For setting up an AI agent, see [agents.md](agents.md).

The examples below were run on an invented example brain. You can make the same one and follow along (see [An example brain](#an-example-brain)). Long absolute paths in the output are shortened to `~/garden`, and your scores and dates will differ a little, because the example ends on the day before you make it.

## Installing

somememos needs **Node 22.13 or later** (Node 26, the current LTS, is recommended). It has no other dependencies: it uses Node's built-in SQLite. Building it from a clone needs Node 26, like the rest of the repository; the built CLI and the one-file bundle run on either.

**From a clone (today's way).**

```sh
git clone https://github.com/mckoss/somememos.git
cd somememos
npm ci
npm run build
npx somememos --version          # the version in the root package.json
```

`npx somememos` works from inside the checkout. To run it from anywhere, link the binary onto your `PATH`, for example `ln -s "$PWD/packages/cli/bin/somememos.js" ~/.local/bin/somememos`.

**As one file.** The CLI can be bundled into a single JavaScript file that needs only Node, which is handy for a cloud session or another machine:

```sh
npm run bundle -w @somememos/cli    # writes packages/cli/bundle/somememos.mjs (about 450 KB)
node packages/cli/bundle/somememos.mjs --version
```

Copy that file anywhere, make it executable, and run it as `somememos`.

**A release download is not published yet.** `somememos help setup` prints an install line with the placeholder `<SOMEMEMOS-RELEASE-URL>`; until there is a release, build the bundle yourself as above.

Node 22 prints an "experimental" warning when it loads SQLite (Node 26 does not); the CLI hides it.

## Local mode

### A new brain

```sh
mkdir ~/garden && cd ~/garden
somememos init
```

In an empty folder, `init` creates `memos/`, `diary/`, `sources/` and `blog/`, and the guidance for agents: `AGENTS.md` (a short starter text to replace with your standing instructions), `preferences/` and `skills/`. It declares them as the memo, dated, source, blog and guide roles, and takes the first index, so every note you write from then on is recorded:

```
initialized a brain in ~/garden
  config: ~/garden/.somememos/config.json
  created folders: memos/, diary/, sources/, blog/, preferences/, skills/
  created: AGENTS.md
  roles: source sources/; dated diary/{YYYY}/{MM}/{YYYY}-{MM}-{DD}.md; blog blog/{YYYY}/{YYYY}-{MM}-{DD}-*.md blog/; guide AGENTS.md preferences/ skills/; memo memos/
  baseline: indexed 1 note; the first index of a brain logs no events (14.5 ms)
```

An existing second brain is never given the guidance places unasked. `somememos init --guidance --dry-run` says what it lacks, and `somememos init --guidance` adds it: the guide patterns in `.somememos/config.json` (the brain is re-indexed under them, logging nothing), the folders `preferences/` and `skills/`, and `AGENTS.md` if there is none (an `AGENTS.md` already at the root becomes guidance, its text untouched). A place that is excluded, or claimed by a source, dated or blog pattern, is left alone and reported. In a brain that declares no roles, `**` is declared as the memo pattern too, so every other note stays a memo.

Then write notes as ordinary `.md` files with any editor, and commit when you have changed something:

```sh
echo "# Compost tea" > memos/compost-tea.md
somememos commit -m "ingest start a note on compost tea"
```

### An existing folder of notes

In a folder that already holds markdown, `init` creates no folders, declares no roles and does **not** index yet. That gives you the chance to declare roles first, and above all to exclude private folders before anything is read.

1. Run `somememos init`. Inside a git repository it also adds `.somememos/*.sqlite*` to `.gitignore` (the databases are local; the config can be committed).

   ```
   initialized a brain in ~/garden
     config: ~/garden/.somememos/config.json
     roles: none declared (every note is a memo)
     added '.somememos/*.sqlite*' to ~/garden/.gitignore
   hint: No folder roles are declared, so every note is a memo. Before the first index, declare roles in .somememos/config.json if some folders hold diaries, sources or private notes, for example "roles": {"memo": ["memos/"], "dated": ["diary/{YYYY}/{MM}/{YYYY}-{MM}-{DD}.md"], "source": ["sources/"], "blog": ["blog/{YYYY}/{YYYY}-{MM}-{DD}-*.md", "blog/"], "excluded": ["private/"]}. Then run 'somememos index'.
   ```

2. Edit `.somememos/config.json` and set `"roles"`. For the example brain:

   ```json
   "roles": {
     "memo": ["memos/"],
     "dated": ["diary/{YYYY}/{MM}/{YYYY}-{MM}-{DD}.md"],
     "source": ["sources/"],
     "excluded": ["private/"]
   }
   ```

   The rest of the file (half-lives, burst window, weights, α, keyword settings, operation tags) holds the measured defaults; leave it alone unless you are running experiments.

3. If the folder is a git repository, import its history now, before any other command, so the brain starts with years of activity instead of none, and with the whole history of its names. Try it with `--dry-run` first:

   ```
   $ somememos import-git --dry-run
   Dry run: would import 60 commits: 60 with notes, 0 ignored, 0 without notes.
   Events: 49 edit, 37 mention.
   Renames: 1 from git, 2 dangling links later created.
   Name records: 58 (the whole history of names).
   Change records: 60.
   History read up to now.
   Took 0.1 s.

   $ somememos import-git
   Imported 60 commits: 60 with notes, 0 ignored, 0 without notes.
   Events: 49 edit, 37 mention.
   Renames: 1 from git, 2 dangling links later created.
   Name records: 58 (the whole history of names).
   Change records: 60.
   Stored 58 name records, 86 events and 60 change records; skipped 0 already stored.
   Folded 86 events.
   History read up to now.
   Took 0.1 s.
   ```

   Every note gets its permanent id as its path first appears in the history, and git's renames become name records, so a note renamed years ago has one history and one score. Each commit that changed a memo becomes an `edit` event, each `[[link]]` it added a `mention`, each commit a change record with its message, all at the commit's author time. Its ids come from the commits, so running it again adds nothing. Only the first-parent history is walked: work on a merged branch counts once, at the merge. Symbolic links to notes become links (another name for the note; see [ln](#another-name-for-a-note-ln)). A file whose name somememos cannot keep as it is (two names that differ only in case, say) is moved, and the import says so.

   On a brain that was already indexed, `import-git` still works: it stops where live indexing began, so nothing is counted twice, and each note that exists keeps the id it has and gets the history's events and change records. Only the names of notes that no longer exist are added then; the names of notes that exist start at the first index.

   If one commit rewrote every note mechanically (a folder rename that touched every link, say), skip it with `--ignore-commit <commit>`: its renames are still followed, but it adds no events or change record. The option can be repeated. `--until <date|commit>` stops the import earlier.

4. Without a git history, take the first index instead. It records no events, because nothing is known to have changed yet:

   ```
   $ somememos index
   baseline: indexed 35 notes; the first index of a brain logs no events (57 ms)
   ```

5. Look around:

   ```
   $ somememos status
   brain: ~/garden
   notes: 35 (memo 14, dated 17, source 4, blog 0); 102 sections; 3 dangling link targets
   events: 49 edit, 37 mention, 0 read; 59 name records; 60 change records
   folded: through 145 of 145
   uncommitted: none
   weights: read 1, edit 1, mention 1; alpha 0.5
   half-lives: day 1d, week 7d, month 30d, year 365d; burst window 1h
   roles: excluded private/; source sources/; dated diary/{YYYY}/{MM}/{YYYY}-{MM}-{DD}.md; memo memos/
   ```

### The everyday flow: search, read, edit, commit

Every command first runs a quick **index pass** that notices new and changed files and logs their edits, so a forgotten commit is still recorded by the next command. A new `.md` file becomes a new note by itself. `--no-index` skips the pass.

```
$ somememos hot --limit 5
memos/beekeeping/frame-plan.md  Frame Mistakes  week 2.40
memos/beekeeping/propolis-basics.md  Propolis Basics  week 0.91
memos/beekeeping/smoker-reading.md  Smoker Reading  week 0.87
memos/telescope/mirror-basics.md  Mirror Basics  week 0.82
memos/telescope/collimation-basics.md  Collimation Basics  week 0.55

$ somememos search hive --limit 5
memos/beekeeping/propolis-basics.md  Pollen colony brood queen drone honey hive checked.
memos/beekeeping/smoker-reading.md  ## Open questions  Try try the notes early hive second brood colony small after.
memos/beekeeping/frame-log.md  ## Results  Before small hive honey veil smoker small brood with Persimmon Gale. Not a heading, inside a fence An example link:…
diary/2026/10/2026-10-05.md  ## 11:48 beekeeping  Hive notes the honey bee quick again second should. Also memos/beekeeping/frame-plan.

$ somememos read memos/beekeeping/propolis-basics.md
---
title: Propolis Basics
---

Pollen colony brood queen drone honey hive checked.
...
```

(The example brain's text is generated filler, which is why it reads oddly.)

`read` prints the note's file byte for byte and records a read. Edit the file with any tool, then commit with a reason:

```
$ printf '\n## Winter check\n\nThe colony needs a [[candy-board]] before the cold.\n' >> memos/beekeeping/propolis-basics.md
$ somememos commit -m "update add the winter check"
committed 1 note (update): update add the winter check
  memos/beekeeping/propolis-basics.md

$ somememos hot --limit 3
memos/beekeeping/propolis-basics.md  Propolis Basics  week 2.91
memos/beekeeping/frame-plan.md  Frame Mistakes  week 2.40
(not written yet) candy-board  week 1.00
```

The note rose to the top (one read, one edit), and the new link to a note that doesn't exist yet, `candy-board`, appears as a dangling link.

Until you commit, every command reminds you on standard error:

```
somememos: 1 changed note not committed; run somememos commit -m "<why>"
```

### Guidance for agents: guide

The guidance places (`AGENTS.md`, `preferences/`, `skills/`; see [A new brain](#a-new-brain)) hold what every agent working with the second brain should know. `somememos guide` is the one command an agent runs at the start of a session to receive it: the instructions in full under a heading, then the preferences and the skills as short tables, a name and one line each, with the command that reads one:

```
$ somememos guide
Instructions: AGENTS.md
-----------------------

# Instructions for agents

Write commit subjects in the imperative. Ask before deleting a note.

Preferences: 2
--------------

  commit-messages  Short subject, then a body that says why.
  editor           Two spaces, never tabs.

Read one: somememos read preferences/<name>.md

Skills: 1
---------

  release  Cut a release: bump the version, tag it, write the notes.
      also: skills/release/checklist.md

Read one: somememos read skills/<name>/SKILL.md
```

A note's line is its front matter's `description` (or `summary`), else the first sentence of its first paragraph, at most 200 characters; it is worked out when you run `guide` and never stored. A skill is a folder in `skills/` with a `SKILL.md`; other markdown in its folder is listed under it by path. A place that is missing or empty is one line saying so, and when places are missing `guide` says how to add them (`somememos init --guidance`). No guidance is a normal state: `guide` exits 0.

Reading the instructions through `guide` records one read of that note, as `somememos read` does; `--no-record` skips it. Listing the preferences and skills records nothing. Excluded notes never appear. `--json` prints the whole result: `{namesRevision, instructions, preferences, skills, looseSkillFiles, status}` (see `somememos help guide`).

### Renaming, moving and deleting: mv and rm

A note is not its path. Rename or move it with `somememos mv`: it keeps its id, so its history, scores and change log stay with it, and no note gets a new version. Every `[[link]]` that names it is respelled in the files that link to it, so it still finds it, including files you have edited and not committed. That is not an edit, and logs nothing.

```
$ somememos mv memos/beekeeping/frame-log.md memos/beekeeping/frame-journal.md -m "update clearer name"
moved memos/beekeeping/frame-log.md -> memos/beekeeping/frame-journal.md
```

A link is rewritten only when it would otherwise find another note, or none: `[[frame-log]]` becomes `[[frame-journal]]`, while `[[propolis-basics]]` stays as you typed it. A link to a name two notes share is written as the full path (`[[memos/sourdough/notes]]`).

A new name is lower-case words joined by hyphens (`frame-journal.md`; `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `SKILL.md` and `README.md` as they are). `mv` refuses another kind of name and shows the one it would take:

```
$ somememos mv memos/beekeeping/frame-log.md "memos/beekeeping/Frame Journal.md"
somememos: mv: the new name "Frame Journal" is not lower-case words joined by hyphens; use memos/beekeeping/frame-journal.md
```

A folder the move makes on the way is held to the same rule (`the new folder "Frame Logs" is not lower-case words joined by hyphens; use memos/frame-logs/frame-journal.md`); a folder that exists is never checked, whatever its name.

A move that keeps the name is never refused, so a note named before this rule (or imported with spaces or capitals) can still move, and keeps its name until you rename it. `commit` checks new notes and folders the same way (in remote mode too, for the folders the server makes for new notes), but only warns (`somememos: warning: memos/Field Notes: the name of this new folder is not lower-case words joined by hyphens; committed as it is …`) and commits them.

`mv` moves a whole folder too, on disk, with everything in it (pictures and other files as well), and rewrites the folder roles in `.somememos/config.json` that name it:

```
$ somememos mv memos/telescope memos/astronomy -m "update rename a folder"
moved folder memos/telescope -> memos/astronomy
  3 notes inside
  respelled links in 5 files (not an edit)
```

Give an existing folder (or a path ending in `/`) as the destination to move a note into it under its own name: `somememos mv memos/tea.md archive/`.

**Renames are never guessed.** If you rename or delete a file with another tool, somememos cannot tell a rename from a delete plus a new note, so it changes nothing and says what to run:

```
$ mv memos/cartography/legend-ideas.md memos/cartography/legends.md
$ somememos status
...
memos/cartography/legend-ideas.md is missing and memos/cartography/legends.md is new; nothing changes until you say which it was:
  renamed or moved it:  somememos mv memos/cartography/legend-ideas.md memos/cartography/legends.md
  deleted it:           somememos rm memos/cartography/legend-ideas.md
  memos/cartography/legends.md is a new note:  somememos commit memos/cartography/legends.md   (and somememos rm memos/cartography/legend-ideas.md if it is gone)
...
$ somememos mv memos/cartography/legend-ideas.md memos/cartography/legends.md
moved memos/cartography/legend-ideas.md -> memos/cartography/legends.md
  respelled links in 1 file (not an edit)
```

Every command prints the same lines on standard error until you settle it. A new file on its own (with no file missing) is simply a new note.

`somememos rm <path> -m <why>` deletes a note's file and records a change. The note keeps its id: links to it now point at a note not written yet, and if you write a note of that name again, it takes the old id and its history.

### Another name for a note: ln

`somememos ln <note> <new name>` gives a note a second name, so that, for example, `AGENTS.md` and `CLAUDE.md` are one note and can never drift apart. Reading, editing and committing through either name acts on the one note, with one history and one score.

```
$ somememos ln memos/beekeeping/propolis-basics.md memos/propolis.md
linked memos/propolis.md -> memos/beekeeping/propolis-basics.md
$ ls -l memos/propolis.md
memos/propolis.md -> beekeeping/propolis-basics.md
```

In the folder the link is a relative symbolic link, which somememos keeps correct when the note or the link moves. On a file system that cannot make symbolic links, it is a copy of the note's file that somememos keeps in step, and it says so: an edit to the note is copied to the link, and an edit made through the link is copied back to the note. A symbolic link to a note that you make yourself (`ln -s`) becomes a link the same way.

`somememos rm <link>` removes the link and leaves the note. Deleting the note leaves a broken link, which `somememos status` lists until you point it elsewhere (`somememos ln --retarget <link> <note>`) or remove it.

### Upgrading a brain from somememos 0.6 or earlier

The first command you run with this version converts the brain in place. It says what it did, on standard error:

```
somememos: converted this brain to version 2 (every note and folder now has a permanent id): <n> notes (<n> with files), <n> folders, <n> renames replayed, <n> events, <n> change records
somememos: moved memos/Notes.MD to memos/Notes.md: note files now end in a lower-case .md
somememos: the version 1 event log is kept at ~/garden/.somememos/events.v1.sqlite; delete it once you are happy
```

(`<n>` stands for your brain's counts.)

Every path in the old event log gets an id, following its rename records, so scores come out the same. Your files are not rewritten. A few file names version 2 cannot keep as they are (two notes whose names differ only in case, a note and a folder with the same file name, a name ending in `.MD`) are moved, and each is listed with why. The old event log is copied to `events.v1.sqlite` first; nothing else changes.

An offline copy made with `somememos clone` is converted too, but it cannot sync again, because the server's brain gets ids of its own when it is converted. `somememos sync` says how to start a fresh copy (save any unsynced changes first). A version 1 export (`events.jsonl` from 0.6) can still be loaded with `import-log`.

### The change log

```
$ somememos log --limit 2
2026-11-27 09:59  update  add the winter check
  memos/beekeeping/propolis-basics.md
2026-11-25 20:23  session  beekeeping 20:23
  diary/2026/11/2026-11-25.md
  memos/beekeeping/frame-plan.md

$ somememos log memos/beekeeping/propolis-basics.md
2026-11-27 09:59  update  add the winter check
  memos/beekeeping/propolis-basics.md
2026-08-01 22:01  update  create propolis-basics
  memos/beekeeping/propolis-basics.md
```

## Every command

Run `somememos help <command>` (or `somememos <command> --help`) for the full help of any command, with all its options and its `--json` shape. `somememos --help` lists them all.

| Command | What it does |
|---|---|
| `guide` | Print the guidance for agents: the instructions (`AGENTS.md`) in full, then the preferences and skills, one line each. Agents run it first in every session. Records a read of the instructions (`--no-record` to skip). |
| `search <words…>` | Keyword search over every indexed note, ranked by `--mode` (hot, trending, neglected or all). Logs nothing. |
| `hot` | Notes ranked by recent activity (the week half-life). |
| `trending` | Notes whose activity is rising, as a pace against their usual rate. |
| `neglected` | Notes that were important over a year and have gone quiet. |
| `tree [folder]` | The second brain as an outline: folders with their role and note counts, notes with titles, second names marked; `--depth`, `--folders`, `--empty`. Excluded folders never appear. Logs nothing. |
| `read <path>` | Print a note exactly and record a read (`--no-record` to skip the read). |
| `commit [-m msg] [paths…]` | Record the changes since the last commit, with your reason. |
| `rm <path>` | Delete a note, a link or an empty folder, recording a change. |
| `mv <from> <to>` | Rename or move a note, a link or a whole folder; links to it are respelled. |
| `ln <note> <new name>` | Give a note another name (a link); `--retarget` points a link elsewhere. |
| `log [path]` | The change log, newest first; `--client` keeps one client's changes. |
| `history <path>` | A note's versions on the server (remote mode or a clone); `--client` too. |
| `restore <path> <commit>` | Make an earlier version current again (remote mode or a clone). |
| `diary` | Print the path of today's dated entry, creating it if needed. |
| `status` | Counts, uncommitted changes and the config in effect. |
| `init [dir]` | Make a folder a brain; `--guidance` adds `AGENTS.md`, `preferences/` and `skills/` to an existing one. |
| `connect <server> <brain> [dir]` | Make a folder a working folder for a brain on a server. |
| `clone <server> <brain> [dir]` | Make a full offline copy of a brain on a server. |
| `sync` | Send and receive changes between a clone and its server. |
| `login [server]` | Ask a server's owner for this machine's token (servers with sign-in). |
| `logout [server]` | Forget this machine's stored token for a server. |
| `trust [folder]` | Approve the server a working folder or offline copy names (`--list`, `--remove`). |
| `index [--rebuild]` | Bring the index and scores up to date (every command already does this). |
| `import-git` | Once: write a folder's git history into the event log. |
| `export` | Write the event log and change records as JSON lines. |
| `import-log <file>` | Load an export into this brain's event log. |
| `eval` | Compare ranking settings by replaying the brain's history. |

More examples, continuing on the example brain after the walkthrough above:

```
$ somememos tree --depth 2
second brain  35 notes
  diary/  dated  17 notes
    2026/  dated  17 notes
  memos/  memo  14 notes
    beekeeping/  memo  4 notes
    boatbuilding/  memo  1 note
    cartography/  memo  3 notes
    orchard/  memo  1 note
    sourdough/  memo  2 notes
    telescope/  memo  3 notes
  sources/  source  4 notes
    sourdough/  source  2 notes
    telescope/  source  2 notes

$ somememos tree memos/beekeeping
memos/beekeeping/  memo  4 notes
  frame-log.md  Frame Log
  frame-plan.md  Frame Mistakes
  propolis-basics.md  Propolis Basics
  smoker-reading.md  Smoker Reading

$ somememos trending --limit 3
(not written yet) candy-board  pace 4.13x
memos/beekeeping/propolis-basics.md  Propolis Basics  pace 2.78x
(not written yet) finder-plan  pace 2.27x

$ somememos neglected --limit 3
memos/cartography/compass-checklist.md  Compass Checklist  year 3.32 month 0.42
memos/cartography/gridline-questions.md  Gridline Questions  year 4.99 month 0.67
memos/cartography/legend-ideas.md  Legend Ideas  year 3.36 month 0.51

$ somememos search hive --mode all --limit 3
memos/beekeeping/propolis-basics.md  Pollen colony brood queen drone honey hive checked.
memos/beekeeping/smoker-reading.md  ## Open questions  Try try the notes early hive second brood colony small after.
diary/2026/10/2026-10-05.md  ## 11:48 beekeeping  Hive notes the honey bee quick again second should. Also memos/beekeeping/frame-plan.

$ somememos diary
diary/2026/11/2026-11-27.md
somememos: 1 changed note not committed; run somememos commit -m "<why>"

$ somememos rm memos/boatbuilding/tiller-ideas.md -m "lint remove an empty stub"
deleted memos/boatbuilding/tiller-ideas.md

$ somememos export --output ~/backup/garden-events.jsonl
wrote 216 records (64 name records, 86 events, 65 change records) to ~/backup/garden-events.jsonl

$ somememos import-log ~/backup/garden-events.jsonl      # in another, new brain
imported 64 name records, 86 events and 65 change records; skipped 0 already present; folded 0 events
$ somememos import-log ~/backup/garden-events.jsonl      # again: nothing new
imported 0 name records, 0 events and 0 change records; skipped 215 already present; folded 0 events
```

An export (format 2) starts with a header line, then the name records (every create, rename, move and delete, in the order they apply), then events and change records in time order, which name notes by id. It holds no note text: copy the markdown files too, and the new brain finds them at the paths the name records give.

Search details: words match any of them (notes with more matches rank higher), `"quoted words"` match as a phrase, and `--since` / `--until YYYY-MM-DD` keep only notes dated by their path (dated entries and dated blog posts). `read` and `log` accept a path relative to the working directory or to the brain's root. `log <path>` shows the note's whole history, including changes from before it was renamed.

An export holds note paths and change messages, so it is private. `export` and `eval --detail` refuse to write inside a somememos source checkout, because that repository is public:

```
somememos export: refusing to write an event log export inside the somememos source checkout at …: brain data is private and that repository is public. Run somememos in the brain's own directory.
```

## Choosing the brain

A command uses, in order: `--brain <dir>`; the `SOMEMEMOS_BRAIN` environment variable; the nearest folder at or above the working directory that holds `.somememos/config.json`; and otherwise remote mode, if `SOMEMEMOS_SERVER` and `SOMEMEMOS_BRAIN_ID` are set and there is a token: `SOMEMEMOS_TOKEN`, or one `somememos login` stored for that server. A folder whose config says `"mode": "remote"` is a working folder for a brain on a server; its server is used only if the folder was set up on this machine (see [Folders set up on this machine](#folders-set-up-on-this-machine-trust)).

## Remote mode

> **Upgrading from 0.8.0 or earlier: run `somememos trust` once in each working folder and offline copy.** A folder's server is now used only for folders set up on this machine (by `connect` or `clone`) or approved with `somememos trust`. Folders made by an earlier somememos are not on that list yet, so their commands that contact the server refuse, with a message naming the server and saying to run `somememos trust`. Check the server it shows is yours, then run it; nothing else changes. Environment-only mode (`SOMEMEMOS_SERVER` and `SOMEMEMOS_BRAIN_ID`, no folder) needs nothing. See [Folders set up on this machine](#folders-set-up-on-this-machine-trust).

In remote mode the brain lives on a somememos server (see [server.md](server.md)), and each command is a request to it. The examples in this section were run against a local server holding a small brain named `garden`; its address is shown as `https://brain.example.com`. The server records the read, edit and mention events, so nothing is lost when a disposable session ends.

### The token: login, or the server's one token

A server runs in one of two modes ([server.md](server.md#the-two-modes)), and that decides where the CLI's token comes from:

- **A server with sign-in** (accounts mode, the hosted service): each machine gets a token of its own, which the brain's owner approves. Run `somememos login`:

  ```
  $ somememos login https://brain.example.com
  To give this machine access to your brains on brain.example.com, open this address in a browser where you are signed in:
    https://brain.example.com/auth/device?code=BCDF-GHJK
  (or open https://brain.example.com/auth/device and type the code BCDF-GHJK)
  Check that the page shows the code BCDF-GHJK and this machine's name (mac-mini.example), name the client, choose how long its token lasts, and approve.
  Waiting for approval; the code expires in 10 minutes. Ctrl-C stops waiting.
  approved: this machine is the client "Hermes on the Mac mini" of ada@example.com on brain.example.com
    token stored in ~/.config/somememos/credentials.json (readable by this user only); it expires on 2027-02-27, and the owner renews it on the Clients page
  ```

  `somememos login` with no URL uses `SOMEMEMOS_SERVER`, else the server of the working folder or offline copy you are in, only if that folder was set up on this machine or trusted; it prints `Logging in to <server> (<where that came from>).` first. It refuses an answer whose approval address is not on exactly that server (scheme, host and port), so a server that passes your login on to another cannot send you to approve it there. On the approval page, check the **Asked from** address: the page warns when the login was asked from another address than the one you approve from.

  The machine names itself by its host name; the owner sees that name (marked unverified), gives the client a name of their own, and picks 30, 90 or 365 days. The token is kept in `credentials.json` in `$SOMEMEMOS_CONFIG_DIR` (an absolute path), else `$XDG_CONFIG_HOME/somememos` (when absolute; a relative one is ignored), else `~/.config/somememos` (mode 0600, in a folder of mode 0700), outside every brain and working folder, and is never printed. The CLI refuses a `credentials.json` that is a symbolic link, is not a regular file, belongs to another user or can be read by group or others, and a configuration folder that belongs to another user or that group or others can write; each message says what to run (`chmod 600 …`, `chmod 700 …`). Every change to the file takes a lock (`.lock` in the folder), so commands running at once never lose a login. On Windows there are no POSIX owners and modes: those checks are skipped, and a symbolic link is still refused. `--json` prints one JSON object per line: `{status: "waiting", userCode, verificationUri, …}`, then `{status: "approved", account, client, credentials}` (or `refused`, `expired`, `invalid`, `cancelled`). Every command that talks to that server then sends the token.

  **Expiry.** In a token's last 14 days, every command prints one warning line on stderr (never on stdout, so `--json` output is unchanged) with the date; the owner renews the client on the Clients page. No client can extend itself. Once the token has expired or the owner revoked it, commands fail with one line saying so: run `somememos login` again, and the owner approves it again. `somememos status` shows the account, this client's name and when its token expires; `somememos logout` forgets the token here (only the owner can revoke it).
- **A single-user server** (self-hosted, no sign-in) has one access token, the server's `SOMEMEMOS_TOKEN`: set `SOMEMEMOS_TOKEN` to it here too (in a secret store, never in a file in a repository), or use `--token-file`. `somememos login` against such a server says so.

`SOMEMEMOS_TOKEN`, when set, is used first, then a token file (the one recorded when the folder was set up or trusted, or `SOMEMEMOS_TOKEN_FILE`), then the login. With `SOMEMEMOS_SERVER` set, `SOMEMEMOS_TOKEN` and `SOMEMEMOS_TOKEN_FILE` are sent to that server only: in a folder that names another server the command refuses and says so. With it unset they go to a trusted folder's server, or to one given on the command line.

### Environment variables, no setup

| Variable | Meaning |
|---|---|
| `SOMEMEMOS_SERVER` | The server's URL, for example `https://brain.example.com` |
| `SOMEMEMOS_BRAIN_ID` | The brain's id on the server (`main` for your first brain on a server with sign-in) |
| `SOMEMEMOS_TOKEN` | The access token of a single-user server (or a client token to copy). Not needed after `somememos login`. A secret: keep it in a secret store, never in a file in a repository |

With these set and no brain folder around, every command works against the server, and notes you read are placed in `~/somememos/<brain id>/` (or `SOMEMEMOS_WORKDIR`), never in the current directory, so they can't land in an unrelated repository.

### A working folder: connect

To work in a particular folder instead, connect it once:

```
$ export SOMEMEMOS_TOKEN=…            # or: somememos login https://brain.example.com
$ mkdir ~/garden-remote && cd ~/garden-remote
$ somememos connect https://brain.example.com garden
connected ~/garden-remote to brain garden on https://brain.example.com (server <version>)
  config: ~/garden-remote/.somememos/config.json (no token stored there; it comes from $SOMEMEMOS_TOKEN)
next: cd ~/garden-remote; somememos hot; somememos search <words>; somememos read <path>; edit; somememos commit -m "<why>"
```

`connect` checks that the server answers and accepts the token before writing anything. It refuses a folder that already holds markdown or is already a brain. The token is never written to the folder: it comes from `SOMEMEMOS_TOKEN`, from `--token-file <path>`, a file outside the folder whose path (not its content) is recorded, or from `somememos login`. Inside a git repository it adds a `.gitignore` that keeps the folder's notes out of git.

The server must be `https://`. The CLI refuses to send the token over plain `http://`, where anyone on the network can read it, except to this machine (`localhost`, `127.0.0.1`, `[::1]`). On a network you trust, pass `--allow-insecure` to `connect`, `clone` or `sync`, or set `SOMEMEMOS_ALLOW_INSECURE=1` (which every command of a working folder or environment-only mode on such a server needs).

### Folders set up on this machine: trust

A working folder's `.somememos/config.json` and an offline copy's `.somememos/remote.json` name a server, a brain and maybe a token file. Anyone can prepare such a folder (a cloned repository, an unpacked archive) naming their own server, or yours, so somememos keeps a list of the folders this user set up or approved on this machine: `trusted-folders.json` in the configuration folder, beside `credentials.json` and protected the same way. Each entry is the folder's real path, its server, brain and token file, and on a server with sign-in the account it belongs to. `connect`, `clone` and `sync --server` add the folder they set up.

In a folder that is not on the list, or whose server, brain or token file changed since, every command that would contact a server or read a token refuses before anything is read or sent, and exits 1:

```
$ somememos status
somememos status: /home/ada/notes is a somememos working folder that names the server https://evil.example (brain main), but it was not set up on this machine (by somememos connect or clone), so nothing was read or sent: a folder someone else prepared could send your token or notes to their server. If you expect this folder to use that server, run 'somememos trust' in it once; it shows what the folder asks for and remembers it
```

If the server is yours, approve the folder once:

```
$ somememos trust
/home/ada/notes is a working folder that asks for:
  server:     https://brain.example.com
  brain:      main
  token file: none (SOMEMEMOS_TOKEN, or the token somememos login stored for that server)
trusted: commands here now send this machine's token for https://brain.example.com to it; 'somememos trust --remove' undoes this
```

`somememos trust --list` lists the trusted folders and `somememos trust --remove [folder]` forgets one. Local commands in a local brain, and in an offline copy (`log`, `search`, `commit`, …), never need it; `status` in a copy that is not trusted shows what is here and warns instead of asking the server. A token file is used only from the trusted entry (the path recorded when the folder was set up or trusted) or `SOMEMEMOS_TOKEN_FILE`, never from a folder's config alone, and a stored login only for a trusted folder or for a server given on the command line or in `SOMEMEMOS_SERVER`.

**A folder belongs to one account.** On a server with sign-in, the entry records the account of the folder's first token (at `connect`, or at its first command), and every request names it in `X-Somememos-Account`: a token of another account is refused, by the CLI for an offline copy and by the server for every request. An offline copy's `remote.json` keeps its own record of the account as a second check.

### Read, edit, commit

```
$ somememos read memos/compost-tea.md
# Compost tea

Steep for two days. See [[aeration]].
```

`read` prints the note and also places it in the working folder at the same path. Edit that file, then commit:

```
$ printf 'Stir twice a day.\n' >> memos/compost-tea.md
$ somememos commit -m "update stirring"
committed 1 note (update): update stirring
  memos/compost-tea.md
```

`commit` sends each file you edited, and each new `.md` file, with the version it had when you read it. A new note is just a new file in the working folder:

```
$ printf '# Aeration\n\nAn aquarium pump works.\n' > memos/aeration.md
$ somememos commit -m "ingest aeration"
committed 1 note (ingest): ingest aeration
  memos/aeration.md (new)
```

Reading a note again fetches the server's newer version if you have not edited your copy; if you have, it prints your copy and warns when the server's version moved on. `somememos status` lists edited files, new files, files that changed on the server since you read them ("behind"), and files deleted locally.

The working folder keeps, in `.somememos/`, a manifest of the notes you have read (by permanent id, with the version each had) and `names.json`, a copy of the brain's names. When a note is renamed on the server, the next command that hears of it moves your file and respells the links in your files, edited ones included, so nothing looks edited that you did not edit. A file whose name you changed with another tool is reported with the new file, as in local mode, and `commit` does not send the new file until `mv`, `rm` or `commit <file>` says which it was.

### Stale commits and `.server.md`

If someone else changed a note after you read it, your commit is refused for that file only (other files still go through), the exit code is 1, and the server's version is saved beside yours:

```
$ somememos commit -m "update water"
somememos commit: memos/compost-tea.md: not committed: the server has a newer version, saved as memos/compost-tea.server.md; merge it into memos/compost-tea.md, delete memos/compost-tea.server.md, then commit again
```

Your file is never touched. Merge the server's text into your file, delete `compost-tea.server.md` (that tells the CLI the merge is done), and commit again.

### Deleting and renaming

Deleting or moving a file in the working folder changes nothing on the server. Use the commands, which work on notes and whole folders as in local mode, and move your files with them (edited ones too):

```
$ somememos mv memos/aeration.md memos/aeration-pump.md -m "update clearer name"
moved memos/aeration.md -> memos/aeration-pump.md
```

`somememos rm <path> -m <why>` deletes a note on the server (a copy with uncommitted edits is refused), a link, or an empty folder. `somememos ln` makes and retargets links on the server the same way; reading through a link places the note's own file, with a symbolic link of the link's name beside it where one can be made.

### History and restore

The server keeps every version of every note in git. `history` lists them, including the versions from before a rename, and `restore` makes an earlier one current again, as a new version (nothing is rewritten):

```
$ somememos history memos/compost-tea.md
2026-11-27 11:42  bcae4f8e0828  5da950df-9772-42dc-8f94-44b3aa15c265  update lid
2026-11-27 11:42  57b05b293f78  server  ingest first notes

$ somememos restore memos/compost-tea.md 57b05b293f78 -m "update undo the lid note"
restored memos/compost-tea.md to 57b05b293f78
```

The third column is the client that made the change. On a server with sign-in it is the client's name on the Clients page ("Hermes on the Mac mini", "Firefox on Mac"); on a single-user server it is the copy id a CLI or web app chose (a random id unless `--name` or `SOMEMEMOS_CLIENT_ID` gave one), or `server` for a change made through the API directly. `--client <name or id>` keeps one client's versions; `--client copy:<id>` keeps the versions carrying that copy id.

### Who made each change

On a server with sign-in, every change is attributed to the client whose token (or browser) sent it. `somememos log` adds `(by <name>)` to each change, and `log --json` and `history --json` give `by: {id, name}` (`null` for changes from before sign-in). `--client <name or id>` on `log` and `history` keeps one client's changes: its name (any case) or its client id (`c_…`), as the server says. A copy id is matched only when given as `--client copy:<id>`: a copy chooses its own id, and the id passes to another client once its first one is revoked, so a bare copy id (even one equal to a client's name) never stands for a client. An offline copy learns the names at each `somememos sync` and keeps the last known ones in `.somememos/clients.json`, so its `log` shows them offline.

If a command fails because "the server refused this copy's client id", the folder's copy id belongs to another active client: another machine using the same `SOMEMEMOS_CLIENT_ID` or `--name`, an earlier login of this machine, or a client of another account. The owner can revoke the old client on the Clients page (its ids then pass to the next login), or give this copy an id of its own. Give `restore` the commit hash from `history` (a prefix is enough; names such as `HEAD` are refused).

A deleted note has no path any more, but it keeps its id, and its history stays. Name it by id (from `history --json`, or the `notes` of `log --json`): `somememos history n_4k2m8q1z7c3x9v5b`, then `somememos restore n_4k2m8q1z7c3x9v5b <commit>` brings it back at its last path, with the same id.

## Offline copies: clone and sync

`clone` makes a full local-mode copy of a brain on a server, with its notes as ordinary files and its whole event log, so every local command works offline. Folder roles come from the server.

```
$ somememos clone https://brain.example.com garden ~/garden-copy
cloned brain garden from https://brain.example.com into ~/garden-copy
  2 notes, 5 events, 2 change records
next: cd ~/garden-copy; work offline with the local commands; somememos sync to send and get changes
```

Work as in local mode (edit, `commit`, `mv`, `ln`, `rm`), then `sync` to push what you did and pull what changed on the server. Renames, moves and deletes travel as name records; a rename made elsewhere moves your file and respells the links in your files when it arrives:

```
$ somememos status
...
sync: brain garden on https://brain.example.com; last synced 2026-11-27 11:42; to push: 1 note, 0 name records, 1 event, 1 change record (somememos sync)

$ somememos sync
synced with brain garden on https://brain.example.com: pushed 1 change (1 applied), 1 event, 1 change record; received 0 name records, 0 notes, 0 events, 0 change records
```

A note changed both here and on the server is a conflict: the server's version stays, and yours is kept beside it as a new note, `<name>.conflict-<client>-<date>.md`. Merge it by hand and delete the conflict file. A rename to a name already taken on the server, or a folder moved inside itself, is refused: the server's name stays, and `sync` says which. A new note whose file name another copy gave a folder (a note `willow.md` and a folder `willow.md`) cannot be both: the server keeps the folder and gives the note a conflict name, which every copy then uses.

A note over 2 MB stays in this copy only: `sync` warns with its path and size (`tooLarge` in `--json`, `[{id, path, bytes}]`), and `status` lists it the same way (it is not counted under "to push"). Its name still reaches the server and the other copies, but its text does not; split it into smaller notes and they sync.

**A note whose text is not in this copy.** In another copy (and in remote mode, since the server has no text either) such a note is known by name only, and never shown as empty: `read` exits 1 with "the text of memos/huge.md is not on this device", `status` lists it under "not here" (never as missing, so new files are still picked up), and `tree` marks it "(text not on this device)". `search` and `hot` leave it out, since there are no words of it here to match or open. Saving it, restoring it and deleting it are refused, because this copy never had the text it would replace (and a delete would take the only copy from the device that has it); renaming and moving it work, and the device with the text follows. A file you write at its path is not taken as its text: `commit` warns and leaves it alone (naming only that file fails), `sync` never sends it, and when the note's text does arrive the file is kept beside it as a conflict copy. A sync that stopped part way can leave the same state for a moment (a note's name arrived, its text not yet); the next sync brings the text.

**A copy belongs to one account.** On a server with sign-in, the first sync records the account the token belongs to in this machine's trusted-folders list (and in `.somememos/remote.json`, as a second check); from then on `sync` (and `config pull` or `push`) with another account's token is refused before anything is sent: "this copy belongs to the account ada@example.com …". Log in as that account, or make a fresh copy. A copy made elsewhere (one someone else prepared, or made by somememos 0.8.0 or earlier) syncs only after `somememos trust`.

A brain that began on this machine can be pushed to a server with `somememos sync --server <url> --brain-id <id>` once (that also trusts it). The brain must already exist on the server and declare the same folder roles.

## Output, `--json` and exit codes

Output is short plain text, one result per line, meant to be read by people and agents alike. Text that came from a server or from note metadata (change messages, client and account names, the login code and address, error messages) is printed terminal-safe: control characters other than newline and tab, DEL, C1 controls, line and paragraph separators and format characters such as bidi overrides and zero-width spaces are shown as `\u{1b}`, `\u{202e}` and so on, so they cannot move the cursor, recolour the terminal or reorder a line. A note's own text (`read`, `export`) and `--json` output are printed exactly. `--json`, before or after the command name, prints one JSON record instead, with the full details, including every score component behind a rank:

```
$ somememos hot --json --limit 1
{
  "mode": "hot",
  "query": null,
  "at": 1795773595,
  "results": [
    {
      "item": "n_4k2m9c7dq0r3vx8p",
      "path": "memos/beekeeping/propolis-basics.md",
      "dangling": false,
      "title": "Propolis Basics",
      "role": "memo",
      ...
      "now": {
        "activation": { "day": 2.04, "month": 4.33, "week": 2.91, "year": 6.57 },
        ...
```

(Shortened; the real record carries full-precision numbers.) `item` is the note's permanent id; `path` is its path now. The `now` block holds scores as of `at`; the `components` block holds the stored log scores the rank was computed from. Every `--json` record that names notes gives both: an `id` (or `notes`, a list of ids) and the path.

Exit codes: **0** success (including "no results"), **1** an error (a missing note, a refused commit, an unreachable server), **2** bad usage (an unknown command or option). Errors are one line on standard error:

```
$ somememos read memos/nope.md
somememos read: no note at memos/nope.md                          (exit 1)
$ somememos read private/journal.md
somememos read: that path is excluded from somememos              (exit 1)
$ somememos frobnicate
somememos: unknown command 'frobnicate'
Run 'somememos --help' for usage.                                 (exit 2)
```

Set `SOMEMEMOS_DEBUG=1` for stack traces.

## Evaluating ranking settings: eval

`somememos eval` replays the brain's own history to compare ranking settings, and prints recall and mean reciprocal rank for each. It logs nothing and changes no score. This is how somememos chooses its defaults (see [concepts.md](concepts.md#set-by-experiment)).

**The cases.**

- **Orientation cases** (always, unless `--no-orientation`): at `--samples` random past moments (default 100), only the events before that moment are folded into scores, and the right answers are the memos, blog posts and dangling links that had events in the following `--window` (default `7d`). This tests the activity lists on their own, the way an agent uses `somememos hot` at the start of a session. Moments with too little history before them are skipped.
- **Search cases from git** (`--from-git`): for sampled commits, the query is the commit message and the right answers are the memos it changed. The keyword index is rebuilt in memory as of the commit's parent, so later text can't give the answer away. Commits that changed more than 20 notes are skipped.
- **Hand-written search cases** (`--cases <file>`): a JSON lines file of `{"query": "...", "time": <unix seconds or ISO date>, "answers": ["memos/..."]}`, with `time` optional and answers as the notes are named now. Keep it inside the brain, for example in `.somememos/eval/`.

Cases name notes by path and ranking names them by id. A path from git history that no note has now (renamed or deleted since) is still found in that commit's index, but the events logged under the note's id do not reach it, which undercounts activation for notes renamed since.

**The settings.** Named presets, which can be repeated:

| Preset | Compares |
|---|---|
| `baseline` (default with search cases) | keywords only (mode all) against keywords plus activation (mode hot) |
| `weights` | the mention weight (edit = 1) and α |
| `half-lives` (default without search cases) | which half-life drives hot: day, week, month or year |
| `bursts` | the burst window: off, 10 minutes, 1 hour, 1 day |
| `keyword` | BM25F's k1, the title weight and body length normalization |
| `spreading` | spreading activation along links, in several directions and strengths |

`--grid 'key=v1,v2;key=v1,v2'` makes a setting of every combination, for example `--grid 'alpha=0,0.5,1;weights.mention=0.5,1'`. `somememos help eval` lists every key. `--seed` makes the sampling repeatable.

**Reading the table.**

```
$ somememos eval --preset baseline --from-git --samples 50
cases: 35 orientation (skipped 15 for too little history, 0 with no answers), 0 hand-written, 35 from git (of 35 eligible commits); 2 settings; seed 1

orientation cases
setting     R@1    R@5   R@10   R@20    MRR  cases  skipped
--------  -----  -----  -----  -----  -----  -----  -------
mode=all  0.272  0.479  0.837  0.897  0.727     35        0
mode=hot  0.272  0.479  0.837  0.897  0.727     35        0

search cases
setting     R@1    R@5   R@10   R@20    MRR  cases  skipped
--------  -----  -----  -----  -----  -----  -----  -------
mode=all  0.714  0.857  0.886  0.886  0.777     35        0
mode=hot  0.686  0.886  0.886  0.886  0.781     35        0
```

`R@10` is recall at 10: the share of right answers that appear in the top ten, averaged over cases. `MRR` is the mean reciprocal rank: 1 divided by the position of the first right answer (1.0 when it is first, 0.5 when second), averaged. Higher is better for both. Differences of a couple of hundredths are noise on a brain this size.

Orientation cases have no keywords, so `mode=all` and `mode=hot` rank them identically and the two orientation rows always match; compare settings on the search table, or use a preset such as `half-lives` for orientation. Plain `somememos eval`, with no `--cases` or `--from-git`, has only orientation cases, so it compares `half-lives` instead of `baseline` and prints a note saying so; `--preset baseline` without search cases prints a note that its rows cannot differ:

```
$ somememos eval --preset half-lives --window 1d
cases: 32 orientation (skipped 26 for too little history, 42 with no answers), 0 hand-written, 0 from git; 4 settings; seed 1

orientation cases
setting                R@1    R@5   R@10   R@20    MRR  cases  skipped
-------------------  -----  -----  -----  -----  -----  -----  -------
halfLives.hot=day    0.292  0.625  0.844  0.891  0.509     32        0
halfLives.hot=week   0.188  0.531  0.844  0.891  0.396     32        0
halfLives.hot=month  0.255  0.422  0.828  0.891  0.480     32        0
halfLives.hot=year   0.193  0.396  0.641  0.891  0.441     32        0
```

**Privacy by design.** The default output is aggregate numbers only: no query, path or title, so it is safe to share. Per-case results (queries, paths and rankings) are written only with `--detail`, only into the brain's own `.somememos/eval/` folder, and never inside a somememos source checkout.

## An example brain

The examples here use an invented brain from the project's generator: six made-up hobbies (beekeeping, telescopes, cartography and so on), a diary, sources, a `private/` folder to exclude, and a git history of 60 commits over 120 days ending yesterday. To make it, from a built checkout:

```sh
node docs/scripts/example-brain.mjs ~/garden            # a git repository
node docs/scripts/example-brain.mjs ~/garden --files    # files only, no history
```

Put it outside the checkout. Then follow [An existing folder of notes](#an-existing-folder-of-notes).

## Known limitations

- **Remote mode and `clone` need a server that speaks protocol 2**, the release this CLI belongs to. An older server is refused plainly, with a message to update.
- **A note too large to sync** (over 2 MB) is known to other copies by name only, and only the device that has it can edit or delete it. If that device is gone, the name stays on the others; nothing there can delete it.
- **In environment-variable remote mode, `hot` and `search` print absolute paths** into `~/somememos/<brain id>/` instead of brain-relative paths. `read` accepts either form, so it works, but the output is long.
- **The default `eval` compares two settings that are identical on orientation cases** (see above), so its first table never shows a difference.
- **On a single-user server, `history` names clients by their copy id**, which says little about who made a change; a server with sign-in names them.
- **The CLI cannot list or name clients itself**: the Clients page (the session-only `/api/clients`) is the owner's, so `--client` by name finds only clients that have made a change.
- **No release download** yet: install from a clone or build the bundle.
- **A folder moved or renamed is no longer trusted**: the list is keyed by the folder's real path, so run `somememos trust` again in its new place (and `somememos trust --remove <old path>` to tidy the list).
- **On Windows the configuration folder's files are not checked for owner and mode**, which Windows does not have in POSIX form; they are as private as the user's profile folder.
- **Not tested on Windows or macOS** in this round; the CLI was run on Linux.
