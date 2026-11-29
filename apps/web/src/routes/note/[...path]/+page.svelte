<script lang="ts">
  import { names, type engine } from '@somememos/core';
  import { goto } from '$app/navigation';
  import { resolve } from '$app/paths';
  import { page } from '$app/state';
  import Dialog from '#lib/components/Dialog.svelte';
  import FolderPicker, { type NewFolder } from '#lib/components/FolderPicker.svelte';
  import NameField from '#lib/components/NameField.svelte';
  import Icon from '#lib/components/Icon.svelte';
  import MarkdownView from '#lib/components/MarkdownView.svelte';
  import PublishControl from '#lib/components/PublishControl.svelte';
  import type { ClientLabels, NoteSyncState } from '#lib/brain/host.ts';
  import { clientsOf, madeBy } from '#lib/ui/clients.ts';
  import { brain, changed, formerName, host, skipNextRead } from '#lib/ui/brain.svelte.ts';
  import { clearDraft, draftKey } from '#lib/ui/storage.ts';
  import { syncState } from '#lib/ui/sync.svelte.ts';
  import { errorCode, errorMessage, errorPath } from '#lib/ui/errors.ts';
  import { relativeTime } from '#lib/ui/format.ts';
  import { isPublished, setPublished } from '#lib/ui/frontmatter.ts';
  import { encodeNotePath, splitPath } from '#lib/ui/paths.ts';
  import { checkNewName, findFolder, joinPath, nameIsFree } from '#lib/ui/tree.ts';

  type ChangeRecord = Awaited<ReturnType<engine.Engine['log']>>[number];

  const path = $derived(page.params.path ?? '');
  /** Set when this page was reached from a name the note no longer has. */
  let renamedFrom = $state<string | null>(null);

  let note = $state<engine.NoteView | null>(null);
  let history = $state<ChangeRecord[]>([]);
  /** Accounts mode: who made each change, by the client names kept on this device. */
  let labels = $state<ClientLabels | null>(null);
  /** The history filter: a client's key (`MadeBy.key`), or '' for every client. */
  let historyBy = $state('');
  const attributed = $derived(labels?.accounts === true);
  const historyClients = $derived(attributed ? clientsOf(labels, history) : []);
  const shownHistory = $derived(
    historyBy === '' ? history : history.filter((c) => madeBy(labels, c).key === historyBy),
  );
  let error = $state<string | null>(null);
  let missing = $state(false);
  /** The note has a name here but its text is not on this device (`text-absent`): its path. */
  let absent = $state<string | null>(null);
  let actionError = $state<string | null>(null);
  let actionInfo = $state<string | null>(null);

  let loadedPath: string | null = null;
  let request = 0;
  /** The newest load whose result is on screen. */
  let shown = 0;

  // Loads the note, and loads it again after every change to the brain (a
  // save, a sync). A load that finishes after a newer one has been shown is
  // dropped; otherwise each finished load for this path is shown, even while
  // newer ones are still running, so a stream of changes (a long sync) never
  // keeps the note from appearing. Each result replaces the whole state: a
  // note that was missing and then arrives is shown, and vice versa.
  //
  // The URL names the note by a path. A path through another name (a link)
  // opens the note it names. A path that names nothing now but once named a
  // note (it was renamed or moved) goes to the note's current path, when the
  // name history makes that unambiguous.
  $effect(() => {
    const p = path;
    void brain.revision;
    // Opening a note logs a read; refreshing it in the background must not.
    const fresh = p !== loadedPath;
    const record = fresh && !skipNextRead.has(p);
    skipNextRead.delete(p);
    loadedPath = p;
    const id = ++request;
    if (fresh) {
      shown = id - 1;
      note = null;
      missing = false;
      absent = null;
      error = null;
      actionError = null;
      actionInfo = null;
      renamedFrom = formerName.get(p) ?? null;
      formerName.delete(p);
    }
    const current = () => p === loadedPath && id > shown;
    void (async () => {
      try {
        const h = await host();
        const view = await h.engine.readNote(p, { record });
        const log = await h.engine.log({ note: view.id, all: true, limit: 50 });
        const names = await h.sync.clients(false).catch(() => null);
        if (!current()) return;
        labels = names;
        if (fresh) historyBy = '';
        shown = id;
        note = view;
        history = log;
        missing = false;
        absent = null;
        error = null;
      } catch (e) {
        if (!current()) return;
        if (errorCode(e) === 'not-found') {
          const now = await (await host()).formerPath(p).catch(() => null);
          if (now !== null && current()) {
            formerName.set(now, p);
            await goto(resolve('/note/[...path]', { path: encodeNotePath(now) }), {
              replaceState: true,
            });
            return;
          }
        }
        if (!current()) return;
        shown = id;
        note = null;
        missing = errorCode(e) === 'not-found';
        absent = errorCode(e) === 'text-absent' ? (errorPath(e) ?? p) : null;
        error = missing || absent !== null ? null : errorMessage(e);
      }
    })();
  });

  const titleOf = (id: string, p: string | null) =>
    brain.titles.find((t) => t.id === id)?.title ?? p ?? 'A note with no name';
  const isBlog = $derived((note?.role as string | undefined) === 'blog');
  const published = $derived(note ? isPublished(note.text) : false);
  const folder = $derived(note ? splitPath(note.notePath).folder.replace(/\/$/, '') : '');

  // Whether this version is on the server (a blog post's badge says so).
  let noteSynced = $state<NoteSyncState>('off');
  $effect(() => {
    const n = note;
    void syncState.revision;
    if (!n || n.role !== 'blog') return;
    const { id, hash } = n;
    void (async () => {
      try {
        noteSynced = await (await host()).sync.noteState(id, hash);
      } catch {
        noteSynced = 'off';
      }
    })();
  });

  // The post's public address, when the blog is on and the post is public.
  let noteAddress = $state<string | null>(null);
  $effect(() => {
    const p = note?.notePath;
    if (!p || !isBlog || !published || noteSynced !== 'synced') {
      noteAddress = null;
      return;
    }
    void (async () => {
      noteAddress = await (await host()).sync.postAddress(p).catch(() => null);
    })();
  });

  let busy = $state(false);

  // Rename or move: name records only. No note's text changes; notes that
  // link here show the new name. A new name follows the rule for names; the
  // name a note has is never checked until it changes.
  let renameOpen = $state(false);
  let renameName = $state('');
  let renameFolder = $state('');
  let renameAdded = $state<NewFolder[]>([]);
  let renameTree = $state<engine.TreeView | null>(null);
  let renamePicking = $state(false);
  let renameMessage = $state('');
  let renameError = $state<string | null>(null);

  const ownName = $derived(note ? splitPath(note.notePath).name.replace(/\.md$/i, '') : '');
  const ownFolder = $derived(note ? splitPath(note.notePath).folder.replace(/\/$/, '') : '');

  function openRename() {
    if (!note) return;
    renameName = ownName;
    renameFolder = ownFolder;
    renameAdded = [];
    renamePicking = false;
    renameMessage = '';
    renameError = null;
    renameTree = null;
    renameOpen = true;
    void (async () => {
      try {
        renameTree = await (await host()).engine.tree();
      } catch {
        renameTree = null;
      }
    })();
  }

  const renameChecked = $derived(
    renameName === ownName
      ? { ok: true as const, name: `${ownName}.md` }
      : checkNewName(renameName, 'note'),
  );
  const renameTo = $derived(renameChecked.ok ? joinPath(renameFolder, renameChecked.name) : null);
  const renameProblem = $derived.by(() => {
    if (!note) return null;
    if (!renameChecked.ok)
      return renameName.trim() === '' ? 'Give the note a name.' : renameChecked.reason;
    const f = renameTree ? findFolder(renameTree.root, renameFolder) : null;
    if (f && !nameIsFree(f, renameChecked.name, note.id)) {
      return 'Something in that folder already has that name. Choose another name.';
    }
    return null;
  });

  async function doRename(close: () => void) {
    if (!note) return;
    const to = renameTo;
    if (!to || renameProblem) return;
    if (to === note.notePath) return close();
    busy = true;
    try {
      const h = await host();
      const r = await h.engine.move(note.id, to, {
        message: renameMessage.trim() || null,
        asOf: note.namesRevision,
      });
      skipNextRead.add(r.to);
      close();
      await changed();
      await goto(resolve('/note/[...path]', { path: encodeNotePath(r.to) }), {
        replaceState: true,
      });
    } catch (e) {
      renameError = errorMessage(e);
    } finally {
      busy = false;
    }
  }

  // Other names (links): one note reached by more than one name. A new
  // name follows the rule for names, as a rename does, in a folder chosen
  // with the folder picker (the note's own folder to start with).
  let nameOpen = $state(false);
  let nameName = $state('');
  let nameFolder = $state('');
  let nameAdded = $state<NewFolder[]>([]);
  let nameTree = $state<engine.TreeView | null>(null);
  let namePicking = $state(false);
  let nameError = $state<string | null>(null);

  function openAddName() {
    if (!note) return;
    nameName = '';
    nameFolder = ownFolder;
    nameAdded = [];
    namePicking = false;
    nameError = null;
    nameTree = null;
    nameOpen = true;
    void (async () => {
      try {
        nameTree = await (await host()).engine.tree();
      } catch {
        nameTree = null;
      }
    })();
  }

  const nameChecked = $derived(checkNewName(nameName, 'note'));
  const nameTo = $derived(nameChecked.ok ? joinPath(nameFolder, nameChecked.name) : null);
  const nameProblem = $derived.by(() => {
    if (!nameChecked.ok) return nameName.trim() === '' ? null : nameChecked.reason;
    const f = nameTree ? findFolder(nameTree.root, nameFolder) : null;
    if (f && !nameIsFree(f, nameChecked.name)) {
      return 'Something in that folder already has that name. Choose another name.';
    }
    return null;
  });

  async function doAddName(close: () => void) {
    if (!note) return;
    const to = nameTo;
    if (!to || nameProblem) return;
    busy = true;
    try {
      const r = await (await host()).engine.createLink(note.id, to, { message: null });
      close();
      actionInfo = `This note can now also be opened as ${r.link.path}.`;
      await changed();
    } catch (e) {
      nameError = errorMessage(e);
    } finally {
      busy = false;
    }
  }

  async function removeName(alias: string) {
    actionError = null;
    actionInfo = null;
    try {
      await (await host()).engine.deleteLink(alias, { message: null });
      actionInfo = `${alias} is no longer a name for this note. The note itself is unchanged.`;
      await changed();
      // Opened by the name just removed: go to the note's own path.
      if (note && alias === note.path && note.path !== note.notePath) {
        await goto(resolve('/note/[...path]', { path: encodeNotePath(note.notePath) }), {
          replaceState: true,
        });
      }
    } catch (e) {
      actionError = errorMessage(e);
    }
  }

  // Delete
  let deleteOpen = $state(false);

  async function doDelete(close: () => void) {
    if (!note) return;
    busy = true;
    try {
      const h = await host();
      await h.engine.deleteNote(note.id, { message: null });
      // An unsaved draft of a deleted note would only resurrect its text.
      clearDraft(draftKey(note.id, note.notePath));
      clearDraft(draftKey(null, note.notePath));
      close();
      await changed();
      await goto(resolve('/'), { replaceState: true });
    } catch (e) {
      actionError = errorMessage(e);
      close();
    } finally {
      busy = false;
    }
  }

  // Publish (blog posts): writes or removes `published: true` and saves.
  async function setPublishedAndSave(value: boolean) {
    if (!note) return;
    actionError = null;
    try {
      const h = await host();
      const next = setPublished(note.text, value);
      const r = await h.engine.saveNote(note.id, next, {
        baseHash: note.hash,
        asOf: note.namesRevision,
        message: value ? 'Publish post' : 'Unpublish post',
      });
      if (r.status === 'conflict') {
        actionError = 'This post changed since it was opened. Reload it and try again.';
        return;
      }
      await changed();
    } catch (e) {
      actionError = errorMessage(e);
    }
  }
</script>

<svelte:head>
  <title>{note?.title ?? 'Note'} · somememos</title>
</svelte:head>

{#if missing}
  <h1 class="page-title">No note here yet</h1>
  <p class="page-intro"><code>{path}</code> doesn’t exist. It may have been renamed or deleted.</p>
  <a class="button primary" href={resolve('/edit/[...path]', { path: encodeNotePath(path) })}>
    Write it
  </a>
{:else if absent !== null}
  <h1 class="page-title">{splitPath(absent).name.replace(/\.md$/i, '')}</h1>
  <p class="page-intro"><code data-testid="note-path">{absent}</code></p>
  <div class="notice" role="status" data-testid="note-absent">
    <p>
      <strong>This note’s text isn’t on this device.</strong> Its name came through sync, but its text
      didn’t.
    </p>
    <p>
      A note over 2 MB doesn’t sync: it stays on the device that has it. Open it there, or split it
      into smaller notes so they sync. If it isn’t that large, its text hasn’t arrived yet; it comes
      with the next sync.
    </p>
    <p>
      It can’t be edited or deleted here, because this device has never had its text. Renaming or
      moving it works, and the other device follows.
    </p>
  </div>
{:else if error}
  <p class="notice error" role="alert">{error}</p>
{:else if note}
  <article class="note">
    <header class="note-head">
      <div class="titles">
        <h1 class="page-title">{note.title}</h1>
        <p class="meta">
          <span class="path" data-testid="note-path">{note.notePath}</span>
          <span class="badge">{note.role}</span>
          {#if note.date}<span>{note.date}</span>{/if}
        </p>
      </div>
      <div class="actions">
        <a
          class="button primary"
          href={resolve('/edit/[...path]', { path: encodeNotePath(note.notePath) })}
        >
          <Icon name="edit" size={18} /> Edit
        </a>
        <button type="button" onclick={openRename}><Icon name="rename" size={18} /> Rename</button>
        <button type="button" class="danger" onclick={() => (deleteOpen = true)}>
          <Icon name="trash" size={18} /> Delete
        </button>
      </div>
    </header>

    {#if renamedFrom && renamedFrom !== note.notePath}
      <p class="notice" role="status">
        This note used to be at <code>{renamedFrom}</code>. It was renamed or moved; this is where
        it is now.
      </p>
    {/if}
    {#if note.path !== note.notePath}
      <p class="notice" role="status" data-testid="via-name">
        You opened this note by its other name <code>{note.path}</code>.
      </p>
    {/if}
    {#if actionError}<p class="notice error" role="alert">{actionError}</p>{/if}
    {#if actionInfo}<p class="notice ok" role="status">{actionInfo}</p>{/if}

    {#if isBlog}
      <PublishControl
        {published}
        onchange={setPublishedAndSave}
        synced={noteSynced}
        address={noteAddress}
      />
    {/if}

    <div class="layout">
      <div class="body card">
        {#if note.text.trim() === ''}
          <p class="hint">This note is empty.</p>
        {:else}
          <MarkdownView text={note.text} path={note.notePath} />
        {/if}
      </div>

      <aside class="side">
        <section>
          <h2>Linked from</h2>
          {#if note.backlinks.length}
            <ul class="links" data-testid="backlinks">
              {#each note.backlinks as b (b.id)}
                <li>
                  {#if b.path}
                    <a href={resolve('/note/[...path]', { path: encodeNotePath(b.path) })}>
                      {titleOf(b.id, b.path)}
                    </a>
                  {:else}
                    {titleOf(b.id, b.path)}
                  {/if}
                </li>
              {/each}
            </ul>
          {:else}
            <p class="hint">No other note links here yet.</p>
          {/if}
        </section>

        <section>
          <h2>Other names</h2>
          {#if note.aliases.length}
            <ul class="names" data-testid="other-names">
              {#each note.aliases as alias (alias)}
                <li>
                  <a href={resolve('/note/[...path]', { path: encodeNotePath(alias) })}>
                    <code>{alias}</code>
                  </a>
                  <button
                    type="button"
                    class="ghost"
                    aria-label={`Remove the name ${alias}`}
                    onclick={() => removeName(alias)}
                  >
                    Remove
                  </button>
                </li>
              {/each}
            </ul>
          {:else}
            <p class="hint">
              A note can have more than one name, in any folder, and stays one note with one
              history.
            </p>
          {/if}
          <button type="button" onclick={openAddName}>Add another name</button>
        </section>

        {#if folder}
          <section>
            <h2>Folder</h2>
            <p class="folder">
              <code>{folder}</code>
              <a
                class="button"
                href="{resolve('/browse')}?folder={encodeURIComponent(folder)}&do=rename"
              >
                Rename folder
              </a>
            </p>
          </section>
        {/if}

        <section>
          <h2>History</h2>
          {#if history.length && historyClients.length > 1}
            <div class="history-filter">
              <label for="history-by">Made by</label>
              <select id="history-by" bind:value={historyBy} data-testid="history-client">
                <option value="">Every client</option>
                {#each historyClients as c (c.key)}
                  <option value={c.key}>{c.name}</option>
                {/each}
              </select>
            </div>
          {/if}
          {#if history.length}
            <ol class="history" data-testid="history">
              {#each shownHistory as c (c.id)}
                {@const by = madeBy(labels, c)}
                <li>
                  <span class="when" title={new Date(c.time * 1000).toLocaleString()}>
                    {relativeTime(c.time)}
                  </span>
                  {#if c.op}<span class="badge">{c.op}</span>{/if}
                  <span class="msg" class:none={!c.message}>
                    {c.message ?? 'Saved without a note of what changed'}
                  </span>
                  {#if attributed}
                    <span class="by" class:unknown={!by.known} data-testid="history-by-line">
                      by {by.name}
                    </span>
                  {/if}
                </li>
              {/each}
            </ol>
          {:else}
            <p class="hint">No changes recorded since this note came in.</p>
          {/if}
        </section>
      </aside>
    </div>
  </article>
{:else}
  <p class="hint" role="status">Opening…</p>
{/if}

<Dialog bind:open={renameOpen} title="Rename or move this note">
  <form id="rename-form" class="rename" onsubmit={(e) => e.preventDefault()}>
    <NameField id="rename-to" label="Name" bind:value={renameName} problem={renameProblem}>
      {#snippet hint()}
        {#if renameTo}It becomes <code data-testid="rename-path">{renameTo}</code>.{/if}
        The note keeps its history, and notes that link to it show the new name; their text doesn’t change.
      {/snippet}
    </NameField>
    {#if !names.isSlug(ownName)}
      <p class="hint" data-testid="old-name-hint">
        <code>{ownName}</code> is a name from before names were lower-case words joined by hyphens. It
        keeps working as it is; a new name follows the rule.
      </p>
    {/if}
    <p class="in-folder">
      In <code>{renameFolder || 'the top level'}</code>
      {#if !renamePicking}
        <button
          type="button"
          onclick={() => (renamePicking = true)}
          disabled={!renameTree}
          aria-label="Move to another folder (now {renameFolder || 'the top level'})"
        >
          Move to another folder
        </button>
      {/if}
    </p>
    {#if renamePicking && renameTree}
      <FolderPicker
        root={renameTree.root}
        bind:value={renameFolder}
        bind:added={renameAdded}
        roles={brain.roles}
        legend="Choose where it goes"
        name="rename-folder"
        allowNew
      />
    {/if}
    <div class="field">
      <label for="rename-msg">What changed <span class="hint">(optional)</span></label>
      <input id="rename-msg" type="text" bind:value={renameMessage} />
    </div>
    {#if renameError}<p class="notice error" role="alert">{renameError}</p>{/if}
  </form>
  {#snippet actions(close)}
    <button type="button" onclick={close}>Cancel</button>
    <button
      type="submit"
      form="rename-form"
      class="primary"
      disabled={busy || !renameTo || !!renameProblem}
      onclick={() => doRename(close)}
    >
      Rename
    </button>
  {/snippet}
</Dialog>

<Dialog bind:open={nameOpen} title="Add another name">
  <form id="name-form" class="rename" onsubmit={(e) => e.preventDefault()}>
    <NameField id="name-to" label="Another name" bind:value={nameName} problem={nameProblem}>
      {#snippet hint()}
        {#if nameTo}It is <code data-testid="name-path">{nameTo}</code>.{/if}
        Opening, editing and linking by this name reach this same note: one text, one history. Links typed
        with it show the note’s own name once saved. Removing the name later leaves the note as it is.
      {/snippet}
    </NameField>
    <p class="in-folder">
      In <code>{nameFolder || 'the top level'}</code>
      {#if !namePicking}
        <button
          type="button"
          onclick={() => (namePicking = true)}
          disabled={!nameTree}
          aria-label="Choose another folder (now {nameFolder || 'the top level'})"
        >
          Choose another folder
        </button>
      {/if}
    </p>
    {#if namePicking && nameTree}
      <FolderPicker
        root={nameTree.root}
        bind:value={nameFolder}
        bind:added={nameAdded}
        roles={brain.roles}
        legend="Choose the folder for this name"
        name="name-folder"
        allowNew
      />
    {/if}
    {#if nameError}<p class="notice error" role="alert">{nameError}</p>{/if}
  </form>
  {#snippet actions(close)}
    <button type="button" onclick={close}>Cancel</button>
    <button
      type="submit"
      form="name-form"
      class="primary"
      disabled={busy || !nameTo || !!nameProblem}
      onclick={() => doAddName(close)}
    >
      Add name
    </button>
  {/snippet}
</Dialog>

<Dialog bind:open={deleteOpen} title="Delete this note?">
  <p>
    <strong>{note?.title}</strong> will be removed from this device. Its history stays in the change
    log. This can’t be undone here.
    {#if note?.aliases.length}
      Its other names ({note.aliases.join(', ')}) will lead nowhere until you remove them.
    {/if}
  </p>
  {#snippet actions(close)}
    <button type="button" onclick={close}>Cancel</button>
    <button type="button" class="danger solid" disabled={busy} onclick={() => doDelete(close)}>
      Delete note
    </button>
  {/snippet}
</Dialog>

<style>
  .rename {
    display: grid;
    gap: var(--space-3);
  }

  .rename .in-folder {
    margin: 0;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
  }

  .rename .in-folder code {
    overflow-wrap: anywhere;
  }

  .note-head {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: flex-start;
    gap: var(--space-3);
    margin-bottom: var(--space-4);
  }

  .titles {
    min-inline-size: 0;
    flex: 1 1 16rem;
  }

  .meta {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-1) var(--space-2);
    align-items: center;
    margin: 0;
    color: var(--text-muted);
    font-size: 0.85rem;
  }

  .path {
    font-family: var(--font-mono);
    font-size: 0.8rem;
    overflow-wrap: anywhere;
  }

  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2);
  }

  .layout {
    display: grid;
    gap: var(--space-4);
  }

  @media (min-width: 75rem) {
    .layout {
      grid-template-columns: minmax(0, 1fr) 17rem;
      align-items: start;
    }
  }

  .body {
    min-inline-size: 0;
    padding: var(--space-4) var(--space-5);
  }

  @media (max-width: 30rem) {
    .body {
      padding: var(--space-3);
    }
  }

  .side section + section {
    margin-top: var(--space-4);
  }

  .side h2 {
    margin: 0 0 var(--space-2);
    font-size: 0.85rem;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--text-muted);
  }

  .links,
  .names,
  .history {
    margin: 0;
    padding: 0;
    list-style: none;
    display: grid;
    gap: var(--space-1);
  }

  .links a {
    display: inline-flex;
    align-items: center;
    min-block-size: var(--target);
  }

  .names {
    margin-bottom: var(--space-2);
  }

  .names li,
  .folder {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-1) var(--space-2);
    margin: 0;
  }

  .names a,
  .folder code {
    min-inline-size: 0;
    overflow-wrap: anywhere;
  }

  .side .hint {
    margin: 0 0 var(--space-2);
  }

  .history li {
    display: flex;
    flex-wrap: wrap;
    gap: 0.2rem 0.5rem;
    font-size: 0.88rem;
    padding: var(--space-1) 0;
    border-bottom: 1px solid var(--border);
  }

  .history .by {
    color: var(--text-muted);
  }

  .history .by.unknown {
    font-style: italic;
  }

  .history-filter {
    display: grid;
    gap: var(--space-1);
    margin: 0 0 var(--space-2);
  }

  .when {
    color: var(--text-muted);
    font-variant-numeric: tabular-nums;
  }

  .msg {
    flex-basis: 100%;
  }

  .msg.none {
    color: var(--text-muted);
    font-style: italic;
  }

  form {
    display: grid;
    gap: var(--space-3);
  }
</style>
