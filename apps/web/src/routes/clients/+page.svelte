<script lang="ts">
  // The Clients page (accounts mode): every browser and machine that can
  // reach the account's second brains, with rename, renew and revoke. It
  // talks to the server directly with the browser's session cookie
  // (GET /api/clients and its actions, docs/server.md "JSON routes"), so it
  // needs a connection; the rest of the app does not.
  import type { ClientView } from '#lib/brain/host.ts';
  import Dialog from '#lib/components/Dialog.svelte';
  import { AccountError, accountApi, auth, loadMe, signInHref } from '#lib/ui/auth.svelte.ts';
  import {
    DEFAULT_TOKEN_DAYS,
    KIND_WORDS,
    STATUS_WORDS,
    TOKEN_DAYS,
    expiryOf,
    formatDate,
  } from '#lib/ui/clients.ts';
  import { relativeTime } from '#lib/ui/format.ts';
  import { refreshSync } from '#lib/ui/sync.svelte.ts';
  import { resolve } from '$app/paths';

  let clients = $state<ClientView[] | null>(null);
  let loadError = $state<string | null>(null);
  let loading = $state(true);
  let info = $state<string | null>(null);

  const accounts = $derived(auth.me?.mode === 'accounts');
  const signedIn = $derived(accounts && auth.me?.signedIn === true && auth.me.via === 'session');

  async function load() {
    loading = true;
    loadError = null;
    try {
      const me = await loadMe();
      if (!me) {
        loadError =
          'The server can’t be reached right now, so your clients can’t be listed. The rest of the app keeps working on this device.';
        return;
      }
      if (me.mode !== 'accounts' || !me.signedIn || me.via !== 'session') return;
      clients = (await accountApi<{ clients: ClientView[] }>('GET', '/clients')).clients;
    } catch (e) {
      loadError = e instanceof Error ? e.message : String(e);
    } finally {
      loading = false;
    }
  }

  $effect(() => {
    void load();
  });

  // Refresh "in 3 days" now and then.
  let clock = $state(Date.now() / 1000);
  $effect(() => {
    const t = setInterval(() => (clock = Date.now() / 1000), 60_000);
    return () => clearInterval(t);
  });

  // Active clients first; revoked, signed-out and expired ones folded away.
  const isActive = (c: ClientView) =>
    c.status === 'active' && expiryOf(c, clock).flag !== 'expired';
  const active = $derived((clients ?? []).filter(isActive));
  const ended = $derived((clients ?? []).filter((c) => !isActive(c)));

  const replace = (next: ClientView) => {
    clients = (clients ?? []).map((c) => (c.id === next.id ? next : c));
  };

  // --- Rename

  let renaming = $state<ClientView | null>(null);
  let renameOpen = $state(false);
  let newName = $state('');
  let actionError = $state<string | null>(null);
  let working = $state(false);

  function startRename(c: ClientView) {
    renaming = c;
    newName = c.name;
    actionError = null;
    renameOpen = true;
  }

  async function act(
    path: string,
    body: unknown,
    done: (c: ClientView) => string,
    close: () => void,
  ) {
    working = true;
    actionError = null;
    try {
      const next = await accountApi<ClientView>('POST', path, body);
      replace(next);
      info = done(next);
      close();
    } catch (e) {
      actionError = e instanceof AccountError || e instanceof Error ? e.message : String(e);
    } finally {
      working = false;
    }
  }

  // --- Renew

  let renewing = $state<ClientView | null>(null);
  let renewOpen = $state(false);
  let renewDays = $state<number>(DEFAULT_TOKEN_DAYS);

  function startRenew(c: ClientView) {
    renewing = c;
    renewDays = DEFAULT_TOKEN_DAYS;
    actionError = null;
    renewOpen = true;
  }

  // --- Revoke

  let revoking = $state<ClientView | null>(null);
  let revokeOpen = $state(false);

  function startRevoke(c: ClientView) {
    revoking = c;
    actionError = null;
    revokeOpen = true;
  }

  async function revoke(close: () => void) {
    const c = revoking;
    if (!c) return;
    await act(
      `/clients/${c.id}/revoke`,
      {},
      (next) => `“${next.name}” is revoked. It can no longer reach your second brains.`,
      close,
    );
    if (c.current) {
      // This browser signed itself out: sync now needs a new sign-in.
      await loadMe();
      await refreshSync();
    }
  }
</script>

<svelte:head>
  <title>Clients · somememos</title>
</svelte:head>

<h1 class="page-title">Clients</h1>
<p class="page-intro">
  A <strong>client</strong> is anything that can reach your second brains on this server: each
  browser you sign in with, and each agent or other machine you approved with
  <code>somememos login</code> or gave a token. Every change says which client made it. Revoke a client
  you no longer use; renew a token before it expires.
</p>

{#if loading && !clients}
  <p class="hint" role="status">Checking…</p>
{:else if loadError}
  <p class="notice" role="alert" data-testid="clients-error">{loadError}</p>
{:else if !accounts}
  <p class="notice" data-testid="clients-single">
    This server runs for a single person, with an access token, so it has no sign-in and no clients.
  </p>
{:else if !signedIn}
  <div class="card signin" data-testid="clients-sign-in">
    <p>Sign in to see and manage the clients of your account.</p>
    <!-- Sign-in is the server's own page, outside the app's router. -->
    <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -->
    <a class="button primary" href={signInHref()} data-sveltekit-reload>Sign in with Google</a>
  </div>
{:else if clients}
  {#if info}<p class="notice ok" role="status" data-testid="clients-info">{info}</p>{/if}
  <p class="hint">
    Make a token to copy in <a href="{resolve('/more')}#access">More → Give a machine access</a>.
  </p>
  <ul class="clients" data-testid="clients">
    {#each active as c (c.id)}
      {@render card(c)}
    {:else}
      <li class="hint">No active clients.</li>
    {/each}
  </ul>
  {#if ended.length}
    <details class="ended" data-testid="clients-ended">
      <summary>No longer active ({ended.length})</summary>
      <p class="hint">
        Revoked, signed-out and expired clients, kept so the change log can name them.
      </p>
      <ul class="clients">
        {#each ended as c (c.id)}
          {@render card(c)}
        {/each}
      </ul>
    </details>
  {/if}
{/if}

{#snippet card(c: ClientView)}
  {@const exp = expiryOf(c, clock)}
  <li class="card client" data-testid="client" data-status={c.status} data-kind={c.kind}>
    <div class="head">
      <h2 class="name">{c.name}</h2>
      {#if c.current}<span class="badge self" data-testid="client-current">
          This browser
        </span>{/if}
      <span class="badge status {c.status}">{STATUS_WORDS[c.status]}</span>
      {#if exp.flag === 'soon' && c.status === 'active'}
        <span class="badge soon" data-testid="client-expiring">Expires soon</span>
      {/if}
    </div>
    <dl class="facts">
      <div>
        <dt>Kind</dt>
        <dd>{KIND_WORDS[c.kind]}</dd>
      </div>
      <div>
        <dt>Approved</dt>
        <dd>{formatDate(c.approvedAt)}</dd>
      </div>
      <div>
        <dt>Last used</dt>
        <dd>
          {c.lastUsedAt ? relativeTime(c.lastUsedAt, clock) : 'Not yet'}{c.lastUsedFrom
            ? `, from ${c.lastUsedFrom}`
            : ''}
        </dd>
      </div>
      <div class:warn={exp.flag !== null && c.status !== 'revoked'}>
        <dt>Expiry</dt>
        <dd data-testid="client-expiry">
          {c.status === 'revoked' && c.revokedAt
            ? `Revoked on ${formatDate(c.revokedAt)}`
            : exp.text}
        </dd>
      </div>
      <div>
        <dt>Last change</dt>
        <dd>
          {#if c.lastChange}
            {relativeTime(c.lastChange.at, clock)}{c.lastChange.brain
              ? `, in ${c.lastChange.brain}`
              : ''}
          {:else}
            None yet
          {/if}
        </dd>
      </div>
      {#if c.copies && c.copies.length > 0}
        <div>
          <dt>Copy ids it uses</dt>
          <dd class="copies" data-testid="client-copies">
            {#each c.copies as id (id)}<code>{id}</code>{/each}
          </dd>
        </div>
      {/if}
    </dl>
    <div class="row actions">
      <button type="button" onclick={() => startRename(c)} aria-label="Rename {c.name}">
        Rename…
      </button>
      {#if c.kind === 'token' && c.status !== 'revoked'}
        <button type="button" onclick={() => startRenew(c)} aria-label="Renew {c.name}">
          Renew…
        </button>
      {/if}
      {#if c.status !== 'revoked'}
        <button
          type="button"
          class="danger"
          onclick={() => startRevoke(c)}
          aria-label="Revoke {c.name}"
        >
          Revoke…
        </button>
      {/if}
    </div>
  </li>
{/snippet}

<Dialog bind:open={renameOpen} title="Rename this client">
  <form
    id="rename-form"
    onsubmit={(e) => {
      e.preventDefault();
      if (renaming)
        void act(
          `/clients/${renaming.id}/rename`,
          { name: newName.trim() },
          (next) => `Renamed to “${next.name}”.`,
          () => (renameOpen = false),
        );
    }}
  >
    <div class="field">
      <label for="client-name">Name</label>
      <input id="client-name" type="text" maxlength="100" autocomplete="off" bind:value={newName} />
      <span class="hint">The change log shows this name for everything the client changed.</span>
    </div>
  </form>
  {#if actionError}<p class="notice error" role="alert">{actionError}</p>{/if}
  {#snippet actions(close)}
    <button type="button" onclick={close}>Cancel</button>
    <button
      type="submit"
      form="rename-form"
      class="primary"
      disabled={working || newName.trim() === ''}
    >
      Rename
    </button>
  {/snippet}
</Dialog>

<Dialog bind:open={renewOpen} title="Renew this client’s token">
  {#if renewing}
    <p>
      <strong>{renewing.name}</strong> keeps its token, which then works for this long from today.
    </p>
    <fieldset class="days">
      <legend>Works for</legend>
      {#each TOKEN_DAYS as d (d)}
        <label>
          <input type="radio" name="renew-days" value={d} bind:group={renewDays} />
          {d} days
          <span class="hint">until {formatDate(clock + d * 86400)}</span>
        </label>
      {/each}
    </fieldset>
  {/if}
  {#if actionError}<p class="notice error" role="alert">{actionError}</p>{/if}
  {#snippet actions(close)}
    <button type="button" onclick={close}>Cancel</button>
    <button
      type="button"
      class="primary"
      disabled={working}
      onclick={() =>
        renewing &&
        act(
          `/clients/${renewing.id}/renew`,
          { expiresInDays: renewDays },
          (next) =>
            `“${next.name}” now works until ${next.expiresAt ? formatDate(next.expiresAt) : 'later'}.`,
          close,
        )}
    >
      Renew
    </button>
  {/snippet}
</Dialog>

<Dialog bind:open={revokeOpen} title="Revoke this client?">
  {#if revoking}
    <p>
      <strong>{revoking.name}</strong> loses access to your second brains at once.
      {revoking.kind === 'token'
        ? 'Its token stops working, and it can’t be renewed; to use that machine again, approve it again with somememos login.'
        : 'It is signed out; signing in there again makes a new client.'}
      What it already changed stays, with its name.
    </p>
    {#if revoking.current}
      <p class="notice">
        This is the browser you are using. Revoking it signs you out here, and sync stops until you
        sign in again.
      </p>
    {/if}
  {/if}
  {#if actionError}<p class="notice error" role="alert">{actionError}</p>{/if}
  {#snippet actions(close)}
    <button type="button" onclick={close}>Cancel</button>
    <button type="button" class="danger solid" disabled={working} onclick={() => revoke(close)}>
      Revoke
    </button>
  {/snippet}
</Dialog>

<style>
  .clients {
    list-style: none;
    margin: var(--space-3) 0 0;
    padding: 0;
    display: grid;
    gap: var(--space-3);
    max-inline-size: 48rem;
  }

  .head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
    margin-bottom: var(--space-3);
  }

  .name {
    margin: 0;
    font-size: 1.1rem;
    overflow-wrap: anywhere;
  }

  .badge.self {
    border-color: var(--accent);
    color: var(--accent);
  }

  .badge.status.active {
    border-color: var(--up);
    color: var(--up);
  }

  .badge.status.revoked,
  .badge.status.expired {
    border-color: var(--danger);
    color: var(--danger);
  }

  .badge.soon {
    border-color: var(--down);
    color: var(--down);
  }

  .facts {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(9.5rem, 1fr));
    gap: var(--space-2);
    margin: 0 0 var(--space-3);
  }

  .facts div {
    padding: var(--space-2) var(--space-3);
    background: var(--surface-2);
    border-radius: var(--radius-sm);
  }

  .facts div.warn {
    background: var(--warn-soft);
    color: var(--warn-text);
  }

  .facts dt {
    font-size: 0.8rem;
    color: var(--text-muted);
  }

  .facts div.warn dt {
    color: inherit;
  }

  .facts dd {
    margin: 0;
    font-size: 0.92rem;
    overflow-wrap: anywhere;
  }

  .copies {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-1) var(--space-2);
  }

  .ended {
    margin-top: var(--space-5);
    max-inline-size: 48rem;
  }

  .ended summary {
    cursor: pointer;
    font-weight: 600;
    min-block-size: 44px;
    display: flex;
    align-items: center;
  }

  .ended .hint {
    margin: 0 0 var(--space-2);
  }

  .signin {
    display: grid;
    gap: var(--space-3);
    justify-items: start;
    max-inline-size: 36rem;
  }

  .signin p {
    margin: 0;
  }

  .notice.ok {
    background: var(--accent-soft);
    color: var(--text);
  }

  .days {
    border: 0;
    margin: 0;
    padding: 0;
    display: grid;
    gap: var(--space-1);
  }

  .days legend {
    font-weight: 600;
    margin-bottom: var(--space-1);
  }

  .days label {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
    font-weight: 400;
    min-block-size: var(--target);
  }
</style>
