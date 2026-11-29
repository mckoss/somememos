<script lang="ts" module>
  /** A folder made in the picker that doesn't exist yet: it is made with the note or the move. */
  export interface NewFolder {
    readonly path: string;
    readonly parent: string;
    readonly name: string;
  }
</script>

<script lang="ts">
  // Choosing a folder from the outline: the folders as an indented list of
  // radio buttons (arrow keys move between them, as for any radio group),
  // each with what it is for and how many notes it holds. Optionally a new
  // folder can be added in place, inside the chosen one.
  import { markdown } from '@somememos/core';
  import Icon from './Icon.svelte';
  import {
    checkName,
    emptyMap,
    findFolder,
    folderCount,
    joinPath,
    listFolders,
    nameIsFree,
    purposeOf,
    withEntries,
    type TreeFolder,
  } from '#lib/ui/tree.ts';
  import type { RolePatterns } from '#lib/ui/paths.ts';

  let {
    root,
    value = $bindable(''),
    added = $bindable([]),
    roles,
    legend,
    name = 'folder',
    allowNew = false,
    reasonFor,
  }: {
    root: TreeFolder;
    /** The chosen folder's path; '' for the top level. */
    value?: string;
    /** Folders made here, not yet in the second brain. */
    added?: NewFolder[];
    roles: RolePatterns;
    legend: string;
    name?: string;
    allowNew?: boolean;
    /** Why a folder can't be chosen (it is then disabled), or null. */
    reasonFor?: (path: string) => string | null;
  } = $props();

  const folderRole = $derived(
    markdown.createFolderRoleResolver(roles as markdown.FolderRolesConfig),
  );

  interface Choice {
    readonly path: string;
    readonly label: string;
    readonly level: number;
    readonly purpose: string | null;
    readonly count: string;
    readonly isNew: boolean;
  }

  const choices = $derived.by((): Choice[] => {
    const out: Choice[] = [
      {
        path: '',
        label: 'Top level',
        level: 0,
        purpose: purposeOf(root.role),
        count: folderCount(root),
        isNew: false,
      },
    ];
    const roleOf = withEntries(emptyMap<string | null>(), [''], root.role);
    const parentOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
    const own = (path: string, role: string | null) => {
      const parent = roleOf.get(parentOf(path)) ?? null;
      return role !== parent ? purposeOf(role) : null;
    };
    const pending = (parent: string, level: number) => {
      // A folder made since (by the move or the note it was added for) is in the tree now.
      for (const a of added.filter((f) => f.parent === parent && !findFolder(root, f.path))) {
        const role = folderRole(a.path);
        roleOf.set(a.path, role);
        out.push({
          path: a.path,
          label: a.name,
          level,
          purpose: own(a.path, role),
          count: 'New',
          isNew: true,
        });
        pending(a.path, level + 1);
      }
    };
    pending('', 1);
    const folders = listFolders(root);
    for (const { folder, level } of folders) {
      roleOf.set(folder.path, folder.role);
      out.push({
        path: folder.path,
        label: folder.name,
        level,
        purpose: own(folder.path, folder.role),
        count: folderCount(folder),
        isNew: false,
      });
      pending(folder.path, level + 1);
    }
    return out;
  });

  // --- A new folder, inside the chosen one.
  let making = $state(false);
  let newName = $state('');
  let newError = $state<string | null>(null);
  let input = $state<HTMLInputElement>();

  function startNew() {
    making = true;
    newName = '';
    newError = null;
    queueMicrotask(() => input?.focus());
  }

  function addNew() {
    const checked = checkName(newName, 'folder');
    if (!checked.ok) {
      newError = checked.reason;
      return;
    }
    const parent = value;
    const inTree = findFolder(root, parent);
    const clash =
      (inTree && !nameIsFree(inTree, checked.name)) ||
      added.some((a) => a.parent === parent && a.name.toLowerCase() === checked.name.toLowerCase());
    if (clash) {
      newError = 'Something in that folder already has that name. Choose another.';
      return;
    }
    const path = joinPath(parent, checked.name);
    added = [...added, { path, parent, name: checked.name }];
    value = path;
    making = false;
  }

  const chosenLabel = $derived(value === '' ? 'the top level' : value);
  let list = $state<HTMLElement>();

  // Bring the chosen folder into view when the picker first shows.
  $effect(() => {
    if (!list) return;
    const checked = list.querySelector<HTMLElement>('input:checked');
    checked?.closest('label')?.scrollIntoView({ block: 'nearest' });
  });
</script>

<fieldset class="picker">
  <legend>{legend}</legend>
  <div class="list" bind:this={list} data-testid="folder-picker">
    {#each choices as c (c.path)}
      {@const reason = reasonFor?.(c.path) ?? null}
      <label class="choice" class:off={reason !== null} style:--level={c.level}>
        <input type="radio" {name} value={c.path} bind:group={value} disabled={reason !== null} />
        <Icon name="folder" size={18} />
        <span class="text">
          <span class="label">{c.label}</span>
          {#if c.purpose}<span class="purpose">{c.purpose}</span>{/if}
          {#if reason}<span class="reason">{reason}</span>{/if}
        </span>
        <span class="count" class:new={c.isNew}>{c.count}</span>
      </label>
    {/each}
  </div>
  {#if allowNew}
    {#if making}
      <div class="new-folder">
        <label for="{name}-new">New folder in {chosenLabel}</label>
        <div class="row">
          <input
            id="{name}-new"
            type="text"
            bind:this={input}
            bind:value={newName}
            autocomplete="off"
            spellcheck="false"
            onkeydown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                addNew();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                making = false;
              }
            }}
          />
          <button type="button" onclick={addNew}>Add</button>
          <button type="button" class="ghost" onclick={() => (making = false)}>Cancel</button>
        </div>
        {#if newError}<span class="problem" role="alert">{newError}</span>{/if}
      </div>
    {:else}
      <button type="button" class="add" onclick={startNew}>
        <Icon name="new" size={18} /> New folder in {chosenLabel}
      </button>
    {/if}
  {/if}
</fieldset>

<style>
  .picker {
    margin: 0;
    padding: 0;
    border: 0;
    min-inline-size: 0;
    display: grid;
    gap: var(--space-2);
  }

  legend {
    font-weight: 600;
    font-size: 0.9rem;
    margin-bottom: var(--space-2);
  }

  .list {
    max-block-size: min(22rem, 45dvh);
    overflow: auto;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface);
  }

  .choice {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    min-block-size: 44px;
    padding: var(--space-1) var(--space-3);
    padding-inline-start: calc(var(--space-3) + min(var(--level), 8) * 1.1rem);
    border-bottom: 1px solid var(--border);
    font-weight: 400;
    cursor: pointer;
  }

  .choice:last-child {
    border-bottom: 0;
  }

  .choice:has(input:checked) {
    background: var(--accent-soft);
  }

  .choice:has(input:focus-visible) {
    outline: 3px solid var(--focus);
    outline-offset: -3px;
  }

  .choice.off {
    cursor: not-allowed;
    color: var(--text-muted);
  }

  .choice input {
    inline-size: 1.1rem;
    block-size: 1.1rem;
    margin: 0;
    flex: none;
  }

  .choice :global(svg) {
    flex: none;
    color: var(--text-muted);
  }

  .text {
    flex: 1;
    min-inline-size: 0;
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 0 var(--space-2);
  }

  .label {
    overflow-wrap: anywhere;
  }

  .purpose,
  .reason {
    font-size: 0.8rem;
    color: var(--text-muted);
  }

  .reason {
    font-style: italic;
  }

  .count {
    flex: none;
    font-size: 0.8rem;
    color: var(--text-muted);
    font-variant-numeric: tabular-nums;
  }

  .count.new {
    color: var(--accent);
    font-weight: 600;
  }

  .add {
    justify-content: flex-start;
    text-align: start;
    justify-self: start;
  }

  .new-folder {
    display: grid;
    gap: var(--space-1);
  }

  .new-folder .row input {
    flex: 1 1 12rem;
    inline-size: auto;
  }

  .problem {
    color: var(--danger);
    font-size: 0.85rem;
  }
</style>
