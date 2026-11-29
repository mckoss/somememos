<script lang="ts">
  // The editor (PLAN.md section 6, "Web app"), for a note that exists or a
  // new one. A new note (PLAN.md section 6, "Revised 2026-11-29") starts
  // from a folder: the editor shows where it goes, with a way to choose
  // another folder, and a name field, then the text. The name is the file
  // name, held to the rule for names as it is typed. Nothing is created
  // until the first save, and the name field never touches the text.
  //
  // `path` is the note to open (`/edit/<path>`); one that doesn't exist
  // opens as a new note named from it, in its folder. Without a path
  // (`/new?folder=`), a new note starts in `folder`, else the memos folder.
  import type { engine } from '@somememos/core';
  import { markdown, names } from '@somememos/core';
  import { tick, untrack } from 'svelte';
  import { beforeNavigate, goto } from '$app/navigation';
  import { resolve } from '$app/paths';
  import { page } from '$app/state';
  import Dialog from '#lib/components/Dialog.svelte';
  import FolderPicker, { type NewFolder } from '#lib/components/FolderPicker.svelte';
  import Icon from '#lib/components/Icon.svelte';
  import MarkdownEditor from '#lib/components/MarkdownEditor.svelte';
  import MarkdownView from '#lib/components/MarkdownView.svelte';
  import NameField from '#lib/components/NameField.svelte';
  import PublishControl from '#lib/components/PublishControl.svelte';
  import type { NoteSyncState } from '#lib/brain/host.ts';
  import { brain, changed, host, skipNextRead } from '#lib/ui/brain.svelte.ts';
  import { syncState } from '#lib/ui/sync.svelte.ts';
  import { errorCode, errorMessage } from '#lib/ui/errors.ts';
  import { relativeTime } from '#lib/ui/format.ts';
  import { isPublished, setPublished } from '#lib/ui/frontmatter.ts';
  import {
    asidePath,
    encodeNotePath,
    isBlogPath,
    localDateString,
    memoFolder,
    newNoteIn,
    splitPath,
  } from '#lib/ui/paths.ts';
  import { clearDraft, draftKey, loadDraft, saveDraft, writeStorage } from '#lib/ui/storage.ts';
  import { checkNewName, findFolder, nameIsFree, purposeOf } from '#lib/ui/tree.ts';

  let {
    path = null,
    folder: startFolder = null,
  }: { path?: string | null; folder?: string | null } = $props();

  /**
   * What is loaded: the note's id (null for a new note), its path, the
   * visible text the edit is based on and the hash of its stored form, and
   * the names revision that text was rendered at. Saving reads the editor's
   * text back against the names as of that revision, so a note renamed
   * elsewhere while this was open (a sync) can't change what a link means.
   */
  let base = $state<{
    id: string | null;
    path: string;
    text: string;
    hash: string | null;
    role: string | null;
    namesRevision: number | null;
  } | null>(null);
  let loadError = $state<string | null>(null);
  /** The text in the editor, exactly. */
  let text = $state('');
  let startText = $state('');
  let message = $state('');
  let restoredAt = $state<number | null>(null);
  let pane = $state<'edit' | 'preview'>('edit');
  let saving = $state(false);
  let status = $state<{ kind: 'info' | 'error'; text: string } | null>(null);
  let editorKey = $state(0);
  let editor = $state<ReturnType<typeof MarkdownEditor>>();

  const isNew = $derived(base !== null && base.id === null);
  /** True when there is typing that isn't saved. */
  const dirty = $derived(base !== null && text !== (base.hash === null ? '' : base.text));

  // A new note --------------------------------------------------------------

  /** The outline, for choosing a folder and for telling whether a name is free. */
  let view = $state<engine.TreeView | null>(null);
  /** The folder the new note goes in ('' for the top level), and folders made in the picker. */
  let folder = $state('');
  let added = $state<NewFolder[]>([]);
  /** The name as typed (a hyphen at the end while typing). */
  let nameText = $state('');
  let nameInput = $state<HTMLInputElement>();
  /** Shown beside the name field once a save was tried, or as soon as the name clashes. */
  let nameTried = $state(false);
  let nameConflict = $state<string | null>(null);
  /** A link target not written yet, named by the path the editor opened (it is claimed by the save, so its links resolve). */
  let claim = $state<string | null>(null);
  /** Where a new note's draft is kept: the address it was opened at. */
  let newDraftPath = $state('');

  $effect(() => {
    if (!isNew) return;
    void brain.revision;
    void (async () => {
      try {
        view = await (await host()).engine.tree();
      } catch {
        view = null;
      }
    })();
  });

  const resolveRole = $derived(
    markdown.createFolderRoleResolver(brain.roles as markdown.FolderRolesConfig),
  );
  const classifier = $derived(
    markdown.createRoleClassifier(brain.roles as markdown.FolderRolesConfig),
  );
  /** What the new note's folder is for. */
  const folderRole = $derived.by(() => {
    const f = view ? findFolder(view.root, folder) : null;
    return f ? f.role : resolveRole(folder);
  });
  const dated = $derived(folderRole === 'dated');
  const finalName = $derived(names.slugName(nameText));
  const checked = $derived(checkNewName(nameText, 'note'));
  /** The path the new note gets, by what its folder is for (a blog post's date first, a skill's own folder). */
  const newPath = $derived.by(() => {
    if (dated || finalName === '') return null;
    return newNoteIn(folder, folderRole, finalName, localDateString(), brain.roles);
  });
  const keptRole = $derived.by(() => {
    if (!newPath) return null;
    const r = classifier.classify(newPath)?.role ?? null;
    return r === 'excluded' ? null : r;
  });
  /** A note or folder already has the name the new note's file would have. */
  const clash = $derived.by(() => {
    if (!newPath || !view) return false;
    const { folder: dir, name } = splitPath(newPath);
    const f = findFolder(view.root, dir.replace(/\/$/, ''));
    return f !== null && !nameIsFree(f, name);
  });
  const nameProblem = $derived.by((): string | null => {
    if (!isNew || dated) return null;
    if (nameConflict) return nameConflict;
    if (nameText.trim() !== '' && clash && newPath) {
      const { folder: dir, name } = splitPath(newPath);
      return `${dir.replace(/\/$/, '') || 'The top level'} already has something called ${name.replace(/\.md$/i, '')}. Choose another name.`;
    }
    if (!nameTried) return null;
    if (!checked.ok)
      return checked.reason === 'Type a name.' ? 'Give the note a name.' : checked.reason;
    if (keptRole === null) {
      return 'A note can’t be kept in this folder: it isn’t one your second brain keeps notes in. Choose another folder.';
    }
    return null;
  });
  const dateFirst = $derived(
    folderRole === 'blog' && !!newPath && !splitPath(newPath).name.startsWith(finalName),
  );
  /** The path shown: the note's own once it exists, else the one it will get. */
  const shownPath = $derived(isNew ? (newPath ?? '') : (base?.path ?? ''));
  const isBlog = $derived(
    (isNew ? folderRole === 'blog' : (base?.role ?? null) === 'blog') ||
      (shownPath !== '' && isBlogPath(shownPath, brain.roles)),
  );
  const published = $derived(isPublished(text));

  // Choosing another folder.
  let pickerOpen = $state(false);
  let pick = $state('');
  let pickAdded = $state<NewFolder[]>([]);
  function startPick() {
    pick = folder;
    pickAdded = added;
    pickerOpen = true;
  }
  function usePick(close: () => void) {
    folder = pick;
    added = pickAdded;
    nameConflict = null;
    close();
    void tick().then(() => nameInput?.focus());
  }

  /** The folder a new note starts in: the one asked for, else the memos folder. */
  function initialFolder(): string {
    const asked = startFolder ?? memoFolder(brain.roles) ?? '';
    return asked.replace(/^\/+|\/+$/g, '');
  }

  // Whether the saved version is on the server (a blog post's badge says so).
  let savedSynced = $state<NoteSyncState>('off');
  $effect(() => {
    const b = base;
    void syncState.revision;
    if (!b || b.hash === null || b.id === null || !isBlog) return;
    const { id, hash } = b;
    void (async () => {
      try {
        savedSynced = await (await host()).sync.noteState(id, hash);
      } catch {
        savedSynced = 'off';
      }
    })();
  });
  const noteSynced = $derived<NoteSyncState>(
    !syncState.view?.connected ? 'off' : dirty || isNew ? 'waiting' : savedSynced,
  );

  // The post's public address, when the blog is on and the saved version is public.
  let postAddress = $state<string | null>(null);
  $effect(() => {
    const p = base?.path;
    if (!p || isNew || !isBlog || !published || noteSynced !== 'synced') {
      postAddress = null;
      return;
    }
    void (async () => {
      postAddress = await (await host()).sync.postAddress(p).catch(() => null);
    })();
  });

  /** For a new note opened at a path: a link target not written yet with that name, if there is one. */
  async function danglingNamed(h: Awaited<ReturnType<typeof host>>, p: string) {
    const key = names.normalizeDanglingKey(splitPath(p).name);
    try {
      const found = (await h.engine.danglingLinks()).find(
        (d) => names.normalizeDanglingKey(d.name) === key,
      );
      return found?.id ?? null;
    } catch {
      return null;
    }
  }

  // Load the note (without logging a read: opening the editor is not reading).
  let request = 0;
  $effect(() => {
    const p = path;
    const req = ++request;
    untrack(() => {
      base = null;
      loadError = null;
      status = null;
      restoredAt = null;
      nameTried = false;
      nameConflict = null;
      claim = null;
    });
    void (async () => {
      const h = await host();
      let stored: {
        id: string | null;
        path: string;
        text: string;
        hash: string | null;
        role: string | null;
        namesRevision: number | null;
      };
      let draftPath: string;
      if (p === null) {
        // A new note in a folder (`/new`).
        const f = untrack(initialFolder);
        folder = f;
        added = [];
        nameText = '';
        draftPath = `new:${f}`;
        stored = { id: null, path: '', text: '', hash: null, role: null, namesRevision: null };
      } else {
        try {
          // A path through another name (a link) opens the note it names.
          const view = await h.engine.readNote(p, { record: false });
          stored = {
            id: view.id,
            path: view.notePath,
            text: view.text,
            hash: view.hash,
            role: view.role,
            namesRevision: view.namesRevision,
          };
        } catch (e) {
          if (errorCode(e) !== 'not-found') {
            if (req === request) loadError = errorMessage(e);
            return;
          }
          // Not written yet: a new note in that folder, named from the path
          // (as a name should be), claiming a link target of that name.
          const { folder: dir, name } = splitPath(p);
          folder = dir.replace(/\/+$/, '');
          added = [];
          nameText = names.slugName(name.replace(/\.md$/i, ''));
          claim = await danglingNamed(h, p);
          stored = { id: null, path: p, text: '', hash: null, role: null, namesRevision: null };
        }
        draftPath = p;
      }
      if (req !== request) return;
      newDraftPath = draftPath;
      // A draft is kept under the note's id (it survives a rename), or the
      // address it was opened at while the note is new.
      const draft =
        loadDraft(draftKey(stored.id, stored.id === null ? draftPath : stored.path)) ??
        loadDraft(draftKey(null, draftPath));
      let initial = stored.text;
      let hash = stored.hash;
      let baseText = stored.text;
      let namesRevision = stored.namesRevision;
      if (draft && draft.text !== stored.text) {
        // Unsaved changes from before a reload. They keep the hash and the
        // names revision they were based on, so a save conflicts if the note
        // changed in the meantime, and their links mean what they meant.
        initial = draft.text;
        message = draft.message;
        restoredAt = draft.savedAt;
        if (draft.baseHash !== stored.hash) {
          hash = draft.baseHash;
          baseText = stored.text;
        }
        if (draft.namesRevision !== null) namesRevision = draft.namesRevision;
      } else {
        message = '';
      }
      base = { ...stored, text: baseText, hash, namesRevision };
      text = initial;
      startText = initial;
      editorKey += 1;
      // A new note starts in its name field; one with a name from the address, in the text.
      if (stored.hash === null) {
        await tick();
        if (nameText === '') nameInput?.focus();
        else editor?.focus();
      }
    })();
  });

  /** The key the open note's draft is kept under. */
  const currentDraftKey = $derived(
    base === null
      ? null
      : base.id === null
        ? draftKey(null, newDraftPath)
        : draftKey(base.id, base.path),
  );

  // Keep unsaved text on the device, so a reload or a crash doesn't lose it.
  $effect(() => {
    const b = base;
    const t = text;
    const m = message;
    const unsaved = dirty;
    const key = currentDraftKey;
    if (!b || key === null) return;
    const timer = setTimeout(() => {
      if (unsaved)
        saveDraft(key, {
          text: t,
          baseHash: b.hash,
          namesRevision: b.namesRevision,
          message: m,
          savedAt: Date.now(),
        });
      else clearDraft(key);
    }, 300);
    return () => clearTimeout(timer);
  });

  // The live preview follows typing, slightly behind.
  let previewText = $state('');
  $effect(() => {
    const t = text;
    const timer = setTimeout(() => (previewText = t), 120);
    return () => clearTimeout(timer);
  });

  beforeNavigate((nav) => {
    if (!dirty || saving) return;
    if (nav.type === 'leave') {
      nav.cancel();
      return;
    }
    if (!confirm('Leave without saving? Your changes stay on this device as a draft.'))
      nav.cancel();
  });

  // Saving -------------------------------------------------------------------

  let conflict = $state<{
    currentText: string | null;
    currentHash: string | null;
    namesRevision: number;
  } | null>(null);
  let conflictOpen = $state(false);

  /** A new note in a dated folder is today's entry: it opens (made if it doesn't exist). */
  async function openToday(): Promise<void> {
    saving = true;
    try {
      const entry = await (await host()).engine.ensureDiary();
      if (entry.created) await changed();
      await goto(resolve('/edit/[...path]', { path: encodeNotePath(entry.path) }), {
        replace: true,
      });
    } catch (e) {
      status = { kind: 'error', text: errorMessage(e) };
    } finally {
      saving = false;
    }
  }

  /** Saves the editor's text; a new note is created at the path its name gives. */
  async function save(): Promise<void> {
    if (!base || saving) return;
    const b = base;
    const t = text;
    let target: string = b.id ?? b.path;
    let placeAt: string | undefined;
    if (b.id === null) {
      if (dated) return openToday();
      nameTried = true;
      nameConflict = null;
      await tick();
      if (!checked.ok || !newPath || keptRole === null || nameProblem) {
        nameInput?.focus();
        return;
      }
      if (claim) {
        target = claim;
        placeAt = newPath;
      } else target = newPath;
    }
    saving = true;
    status = null;
    try {
      const h = await host();
      const r = await h.engine.saveNote(target, t, {
        baseHash: b.hash,
        message: message.trim() || null,
        ...(b.namesRevision !== null ? { asOf: b.namesRevision } : {}),
        ...(placeAt !== undefined ? { placeAt } : {}),
      });
      if (r.status === 'conflict') {
        if (b.id === null) {
          // Made meanwhile (another tab, or a sync): the name is taken now.
          nameConflict = 'A note with this name was just made in this folder. Choose another name.';
          nameInput?.focus();
          return;
        }
        conflict = {
          currentText: r.currentText,
          currentHash: r.currentHash,
          namesRevision: r.namesRevision,
        };
        conflictOpen = true;
        return;
      }
      // The saved text as it reads now: links typed in another spelling
      // (`[[topic]]` for the note `Topic`) come back as the note's name.
      const view = await h.engine.readNote(r.id, { record: false });
      if (currentDraftKey) clearDraft(currentDraftKey);
      clearDraft(draftKey(b.id, b.path));
      clearDraft(draftKey(null, b.path));
      base = {
        id: view.id,
        path: view.notePath,
        text: view.text,
        hash: view.hash,
        role: view.role,
        namesRevision: view.namesRevision,
      };
      if (b.id === null) {
        // The new note's address, without opening it again (the cursor stays).
        void goto(resolve('/edit/[...path]', { path: encodeNotePath(view.notePath) }), {
          shallow: true,
          replace: true,
        });
      }
      const respelled = view.text !== t;
      if (respelled) {
        // Only the links that read differently change, outside the undo
        // history, so the cursor stays where it was.
        editor?.respell(t, view.text);
        if (editor?.getText() === view.text) text = view.text;
      }
      if (r.status === 'unchanged') {
        status = { kind: 'info', text: 'Nothing to save: the note already says this.' };
      } else {
        status = {
          kind: 'info',
          text:
            (r.created ? 'Created.' : 'Saved.') +
            (respelled ? ' Links now show the current names of the notes they point to.' : ''),
        };
        message = '';
        await changed();
      }
      restoredAt = null;
    } catch (e) {
      if (b.id === null && errorCode(e) === 'exists') {
        nameConflict = 'Something in this folder already has that name. Choose another name.';
        nameInput?.focus();
      } else status = { kind: 'error', text: errorMessage(e) };
    } finally {
      saving = false;
    }
  }

  async function keepMine(close: () => void): Promise<void> {
    if (!base || !conflict) return;
    // The typed text still reads back at the names it was written against.
    base = { ...base, hash: conflict.currentHash, text: conflict.currentText ?? '' };
    close();
    await save();
  }

  function takeStored(close: () => void): void {
    if (!base || !conflict) return;
    // Set the typed text aside first; it can also be brought back with Undo.
    writeStorage(
      'local',
      `somememos:aside:${base.id ?? base.path}`,
      JSON.stringify({ text, savedAt: Date.now() }),
    );
    const stored = conflict.currentText ?? '';
    base = {
      ...base,
      hash: conflict.currentHash,
      text: stored,
      namesRevision: conflict.namesRevision,
    };
    editor?.setText(stored);
    text = stored;
    close();
    status = {
      kind: 'info',
      text: 'Now showing the saved version. Your text was set aside on this device; Undo brings it back.',
    };
  }

  let asideLink = $state<string | null>(null);

  async function saveMineAside(close: () => void): Promise<void> {
    if (!base || !conflict) return;
    const target = asidePath(base.path);
    try {
      const h = await host();
      const r = await h.engine.saveNote(target, text, {
        baseHash: null,
        message: message.trim() || 'Copy set aside after a conflict',
        ...(base.namesRevision !== null ? { asOf: base.namesRevision } : {}),
      });
      if (r.status === 'conflict') throw new Error('a note with that name already exists');
      await changed();
      asideLink = r.path;
      takeStored(close);
      status = { kind: 'info', text: 'Your version was saved as a separate note.' };
    } catch (e) {
      status = { kind: 'error', text: errorMessage(e) };
      close();
    }
  }

  async function copyMine(): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      status = { kind: 'info', text: 'Your version is on the clipboard.' };
    } catch {
      status = { kind: 'error', text: 'The clipboard isn’t available here.' };
    }
  }

  function discardDraft(): void {
    if (!base) return;
    if (currentDraftKey) clearDraft(currentDraftKey);
    clearDraft(draftKey(base.id, base.path));
    clearDraft(draftKey(null, base.path));
    const original = base.hash === null ? '' : base.text;
    editor?.setText(original);
    text = original;
    restoredAt = null;
  }

  async function done(): Promise<void> {
    if (!base) return;
    if (isNew) {
      if (history.length > 1) history.back();
      else await goto(resolve('/browse'));
      return;
    }
    // Coming back from editing is not a new read.
    const p = base.path;
    skipNextRead.add(p);
    await goto(resolve('/note/[...path]', { path: encodeNotePath(p) }));
    if (page.route.id?.startsWith('/edit/')) skipNextRead.delete(p);
  }

  function togglePublish(value: boolean): void {
    const next = setPublished(text, value);
    if (next === text) return;
    editor?.setText(next);
    text = next;
  }

  function onKeydown(e: KeyboardEvent): void {
    if (e.defaultPrevented) return;
    if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 's') {
      e.preventDefault();
      void save();
    }
  }

  /** After the name, Enter or Tab goes on to the text. */
  function onNameKeydown(e: KeyboardEvent): void {
    if (e.isComposing) return;
    if ((e.key === 'Enter' || (e.key === 'Tab' && !e.shiftKey)) && !e.altKey) {
      e.preventDefault();
      nameText = names.slugName(nameText);
      editor?.focus();
    }
  }

  const saveLabel = $derived(saving ? 'Saving…' : isNew ? 'Create' : 'Save');
  const stateText = $derived(
    saving
      ? 'Saving…'
      : dirty
        ? 'Unsaved changes'
        : isNew
          ? 'New note, not saved yet'
          : 'All changes saved',
  );
  const folderShown = $derived(folder === '' ? 'the top level' : folder);
  const pageTitle = $derived(
    `${dirty ? '• ' : ''}${isNew ? `New note in ${folderShown}` : `Edit ${base?.path ?? path ?? ''}`} · somememos`,
  );
</script>

<svelte:window onkeydown={onKeydown} />

<svelte:head>
  <title>{pageTitle}</title>
</svelte:head>

{#if loadError}
  <p class="notice error" role="alert">{loadError}</p>
{:else if !base}
  <p class="hint" role="status">Opening…</p>
{:else}
  <div class="edit-page" class:show-preview={pane === 'preview'} class:new-note={isNew}>
    <header class="edit-head">
      <div class="where">
        {#if isNew}
          <h1 class="path-title">New note</h1>
        {:else}
          <h1 class="path-title" title={base.path}>Editing <span>{base.path}</span></h1>
        {/if}
        <span class="state" class:dirty role="status">{stateText}</span>
      </div>
      {#if isNew}
        <div class="new-head" data-testid="new-note-head">
          <p class="in-folder">
            <span class="in-label">In</span>
            <Icon name="folder" size={18} />
            <code data-testid="new-folder">{folderShown}</code>
            {#if purposeOf(folderRole)}<span class="purpose">{purposeOf(folderRole)}</span>{/if}
            <button
              type="button"
              class="change-folder"
              onclick={startPick}
              disabled={!view}
              aria-label="Change folder (now {folderShown})"
            >
              Change
            </button>
          </p>
          {#if dated}
            <p class="role-note" data-testid="new-note-role">
              This is a diary folder: a note here is today’s entry, named by its date.
            </p>
            <div class="row">
              <button type="button" class="primary" onclick={openToday} disabled={saving}>
                Open today’s entry
              </button>
            </div>
          {:else}
            <NameField
              id="new-note-name"
              label="Name"
              bind:value={nameText}
              bind:input={nameInput}
              problem={nameProblem}
              placeholder="sweet-basil"
              onkeydown={onNameKeydown}
            >
              {#snippet hint()}
                {#if newPath}
                  <span data-testid="new-path">It will be <code>{newPath}</code></span>
                  {#if dateFirst}<span class="date-first">
                      (today’s date goes before the name)
                    </span>{/if}
                  {#if added.some((a) => newPath.startsWith(`${a.path}/`))}<span>
                      (its new folder is made with it)
                    </span>{/if}
                {:else}
                  <span data-testid="new-path">The name is the file name: it ends in .md.</span>
                {/if}
              {/snippet}
            </NameField>
            {#if folderRole === 'source'}
              <p class="role-note" data-testid="new-note-role">
                This is a sources folder: a source can’t be changed after it is saved.
              </p>
            {:else if folderRole === 'blog'}
              <p class="role-note" data-testid="new-note-role">
                A blog post. It stays a private draft until you publish it.
              </p>
            {/if}
          {/if}
        </div>
      {/if}
      <div class="tools" role="toolbar" aria-label="Editor">
        <button
          type="button"
          class="ghost icon"
          onclick={done}
          aria-label="Done"
          title={isNew ? 'Done: back to where you were' : 'Done: back to the note'}
        >
          <Icon name="back" />
        </button>
        <span class="grow"></span>
        <button
          type="button"
          class="ghost icon"
          onclick={() => editor?.runUndo()}
          aria-label="Undo"
          title="Undo (Ctrl+Z)"
        >
          <Icon name="undo" />
        </button>
        <button
          type="button"
          class="ghost icon"
          onclick={() => editor?.runRedo()}
          aria-label="Redo"
          title="Redo (Ctrl+Shift+Z)"
        >
          <Icon name="redo" />
        </button>
        <button
          type="button"
          class="pane-toggle"
          aria-pressed={pane === 'preview'}
          onclick={() => (pane = pane === 'edit' ? 'preview' : 'edit')}
        >
          {#if pane === 'edit'}<Icon name="eye" size={18} /> Preview{:else}<Icon
              name="edit"
              size={18}
            /> Edit{/if}
        </button>
        <button
          type="button"
          class="primary"
          onclick={save}
          disabled={saving || (!dirty && !isNew) || (isNew && dated)}
        >
          {saveLabel}
        </button>
      </div>
      <div class="message-row">
        <label for="change-message" class="visually-hidden">What changed (optional)</label>
        <input
          id="change-message"
          type="text"
          placeholder="What changed? (optional, for the history)"
          bind:value={message}
          enterkeyhint="done"
          onkeydown={(e) => {
            if (e.key === 'Enter' && !e.isComposing) {
              e.preventDefault();
              void save();
            }
          }}
        />
        {#if isBlog}
          <PublishControl
            {published}
            onchange={togglePublish}
            compact
            synced={noteSynced}
            address={postAddress}
          />
        {/if}
      </div>
      {#if restoredAt}
        <p class="notice restored" role="status">
          Restored your unsaved changes from {relativeTime(restoredAt / 1000)}.
          <button type="button" class="ghost" onclick={discardDraft}>Discard them</button>
        </p>
      {/if}
      {#if status}
        <p
          class="notice {status.kind === 'error' ? 'error' : 'ok'}"
          role={status.kind === 'error' ? 'alert' : 'status'}
        >
          {status.text}
          {#if asideLink && status.kind === 'info'}
            <a href={resolve('/note/[...path]', { path: encodeNotePath(asideLink) })}>
              Open your copy
            </a>
          {/if}
        </p>
      {/if}
    </header>

    <div class="panes">
      <section class="pane source" aria-label="Markdown source">
        {#key editorKey}
          <MarkdownEditor
            bind:this={editor}
            text={startText}
            titles={() => brain.titles}
            others={() => brain.others}
            onchange={(t) => (text = t)}
            onsave={save}
          />
        {/key}
      </section>
      <section class="pane preview" aria-label="Preview">
        <h2 class="visually-hidden">Preview</h2>
        <div class="preview-body" data-testid="preview">
          {#if previewText.trim() === ''}
            <p class="hint">The preview shows here as you type.</p>
          {:else}
            <MarkdownView
              text={previewText}
              path={shownPath || `${folder === '' ? '' : `${folder}/`}untitled.md`}
            />
          {/if}
        </div>
      </section>
    </div>
  </div>
{/if}

<Dialog bind:open={pickerOpen} title="Where the note goes">
  {#if view}
    <FolderPicker
      root={view.root}
      bind:value={pick}
      bind:added={pickAdded}
      roles={brain.roles}
      legend="Choose a folder"
      name="new-note-folder"
      allowNew
    />
  {/if}
  {#snippet actions(close)}
    <button type="button" onclick={close}>Cancel</button>
    <button type="button" class="primary" onclick={() => usePick(close)}>Use this folder</button>
  {/snippet}
</Dialog>

<Dialog bind:open={conflictOpen} title="This note changed while you were editing" wide>
  <p>
    Someone (or another tab) saved a different version since you opened it. Nothing has been lost:
    choose what to keep.
  </p>
  <div class="versions">
    <section>
      <h3>Your version</h3>
      <pre data-testid="conflict-mine">{text}</pre>
    </section>
    <section>
      <h3>Saved version</h3>
      <pre data-testid="conflict-stored">{conflict?.currentText ?? '(The note was deleted.)'}</pre>
    </section>
  </div>
  {#snippet actions(close)}
    <button type="button" onclick={copyMine}>Copy mine</button>
    <button type="button" onclick={() => saveMineAside(close)}>Save mine as a separate note</button>
    <button type="button" onclick={() => takeStored(close)}>Use the saved version</button>
    <button type="button" class="primary" onclick={() => keepMine(close)}>Keep mine</button>
  {/snippet}
</Dialog>

<style>
  .edit-page {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    /* Fill the visible height (above an on-screen keyboard), under the top bar. */
    block-size: calc(var(--app-height) - var(--topbar-h) - 2 * var(--space-4));
    min-block-size: 18rem;
  }

  .edit-head {
    display: grid;
    gap: var(--space-2);
  }

  .new-head {
    display: grid;
    gap: var(--space-2);
    padding: var(--space-3);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
  }

  .in-folder {
    margin: 0;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-1) var(--space-2);
    min-inline-size: 0;
  }

  .in-folder :global(svg) {
    color: var(--accent);
    flex: none;
  }

  .in-label {
    font-weight: 600;
  }

  .in-folder code {
    overflow-wrap: anywhere;
  }

  .purpose {
    font-size: 0.8rem;
    color: var(--text-muted);
  }

  .change-folder {
    margin-inline-start: auto;
    min-block-size: 44px;
    padding-inline: var(--space-3);
  }

  .new-head :global(.name-field) {
    max-inline-size: 36rem;
  }

  .role-note {
    margin: 0;
    padding: var(--space-2) var(--space-3);
    border-inline-start: 3px solid var(--accent);
    background: var(--accent-soft);
    border-radius: 0 var(--radius-sm) var(--radius-sm) 0;
    font-size: 0.9rem;
  }

  .new-head :global(.name-field code),
  .date-first {
    overflow-wrap: anywhere;
  }

  /* While the keyboard is up and the text is being typed, the name stays out of the way. */
  :global(html[data-keyboard]) .edit-page:has(:global(.cm-focused)) .new-head {
    display: none;
  }

  .where {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    justify-content: space-between;
    gap: 0 var(--space-3);
    min-inline-size: 0;
  }

  .path-title {
    margin: 0;
    font-size: 0.95rem;
    font-weight: 600;
    min-inline-size: 0;
    overflow-wrap: anywhere;
  }

  .path-title span {
    font-family: var(--font-mono);
    font-size: 0.82rem;
    font-weight: 400;
    color: var(--text-muted);
  }

  .state {
    font-size: 0.8rem;
    color: var(--text-muted);
  }

  .state.dirty {
    color: var(--down);
    font-weight: 600;
  }

  .tools {
    display: flex;
    align-items: center;
    gap: var(--space-1);
  }

  .grow {
    flex: 1;
  }

  .message-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2) var(--space-3);
  }

  /* On a phone the publish control wraps under the message box rather than
     squeezing it to a few letters. */
  .message-row input {
    flex: 1 1 16rem;
    min-inline-size: 0;
  }

  .notice {
    margin: 0;
    font-size: 0.88rem;
    padding: var(--space-2) var(--space-3);
  }

  .notice.ok {
    background: var(--accent-soft);
    color: var(--text);
  }

  .restored button {
    min-block-size: auto;
    padding: 0 0.3rem;
    text-decoration: underline;
    color: inherit;
  }

  .panes {
    flex: 1;
    min-block-size: 0;
    display: grid;
    grid-template-columns: minmax(0, 1fr);
  }

  .pane {
    min-block-size: 0;
    min-inline-size: 0;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
    overflow: hidden;
  }

  .preview-body {
    block-size: 100%;
    overflow: auto;
    padding: var(--space-3) var(--space-4);
  }

  /* Phone: one pane at a time. */
  .preview {
    display: none;
  }

  .show-preview .source {
    display: none;
  }

  .show-preview .preview {
    display: block;
  }

  /* While the keyboard is up and the person is typing, give the text the room. */
  :global(html[data-keyboard]) .edit-page:has(:global(.cm-focused)) .message-row,
  :global(html[data-keyboard]) .edit-page:has(:global(.cm-focused)) .notice {
    display: none;
  }

  /* Desktop: source and preview side by side. */
  @media (min-width: 60rem) {
    .edit-page {
      block-size: calc(var(--app-height) - var(--topbar-h) - 2 * var(--space-5));
    }

    .panes {
      grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
      gap: var(--space-3);
    }

    .preview,
    .show-preview .preview,
    .show-preview .source {
      display: block;
    }

    .pane-toggle {
      display: none;
    }
  }

  .versions {
    display: grid;
    gap: var(--space-3);
  }

  @media (min-width: 45rem) {
    .versions {
      grid-template-columns: 1fr 1fr;
    }
  }

  .versions h3 {
    margin: 0 0 var(--space-1);
    font-size: 0.95rem;
  }

  .versions pre {
    margin: 0;
    /* Short on a phone, where the two versions stack, so the choices below
       stay in view without scrolling the dialog. */
    max-block-size: 20vh;
    overflow: auto;
    padding: var(--space-2) var(--space-3);
    background: var(--surface-2);
    border-radius: var(--radius-sm);
    white-space: pre-wrap;
    font-size: 0.82rem;
  }

  @media (min-width: 45rem) {
    .versions pre {
      max-block-size: 40vh;
    }
  }
</style>
