# Questions for Mike

Collected while Mike was away overnight (from 2026-11-27). None of these blocked the work: each lists the choice made in the meantime, which is easy to change.

1. **Railway.** Deploying needs a Railway project connected to this repository, a Postgres database and a volume. **Done 2026-11-27:** deployed at https://web-production-04386931.up.railway.app, deploying from `main` after CI passes (docs/deploy.md). Still yours: a custom domain, scheduling volume backups, and creating the first brain.

2. **Sign-in.** **Answered 2026-11-28:** sign in with Google, with per-client tokens that expire (PLAN.md section 8; item 21 below has what is still open). The original question: how should you sign in to your own server: a passkey, a magic link by email, or sign-in with GitHub or Google?
   - *Meanwhile:* a single-user access token set in the server's environment, which is enough for one person and for agents. Real sign-in can replace it without changing the sync protocol.

3. **Renaming `wiki/` to `memos/` in your vault.** This session only has read access to `mckoss/2nd-brain`.
   - *Meanwhile:* experiments on the vault map `wiki/**` to the memo role in a local config, which needs no rename.

4. **Diary path for new brains.** `diary/{YYYY}/{MM}/{YYYY}-{MM}-{DD}.md`, the same shape as your vault.
   - *Meanwhile:* that is the default.

5. **Git import and side branches.** The import follows the main line of history, so work on a branch merged without squashing is dated at the merge.
   - *Meanwhile:* left as is.

6. **Docker image.** The `Dockerfile` for Railway was written but never built, because this environment has no Docker daemon. **Done 2026-11-27:** Railway built and started it unchanged.
   - *Meanwhile:* the server was run and tested directly with Node and a local Postgres.

7. **Safari on iOS and Firefox.** Only Chromium is available here, so the web app's on-device storage is untested in other browsers. It should work on Safari 16.4 or later and Firefox 114 or later.
   - *Meanwhile:* the app falls back to in-memory storage, with a visible warning, wherever on-device storage is unavailable.

8. **Blog images and attachments.** Public pages show a post's text only; images and attached files are not served.
   - *Meanwhile:* an image shows its alt text. Decide whether attachments should be served, and from where.

9. **Blog addresses after a rename.** Renaming a post makes its old address return 404, because there is no redirect table.
   - *Meanwhile:* left as is. Say if old addresses should redirect.

10. **Listing blogs in `robots.txt`.** It lists the sitemap of every enabled blog, which lets anyone see which blogs exist on the server.
    - *Meanwhile:* left as is, since blogs are meant to be found.

11. **Time in caches after unpublishing.** A page can stay in a browser or proxy cache for up to a minute after its post is unpublished.
    - *Meanwhile:* one minute. It can be shorter at the cost of more requests.

12. **Folder roles across devices.** Settled overnight: a brain's shared settings, roles included, now sync, and two devices that both changed them get a choice, never a silent overwrite. Excluding a folder never deletes its notes anywhere.
    - *Still yours to decide:* should a newly excluded folder's notes ever be removed from the server's repository? Today they never are.

13. **Blog settings screen.** Settled overnight: the app has a Public blog section in More.

14. **Security review follow-ups** (`docs/security-review-2026-11-27.md`). Nothing critical or high is open. Left for you:
    - Should images in notes be limited to the app's own site? Today a note can load an image from any https site, which tells that site when you open the note.
    - The contact line in `SECURITY.md` is a placeholder.
    - Whether to add a strict-transport-security header once the domain is settled.

15. **Exporting notes from the web app.** Settled overnight: "Export everything" writes a zip of every note plus the event log, and the import screen reads it back.

16. **Smaller choices made in the last pass,** each easy to change:
    - The CLI refuses plain `http` servers except on this machine. Should `--allow-insecure` be remembered for a working folder, so it needn't be passed every time?
    - Public blog pages drop HTML comments. Should they also drop Obsidian-style `%% ... %%` comments?
    - The lockout finding from the security review is fixed by slowing failed attempts and never refusing a valid token.

17. **The sync test that failed once on CI.** Its exact cause was never reproduced. A real bug with the same symptom was fixed (the note page could stay on "No note here yet"), and the tests now explain themselves when they fail. Treat it as probably fixed until CI has stayed green for a while.

18. **The CLI on Node 22.** Everything needs Node 26 except the CLI, which still supports Node 22.13 or later so agents can use it where Node 22 is what's installed.
    - *Meanwhile:* a CI job on Node 22 proves it. Node 22 leaves maintenance in April 2027; drop that job and require Node 26 for the CLI then, or sooner if you prefer one version everywhere.

19. **Zip export limits.** The three bespoke pieces are now packages (v0.6.2). One trade-off is yours: `fflate` is fast (20,000 notes export in about 4 seconds) but cannot write archives over 65,535 files or 4 GB, and does not keep each note's modified time on import. The alternative library tried, `zip.js`, has no such limits but took 13 seconds to write and about 30 to read the same brain, and used far more memory.
    - *Meanwhile:* `fflate`, with a plain refusal past the limits and notes dated at import time.

20. **Identity design: choices made while writing it up** (PLAN.md section 4, "Identity"). You set the direction; these details are mine and easy to change before the code lands.
    - Stored links look like `[[id:n_4k2m…|label]]`, with ids of 16 random base-32 characters.
    - A plain folder of notes (local mode, working folders, clones) holds only visible text. The stored form is worked out from it when needed, so there is no second copy of every note on disk.
    - The server's git repository stores one file per note id. A raw copy of it is not readable notes; an export is.
    - An export is visible text at current paths, with the name records in `events.jsonl`.
    - Two folders created with the same name on two replicas are merged. Two notes created with the same name are both kept, the later one under a conflict name.
    - A file renamed or deleted with another tool is reported and changes nothing, so a note's history can't be dropped by accident.
    - Links are resolved once, when saved. A note created later with the same name never takes over an existing link.
    - Markdown links (`[text](path.md)`) are not followed today and stay as typed; only `[[wiki-links]]` and embeds use ids.

21. **Sign-in: what I need from you, and choices I made** (PLAN.md section 8, "Sign-in and client tokens").
    - **Needed before it can run in production:** a Google OAuth client. In the Google Cloud console create an OAuth client of type "Web application" with the redirect address `https://<site>/auth/google/callback`, then set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` on the Railway `web` service. A custom domain should be settled first, because the redirect address includes it.
    - Sign-up is open to any Google account, as you asked, with an optional allowed-addresses list for a private server. Open sign-up means storing strangers' notes: there is no storage limit per person, privacy policy or account deletion yet. I'd keep the allowed list on in production until those exist.
    - Tokens last 90 days by default (30, 90 or 365 selectable). Renewal is one action by the owner on the Clients page; a client can never extend itself.
    - A client gets its token by `somememos login` and your approval of a short code, so nothing is pasted. A copy-once token from Settings is the fallback.
    - The environment token stays as single-user mode for servers with no Google client configured.
    - Choices I gave the sign-in work on 29 November, for you to confirm:
        - Once the Google client is configured, the environment token stops working. Agents then use their own client tokens.
        - A client token reaches every second brain of its account, not one chosen second brain.
        - Second brains that exist before the switch are adopted by the account whose address is in a new `SOMEMEMOS_OWNER_EMAIL` setting, the first time it signs in. Without that setting they cannot be reached after the switch.
        - Limits per account (notes, name records, stored bytes, requests per minute) get generous defaults that the server's environment can change.
    - Decided during the security review of sign-in (docs/security-review-2026-11-29-sign-in.md), for you to confirm:
        - A browser session ends 180 days after sign-in even if it is used every day (and after 30 days without use, as planned).
        - One finding was accepted, not fixed: an agent you have approved can claim another device's copy id and stop that device syncing until you revoke the agent. It can already read and change every note, so this adds little, and the Clients page shows which client holds which copy.
        - Not built: suspending an account without deleting it, and rate limits that hold across several server processes. Both matter only once strangers can sign up.
    - **Also needed on Railway when you switch sign-in on:** `ORIGIN` (already set) and the visitor-address settings `ADDRESS_HEADER=X-Forwarded-For` and `XFF_DEPTH=1`. I could not confirm Railway's proxy depth from here; after the switch, the approval page's "Asked from" line should show your own address, not Railway's. I can set and check these when you give me the Google client.

22. **Links, preferences and skills: choices I made** (PLAN.md section 4).
    - A link is a second name pointing at a note's id. Deleting the note leaves a broken link, listed until removed; it does not delete the link or keep the text alive.
    - Instructions, `preferences/` and `skills/` get a new `guide` role: searchable, but left out of hot, trending and neglected, because agents read them every session.
    - Skills that include files other than markdown (scripts, templates) can't be stored yet. That waits on the attachments decision.

23. **Identity as built: things to know** (PLAN.md section 4, "As built").
    - Opening a second brain is about 2.5 times slower than before (126 ms against 50 ms at 5,000 notes). Everything else is faster than before. A saved snapshot of the name table would fix opening; say if you want it now.
    - Two rare cases around excluded folders leave other devices needing a full resync: excluding a folder and later including it again, and moving a note out of an excluded folder.
    - A clone made by the CLI before 0.7.0 cannot keep syncing after it converts; `sync` says how to start a fresh copy. Nothing is lost locally.
    - Run `import-git` before anything else indexes a folder, or the history of names before that point is not recorded (scores and change records still are).
    - A note over 2 MB stays on its own device while its name syncs. Since 0.10.1 other devices say its text is not there and refuse to save over it, and the device that has it lists it. A device without the text cannot delete such a note; say if you want a way to remove one whose only copy is gone.
    - Converting a second brain from the old format had a bug that left some deleted notes out of the name table (scores were right; the note could not be found or restored by name). Fixed before release, with the failing case kept as a test.
    - An independent security review of the new server code found three high-severity leaks of excluded notes' text and several smaller ones. All were fixed before release; see docs/security-review-2026-11-29.md. Its list of things that are safe only with one user is now part of the sign-in milestone.

24. **Browse and creating notes: choices to confirm** (PLAN.md section 6, "Browse"; asked for on 29 November).
    - Browse replaces the Folders page. I gave it a place in the bottom bar, which becomes Search, Browse, Hot, New, More; Trending and Neglected become tabs of Hot. I did not draw the other option (Browse at the top of More) as I said I would; say if you would rather have it and I will switch.
    - Notes stay untyped: a note is a diary entry, a post, a source or a memo only because of the folder it is in. The New screen will ask for the folder and tell you what that folder gives you.
    - The guidance folders (`AGENTS.md`, `preferences/`, `skills/`) are created by `somememos init` for a new second brain, and offered (never made unasked) in the web app and for an existing one. `CLAUDE.md` as a second name of `AGENTS.md` is left for you to add with `somememos ln`.
    - Whether creating a memo should weigh more than an ordinary edit needs a new `create` event kind and an experiment. Not started.
    - "New folder here" does not make an empty folder yet: it asks for the name and takes you to the New screen, and the folder is made with its first note. Making an empty folder needs one more engine operation (IMPLEMENTATION.md B.6).
    - A folder can be deleted from Browse only when it is empty. Say if you want "delete this folder and everything in it".

25. **Trusted folders in the CLI: a change you will notice** (PLAN.md section 8, "Trusted folders"; from the security review of the CLI and web app).
    - The review showed that a folder prepared by someone else, such as a cloned repository, could make the CLI send your token to another server, or use your login to copy private notes into that folder. Agents run inside other people's repositories, so I am having it fixed properly.
    - After the fix, the CLI uses a folder's server settings only for a folder set up on this machine. **Each folder you connected before 0.9.0 needs `somememos trust` run in it once.** The refusal message says so.
    - A softer rule (warn but continue) would leave the leak open, so I did not choose it. Say if you want a different trade.

26. **Slug names: how far the rule reaches** (PLAN.md section 6, "Revised 2026-11-29").
    - A slug is lower-case letters and digits joined by single hyphens. I applied it to folders as well as notes, since both are parts of paths.
    - It applies to names made or changed in the web app and by `somememos mv`. Existing names are never changed, and an imported note with spaces in its name keeps working.
    - **Open: notes that agents create by writing files.** An agent can write `memos/My Note.md` straight into a working folder. Should `somememos commit` refuse such a new file, or only warn? I will make it warn until you say.
    - `AGENTS`, `CLAUDE`, `GEMINI`, `SKILL` and `README` are allowed in capitals, because tools look for those names.
    - **A side effect to know about:** with slug names, a link reads as the slug. If a note says `[[Compost Tea]]` and you then write that note, it is named `compost-tea` and the link shows as `[[compost-tea]]`. To keep prose reading naturally you would write `[[compost-tea|Compost Tea]]`. Say if you want links to show a note's first heading instead of its name; that is a larger change to how links are shown.

27. **A sync fault that could lose an edit, fixed in 0.10.2** (PLAN.md section 4, "As built").
    - If one device had deleted a note but not yet synced, and you tapped "Compare again" on it while another device edited that note, the edit was deleted from every device with nothing reported. On a server it stayed in the note's history, so it could be restored, but nothing told you to look.
    - Now the edited text is kept as a conflict copy. A delete made by 0.10.1 or earlier that has not synced yet still behaves the old way.
    - It needed "Compare again" (or connecting to a different server) at just that moment, so it is unlikely to have happened to you. The server in production holds no second brain yet.

28. **`somememos guide`: choices to confirm** (PLAN.md section 4, "Guidance for agents").
    - Nothing is installed into an agent's own settings. An agent runs `somememos guide` because its instructions say to; `somememos help agents` now says so. A `somememos setup` command that adds that line on a machine for you, as Beads does, is not built. Say if you want it.
    - Fetching your instructions through `guide` counts as one read of `AGENTS.md`, kept out of the hot lists.
    - If your second brain has an `AGENTS.md` from before the guidance role existed, `guide` does not treat it as instructions until you run `somememos init --guidance` (or accept the offer on Browse), which gives it that role. It changes nothing in the file.

