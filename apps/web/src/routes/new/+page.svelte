<script lang="ts">
  // A new note starts from a folder, not from a kind (PLAN.md section 6,
  // "Browse"): what a note is comes only from the folder it is in. The
  // folder is the one the person came from (`?folder=`, from "New note
  // here" in Browse), else the memos folder. A folder that doesn't exist
  // yet is made when the note is first saved.
  import type { engine } from '@somememos/core';
  import { markdown } from '@somememos/core';
  import { goto } from '$app/navigation';
  import { resolve } from '$app/paths';
  import { page } from '$app/state';
  import FolderPicker, { type NewFolder } from '#lib/components/FolderPicker.svelte';
  import { brain, changed, host } from '#lib/ui/brain.svelte.ts';
  import { errorMessage } from '#lib/ui/errors.ts';
  import {
    encodeNotePath,
    localDateString,
    memoFolder,
    newNoteIn,
    splitPath,
    uniquePath,
  } from '#lib/ui/paths.ts';
  import { checkName, findFolder } from '#lib/ui/tree.ts';

  let view = $state<engine.TreeView | null>(null);
  let diary = $state<engine.DiaryPath | null>(null);
  let loadError = $state<string | null>(null);

  $effect(() => {
    void brain.revision;
    void (async () => {
      try {
        const h = await host();
        view = await h.engine.tree();
        diary = await h.engine.diaryPath().catch(() => null);
        loadError = null;
      } catch (e) {
        loadError = errorMessage(e);
      }
    })();
  });

  let folder = $state('');
  let added = $state<NewFolder[]>([]);
  let title = $state('');
  let fileName = $state('');
  let error = $state<string | null>(null);
  let busy = $state(false);

  // The starting folder, once the outline is in: the one asked for, else the
  // memos folder. One that doesn't exist yet is added as new.
  let started = false;
  $effect(() => {
    const root = view?.root;
    if (!root || started) return;
    started = true;
    const asked = page.url.searchParams.get('folder');
    const wanted = (asked ?? memoFolder(brain.roles) ?? '').replace(/^\/+|\/+$/g, '');
    const segments = wanted === '' ? [] : wanted.split('/');
    const extra: NewFolder[] = [];
    let at = '';
    for (const s of segments) {
      const path = at === '' ? s : `${at}/${s}`;
      const found = findFolder(root, path);
      if (found) at = found.path;
      else if (checkName(s, 'folder').ok) {
        extra.push({ path, parent: at, name: s });
        at = path;
      } else break;
    }
    added = extra;
    folder = at;
  });

  const resolveRole = $derived(
    markdown.createFolderRoleResolver(brain.roles as markdown.FolderRolesConfig),
  );
  const classifier = $derived(
    markdown.createRoleClassifier(brain.roles as markdown.FolderRolesConfig),
  );
  /** What the chosen folder is for. */
  const role = $derived.by(() => {
    const root = view?.root;
    if (!root) return null;
    const f = findFolder(root, folder);
    return f ? f.role : resolveRole(folder);
  });
  const dated = $derived(role === 'dated');

  const taken = $derived(new Set(brain.titles.map((t) => t.path)));
  const suggested = $derived.by(() => {
    if (dated) return diary?.path ?? null;
    const p = newNoteIn(folder, role, title.trim() || 'untitled', localDateString(), brain.roles);
    return p === null ? null : uniquePath(p, taken);
  });
  /** The path the note will get, with a file name the person typed. */
  const finalPath = $derived.by(() => {
    if (!suggested || dated) return suggested;
    const typed = fileName.trim();
    if (typed === '') return suggested;
    const checked = checkName(typed, 'note');
    if (!checked.ok) return null;
    return `${splitPath(suggested).folder}${checked.name}`;
  });
  const keptRole = $derived.by(() => {
    if (!finalPath) return null;
    const r = classifier.classify(finalPath)?.role ?? null;
    return r === 'excluded' ? null : r;
  });
  const exists = $derived(!!finalPath && taken.has(finalPath));

  const gives = $derived.by((): string => {
    switch (role) {
      case 'dated':
        return diary
          ? `Today’s entry, named by its date: one entry per day.${diary.id ? ' Today’s is already started, so this opens it.' : ''}`
          : 'This second brain has no diary pattern, so there is no entry for today.';
      case 'blog':
        return 'A blog post, named by date and title. It stays a private draft until you publish it.';
      case 'source':
        return 'A source: material you keep as it is. It can’t be changed once it is saved.';
      case 'guide':
        return 'A note your agents read: your instructions, a preference, or a skill.';
      default:
        return 'A memo, named from its title.';
    }
  });

  async function create(e: SubmitEvent) {
    e.preventDefault();
    error = null;
    if (dated) {
      busy = true;
      try {
        const entry = await (await host()).engine.ensureDiary();
        if (entry.created) await changed();
        await goto(resolve('/edit/[...path]', { path: encodeNotePath(entry.path) }));
      } catch (err) {
        error = errorMessage(err);
      } finally {
        busy = false;
      }
      return;
    }
    if (!title.trim()) {
      error = 'Give the note a title.';
      return;
    }
    if (!finalPath || keptRole === null) {
      error = 'A note can’t be kept in that folder. Choose another one.';
      return;
    }
    if (exists) {
      error = 'There is already a note with that name in this folder. Choose another file name.';
      return;
    }
    await goto(
      resolve(`edit/${encodeNotePath(finalPath)}?title=${encodeURIComponent(title.trim())}`),
    );
  }
</script>

<svelte:head>
  <title>New note · somememos</title>
</svelte:head>

<h1 class="page-title">New note</h1>
<p class="page-intro">Choose where it goes, give it a title, and start writing.</p>

{#if loadError}
  <p class="notice error" role="alert">{loadError}</p>
{:else if view}
  <form class="new card" onsubmit={create}>
    {#if !dated}
      <div class="field">
        <label for="new-title">Title</label>
        <input id="new-title" type="text" bind:value={title} autocomplete="off" required />
      </div>
    {/if}
    <FolderPicker
      root={view.root}
      bind:value={folder}
      bind:added
      roles={brain.roles}
      legend="Where it goes"
      name="new-folder"
      allowNew
    />
    <p class="gives" data-testid="folder-gives">{gives}</p>

    {#if finalPath}
      <p class="path" data-testid="new-path">
        {dated && diary?.id ? 'It opens' : 'It will be'} <code>{finalPath}</code>
        {#if added.some((a) => finalPath.startsWith(`${a.path}/`))}
          <span class="hint">(its new folder is made with it)</span>
        {/if}
      </p>
    {/if}
    {#if finalPath && keptRole === null && !dated}
      <p class="notice" role="status">
        A note can’t be kept in this folder: it isn’t one your second brain keeps notes in. Choose
        another, or set it up in More → Folder roles.
      </p>
    {/if}

    {#if !dated}
      <details>
        <summary>Change the file name</summary>
        <div class="field">
          <label for="new-file">File name</label>
          <input
            id="new-file"
            type="text"
            bind:value={fileName}
            placeholder={suggested ? splitPath(suggested).name : ''}
            autocomplete="off"
            spellcheck="false"
          />
          <span class="hint">Leave empty to use the suggested name.</span>
        </div>
      </details>
    {/if}

    {#if error}<p class="notice error" role="alert">{error}</p>{/if}

    <div class="row">
      <button type="submit" class="primary" disabled={busy || (dated && !diary)}>
        {dated ? (diary?.id ? 'Open today’s entry' : 'Start today’s entry') : 'Start writing'}
      </button>
    </div>
  </form>
{:else}
  <p class="hint" role="status">Loading…</p>
{/if}

<style>
  .new {
    display: grid;
    gap: var(--space-4);
    max-inline-size: 40rem;
  }

  .gives {
    margin: calc(-1 * var(--space-2)) 0 0;
    padding: var(--space-2) var(--space-3);
    border-inline-start: 3px solid var(--accent);
    background: var(--accent-soft);
    border-radius: 0 var(--radius-sm) var(--radius-sm) 0;
  }

  .path {
    margin: 0;
    overflow-wrap: anywhere;
  }

  details summary {
    cursor: pointer;
    color: var(--text-muted);
    font-size: 0.9rem;
    min-block-size: var(--target);
    display: flex;
    align-items: center;
  }

  details .field {
    margin-top: var(--space-2);
  }
</style>
