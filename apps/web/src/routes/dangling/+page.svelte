<script lang="ts">
  import type { engine } from '@somememos/core';
  import { resolve } from '$app/paths';
  import EmptyBrain from '#lib/components/EmptyBrain.svelte';
  import { brain, changed, host } from '#lib/ui/brain.svelte.ts';
  import { errorMessage } from '#lib/ui/errors.ts';
  import { danglingNotePath, encodeNotePath } from '#lib/ui/paths.ts';
  import { plural } from '#lib/ui/format.ts';

  type DanglingCount = Awaited<ReturnType<engine.Engine['danglingLinks']>>[number];

  const PAGE = 50;
  let shown = $state(PAGE);
  let items = $state<DanglingCount[] | null>(null);
  let error = $state<string | null>(null);

  /** Other names whose note was deleted: they lead nowhere until removed. */
  let broken = $state<engine.LinkObjectView[]>([]);
  let brokenError = $state<string | null>(null);

  $effect(() => {
    void brain.revision;
    void (async () => {
      try {
        const h = await host();
        items = await h.engine.danglingLinks();
        broken = await h.engine.brokenLinks();
        error = null;
      } catch (e) {
        error = errorMessage(e);
      }
    })();
  });

  async function removeBroken(path: string) {
    brokenError = null;
    try {
      await (await host()).engine.deleteLink(path, { message: null });
      await changed();
    } catch (e) {
      brokenError = errorMessage(e);
    }
  }
</script>

<svelte:head>
  <title>Not written yet · somememos</title>
</svelte:head>

<h1 class="page-title">Not written yet</h1>
<p class="page-intro">
  Links to notes that don’t exist yet, most linked first. A topic that keeps getting linked is
  probably worth a note of its own; when you write it, the links’ history carries over.
</p>

{#if brain.ready && brain.titles.length === 0}
  <EmptyBrain />
{:else if error}
  <p class="notice error" role="alert">{error}</p>
{:else if items && items.length === 0}
  <p class="card">Every link points to a note that exists.</p>
{:else if items}
  <ol class="dangling" aria-label="Links to notes not written yet">
    {#each items.slice(0, shown) as item (item.id)}
      {@const path = danglingNotePath(item.name, brain.roles)}
      <li>
        <span class="key">{item.name}</span>
        <span class="count">{plural(item.count, 'note links', 'notes link')} here</span>
        {#if path}
          <a class="button" href={resolve('/edit/[...path]', { path: encodeNotePath(path) })}>
            Write it
          </a>
        {/if}
      </li>
    {/each}
  </ol>
  {#if items.length > shown}
    <div class="more"><button type="button" onclick={() => (shown += PAGE)}>Show more</button></div>
  {/if}
{:else}
  <p class="hint" role="status">Loading…</p>
{/if}

{#if broken.length > 0}
  <section class="broken" aria-labelledby="broken-title">
    <h2 id="broken-title">Names that lead nowhere</h2>
    <p class="hint">
      Other names of notes that were deleted. Opening one finds nothing; remove the ones you don’t
      need.
    </p>
    {#if brokenError}<p class="notice error" role="alert">{brokenError}</p>{/if}
    <ul class="dangling" data-testid="broken-names">
      {#each broken as link (link.id)}
        <li>
          <span class="key"><code>{link.path}</code></span>
          <button type="button" onclick={() => removeBroken(link.path)}>Remove</button>
        </li>
      {/each}
    </ul>
  </section>
{/if}

<style>
  .broken {
    margin-top: var(--space-5);
  }

  .broken h2 {
    font-size: 1.05rem;
    margin: 0 0 var(--space-1);
  }

  .dangling {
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
    border: 1px dashed var(--border-strong);
    border-radius: var(--radius);
    background: var(--surface);
  }

  .key {
    flex: 1 1 10rem;
    font-weight: 600;
    color: var(--missing);
  }

  .count {
    color: var(--text-muted);
    font-size: 0.85rem;
  }

  .more {
    display: flex;
    justify-content: center;
    margin-top: var(--space-4);
  }
</style>
