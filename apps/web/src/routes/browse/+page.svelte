<script lang="ts">
  // Browse (PLAN.md section 6, "Browse"): the whole second brain as an
  // outline that opens and closes, following the WAI-ARIA tree pattern (one
  // row in the tab order; arrow keys, Home and End move; Enter opens). Each
  // row's actions are in a sheet that opens from its "…" button, or with
  // Shift+F10 or the Menu key; F2 renames and Delete deletes. Renames and
  // moves are the engine's name records (`Engine.move`), so no note's text
  // changes. It replaces the Folders page.
  //
  // Every folder row has a plus sign (and N on a focused row) that opens the
  // editor for a new note in that folder at once (PLAN.md section 6,
  // "Revised 2026-11-29"); in a diary folder it opens today's entry. New and
  // changed names follow the rule for names (#lib/components/NameField.svelte).
  //
  // Only the rows of open folders are rendered, and a folder shows its
  // entries a page at a time (#lib/ui/tree.ts).
  import type { engine } from '@somememos/core';
  import { markdown, names } from '@somememos/core';
  import { tick } from 'svelte';
  import { goto } from '$app/navigation';
  import { resolve } from '$app/paths';
  import { page } from '$app/state';
  import Dialog from '#lib/components/Dialog.svelte';
  import EmptyBrain from '#lib/components/EmptyBrain.svelte';
  import FolderPicker, { type NewFolder } from '#lib/components/FolderPicker.svelte';
  import Icon from '#lib/components/Icon.svelte';
  import NameField from '#lib/components/NameField.svelte';
  import { brain, changed, host } from '#lib/ui/brain.svelte.ts';
  import { errorMessage } from '#lib/ui/errors.ts';
  import { previewFolderMove } from '#lib/ui/folders.ts';
  import { plural } from '#lib/ui/format.ts';
  import { encodeNotePath } from '#lib/ui/paths.ts';
  import { clearDraft, draftKey, readStorage, writeStorage } from '#lib/ui/storage.ts';
  import {
    PAGE_SIZE,
    ancestorIds,
    buildRows,
    checkNewName,
    findEntry,
    findFolder,
    folderCount,
    insidePaths,
    joinPath,
    nameIsFree,
    purposeOf,
    rowLabel,
    stripMd,
    type Row,
    type TreeEntry,
    type TreeFolder,
    emptyMap,
    withEntries,
    withKeys,
  } from '#lib/ui/tree.ts';

  const OPEN_KEY = 'somememos:browse:open';
  const OFFER_KEY = 'somememos:browse:guidance-later';

  let view = $state<engine.TreeView | null>(null);
  let guidance = $state<engine.GuidanceStatus | null>(null);
  let error = $state<string | null>(null);
  let info = $state<string | null>(null);
  /** An action from a row that failed (today's entry could not be made, say). */
  let rowError = $state<string | null>(null);

  // --- Which folders are open: remembered on this device, by folder id (ids
  // never change, so a renamed folder stays open). The top level is open
  // until the person changes something.
  let open = $state<ReadonlySet<string>>(withKeys([], []));
  let remembered = false;
  {
    const saved = readStorage('local', OPEN_KEY);
    if (saved !== null) {
      try {
        const ids = JSON.parse(saved) as unknown;
        if (Array.isArray(ids)) {
          open = withKeys(
            [],
            ids.filter((x): x is string => typeof x === 'string'),
          );
          remembered = true;
        }
      } catch {
        // Nothing usable stored: start with the top level open.
      }
    }
  }

  function setOpen(next: ReadonlySet<string>) {
    open = next;
    remembered = true;
    writeStorage('local', OPEN_KEY, JSON.stringify([...next]));
  }

  // --- Loading, again after every change.
  let request = 0;
  async function load(): Promise<void> {
    const id = ++request;
    try {
      const h = await host();
      const [tree, status] = await Promise.all([h.engine.tree(), h.engine.guidance()]);
      if (id !== request) return;
      if (!remembered) {
        open = withKeys(
          [],
          (tree.root.entries ?? []).filter((e) => e.kind === 'folder').map((e) => e.id),
        );
      }
      view = tree;
      guidance = status;
      error = null;
    } catch (e) {
      if (id === request) error = errorMessage(e);
    }
  }
  $effect(() => {
    void brain.revision;
    void load();
  });

  const root = $derived(view?.root ?? null);

  // --- The filter.
  let filter = $state('');
  let filterOpen = $state<ReadonlyMap<string, boolean>>(emptyMap());
  let shown = $state<ReadonlyMap<string, number>>(emptyMap());
  $effect(() => {
    void filter;
    filterOpen = emptyMap();
  });
  const filtering = $derived(filter.trim() !== '');

  const built = $derived(root ? buildRows(root, { open, filter, filterOpen, shown }) : null);
  const rows = $derived(built?.rows ?? []);

  // --- Focus: one row is in the tab order (roving tabindex).
  let focusKey = $state<string | null>(null);
  const focusIndex = $derived(rows.findIndex((r) => r.key === focusKey));
  const tabKey = $derived(focusIndex >= 0 ? focusKey : (rows[0]?.key ?? null));
  let treeEl = $state<HTMLElement>();

  async function focusRow(key: string | null | undefined) {
    if (!key) return;
    focusKey = key;
    await tick();
    const el = treeEl?.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`);
    el?.focus();
  }

  function toggle(row: Row) {
    if (row.type !== 'entry' || row.entry.kind !== 'folder') return;
    if (filtering) {
      filterOpen = withEntries(filterOpen, [row.key], !row.open);
      return;
    }
    setOpen(withKeys(open, [row.key], row.open));
  }

  function showMore(row: Row) {
    if (row.type !== 'more') return;
    shown = withEntries(
      shown,
      [row.parent.id],
      (shown.get(row.parent.id) ?? PAGE_SIZE) + PAGE_SIZE,
    );
  }

  function activate(row: Row) {
    if (row.type === 'more') return showMore(row);
    const e = row.entry;
    if (e.kind === 'folder') return toggle(row);
    void goto(resolve('/note/[...path]', { path: encodeNotePath(e.path) }));
  }

  /** The folder a new note from this row goes in. */
  const folderFor = (row: Row): TreeFolder =>
    row.type === 'entry' && row.entry.kind === 'folder' ? row.entry : row.parent;

  /**
   * A new note in `folder`, straight into the editor. In a diary folder it is
   * today's entry, named by its date: made if it doesn't exist, then opened.
   */
  async function newNoteHere(folder: TreeFolder) {
    actionsOpen = false;
    if (folder.role === 'dated') {
      try {
        const entry = await (await host()).engine.ensureDiary();
        if (entry.created) await changed();
        await goto(resolve('/edit/[...path]', { path: encodeNotePath(entry.path) }));
      } catch (e) {
        info = null;
        rowError = errorMessage(e);
      }
      return;
    }
    await goto(resolve(`/new?folder=${encodeURIComponent(folder.path)}`));
  }

  function onKeydown(e: KeyboardEvent) {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const i = focusIndex >= 0 ? focusIndex : 0;
    const row = rows[i];
    if (!row) return;
    const isFolder = row.type === 'entry' && row.entry.kind === 'folder';
    let handled = true;
    switch (e.key) {
      case 'ArrowDown':
        void focusRow(rows[Math.min(i + 1, rows.length - 1)]?.key);
        break;
      case 'ArrowUp':
        void focusRow(rows[Math.max(i - 1, 0)]?.key);
        break;
      case 'Home':
        void focusRow(rows[0]?.key);
        break;
      case 'End':
        void focusRow(rows.at(-1)?.key);
        break;
      case 'ArrowRight':
        if (isFolder && row.type === 'entry') {
          if (!row.open) toggle(row);
          else if (rows[i + 1] && rows[i + 1]!.level > row.level) void focusRow(rows[i + 1]!.key);
        }
        break;
      case 'ArrowLeft':
        if (isFolder && row.type === 'entry' && row.open) toggle(row);
        else if (row.parent.id !== root?.id) void focusRow(row.parent.id);
        break;
      case 'Enter':
      case ' ':
        activate(row);
        break;
      case '*': {
        // Open every folder beside this one.
        const siblings = rows.filter(
          (r) => r.type === 'entry' && r.parent.id === row.parent.id && r.entry.kind === 'folder',
        );
        if (filtering) {
          filterOpen = withEntries(
            filterOpen,
            siblings.map((s) => s.key),
            true,
          );
        } else
          setOpen(
            withKeys(
              open,
              siblings.map((s) => s.key),
            ),
          );
        break;
      }
      case 'F10':
        if (e.shiftKey && row.type === 'entry') openActions(row);
        else handled = false;
        break;
      case 'ContextMenu':
        if (row.type === 'entry') openActions(row);
        break;
      case 'F2':
        if (row.type === 'entry') startRename(row.entry, row.parent);
        break;
      case 'Delete':
        if (row.type === 'entry') startDelete(row.entry, row.parent);
        break;
      case 'n':
      case 'N':
        if (e.shiftKey && e.key === 'n') handled = false;
        else void newNoteHere(folderFor(row));
        break;
      default:
        handled = false;
    }
    if (handled) {
      e.preventDefault();
      // The app's own shortcuts (N for a new note) give way to the tree's.
      e.stopPropagation();
    }
  }

  function onRowClick(row: Row, e: MouseEvent) {
    focusKey = row.key;
    // A note's title is a link: let the browser follow it (a new tab too).
    if ((e.target as HTMLElement).closest('a')) return;
    activate(row);
  }

  // --- After a load: a folder named in the address (`?folder=memos/garden`,
  // from a note's page or an old Folders link) is shown and focused, and
  // `&do=rename` opens its rename dialog.
  let handledQuery: string | null = null;
  $effect(() => {
    const r = root;
    const wanted = page.url.searchParams.get('folder');
    if (!r || wanted === null || page.url.search === handledQuery) return;
    handledQuery = page.url.search;
    const f = findFolder(r, wanted.replace(/\/+$/, ''));
    if (!f || f.id === r.id) return;
    const ancestors = ancestorIds(r, f.id);
    if (ancestors.some((id) => !open.has(id))) setOpen(withKeys(open, ancestors));
    const action = page.url.searchParams.get('do');
    void focusRow(f.id).then(() => {
      if (action === 'rename') {
        const found = findEntry(r, f.id);
        if (found) startRename(found.entry, found.parent);
      }
    });
  });

  // --- The actions sheet.
  let actionsOpen = $state(false);
  let target = $state<{ entry: TreeEntry; parent: TreeFolder } | null>(null);

  function openActions(row: Row) {
    if (row.type !== 'entry') return;
    focusKey = row.key;
    target = { entry: row.entry, parent: row.parent };
    info = null;
    actionsOpen = true;
  }

  function restoreFocus() {
    // The dialog may have removed the row it came from; the nearest one then.
    const key = focusKey;
    if (key && rows.some((r) => r.key === key)) void focusRow(key);
  }

  /** What the folder holds, for the delete rule: only an empty folder can be deleted. */
  const holds = (f: TreeFolder) => f.entries?.length ?? 0;

  function folderContents(f: TreeFolder): string {
    const entries = f.entries ?? [];
    const notes = entries.filter((e) => e.kind === 'note').length;
    const folders = entries.filter((e) => e.kind === 'folder').length;
    const names = entries.filter((e) => e.kind === 'link').length;
    const parts = [
      notes ? plural(notes, 'note') : '',
      folders ? plural(folders, 'folder') : '',
      names ? plural(names, 'other name') : '',
    ].filter(Boolean);
    return parts.join(', ');
  }

  const describe = (e: TreeEntry): string =>
    e.kind === 'folder' ? (e.path === '' ? 'Top level' : e.path) : e.path;

  // --- Rename (a new name in the same folder).
  let renameOpen = $state(false);
  let renameTo = $state('');
  let message = $state('');
  let dialogError = $state<string | null>(null);
  let busy = $state(false);

  /** The name a row has now, as the rename field shows it. */
  const currentName = (entry: TreeEntry) =>
    entry.kind === 'folder' ? entry.name : stripMd(entry.name);

  function startRename(entry: TreeEntry, parent: TreeFolder) {
    target = { entry, parent };
    renameTo = currentName(entry);
    message = '';
    dialogError = null;
    actionsOpen = false;
    renameOpen = true;
  }

  // A name is checked against the rule only when it changes: a note named
  // before the rule keeps its name until someone renames it.
  const renameName = $derived.by(() => {
    if (!target) return null;
    const kind = target.entry.kind === 'folder' ? 'folder' : 'note';
    if (renameTo === currentName(target.entry)) {
      return { ok: true as const, name: target.entry.name };
    }
    return checkNewName(renameTo, kind);
  });
  /** The row's name is from before the rule (or came from elsewhere). */
  const oldStyleName = $derived(!!target && !names.isSlug(currentName(target.entry)));
  const renamePath = $derived(
    target && renameName?.ok ? joinPath(target.parent.path, renameName.name) : null,
  );
  const renameProblem = $derived.by(() => {
    if (!target || !renameName) return null;
    if (!renameName.ok) return renameName.reason;
    if (renameName.name === target.entry.name) return null;
    // Only the capitals change: the name is still its own.
    const same = renameName.name.toLowerCase() === target.entry.name.toLowerCase();
    if (!same && !nameIsFree(target.parent, renameName.name, target.entry.id)) {
      return 'Something in this folder already has that name (names are compared ignoring capitals).';
    }
    if (target.entry.kind !== 'folder' && renamePath && roleAt(renamePath) === null) {
      return 'A note with that name can’t be kept in this folder.';
    }
    return null;
  });

  // --- Move (to a folder chosen from the outline).
  let moveOpen = $state(false);
  let moveTo = $state('');
  let moveAdded = $state<NewFolder[]>([]);

  function startMove(entry: TreeEntry, parent: TreeFolder) {
    target = { entry, parent };
    moveTo = parent.path;
    moveAdded = [];
    message = '';
    dialogError = null;
    actionsOpen = false;
    moveOpen = true;
  }

  const classifier = $derived(
    markdown.createRoleClassifier(brain.roles as markdown.FolderRolesConfig),
  );
  function roleAt(path: string): string | null {
    const role = classifier.classify(path)?.role ?? null;
    return role === 'excluded' ? null : role;
  }

  function moveReason(path: string): string | null {
    if (!target || !root) return null;
    const { entry, parent } = target;
    if (path === parent.path) return 'Here now';
    if (entry.kind === 'folder' && (path === entry.path || path.startsWith(`${entry.path}/`))) {
      return 'Inside the folder itself';
    }
    const dest = findFolder(root, path);
    if (dest && !nameIsFree(dest, entry.name)) return 'Has something with this name';
    if (entry.kind !== 'folder' && roleAt(joinPath(path, entry.name)) === null) {
      return 'Can’t hold this note';
    }
    return null;
  }

  const movePath = $derived(target ? joinPath(moveTo, target.entry.name) : null);
  const moveProblem = $derived(target && moveTo !== target.parent.path ? moveReason(moveTo) : null);

  /** What a folder rename or move changes, for the confirmation. */
  function folderPreview(from: TreeFolder, to: string) {
    return previewFolderMove(from.path, to, insidePaths(from), brain.roles);
  }

  async function doMove(to: string, close: () => void) {
    const t = target;
    if (!t) return close();
    busy = true;
    dialogError = null;
    try {
      const r = await (
        await host()
      ).engine.move(t.entry.id, to, {
        message: message.trim() || null,
      });
      close();
      const roles = r.rolePatterns.length
        ? ` Folder roles now say ${r.rolePatterns.map((p) => `${p.to} (was ${p.from})`).join(', ')}.`
        : '';
      const shown = (p: string) => (t.entry.kind === 'folder' ? p : stripMd(p));
      const verb = sameFolder(r.from, r.to) ? 'Renamed' : 'Moved';
      info = `${verb} ${shown(r.from)} to ${shown(r.to)}.${roles}`;
      await changed();
      // Show it where it is now.
      await load();
      if (root) {
        const ancestors = ancestorIds(root, t.entry.id);
        if (ancestors.some((id) => !open.has(id))) setOpen(withKeys(open, ancestors));
      }
      await focusRow(t.entry.id);
    } catch (e) {
      dialogError = errorMessage(e);
    } finally {
      busy = false;
    }
  }

  const folderOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
  const sameFolder = (a: string, b: string) => folderOf(a) === folderOf(b);

  // --- Delete.
  let deleteOpen = $state(false);

  function startDelete(entry: TreeEntry, parent: TreeFolder) {
    target = { entry, parent };
    dialogError = null;
    actionsOpen = false;
    deleteOpen = true;
  }

  async function doDelete(close: () => void) {
    const t = target;
    if (!t) return close();
    const at = rows.findIndex((r) => r.key === t.entry.id);
    busy = true;
    dialogError = null;
    try {
      const h = await host();
      if (t.entry.kind === 'note') {
        await h.engine.deleteNote(t.entry.id, { message: null });
        // An unsaved draft of a deleted note would only bring its text back.
        clearDraft(draftKey(t.entry.id, t.entry.path));
        clearDraft(draftKey(null, t.entry.path));
        info = `Deleted ${t.entry.title}.`;
      } else if (t.entry.kind === 'link') {
        await h.engine.deleteLink(t.entry.id, { message: null });
        info = `${stripMd(t.entry.name)} is no longer a name for any note.`;
      } else {
        await h.engine.deleteFolder(t.entry.id, { message: null });
        info = `Deleted the empty folder ${t.entry.path}.`;
      }
      close();
      await changed();
      await load();
      const next = rows[Math.min(Math.max(at, 0), rows.length - 1)];
      await focusRow(next?.key);
    } catch (e) {
      dialogError = errorMessage(e);
    } finally {
      busy = false;
    }
  }

  // --- New folder here: made at once, empty (`Engine.createFolder`).
  let folderOpen = $state(false);
  let folderName = $state('');
  let folderTried = $state(false);
  const folderCheck = $derived(checkNewName(folderName, 'folder'));
  const folderParent = $derived(
    target ? (target.entry.kind === 'folder' ? target.entry : target.parent) : null,
  );
  const folderProblem = $derived.by(() => {
    if (!folderParent) return null;
    if (folderName.trim() === '') return folderTried ? 'Give the folder a name.' : null;
    if (!folderCheck.ok) return folderTried ? folderCheck.reason : null;
    return nameIsFree(folderParent, folderCheck.name)
      ? null
      : 'Something in this folder already has that name. Choose another name.';
  });

  function startNewFolder(entry: TreeEntry, parent: TreeFolder) {
    target = { entry, parent };
    folderName = '';
    folderTried = false;
    dialogError = null;
    actionsOpen = false;
    folderOpen = true;
  }

  async function doNewFolder(close: () => void) {
    folderTried = true;
    const f = folderParent;
    if (!f || !folderCheck.ok || folderProblem) return;
    busy = true;
    dialogError = null;
    try {
      const made = await (await host()).engine.createFolder(f.id, folderCheck.name);
      close();
      info = `Made the empty folder ${made.path}.`;
      await changed();
      await load();
      // Show it, in its open parent.
      if (root) {
        const ancestors = [...ancestorIds(root, made.id)];
        if (ancestors.some((id) => !open.has(id))) setOpen(withKeys(open, ancestors));
      }
      await focusRow(made.id);
    } catch (e) {
      dialogError = errorMessage(e);
    } finally {
      busy = false;
    }
  }

  // --- The offer of places for agents' guidance: only when something is
  // missing, and never made unasked.
  let offerLater = $state(readStorage('local', OFFER_KEY) === '1');
  const offer = $derived(
    !!guidance &&
      !guidance.complete &&
      guidance.places.some((p) => p.state === 'missing') &&
      !offerLater,
  );
  let offerBusy = $state(false);
  let offerError = $state<string | null>(null);

  const missingNames = $derived(
    (guidance?.places ?? [])
      .filter((p) => p.state === 'missing')
      .map((p) => (p.object === 'folder' ? `a ${p.path} folder` : p.path)),
  );

  async function addGuidance() {
    offerBusy = true;
    offerError = null;
    try {
      const r = await (
        await host()
      ).engine.createGuidance({
        message: 'Added places for agents’ instructions, preferences and skills',
      });
      info = r.created.length
        ? `Added ${r.created.join(', ')}. Your agents read them; they stay out of Hot, Trending and Neglected.`
        : 'Your second brain already had them.';
      await changed();
    } catch (e) {
      offerError = errorMessage(e);
    } finally {
      offerBusy = false;
    }
  }

  function later() {
    offerLater = true;
    writeStorage('local', OFFER_KEY, '1');
  }

  // --- Words for a row.
  function subline(row: Row): string | null {
    if (row.type !== 'entry') return null;
    const e = row.entry;
    if (e.kind === 'folder') {
      // What the folder is for, when it isn't simply what its folder is for.
      return e.role !== row.parent.role ? purposeOf(e.role) : null;
    }
    if (e.kind === 'note') {
      const parts: string[] = [];
      if (e.title !== stripMd(e.name)) parts.push(e.name);
      const own = purposeOf(e.role);
      if (own && e.role !== row.parent.role) parts.push(own);
      return parts.length ? parts.join(' · ') : null;
    }
    return null;
  }

  const highlight = (text: string, match: readonly [number, number] | null) =>
    match ? [text.slice(0, match[0]), text.slice(match[0], match[1]), text.slice(match[1])] : null;

  const total = $derived(root?.total ?? 0);
</script>

<svelte:head>
  <title>Browse · somememos</title>
</svelte:head>

<h1 class="page-title">Browse</h1>
<p class="page-intro">
  Everything in your second brain, folder by folder. Rename, move or delete anything here; notes
  keep their history, and links to them follow.
</p>

{#if info}<p class="notice ok" role="status" data-testid="browse-info">{info}</p>{/if}
{#if rowError}<p class="notice error" role="alert">{rowError}</p>{/if}

{#if offer}
  <section class="card offer" aria-labelledby="offer-title" data-testid="guidance-offer">
    <h2 id="offer-title">
      Add a place for instructions, preferences and skills that your agents share
    </h2>
    <p>
      This adds {missingNames.join(', ').replace(/, ([^,]*)$/, ' and $1')}. Write your standing
      instructions once and every agent connected to your second brain reads them. They are
      searchable, and stay out of Hot, Trending and Neglected.
    </p>
    {#if offerError}<p class="notice error" role="alert">{offerError}</p>{/if}
    <div class="row">
      <button type="button" class="primary" onclick={addGuidance} disabled={offerBusy}>
        {offerBusy ? 'Adding…' : 'Add them'}
      </button>
      <button type="button" onclick={later}>Not now</button>
    </div>
  </section>
{/if}

{#if error}
  <p class="notice error" role="alert">{error}</p>
{:else if root && (root.entries ?? []).length === 0}
  <EmptyBrain />
{:else if root}
  <div class="tools">
    <div class="field filter">
      <label for="browse-filter" class="visually-hidden">Filter by name or title</label>
      <input
        id="browse-filter"
        type="search"
        placeholder="Filter by name or title"
        bind:value={filter}
        autocomplete="off"
        spellcheck="false"
        onkeydown={(e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            void focusRow(rows[0]?.key);
          }
        }}
      />
    </div>
    <p class="summary" role="status" data-testid="browse-summary">
      {#if filtering}
        {built?.matches === 0
          ? 'Nothing matches.'
          : `${plural(built?.matches ?? 0, 'match', 'matches')}`}
      {:else}
        {plural(total, 'note')}
      {/if}
    </p>
  </div>

  <div
    class="tree"
    role="tree"
    aria-label="Your second brain"
    aria-describedby="tree-keys"
    tabindex="-1"
    bind:this={treeEl}
    onkeydown={onKeydown}
  >
    {#each rows as row (row.key)}
      {#if row.type === 'more'}
        <div
          role="treeitem"
          class="row more"
          data-key={row.key}
          aria-level={row.level}
          aria-setsize={row.size}
          aria-posinset={row.pos}
          aria-selected="false"
          tabindex={row.key === tabKey ? 0 : -1}
          style:--level={row.level}
          onclick={(e) => onRowClick(row, e)}
          onkeydown={() => {}}
          onfocus={() => (focusKey = row.key)}
        >
          <span class="twisty"></span>
          <span class="main">
            <span class="label">
              Show {Math.min(PAGE_SIZE, row.hidden).toLocaleString('en')} more
            </span><span class="sub">
              {row.hidden.toLocaleString('en')} not shown in {row.parent.path || 'the top level'}
            </span>
          </span>
        </div>
      {:else}
        {@const e = row.entry}
        {@const label = rowLabel(e)}
        {@const parts = highlight(label, row.match)}
        {@const sub = subline(row)}
        <div
          role="treeitem"
          class="row {e.kind}"
          class:broken={e.kind === 'link' && e.broken}
          data-key={row.key}
          data-testid="tree-row"
          aria-level={row.level}
          aria-setsize={row.size}
          aria-posinset={row.pos}
          aria-expanded={e.kind === 'folder' ? row.open : undefined}
          aria-selected={row.key === tabKey}
          tabindex={row.key === tabKey ? 0 : -1}
          style:--level={row.level}
          onclick={(ev) => onRowClick(row, ev)}
          onkeydown={() => {}}
          onfocus={() => (focusKey = row.key)}
        >
          <span class="twisty" aria-hidden="true">
            {#if e.kind === 'folder'}<span class="chev" class:down={row.open}>
                <Icon name="chevron" size={16} />
              </span>{/if}
          </span>
          <span class="kind" aria-hidden="true">
            <Icon
              name={e.kind === 'folder'
                ? row.open
                  ? 'folder-open'
                  : 'folder'
                : e.kind === 'note'
                  ? 'note'
                  : 'link'}
              size={18}
            />
          </span>
          <span class="main">
            {#if e.kind === 'folder'}
              <span class="label">
                {#if parts}{parts[0]}<mark>{parts[1]}</mark>{parts[2]}{:else}{label}{/if}
              </span>
            {:else}
              <a
                class="label"
                href={resolve('/note/[...path]', { path: encodeNotePath(e.path) })}
                tabindex="-1"
              >
                {#if parts}{parts[0]}<mark>{parts[1]}</mark>{parts[2]}{:else}{label}{/if}
              </a>
            {/if}
            {#if e.kind === 'link'}
              <span class="sub">
                {#if e.broken}
                  <span class="tag broken-tag">Leads nowhere</span> Another name for a note that was deleted
                {:else}
                  <span class="tag">Other name</span> for {e.title ?? stripMd(e.targetPath ?? '')}
                  <span class="target">{e.targetPath}</span>
                {/if}
              </span>
            {:else if e.kind === 'note' && e.absent}
              <span class="sub" data-testid="absent-tag">
                <span class="tag">Not on this device</span> Its text is on another device
              </span>
            {:else if sub}
              <span class="sub">{sub}</span>
            {/if}
          </span>
          {#if e.kind === 'folder'}<span class="count">{folderCount(e)}</span>{/if}
          {#if e.kind === 'folder'}
            <button
              type="button"
              class="ghost icon add-button"
              tabindex="-1"
              aria-label={e.role === 'dated'
                ? `Today’s entry in ${e.path}`
                : `New note in ${e.path}`}
              title={e.role === 'dated' ? 'Today’s entry' : 'New note here'}
              data-testid="add-note"
              onclick={(ev) => {
                ev.stopPropagation();
                focusKey = row.key;
                void newNoteHere(e);
              }}
            >
              <Icon name="new" />
            </button>
          {/if}
          <button
            type="button"
            class="ghost icon actions-button"
            tabindex="-1"
            aria-label="Actions for {label}"
            aria-haspopup="dialog"
            onclick={(ev) => {
              ev.stopPropagation();
              openActions(row);
            }}
          >
            <Icon name="more" />
          </button>
        </div>
      {/if}
    {:else}
      <p class="hint none">No folder or note has a name or title with “{filter.trim()}”.</p>
    {/each}
  </div>
  <p class="hint keys" id="tree-keys">
    Arrow keys move and open folders, Enter opens. N starts a new note in a folder (in a diary
    folder, today’s entry). For a row’s actions press Shift+F10 or the Menu key; F2 renames, Delete
    deletes.
  </p>
{:else}
  <p class="hint" role="status">Loading…</p>
{/if}

<!-- A row's actions. -->
<Dialog
  bind:open={actionsOpen}
  title={target ? rowLabel(target.entry) || 'Top level' : ''}
  onclose={restoreFocus}
>
  {#if target}
    {@const e = target.entry}
    <p class="where"><code>{describe(e)}</code></p>
    {#if e.kind === 'folder'}
      <p class="hint">
        {purposeOf(e.role) ?? 'A folder'} · {folderCount(e)}{holds(e) &&
        folderContents(e) !== plural(e.notes, 'note')
          ? ` (${folderContents(e)} directly inside)`
          : ''}
      </p>
    {:else if e.kind === 'link'}
      <p class="hint">
        {e.broken
          ? 'Another name for a note that was deleted: it leads nowhere.'
          : `Another name for ${e.title ?? e.targetPath}. Opening it opens that note.`}
      </p>
    {/if}
    <div class="sheet" data-testid="row-actions">
      {#if e.kind === 'folder'}
        <button type="button" onclick={() => newNoteHere(e)}>
          <Icon name="new" size={18} />
          {e.role === 'dated' ? 'Today’s entry' : 'New note here'}
        </button>
        <button type="button" onclick={() => startNewFolder(e, target!.parent)}>
          <Icon name="folder-new" size={18} /> New folder here…
        </button>
      {:else if !(e.kind === 'link' && e.broken)}
        <a
          class="button"
          href={resolve('/note/[...path]', { path: encodeNotePath(e.path) })}
          onclick={() => (actionsOpen = false)}
        >
          <Icon name="open" size={18} /> Open
        </a>
      {/if}
      <button type="button" onclick={() => startRename(e, target!.parent)}>
        <Icon name="rename" size={18} /> Rename…
      </button>
      <button type="button" onclick={() => startMove(e, target!.parent)}>
        <Icon name="move" size={18} /> Move…
      </button>
      {#if e.kind === 'folder' && holds(e) > 0}
        <button type="button" class="danger" disabled aria-describedby="delete-why">
          <Icon name="trash" size={18} /> Delete…
        </button>
        <p class="hint" id="delete-why">
          Only an empty folder can be deleted. This one holds {folderContents(e)}; move or delete
          them first.
        </p>
      {:else}
        <button type="button" class="danger" onclick={() => startDelete(e, target!.parent)}>
          <Icon name="trash" size={18} />
          {e.kind === 'link' ? 'Remove this name…' : 'Delete…'}
        </button>
      {/if}
    </div>
  {/if}
  {#snippet actions(close)}
    <button type="button" onclick={close}>Close</button>
  {/snippet}
</Dialog>

<!-- Rename. -->
<Dialog
  bind:open={renameOpen}
  title={target?.entry.kind === 'folder' ? 'Rename this folder' : 'Rename'}
  onclose={restoreFocus}
>
  {#if target}
    {@const e = target.entry}
    <form id="rename-form" onsubmit={(ev) => ev.preventDefault()}>
      <NameField
        id="rename-name"
        label="New name for {currentName(e)}"
        bind:value={renameTo}
        problem={renameProblem}
      >
        {#snippet hint()}
          {#if renamePath}It becomes <code>{renamePath}</code>.{/if}
          {e.kind === 'folder' ? '' : 'The title inside the note doesn’t change.'}
        {/snippet}
      </NameField>
      {#if oldStyleName}
        <p class="hint" data-testid="old-name-hint">
          <code>{currentName(e)}</code> is a name from before names were lower-case words joined by hyphens.
          It keeps working as it is; a new name follows the rule.
        </p>
      {/if}
      {#if e.kind === 'folder' && renamePath && renamePath !== e.path}
        {@const p = folderPreview(e, renamePath)}
        <div class="preview" data-testid="folder-preview">
          <p>
            <strong>This renames {e.path} to {renamePath}</strong>, with
            {plural(p.notes, 'note')}{p.folders ? ` and ${plural(p.folders, 'folder')}` : ''} inside it{p.others
              ? ` and ${plural(p.others, 'other name')}`
              : ''}. It is one change in the history.
          </p>
          <p>Notes that link to them will show the new paths. No note’s text changes.</p>
          {#if p.patterns.length}
            <p>The folder roles that name this folder follow it:</p>
            <ul>
              {#each p.patterns as pat (pat.role + pat.from)}
                <li>
                  <code>{pat.from}</code> becomes <code>{pat.to}</code> ({purposeOf(pat.role) ??
                    pat.role})
                </li>
              {/each}
            </ul>
          {/if}
        </div>
      {:else if e.kind !== 'folder'}
        <p class="hint">
          It keeps its history. Notes that link to it show the new name; their text doesn’t change.
        </p>
      {/if}
      <div class="field">
        <label for="rename-msg">What changed <span class="hint">(optional)</span></label>
        <input id="rename-msg" type="text" bind:value={message} />
      </div>
      {#if dialogError}<p class="notice error" role="alert">{dialogError}</p>{/if}
    </form>
  {/if}
  {#snippet actions(close)}
    <button type="button" onclick={close}>Cancel</button>
    <button
      type="submit"
      form="rename-form"
      class="primary"
      disabled={busy || !renamePath || !!renameProblem || renamePath === target?.entry.path}
      onclick={() => renamePath && doMove(renamePath, close)}
    >
      Rename
    </button>
  {/snippet}
</Dialog>

<!-- Move. -->
<Dialog bind:open={moveOpen} title="Move to another folder" onclose={restoreFocus}>
  {#if target && root}
    {@const e = target.entry}
    <form id="move-form" class="move" onsubmit={(ev) => ev.preventDefault()}>
      <p class="moving">
        Moving <strong>{e.kind === 'folder' ? e.name : rowLabel(e)}</strong>
        {#if e.kind === 'folder'}with everything in it{/if}
        from <code>{target.parent.path || 'the top level'}</code>.
      </p>
      <FolderPicker
        {root}
        bind:value={moveTo}
        bind:added={moveAdded}
        roles={brain.roles}
        legend="Choose where it goes"
        name="move-to"
        allowNew
        reasonFor={moveReason}
      />
      {#if moveTo !== target.parent.path && movePath}
        <div class="preview" data-testid="move-preview">
          {#if moveProblem}
            <p class="problem" role="alert">
              {moveProblem === 'Has something with this name'
                ? 'That folder already has something with this name.'
                : moveProblem === 'Can’t hold this note'
                  ? 'A note with this name can’t be kept in that folder.'
                  : 'A folder can’t be moved inside itself.'}
            </p>
          {:else if e.kind === 'folder'}
            {@const p = folderPreview(e, movePath)}
            <p>
              <strong>This moves {e.path} to {movePath}</strong>, with
              {plural(p.notes, 'note')}{p.folders ? ` and ${plural(p.folders, 'folder')}` : ''} inside
              it{p.others ? ` and ${plural(p.others, 'other name')}` : ''}. It is one change in the
              history.
            </p>
            <p>Notes that link to them will show the new paths. No note’s text changes.</p>
            {#if e.total > 0 && roleAt(joinPath(movePath, 'x.md')) === null}
              <p class="problem" data-testid="move-warning">
                Notes there are not searched or listed: that folder isn’t one your second brain
                keeps notes in.
              </p>
            {/if}
            {#if p.patterns.length}
              <p>The folder roles that name this folder follow it:</p>
              <ul>
                {#each p.patterns as pat (pat.role + pat.from)}
                  <li>
                    <code>{pat.from}</code> becomes <code>{pat.to}</code> ({purposeOf(pat.role) ??
                      pat.role})
                  </li>
                {/each}
              </ul>
            {/if}
          {:else}
            <p>
              It becomes <code>{movePath}</code>. It keeps its history, and notes that link to it
              show the new path; their text doesn’t change.
              {#if moveAdded.some((a) => moveTo === a.path || moveTo.startsWith(`${a.path}/`))}The
                new folder is made with the move.{/if}
            </p>
          {/if}
        </div>
      {/if}
      <div class="field">
        <label for="move-msg">What changed <span class="hint">(optional)</span></label>
        <input id="move-msg" type="text" bind:value={message} />
      </div>
      {#if dialogError}<p class="notice error" role="alert">{dialogError}</p>{/if}
    </form>
  {/if}
  {#snippet actions(close)}
    <button type="button" onclick={close}>Cancel</button>
    <button
      type="submit"
      form="move-form"
      class="primary"
      disabled={busy || !target || moveTo === target.parent.path || !!moveProblem}
      onclick={() => movePath && doMove(movePath, close)}
    >
      Move here
    </button>
  {/snippet}
</Dialog>

<!-- Delete. -->
<Dialog
  bind:open={deleteOpen}
  title={target?.entry.kind === 'link'
    ? 'Remove this name?'
    : target?.entry.kind === 'folder'
      ? 'Delete this folder?'
      : 'Delete this note?'}
  onclose={restoreFocus}
>
  {#if target}
    {@const e = target.entry}
    {#if e.kind === 'note'}
      <p>
        <strong>{e.title}</strong> (<code>{e.path}</code>) will be removed from this device. Its
        history stays in the change log. This can’t be undone here. Links to it will show it as not
        written yet.
      </p>
    {:else if e.kind === 'link'}
      <p>
        The name <code>{e.path}</code> will be removed.
        {#if !e.broken}The note it names, <strong>{e.title ?? e.targetPath}</strong>, stays as it
          is.{/if}
      </p>
    {:else}
      <p>The empty folder <code>{e.path}</code> will be removed.</p>
    {/if}
    {#if dialogError}<p class="notice error" role="alert">{dialogError}</p>{/if}
  {/if}
  {#snippet actions(close)}
    <button type="button" onclick={close}>Cancel</button>
    <button type="button" class="danger solid" disabled={busy} onclick={() => doDelete(close)}>
      {target?.entry.kind === 'link'
        ? 'Remove name'
        : target?.entry.kind === 'folder'
          ? 'Delete folder'
          : 'Delete note'}
    </button>
  {/snippet}
</Dialog>

<!-- New folder here. -->
<Dialog bind:open={folderOpen} title="New folder" onclose={restoreFocus}>
  {#if folderParent}
    <form
      id="folder-form"
      onsubmit={(ev) => {
        ev.preventDefault();
        void doNewFolder(() => (folderOpen = false));
      }}
    >
      <NameField
        id="folder-name"
        label="Name of the new folder in {folderParent.path || 'the top level'}"
        bind:value={folderName}
        problem={folderProblem}
      >
        {#snippet hint()}
          {#if folderCheck.ok}It will be <code>
              {joinPath(folderParent.path, folderCheck.name)}
            </code>, empty, ready for notes.{:else}It is made at once, empty, ready for notes.{/if}
        {/snippet}
      </NameField>
      {#if dialogError}<p class="notice error" role="alert">{dialogError}</p>{/if}
    </form>
  {/if}
  {#snippet actions(close)}
    <button type="button" onclick={close}>Cancel</button>
    <button type="submit" form="folder-form" class="primary" disabled={busy}>Make folder</button>
  {/snippet}
</Dialog>

<style>
  .notice.ok {
    background: var(--accent-soft);
    color: var(--text);
    margin: 0 0 var(--space-4);
  }

  .offer {
    margin-bottom: var(--space-4);
    max-inline-size: 48rem;
  }

  .offer h2 {
    margin: 0 0 var(--space-2);
    font-size: 1.05rem;
  }

  .offer p {
    margin: 0 0 var(--space-3);
  }

  .tools {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2) var(--space-4);
    margin-bottom: var(--space-3);
  }

  .tools {
    max-inline-size: 56rem;
  }

  .filter {
    flex: 1 1 16rem;
    max-inline-size: 28rem;
  }

  .filter input {
    min-block-size: 44px;
  }

  .summary {
    margin: 0;
    color: var(--text-muted);
    font-size: 0.9rem;
  }

  .tree,
  .keys {
    max-inline-size: 56rem;
  }

  .tree {
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
    overflow: hidden;
    outline: none;
  }

  .row {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    min-block-size: 44px;
    padding: 2px var(--space-1) 2px var(--space-2);
    padding-inline-start: calc(var(--space-2) + (var(--level) - 1) * 1.25rem);
    border-bottom: 1px solid var(--border);
    cursor: pointer;
    user-select: none;
    -webkit-user-select: none;
  }

  .row:last-of-type {
    border-bottom: 0;
  }

  .row:focus-visible {
    outline: 3px solid var(--focus);
    outline-offset: -3px;
    border-radius: 0;
  }

  .tree:focus-within .row[aria-selected='true'] {
    background: var(--surface-2);
  }

  @media (hover: hover) {
    .row:hover {
      background: var(--surface-2);
    }
  }

  .twisty {
    flex: none;
    inline-size: 16px;
    display: inline-flex;
    color: var(--text-muted);
  }

  .chev {
    display: inline-flex;
    transition: transform 0.12s ease;
  }

  .chev.down {
    transform: rotate(90deg);
  }

  .kind {
    flex: none;
    display: inline-flex;
    color: var(--text-muted);
  }

  .folder .kind {
    color: var(--accent);
  }

  .main {
    flex: 1;
    min-inline-size: 0;
    display: flex;
    flex-direction: column;
    padding-block: var(--space-1);
  }

  .label {
    overflow-wrap: anywhere;
    line-height: 1.3;
  }

  .folder .label {
    font-weight: 600;
  }

  a.label {
    color: var(--text);
    text-decoration: none;
  }

  a.label:hover {
    color: var(--accent-strong);
    text-decoration: underline;
  }

  .sub {
    font-size: 0.8rem;
    color: var(--text-muted);
    overflow-wrap: anywhere;
    line-height: 1.35;
  }

  .tag {
    display: inline-block;
    padding: 0 0.4em;
    margin-inline-end: 0.2em;
    border: 1px solid var(--border-strong);
    border-radius: 999px;
    font-size: 0.72rem;
    font-weight: 600;
  }

  .broken-tag {
    border-color: var(--danger);
    color: var(--danger);
  }

  .broken .label {
    text-decoration: line-through;
    color: var(--text-muted);
  }

  .target {
    font-family: var(--font-mono);
    font-size: 0.75rem;
  }

  .count {
    flex: none;
    font-size: 0.8rem;
    color: var(--text-muted);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }

  .actions-button,
  .add-button {
    flex: none;
    inline-size: 44px;
    block-size: 44px;
    color: var(--text-muted);
  }

  .add-button {
    color: var(--accent);
  }

  .add-button:focus-visible,
  .actions-button:focus-visible {
    outline: 3px solid var(--focus);
    outline-offset: -3px;
  }

  .more .label {
    color: var(--accent);
    font-weight: 600;
  }

  .none {
    margin: 0;
    padding: var(--space-4);
  }

  .keys {
    margin-top: var(--space-3);
  }

  @media (pointer: coarse), (max-width: 40rem) {
    .keys {
      display: none;
    }
  }

  .where {
    margin: 0 0 var(--space-1);
  }

  .sheet {
    display: grid;
    gap: var(--space-2);
    margin-top: var(--space-3);
  }

  .sheet > :global(button),
  .sheet > :global(.button) {
    justify-content: flex-start;
    min-block-size: 44px;
  }

  .sheet .hint {
    margin: 0;
  }

  form {
    display: grid;
    gap: var(--space-3);
  }

  .preview {
    padding: var(--space-3);
    border-radius: var(--radius-sm);
    background: var(--surface-2);
  }

  .preview p,
  .preview ul {
    margin: 0 0 var(--space-2);
  }

  .preview > :last-child {
    margin-bottom: 0;
  }

  .moving {
    margin: 0;
  }

  .problem {
    color: var(--danger);
    font-size: 0.85rem;
  }

  code {
    overflow-wrap: anywhere;
  }
</style>
