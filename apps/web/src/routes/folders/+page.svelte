<script lang="ts">
  import type { engine } from '@somememos/core';
  import { goto } from '$app/navigation';
  import { resolve } from '$app/paths';
  import { page } from '$app/state';
  import Dialog from '#lib/components/Dialog.svelte';
  import EmptyBrain from '#lib/components/EmptyBrain.svelte';
  import Icon from '#lib/components/Icon.svelte';
  import { brain, changed, host } from '#lib/ui/brain.svelte.ts';
  import { errorMessage } from '#lib/ui/errors.ts';
  import { cleanFolderPath, previewFolderMove } from '#lib/ui/folders.ts';
  import { plural } from '#lib/ui/format.ts';

  let folders = $state<engine.FolderView[] | null>(null);
  let error = $state<string | null>(null);
  let done = $state<string | null>(null);

  $effect(() => {
    void brain.revision;
    void (async () => {
      try {
        // Empty folders are kept but not shown (PLAN.md section 4).
        const all = await (await host()).engine.folders();
        folders = all.filter((f) => f.notes + f.folders > 0);
        error = null;
      } catch (e) {
        error = errorMessage(e);
      }
    })();
  });

  // The dialog: one folder renamed or moved as one change.
  let open = $state(false);
  let from = $state('');
  let to = $state('');
  let message = $state('');
  let moveError = $state<string | null>(null);
  let busy = $state(false);

  function openFor(path: string) {
    from = path;
    to = path;
    message = '';
    moveError = null;
    done = null;
    open = true;
  }

  // `?folder=memos/projects` (from a note's page) opens the dialog for that folder.
  let opened: string | null = null;
  $effect(() => {
    const wanted = page.url.searchParams.get('folder');
    if (!wanted || !folders || wanted === opened) return;
    opened = wanted;
    const match = folders.find((f) => f.path.toLowerCase() === wanted.toLowerCase());
    if (match) openFor(match.path);
  });

  const target = $derived(cleanFolderPath(to));
  const preview = $derived(
    previewFolderMove(
      from,
      target,
      {
        notes: brain.titles.map((t) => t.path),
        folders: (folders ?? []).map((f) => f.path),
        others: brain.others.map((o) => o.path),
      },
      brain.roles,
    ),
  );
  const isMove = $derived(
    target.includes('/') || from.includes('/')
      ? target.slice(0, target.lastIndexOf('/') + 1) !== from.slice(0, from.lastIndexOf('/') + 1)
      : false,
  );

  async function doMove(close: () => void) {
    if (!target || target === from) return close();
    busy = true;
    moveError = null;
    try {
      const r = await (
        await host()
      ).engine.move(from, target, {
        message: message.trim() || null,
      });
      close();
      const roles = r.rolePatterns.length
        ? ` Folder roles now say ${r.rolePatterns.map((p) => `${p.to} (was ${p.from})`).join(', ')}.`
        : '';
      done = `Renamed ${r.from} to ${r.to}.${roles}`;
      await changed();
      if (page.url.searchParams.has('folder')) {
        await goto(resolve('/folders'), { replaceState: true });
      }
    } catch (e) {
      moveError = errorMessage(e);
    } finally {
      busy = false;
    }
  }
</script>

<svelte:head>
  <title>Folders · somememos</title>
</svelte:head>

<h1 class="page-title">Folders</h1>
<p class="page-intro">
  Rename or move a folder with everything in it, as one change. Notes keep their history, and links
  to them show the new path; no note’s text changes.
</p>

{#if done}<p class="notice ok" role="status">{done}</p>{/if}

{#if brain.ready && brain.titles.length === 0}
  <EmptyBrain />
{:else if error}
  <p class="notice error" role="alert">{error}</p>
{:else if folders && folders.length === 0}
  <p class="card">Every note is at the top level: there are no folders yet.</p>
{:else if folders}
  <ul class="folders" aria-label="Folders">
    {#each folders as f (f.id)}
      <li style:--depth={f.path.split('/').length - 1}>
        <Icon name="folder" size={18} />
        <span class="name"><code>{f.path}</code></span>
        <span class="count">
          {plural(f.notes, 'note')}{f.folders ? `, ${plural(f.folders, 'folder')}` : ''}
        </span>
        <button type="button" onclick={() => openFor(f.path)} aria-label={`Rename ${f.path}`}>
          <Icon name="rename" size={18} /> Rename
        </button>
      </li>
    {/each}
  </ul>
{:else}
  <p class="hint" role="status">Loading…</p>
{/if}

<Dialog bind:open title="Rename or move a folder">
  <form id="folder-form" onsubmit={(e) => e.preventDefault()}>
    <div class="field">
      <label for="folder-to">New path for <code>{from}</code></label>
      <input id="folder-to" type="text" bind:value={to} autocomplete="off" spellcheck="false" />
      <span class="hint">Folders separated by /. A path in another folder moves it there.</span>
    </div>
    {#if target && target !== from}
      <div class="preview" data-testid="folder-preview">
        <p>
          <strong>{isMove ? 'This moves' : 'This renames'} {from} to {target}</strong>, with
          {plural(preview.notes, 'note')}{preview.folders
            ? ` and ${plural(preview.folders, 'folder')}`
            : ''} inside it{preview.others ? ` and ${plural(preview.others, 'other name')}` : ''}.
          It is one change in the history.
        </p>
        <p>Notes that link to them will show the new paths. No note’s text changes.</p>
        {#if preview.patterns.length}
          <p>The folder roles that name this folder follow it:</p>
          <ul>
            {#each preview.patterns as p (p.role + p.from)}
              <li><code>{p.from}</code> becomes <code>{p.to}</code> ({p.role})</li>
            {/each}
          </ul>
        {/if}
      </div>
    {/if}
    <div class="field">
      <label for="folder-msg">What changed <span class="hint">(optional)</span></label>
      <input id="folder-msg" type="text" bind:value={message} />
    </div>
    {#if moveError}<p class="notice error" role="alert">{moveError}</p>{/if}
  </form>
  {#snippet actions(close)}
    <button type="button" onclick={close}>Cancel</button>
    <button
      type="submit"
      form="folder-form"
      class="primary"
      disabled={busy || !target || target === from}
      onclick={() => doMove(close)}
    >
      {isMove ? 'Move folder' : 'Rename folder'}
    </button>
  {/snippet}
</Dialog>

<style>
  .folders {
    margin: 0;
    padding: 0;
    list-style: none;
    display: grid;
    gap: var(--space-2);
  }

  li {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2) var(--space-3);
    padding: var(--space-2) var(--space-3);
    padding-inline-start: calc(var(--space-3) + min(var(--depth), 4) * var(--space-3));
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
  }

  .name {
    flex: 1 1 10rem;
    min-inline-size: 0;
    overflow-wrap: anywhere;
  }

  .count {
    color: var(--text-muted);
    font-size: 0.85rem;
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

  .preview code,
  label code {
    overflow-wrap: anywhere;
  }
</style>
