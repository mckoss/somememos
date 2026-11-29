<script lang="ts">
  // The change log: every change recorded on this device, newest first,
  // from this device's own store, so it works offline. On a server in
  // accounts mode each change also says which client made it, by the names
  // last fetched from the server (kept on the device), and can be filtered
  // by client.
  import type { engine } from '@somememos/core';
  import { resolve } from '$app/paths';
  import type { ClientLabels } from '#lib/brain/host.ts';
  import { brain, host } from '#lib/ui/brain.svelte.ts';
  import { clientsOf, madeBy } from '#lib/ui/clients.ts';
  import { errorMessage } from '#lib/ui/errors.ts';
  import { plural, relativeTime } from '#lib/ui/format.ts';
  import { encodeNotePath } from '#lib/ui/paths.ts';

  type Change = Awaited<ReturnType<engine.Engine['log']>>[number];

  /** How many changes the page reads (newest first). */
  const LIMIT = 1000;

  let changes = $state<Change[] | null>(null);
  let labels = $state<ClientLabels | null>(null);
  let error = $state<string | null>(null);
  /** The chosen client's key (`MadeBy.key`), or '' for all. */
  let only = $state('');
  /** The names are asked of the server once per visit; syncs refresh them on their own. */
  let refreshed = false;

  $effect(() => {
    void brain.revision;
    void (async () => {
      try {
        const h = await host();
        // The stored names first (offline too), then fresh ones when the server can be asked.
        const [log, stored] = await Promise.all([
          h.engine.log({ all: true, limit: LIMIT }),
          h.sync.clients(false),
        ]);
        changes = log;
        labels = stored;
        error = null;
        if (stored.accounts && !refreshed) {
          refreshed = true;
          labels = await h.sync.clients(true);
        }
      } catch (e) {
        error = errorMessage(e);
      }
    })();
  });

  const attributed = $derived(labels?.accounts === true);
  const choices = $derived(
    attributed && changes ? clientsOf(labels, new Set(changes.map((c) => c.client))) : [],
  );
  const shown = $derived(
    !changes
      ? []
      : only === ''
        ? changes
        : changes.filter((c) => madeBy(labels, c.client).key === only),
  );
</script>

<svelte:head>
  <title>Change log · somememos</title>
</svelte:head>

<h1 class="page-title">Change log</h1>
<p class="page-intro">
  Every change to your notes recorded on this device, newest first, with the note of what changed
  when one was given.{attributed ? ' Each change says which client made it.' : ''}
</p>

{#if error}
  <p class="notice error" role="alert">{error}</p>
{:else if !changes}
  <p class="hint" role="status">Reading…</p>
{:else}
  {#if attributed && choices.length > 0}
    <div class="filter">
      <label for="made-by">Made by</label>
      <select id="made-by" bind:value={only} data-testid="changes-client">
        <option value="">Every client</option>
        {#each choices as c (c.key)}
          <option value={c.key}>{c.name}</option>
        {/each}
      </select>
    </div>
    {#if choices.some((c) => !c.known)}
      <p class="hint" data-testid="changes-unknown">
        “Unknown client” is a client whose name this device hasn’t learned: one from before sign-in,
        or one the server no longer lists. Names are refreshed whenever this device syncs.
      </p>
    {/if}
  {/if}

  {#if shown.length === 0}
    <p class="hint">No changes recorded{only ? ' by this client' : ''}.</p>
  {:else}
    <p class="hint" role="status">
      {plural(shown.length, 'change')}{changes.length >= LIMIT ? ` (the latest ${LIMIT} read)` : ''}
    </p>
    <ol class="log" data-testid="changes">
      {#each shown as c (c.id)}
        {@const by = madeBy(labels, c.client)}
        <li data-testid="change">
          <div class="line">
            <span class="when" title={new Date(c.time * 1000).toLocaleString()}>
              {relativeTime(c.time)}
            </span>
            {#if c.op}<span class="badge">{c.op}</span>{/if}
            <span class="msg" class:none={!c.message}>
              {c.message ?? 'Saved without a note of what changed'}
            </span>
          </div>
          {#if c.notes.length > 0}
            <ul class="notes">
              {#each c.notes.slice(0, 5) as id, i (id)}
                {@const p = c.paths[i] ?? null}
                <li>
                  {#if p}
                    <a href={resolve('/note/[...path]', { path: encodeNotePath(p) })}>{p}</a>
                  {:else}
                    <span class="hint">a note that is gone</span>
                  {/if}
                </li>
              {/each}
              {#if c.notes.length > 5}<li class="hint">and {c.notes.length - 5} more</li>{/if}
            </ul>
          {/if}
          {#if attributed}
            <p class="by" class:unknown={!by.known} data-testid="change-by">
              by <span class:self={by.self}>{by.name}</span>
            </p>
          {/if}
        </li>
      {/each}
    </ol>
  {/if}
{/if}

<style>
  .filter {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
    margin: 0 0 var(--space-3);
    max-inline-size: 30rem;
  }

  .filter select {
    flex: 1 1 12rem;
    inline-size: auto;
  }

  .log {
    list-style: none;
    margin: 0;
    padding: 0;
    max-inline-size: 48rem;
    border-top: 1px solid var(--border);
  }

  .log > li {
    padding: var(--space-3) 0;
    border-bottom: 1px solid var(--border);
    display: grid;
    gap: var(--space-1);
  }

  .line {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--space-1) var(--space-2);
  }

  .when {
    color: var(--text-muted);
    font-size: 0.85rem;
    white-space: nowrap;
  }

  .msg.none {
    color: var(--text-muted);
    font-style: italic;
  }

  .notes {
    margin: 0;
    padding-inline-start: 1.1rem;
    font-size: 0.9rem;
  }

  .by {
    margin: 0;
    font-size: 0.85rem;
    color: var(--text-muted);
  }

  .by span {
    color: var(--text);
    font-weight: 600;
  }

  .by.unknown span {
    color: var(--text-muted);
    font-weight: 400;
    font-style: italic;
  }
</style>
