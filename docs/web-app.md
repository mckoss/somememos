# The web app

The web app is somememos for people: an installable app for a phone or a desktop browser that keeps your whole second brain on the device. Search, the hot, trending and neglected views, reading and editing all work with no network. Connecting to a server is optional and adds sync between devices and a public blog.

The screenshots on this page show an invented second brain, taken from the app with `docs/scripts/screenshots.spec.ts` (the header shows the version they were taken with). There is no screenshot yet of a note's **Other names**, the folder rename confirmation or the upgrade notice.

## Getting the app

The app is served by the somememos server, or by the same build run on its own (`npm run build && node apps/web/build` from a checkout; see [server.md](server.md#running-it-locally)). **Nothing is hosted publicly yet**, so today you open it from a server you run. Without a database the build serves the app alone, and everything except sync works.

To install it so it opens from the home screen or dock like any other app:

- **Chrome or Edge on a desktop:** open the app and choose the install icon in the address bar (or the browser menu's "Install somememos").
- **Chrome on Android:** the browser menu's "Install app" or "Add to Home screen".
- **Safari on iPhone or iPad:** Share, then "Add to Home Screen" (untested; see [Browser requirements](#browser-requirements)).

Installing needs the app to be served over HTTPS (or from `localhost`). Once installed, the app opens offline. When a new version has been deployed, a bar says "A new version is ready." with a Reload button.

The header shows the version (for example `v0.7.0`). On a phone the main sections are in a bar at the bottom: **Search**, **Browse**, **Hot** and **More**; on a desktop, in a sidebar, which also has **Not written yet**. New notes start from a folder in Browse (below). Keyboard shortcuts on a desktop: `/` or `Ctrl K` to search, `N` for a new memo, `Ctrl S` to save.

## Notes keep their identity

Every note and folder has a permanent id that never changes; its path is only its current name. That is why a rename is cheap and safe:

- **Renaming or moving a note changes no other note.** Notes that link to it show its new name the next time you look, but their text, their history and their place in the change log are untouched. Only the rename itself is recorded.
- **Links point at the note, not at its name.** A link is resolved once, when the note that holds it is saved, and keeps pointing at that note whatever is renamed later. Creating another note with the same name never steals an existing link.
- **An old address still works** when it is unambiguous: opening a path that a note had before it was renamed takes you to the note where it is now, with a line saying so.

## Importing a folder of notes

A new second brain is empty. Go to **More → Import notes**, choose **Choose a folder**, and pick the folder that holds your markdown (or drag it onto the page). Files are read on the device; nothing is uploaded.

Before anything is read, the app shows how many files it found and asks you to check the **folder roles**: which folders hold memos, diary entries, sources and blog posts, and which are private.

![The import review on a phone, with folder roles and three files excluded](images/phone-import-roles.png)

- Each role takes one folder or pattern per line. `memos/` means everything in that folder; `*` matches within a name and `**` any number of folders. A diary pattern needs `{YYYY}`, `{MM}` and `{DD}`, for example `diary/{YYYY}/{MM}/{YYYY}-{MM}-{DD}.md`. The count beside each role shows how many files it matches.
- **Mark private folders as Excluded first.** Excluded files are never read, stored, indexed, logged or shown. A file takes the first role that matches, and Excluded is checked first.
- Files that match no role, and files that aren't markdown, are left out. The summary line says how many.

Then choose **Import N notes**. Every file gets a permanent id first, and only then are their links read, so a link between two imported files finds its note whatever order they come in. Links to notes that don't exist yet become entries in **Not written yet**.

Names within one folder are compared ignoring capitals. A folder from a case-sensitive disk can hold both `Idea.md` and `idea.md`; the second is imported as `idea (2).md`, and the result says so ("memos/idea.md is now memos/idea (2).md"). Rename it afterwards if you prefer another name.

A first import adds no activity: notes start with no score, and gain one as you read, edit and link them. Importing into a second brain that already has notes is recorded as edits, with one change ("Imported 12 notes"), and a file at a path that already holds a note replaces that note's text. If you have an event log from the CLI (`somememos export`) or from another device, load it with **More → Event log → Import a log…** to bring the history in; importing the same file twice adds nothing.

You can change roles later under **More → Folder roles**. See [What roles mean](concepts.md#folder-roles).

## Searching

**Search** finds notes by keyword. Type words; notes matching more of them rank higher, and `"quoted words"` match as a phrase. The buttons choose how results are ranked:

- **Hot** (the default): keyword relevance combined with recent activity.
- **Trending:** relevance combined with activity that is heating up.
- **Neglected:** relevance combined with notes that used to matter and went quiet.
- **Keyword only:** relevance alone.

"Dated notes only" narrows results to diary entries and dated blog posts between two dates. Each result shows its title, path, the best-matching section and snippet, a small chart of its activity, and a line such as "Lately about 2.6 a month". Searching never changes a score.

**Why this rank** opens a breakdown of the result: how well it matched your words, how busy it was over the last day, week, month and year, how much of that was reading, editing and being linked, whether it is heating up, and whether it has gone quiet.

![Search results on a desktop, with the "Why this rank" breakdown open](images/desktop-search-breakdown.png)

## Hot, trending and neglected

**Hot** has three tabs at the top: **Hot**, **Trending** and **Neglected** (their addresses, `/hot`, `/trending` and `/neglected`, open the matching tab). They list memos and blog posts by activity alone, with no keywords: what you have been using most this week, what is heating up compared with its usual pace, and what was important over the past year but quiet this month. Each has the same "Why this rank" breakdown. **Not written yet** (from More, or the sidebar on a desktop) lists links to notes that don't exist yet, ranked by how often they are mentioned: candidates for your next memo. Writing one keeps the links' history, because the new note takes the id the links already point at.

![The Hot list on a phone](images/phone-hot.png)

Diary entries and sources are searchable but never appear in these lists. How the lists are computed is described in [concepts.md](concepts.md#hot-trending-and-neglected).

## Reading a note

Opening a note shows it rendered, with its role, **Linked from** (backlinks), its **Other names**, its **Folder**, and **History** (its change log). Links show the current names of the notes they point at. Opening a memo or blog post records a read, which is what lets the hot list reflect what you actually use. From here you can **Edit**, **Rename** (or move it to another folder), or **Delete** it.

![A note on a phone](images/phone-note.png)

**Rename** takes a new name in the same name field as a new note (see "Names" below), and **Move to another folder** chooses a folder from the outline; an optional reason goes in the history. The note keeps its id, its text and its history; notes that link to it show the new name, and their text doesn't change.

### Other names

A note can be reached by more than one name, in any folder, and stays one note: one text, one history, one score. (A typical use: `AGENTS.md` and `CLAUDE.md` as one note.)

- **Add another name** on the note's page takes a name by the same rule as a rename (lower-case words joined by hyphens, turned so as you type), in the note's own folder or one you choose with **Choose another folder** (where you can also make a new one). Opening, editing or linking by that name reaches the same note, and the page says when you opened it by its other name.
- A link typed with the other name, `[[Sweet basil]]`, is the same note, and shows the note's own name once saved.
- **Remove** beside a name takes the name away and leaves the note.
- Deleting the note leaves its other names leading nowhere. **Not written yet** lists them under "Names that lead nowhere", each with **Remove**.

## Browse

**Browse** shows your whole second brain as an outline that opens and closes: every folder, the notes in it, and the folders inside it.

![Browse on a phone, with the offer of places for agents](images/phone-browse.png)

- **Each folder** says what it is for (Memos, Diary, Blog, Sources, Guidance for agents; nothing when it is simply part of the folder around it) and how many notes it holds, at any depth. Empty folders are shown too.
- **Each note** shows its title, with its file name when that differs. A second name for a note is marked **Other name** and says which note it names; one whose note was deleted is marked **Leads nowhere**.
- **Which folders are open** is remembered on this device (the top level starts open). A folder with very many notes shows 200 at a time, with **Show 200 more**.
- **Filter by name or title** narrows the outline to the folders and notes whose name or title contains what you type, opening the folders that hold them.

**Every folder has a plus sign** that opens the editor for a new note in that folder at once (see "Writing and linking notes"). In a diary folder it opens today's entry instead, made if it doesn't exist yet. On a desktop, N on a folder does the same.

Every row has a **…** button with its actions (on a desktop, also Shift+F10 or the Menu key):

![A folder's actions on a desktop](images/desktop-browse-actions.png)

- **Open** a note (or click its title).
- **Rename…** takes a new name in the same folder (lower-case words joined by hyphens; see "Names"); the note or folder keeps its id, its history and its links.
- **Move…** asks you to choose the destination folder from the outline, and can make a new folder there as part of the move. A note can only go where a note of its name is kept (not, say, into a diary folder whose entries are named by date).
- **Delete…** asks first and says exactly what goes. Deleting a note keeps its history in the change log; removing a second name leaves its note as it is. **Only an empty folder can be deleted**: for a folder that holds anything, Delete is unavailable and says what is inside.
- A folder also has **New note here** (the same as its plus sign) and **New folder here…**, which asks for a name and makes the empty folder at once. It shows in the outline straight away, and reaches your other devices at the next sync.

Renaming or moving a folder moves everything in it, as one change in the history:

- The confirmation says what will change before anything does: "This renames memos/garden to memos/vegetable-patch, with 2 notes inside it. It is one change in the history." Notes that link to them show the new paths; no note's text changes.
- **Folder roles follow the folder.** If a role names the folder (`memos/` as the memo folder, say), renaming `memos` to `notes` rewrites it to `notes/`, and the confirmation lists it ("memos/ becomes notes/ (Memos)"). On a connected device the new roles reach the server and your other devices like any change of roles.
- A folder can't be moved inside itself, and a name already used in the target folder (ignoring capitals) is refused with a message.

**Rename folder** on a note's page opens the same rename in Browse. The old Folders page (`/folders`) now leads to Browse.

**On a desktop, by keyboard**, the outline works like any tree: Up and Down move, Right opens a folder or moves into it, Left closes it or moves to the folder around it, Home and End go to the first and last rows, Enter opens a note or opens and closes a folder, `*` opens every folder beside the current one, F2 renames, Delete deletes, and N starts a new note in that folder (today's entry in a diary folder).

### Guidance for agents

A second brain can hold what you want every agent to know: `AGENTS.md` for your standing instructions, a `preferences` folder (one note per tool or topic) and a `skills` folder (one folder per skill, each with a `SKILL.md`). New second brains have the patterns for them. When any of them is missing, Browse offers **"Add a place for instructions, preferences and skills that your agents share"**; **Add them** makes what is missing (a starter `AGENTS.md` and the two folders), and **Not now** hides the offer on this device. Nothing is made unless you accept. These notes are searchable but stay out of Hot, Trending and Neglected. See [agents.md](agents.md).

## Writing and linking notes

A new note starts from a folder: the plus sign beside it in Browse, **New note here** in its actions, or `N` (and the address `/new`) for a memo in the memos folder. `/new?folder=memos/garden` starts one in that folder. The editor opens at once, with the folder the note goes in (**Change** picks another from the outline, and can add a folder there), a **Name** field, and the text, which starts empty. The name is the file name; the text is yours, and nothing is put into it for you. After the name, Enter or Tab goes on to the text. Nothing is made until you press **Create** (or `Ctrl S`).

What a note is comes only from the folder it is in, and the editor says so where it matters:

- a **diary** folder: today's entry, named by its date, one per day. The plus sign opens it (made if needed), and no name is asked.
- a **blog** folder: today's date goes before the name you type (`blog/2026/2026-11-29-why-memos.md`), and the path shown says so. A post stays a private draft until you publish it.
- a **sources** folder: a line says a source can't be changed after it is saved.
- the **skills** guidance folder: a skill is a folder of its own holding a `SKILL.md` (`skills/<name>/SKILL.md`).
- anywhere else: a memo, `<name>.md` (`memos/garden/sweet-basil.md`).

![A new note in the editor on a phone](images/phone-new-note.png)

### Names

**Names of notes and folders are lower-case words joined by hyphens**: `sweet-basil`, `2026-11-29`, `über-uns`. Letters of any language are fine; spaces, capitals and punctuation are not. The name field makes this as you type: a space becomes a hyphen at once, capitals become lower case, accents come off Latin letters and other punctuation is dropped, so typing "Sweet Basil!" gives `sweet-basil`, and the path it will get is shown under the field. A few names that tools look for are allowed as they are, in capitals: `AGENTS`, `CLAUDE`, `GEMINI`, `SKILL` and `README`.

- A name already used in that folder (compared ignoring capitals) is refused beside the field, as is an empty one: "memos/garden already has something called basil. Choose another name."
- **Names from before this rule are kept.** A note imported, synced from another device or named earlier with spaces or capitals (`Reading list.md`) opens, edits and saves exactly as before, and keeps its name. Only renaming it asks for a name by the rule, and the rename says why.
- The same field is used for a new folder, for **Rename** in Browse and on a note's page, and for a folder added while choosing one.
- **Write it** in **Not written yet** (or a link to a missing note in the preview) opens a new note with the name by the rule (`[[Fresh Oregano]]` proposes `fresh-oregano`). Saving it makes the links lead to it; they then show its name.

The editor is a markdown source editor: what you type is stored exactly, and it highlights markdown without ever rewriting it. On a desktop the editor and a live preview sit side by side; on a phone, one pane at a time with a toggle. Type `[[` to link to another note, with suggestions from your note titles and their other names. A suggestion inserts the note's own name, or its full path when another note shares the name, so the link finds that note however things are named later. In the preview, links to notes that don't exist yet look different from links to notes that do.

![The editor and preview side by side on a desktop](images/desktop-editor.png)

The box above the editor ("What changed?") takes an optional reason, which goes into the change log with the save. **Save** (or `Ctrl S`) records an edit, and a mention for each new link. Undo and redo are beside it.

- **A link typed in another spelling** (`[[basil]]` for the note `Basil`, or a full path) is saved as a link to that note, and afterwards shows the note's name: after saving, the editor changes just those links, leaves the cursor where it was, and says "Saved. Links now show the current names of the notes they point to." Nothing you typed is lost; only the spelling of the link changes.
- **A rename that arrives while you are editing** (from another tab, or by sync) doesn't change what your links mean: the text is read back against the names as they were when you opened it, so `[[Tomatoes]]` still means the note that was called Tomatoes then, even if another note has that name now.

If you leave with unsaved changes, they stay on the device as a draft, and reopening the note offers them back ("Restored your unsaved changes from …", with **Discard them**). A draft belongs to the note, so it survives a rename. If the note was changed elsewhere since you opened it (in another tab, or by sync), saving shows both versions and lets you **Keep mine**, **Use the saved version**, **Save mine as a separate note**, or **Copy mine**.

Sources can't be edited.

## Blog posts and publishing

A note in the blog folder is a post. It is written, searched and scored like any memo, and it is a **draft**, private, until its front matter says `published: true`. In the editor a post shows a Draft or Published badge and a **Publish…** button; publishing asks for confirmation, then adds the `published: true` line (you can also type it yourself). **Unpublish** removes it.

![The publish confirmation on a desktop](images/desktop-publish.png)

Nothing goes public from the device itself. A published post becomes public when it reaches a server whose blog for that second brain is turned on, at the next sync. Until then the badge explains where it stands: "Published on this device. It goes public once this device syncs with a server", or "Waiting to be published" while the current version hasn't synced yet. What a public page shows, and the privacy rules, are in [server.md](server.md#blogs).

## Offline, and several tabs

Everything except sync works offline: the second brain is in the browser's private storage for the app, and the app itself is cached. Reads, edits, renames and imports made offline are recorded on the device and sent at the next sync.

If the app is open in several tabs or windows, one of them looks after the second brain and the others go through it, so they all stay up to date. More → Storage says so ("The app is also open in another tab or window…"). If another window holds it and can't share it, the app says "Your notes are open in another window"; close the other one and choose Try again.

## Upgrading from a version before permanent ids

A second brain kept on this device by an older version of the app (before 0.7, when notes were known by their paths) is converted the first time the new version opens it. The conversion runs on the device in one step: a tab that closes part-way leaves the old data, converted again next time, never half of each. Nothing is lost.

A notice then says what happened: "This second brain was upgraded. Every note now keeps a permanent id, so renaming or moving a note or a folder never changes another note. 214 notes and 9 folders on this device were converted." It lists any note that had to take another name and why (for example `memos/idea.md` beside `memos/Idea.md`, which can't share a name), and stays until you choose **Got it**.

A device that was connected to a server can't simply carry on, because the server's copy is converted separately and its notes get ids of their own:

- **Nothing waiting to be sent:** at its next sync, the device starts again from the server. Its copy is replaced by the server's, and the sync settings say "After the upgrade, this device's copy of the second brain was downloaded again from the server. Nothing was waiting to be sent, so nothing was lost."
- **Changes the server never received:** sync stops, and More → Sync says why. Choose **Export everything** to keep those changes in a `.zip`, then **Start again from the server…**, which deletes the notes on this device and downloads the server's. Your exported changes can then be brought back by hand.

A server on another sync protocol (one side not yet updated) is refused plainly: "The server runs a different version of somememos, which this app can't sync with. Reload the app to get the latest version; if that doesn't help, the server needs updating."

## Connecting to a server

Sync keeps devices in step through a server you run: your notes, their names, and the activity behind Hot, Trending and Neglected. It is optional. The server is always the one the app was loaded from.

A server runs in one of two modes ([server.md](server.md#accounts-mode)). A server for a single person uses an **access token**, as below. A server with **accounts** has you sign in with Google instead; see [Signing in](#signing-in-accounts-mode). The app asks the server which mode it is in, and shows only what applies.

In **More → Sync** (single-user mode):

1. Enter the **access token** (from whoever runs the server; see [deploy.md](deploy.md#variables)) and choose Continue. The token stays on this device, in the app's own storage, and is shown masked afterwards.
2. Choose **which second brain** to sync with: one of the second brains on the server, or **A new second brain on the server** with a name.
3. The app says exactly what will happen, and nothing changes until you confirm:
   - an empty device with an existing second brain **downloads** it and takes its folder roles;
   - a device with notes and a new second brain **creates** it with this device's roles and **uploads** the notes;
   - when both sides have notes, it explains that both sets will be combined and that a note that differs on both sides is kept twice, and asks before going ahead.
   - a device that last synced with a different second brain says so ("last synced with …") and asks before connecting; its notes, their names and their activity then go to the new one, where same-name folders are merged and a taken note name gets a conflict name, as between two devices.

![The connect plan on a phone](images/phone-sync-plan.png)

After that the app syncs by itself: about 3 seconds after a save, rename, delete or import; 15 seconds after a read; when the device comes back online; when you return to the app; and every 5 minutes while it is open. **Sync now** syncs at once. Failures are retried, waiting from 5 seconds up to 5 minutes.

![Sync settings on a phone, connected and synced](images/phone-sync-connected.png)

### What the sync states mean

A small indicator in the header shows the state. When the device isn't connected there is no indicator at all; using the app on one device is normal.

| Indicator | Meaning |
|---|---|
| Synced | The device and the server have the same notes, names and activity. |
| Syncing… | A sync is running. |
| Changes waiting | Notes, renames or activity recorded here haven't been sent yet. |
| Too large to sync | Synced, but a note here is over 2 MB, so its text stays on this device; More → Sync names it with its size. Everything else keeps syncing. Split it into smaller notes to sync it. |
| Offline | The device has no connection; changes will be sent when it does. |
| Needs attention | Something needs you: a conflict to resolve, a refused token (automatic sync stops until you enter a new one under "New access token"), an upgrade waiting for you, or repeated failures. More → Sync gives the detail. |
| Sign in again | Accounts mode: this browser's sign-in has ended (it was revoked, or unused for 30 days). Automatic sync stops; choose **Sign in again** in More → Sync, and it carries on where it left off. |

**Disconnect…** removes the token from the device and stops syncing; your notes stay.

### When two devices disagree

Nothing is lost. The server takes changes in the order they arrive, and More → Sync lists, in plain words, every change it did not apply, until you choose **Got it**:

- **The same note edited on two devices.** The version that reached the server first keeps the note; this device's version is kept beside it as `name.conflict-<client>-<date>.md`. A bar says "Sync kept a note twice…" with **Review**, which lists each conflict with both versions side by side. Choose **Keep this device's**, **Keep the server's**, or **Keep both** (which keeps this device's version as a note of its own, renamed `name (copy <date>).md`). The conflict copy syncs like any note, so every device shows it until one of them resolves it.
- **A note deleted here but changed elsewhere** is kept, with the other device's changes. Delete it again if you no longer want it.
- **A rename to a name another device gave something else first** is refused, and the note or folder keeps the name the server has: "Renaming or moving “memos/Plums.md” on this device couldn't be applied: another device gave something else that name in the same folder first. It keeps the name the server has, “memos/Stone fruit.md”." Rename it again to a free name if you like.
- **A folder move that, with a move made elsewhere, would put a folder inside itself** is refused the same way.
- **Two new notes with the same name in one folder** are both kept: the later one gets a conflict name, and appears under Review with the other beside it. The device whose note was renamed is told so: "Another device gave a note the name “Soup.md” first, so the note made on this device is kept under a different name, …".
- A change to a **source** (which can't change once it exists), or into an **excluded** folder, is refused; this device's version is kept as a note of its own where one was made.
- A note or folder **the server can't keep where it is** (a name too long or with characters a synced path can't carry, or a folder with no role) is refused with a message saying so; rename or move it and it syncs at the next try.
- **A note over 2 MB** doesn't sync: it stays on the device that has it, and More → Sync lists it there with its size. Other devices get its name only. Opening it there says "This note's text isn't on this device", with why; it can't be edited or deleted there, since that device has never had its text (renaming or moving it works). Browse marks it "Not on this device". The same happens for a moment when a sync stopped part way, until the next sync brings the text.
- **A server behind this device** (restored from a backup, or recreated) stops automatic sync with a message and **Compare again**, which sends this device's notes afresh; nothing is deleted.

## Signing in (accounts mode)

On a server with accounts, **More → Sync** shows **Sign in with Google** in place of the access-token field. Signing in is needed only to sync: signed out, and offline, the app works exactly as before. You come back to the page you were on.

- Once signed in, Sync lists **your** second brains (the first, `main`, is made at your first sign-in) and the same create, download and combine steps follow. Sync then goes with this browser's sign-in; the app keeps no token. More → Sync shows who you are signed in as.
- **Sign out…** stops syncing on this browser and signs out. Your notes stay on the device, readable by whoever uses this browser; More → Start over removes them.
- **A second brain on a device belongs to one account.** If someone else signs in on this browser, nothing is synced: the indicator says Needs attention, and More → Sync names the account the notes belong to, with **Sign in as …** and **Disconnect this device…** (which keeps the notes here and sends nothing). Connecting the device's notes to another account is refused; start over first to use it with that account. The app checks who is signed in before every sync, and every sync request also names the account the notes belong to, so the server refuses it too if another account signed in in the meantime.
- If the server says this device's copy is tied to another sign-in of your account that is still active (for example, from before this browser's cookies were cleared), More → Sync says so; revoke that older sign-in on the Clients page.

### Clients

A **client** is anything that can reach your second brains: each browser you sign in with, and each agent or other machine you gave access. **More → Clients** lists them, newest first: name, kind, when approved, when and from which address last used, when it expires (a token in its last 14 days says "Expires soon"; an expired one says so), what it last changed and the copy ids it uses. This browser is marked. Each has **Rename…**, **Renew…** (tokens: 30, 90 or 365 days from today) and **Revoke…**, which asks first and cuts off access at once. No client can renew itself.

### Giving a machine access

- **With `somememos login`** on the machine ([cli.md](cli.md)): it shows a code and an address. Open the address signed in, check that the code matches, name the client (for example "Hermes on the Mac mini"), choose how long its token works (30, 90 or 365 days; 90 is chosen) and **Approve**, or **Refuse** a request you didn't start. The page says the name the machine gave itself is unverified, and where the request came from.
- **A token to copy:** **More → Give a machine access** takes a name and an expiry and shows the token once, with **Copy** and a warning that it won't be shown again. **Done** forgets it, and so does leaving the page (closing it, going to another site, or the back button: a page the browser keeps for Back never shows it again) or leaving the page hidden for ten minutes, so copy it first. The app's pages are never cached (`Cache-Control: no-store`).

### Who made each change

**More → Change log** lists every change recorded on this device, newest first. On a server with accounts, each change says which client made it ("by Hermes", "by This browser"), and **Made by** filters by client; a note's **History** does the same. The names come from the server whenever the device syncs and are kept on the device, so they show offline. Each change is credited to the client the server says made it, kept per change: a copy id can pass to another client once its first one is revoked, so the app never names a change by whoever holds its copy id now. A change whose client this device hasn't learned yet (one made before signing in, or one not synced since) shows "Unknown client" with the end of its id.

## Storage and "Keep my data"

**More → Storage on this device** says where the notes are and how much space they use. Browsers may clear a site's storage when the device runs low on space. **Keep my data** asks the browser to keep it; if it agrees, the page says "The browser has promised to keep them."

If the browser offers no private storage for the app (some private-browsing modes, for example), the app still runs, keeping notes only in the tab's memory, and shows a warning: "Your notes are not being saved on this device." Use **More → Export everything** before closing such a tab.

## Export and backup

**More → Event log → Export events.jsonl** downloads the event log: every read, edit and mention, every name a note or folder has had, and the change history. It is the one part of your second brain that can't be rebuilt from the notes, so keep a copy. It holds note ids and names but no note text, and it is private. The CLI can load it (`somememos import-log`), and so can the app on another device.

**More → Export everything** saves your whole second brain as one `.zip`: every note stored on this device at its current path, as you see it (links written with the notes' names), plus `events.jsonl` (export format 2, which records the ids behind those names). Notes in a folder you marked Excluded *after* importing them are included, since they are still your files on this device; files that were excluded when you imported never reached the app, so they are not. Where the browser can save files directly (Chrome, Edge) you choose where; elsewhere it downloads. The zip is compressed with ordinary deflate, so any unzip tool opens it, and unzipping it gives a plain folder of notes the CLI can use (`somememos import-log events.jsonl` brings in the activity). One archive holds at most 65,535 files and 4 GiB; past either, the export stops with a message instead of writing a broken file.

To bring such a zip back, use **Import notes → Import a .zip export** on More. Its notes go through the same folder-role review as a folder. An export from this version brings its event log in first, so every note comes back with the same id, links and history; an export from an older version (notes by path) brings its notes in first and its log after them, matched by path. Records already here are skipped. Zips made by other tools work too: compressed or not, with folder entries, zip64, or one folder wrapped around everything; macOS `__MACOSX` and `.DS_Store` files are ignored. Imported notes get the time of the import as their modification time. The app refuses a zip that is not safe to unpack, with a message saying why: a file path that leaves the folder or is absolute, the same file twice, more than 250,000 files, an archive over 2 GiB or one that unpacks to more than 2 GiB, a single file over 256 MiB, or a file over 1 MiB that unpacks to more than 100 times its stored size.

## Starting over

**More → Start over → Delete everything…** removes every note and all activity from this browser after you type `delete my notes` to confirm, along with any unsaved drafts. If the device is connected, it also disconnects and forgets the token; nothing is deleted from the server. Export everything first if you want a copy.

## Browser requirements

The app needs a current browser with private file storage for web apps (the Origin Private File System) and web workers.

- **Tested:** Chromium (Chrome, Edge) at phone and desktop sizes, by the project's automated browser tests.
- **Expected to work but untested:** Safari 16.4 or later (iPhone, iPad, Mac) and Firefox 114 or later.
- Where on-device storage isn't available, the app falls back to keeping notes in the tab's memory, with a visible warning (above).

## Known limitations

- **Only Chromium has been tested.** Safari and Firefox are untested.
- **Nothing is hosted**; you must run a server (or the bare build) to open the app.
- **Unsaved drafts are kept in the browser's local storage**, separately from the second brain.
- Images and other attachments in notes are not handled: `![[photo.png]]` is ignored.
- **An old address leads to the note's new one only on this device's history**: a note renamed before the device first synced, or one whose old path several notes have had, isn't followed.
