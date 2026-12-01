# Setting up an AI agent

somememos was built first of all as memory for AI agents. An agent with a shell uses the `somememos` command-line tool: it starts each session with `somememos guide` to receive your instructions, orients itself with `somememos hot`, searches with `somememos search`, reads with `somememos read`, edits files with its usual tools, and records why with `somememos commit -m`. This page is for the person setting that up. The commands themselves are described in [cli.md](cli.md).

There is no MCP server yet, so an agent without a shell cannot use a brain today.

## 1. Paste the agent guide into the brain's instructions

The CLI prints a short guide meant to be pasted into a brain's `AGENTS.md` (or `CLAUDE.md`, or whatever instructions file your agent reads). **`somememos help agents` is the source of this text**: copy it from the CLI you install, so it matches that version. It reads:

```markdown
## Working in a brain with somememos

A somememos brain is markdown notes plus a time-aware index of what has been
read, edited and linked. Use the CLI, not grep and cat. The flow is the same
whether the brain is a local folder or on a server (remote mode):

1. First, before anything else: `somememos guide`. It prints the owner's
   instructions for agents in full, and lists their preferences (one note
   per tool or topic) and skills, one line each. Follow the instructions;
   read a preference or skill with `somememos read <path>` when its line
   says it applies to your task.
2. Orient: `somememos hot` lists what is active now (also `trending`,
   `neglected`); `somememos log` shows what changed recently and why.
3. Search before you grep: `somememos search <words>` prints one note per
   line (path, heading, snippet). `--mode all` ranks by keywords only.
4. Read with `somememos read <path>`, never cat: it prints the note exactly
   and records the read. In remote mode it also places the note in the
   working folder at that path; edit that file.
5. Edit with your usual tools; new notes are new .md files. Write today's
   diary entry at the path `somememos diary` prints.
6. Commit with a reason: `somememos commit -m "<op> <summary>"` (op: ingest,
   update, session, query or lint). In remote mode, if someone changed a note
   meanwhile, commit saves theirs as <name>.server.md: merge it into your
   file, delete the .server.md, and commit again. Never write changelog files.
7. Rename, move, delete only with `somememos mv` / `rm` (notes or folders):
   links follow; a file renamed by other means is reported with what to run.

Every command reminds you of uncommitted edits; `--json` gives full records;
exit codes are 0 ok, 1 error, 2 bad usage. `somememos help setup` covers
remote mode; `somememos help <command>` explains any command.
```

To refresh it after upgrading: `somememos help agents > /tmp/somememos-agents.md` and paste the result over the old section.

If the brain's instructions say anything that conflicts (for example "append to a changelog file", "orient with grep", "read notes with cat" or "rename with git mv"), remove those lines: somememos keeps the change log itself, from commit messages, and records renames itself.

If several agents read different instruction files (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`), keep one note and give it the other names with `somememos ln AGENTS.md CLAUDE.md`: every name is the same note, so they never drift apart.

## 2. Write your guidance once: instructions, preferences, skills

A second brain can hold what you want every agent to know, so you write it once and it reaches every machine an agent runs on. `somememos init` makes the places in a new second brain; `somememos init --guidance` adds them to an existing one:

- **`AGENTS.md`** at the root: your standing instructions (the agent guide above, plus your own rules).
- **`preferences/`**: one note per tool or topic, for example how you like commit messages written. Give each a one-line `description:` in its front matter, or start it with a sentence that says what it covers.
- **`skills/`**: one folder per skill, each with a `SKILL.md` (a `description:` in its front matter is its line), and any other markdown the skill needs beside it.

At the start of every session the agent runs **`somememos guide`**. It prints the instructions in full, then the preferences and the skills as short tables (a name and one line each) with the command that reads one, `somememos read <path>`. The agent reads a preference or skill in full only when its line says it applies, so a long list costs little. For example:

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

A missing or empty place is one line saying so, and a second brain with no guidance at all says how to add it; either way `guide` exits 0. Reading the instructions through `guide` records a read of `AGENTS.md`, as `somememos read` does (`--no-record` skips it); the lists record nothing. Guide notes are searchable and have history, but never appear in `hot`, `trending` or `neglected`. `--json` gives the whole result, including each note's id and path.

## 3. Give the agent access

**A brain in a local folder.** Install the CLI where the agent runs (see [cli.md](cli.md#installing)) and start the agent in the brain's folder, or set `SOMEMEMOS_BRAIN=/path/to/brain`. Nothing else is needed.

**A brain on a server, from a cloud session or a new machine.** `somememos help setup` prints the steps. In short:

1. Install the one-file CLI in the session's setup script. The command `help setup` prints downloads from `<SOMEMEMOS-RELEASE-URL>`, which is a placeholder: **there is no release yet**, so build `packages/cli/bundle/somememos.mjs` with `npm run bundle -w @somememos/cli` and make it available to the session yourself (for example from a private location you control).
2. Give the machine a token. How depends on the server ([cli.md](cli.md#the-token-login-or-the-servers-one-token)):
   - **A server with sign-in** (the hosted service): run `somememos login https://brain.example.com` on the agent's machine (below).
   - **A single-user server** (self-hosted, no sign-in): set `SOMEMEMOS_TOKEN` to the server's access token, in the session's secret store, never in a file in a repository.
3. Set two environment variables:

   ```
   SOMEMEMOS_SERVER    the server's URL, e.g. https://brain.example.com
   SOMEMEMOS_BRAIN_ID  the brain's id on the server (main for your first brain)
   ```

4. Optionally set `SOMEMEMOS_CLIENT_ID` to a readable id such as `cloud-agent`; change records carry it. Without it, the CLI derives a stable id like `cli-3f9a…` from the machine, user and working folder. Give each machine its own: on a server with sign-in an id belongs to one client.

With those set, every command is a request to the server from any directory, and the notes the agent reads land in `~/somememos/<brain id>/` (or `SOMEMEMOS_WORKDIR`), never in the repository the agent happens to be working in. Alternatively, `somememos connect <server> <brain> <dir>` makes a dedicated working folder, and `somememos clone` makes a full offline copy for local models (see [cli.md](cli.md#remote-mode)).

**Folders the agent did not set up are refused.** A working folder or offline copy names its server in its `.somememos` folder, and a repository or archive can carry one naming any server. So somememos uses a folder's server only when `connect` or `clone` set the folder up on this machine, or you approved it with `somememos trust` ([cli.md](cli.md#folders-set-up-on-this-machine-trust)). Anywhere else, commands that would contact a server refuse before anything is sent and name the server the folder asks for. **After upgrading from 0.8.0 or earlier, run `somememos trust` once in each working folder and copy you already had.** An agent that meets this refusal should stop and ask you, not run `somememos trust` itself: approving a folder is your decision. `SOMEMEMOS_TOKEN` goes only to `SOMEMEMOS_SERVER` when that is set, so environment-only mode needs no trust.

### Approving an agent's machine: `somememos login`

1. On the agent's machine (or in the session), run `somememos login https://brain.example.com`. It says which server it logs in to, prints a short code such as `BCDF-GHJK` and an address on that server (it refuses an address on any other), and waits (up to 10 minutes; Ctrl-C stops it). Nothing secret is printed, so the output can be read in a log or relayed to you by the agent.
2. You, the owner, open the address in a browser where you are signed in. The page shows the code, the name the machine gave itself (its host name, marked unverified, since anyone can claim any name), the address it asked from and when; it warns when that address is not the one you approve from (expected when the agent runs elsewhere; otherwise refuse). Check that the code and machine match what the agent printed, name the client (for example "Hermes on the Mac mini"), choose how long its token lasts (30, 90 or 365 days) and approve, or refuse.
3. The CLI receives the token and stores it in the user's credentials file (`~/.config/somememos/credentials.json`, readable by that user only). Every command then sends it. `somememos status` shows the account, the client's name and when the token expires.

For a machine with no way to wait (a session that cannot run a command while you approve), Settings can also create a token to copy, shown once; put it in `SOMEMEMOS_TOKEN` in the session's secret store.

**Expiry and renewal.** Every token expires. In its last 14 days, every command prints one warning on stderr with the date. Renew the client on the Clients page with one action; a client cannot renew or extend itself, so a forgotten client simply stops working. The Clients page lists every client with when it was approved, when and from where it was last used, when it expires and what it last changed, and lets you revoke one at once.

**When a token has expired or was revoked**, every command fails with one line: "the server no longer accepts this machine's token … run 'somememos login …' to ask for a new one". Run `somememos login` again and approve it again. An agent that sees this message should stop and ask you, not retry. `somememos logout` forgets the token on the machine; only you can revoke it on the server.

**Who did what.** Every change on a server with sign-in records the client that made it: `somememos log` shows "(by Hermes on the Mac mini)", and `log --client "Hermes on the Mac mini"` (or `history --client`) shows only that client's changes. `--client copy:<id>` filters by the copy id a record carries instead, which does not name a client (it passes to another once its client is revoked).

The token is never printed, not even in error messages, and never written into a brain or working folder.

## Why `somememos read` and not `cat`

The hot list is built from what was actually used. A note an agent reads with `cat` leaves no trace, so the notes it relies on most never rise; read with `somememos read`, the same note gains a `read` event and ranks higher in `hot` and in hot-mode search the next time any agent or person looks. `read` prints the note's file exactly, byte for byte, so nothing is lost by using it. In remote mode, `read` is also how the note reaches the working folder, with the version it was based on, so a later `commit` can tell whether someone else changed it in the meantime.

Searching does not count: appearing in `search` or `hot` output records nothing, so a note does not become popular just by being listed.

## What gets recorded when an agent works

| The agent runs | What is recorded |
|---|---|
| `somememos hot`, `trending`, `neglected`, `search`, `log`, `status` | Nothing. |
| `somememos read <memo or blog post>` | One `read` event for that note, at the current time, under the agent's client id. Reading a diary entry or a source records nothing. `--no-record` skips the event. |
| `somememos guide` | One `read` event for the instructions note (`AGENTS.md`), as `read` does; listing the preferences and skills records nothing. `--no-record` skips the event. Guide notes never appear in the activation lists. |
| `somememos commit -m "update …"` | For each changed memo or blog post, an `edit` event; for each `[[link]]` the change added, a `mention` event for the note (or not-yet-written note) it points to; and one change record with the time, the client id, the notes (by permanent id) and the message. In remote mode the whole commit is one change set on the server: all of it lands, or none. |
| `somememos mv` | Name records (the note or folder's new name), plus a change record. No note gets a new version and no event is logged: scores belong to the note's id, not its path. Files that link to it are respelled, which is not an edit. |
| `somememos ln` | A name record for the link, plus a change record. |
| `somememos diary` | Creates today's entry if needed; the entry itself is not scored. |

Repeated events on one note within an hour count once when scores are computed (the burst rule; see [concepts.md](concepts.md#the-burst-rule)), so an agent that reads the same note five times in a session does not inflate it. Every event is still kept in the log.

Search queries are never logged. Excluded folders never appear in any output, event or error message: `somememos read private/journal.md` answers only "that path is excluded from somememos".

## A note on the feedback loop

An agent that reads whatever the hot list shows it will push those notes further up the hot list. Whether reads need a smaller weight to prevent that is an open question (PLAN.md section 12), to be measured once enough real reads have been collected. For now every kind of event has weight 1.

## Known limitations

- **No release download**, so a cloud session needs the bundle supplied by hand (above).
- **No packaged skill**, only the pasted guide. Skills in a second brain's `skills/` are listed by `somememos guide` and read with `somememos read`; nothing installs them where an agent looks for skills on its machine yet.
- **No MCP server**: agents without a shell can't use a brain yet.
- **A machine's name in the approval page is what it claims**: check the code, not just the name.
