<script lang="ts">
  // A token to copy (accounts mode, More → Give a machine access): for a
  // machine that can't wait for `somememos login` to be approved. The owner
  // names the client and picks the expiry; the server makes the token
  // (POST /api/clients) and it is shown here once. It lives only in this
  // component's memory: never stored, logged or put in a URL, and gone once
  // the person chooses Done or leaves the page.
  //
  // Leaving includes the browser's own ways of keeping a page (client
  // security review, unconfirmed finding b): the token is cleared from the
  // page on `pagehide` (before the back/forward cache could keep it, so a
  // restored page never shows it), and once the page has been hidden for
  // HIDDEN_CLEAR_MS (ten minutes: long enough to switch to a terminal and
  // paste it, short enough not to leave it on a forgotten tab).
  import { flushSync, onMount } from 'svelte';
  import type { ClientView } from '#lib/brain/host.ts';
  import { accountApi } from '#lib/ui/auth.svelte.ts';
  import { DEFAULT_TOKEN_DAYS, TOKEN_DAYS, formatDate } from '#lib/ui/clients.ts';
  import { resolve } from '$app/paths';

  let name = $state('');
  let days = $state<number>(DEFAULT_TOKEN_DAYS);
  let working = $state(false);
  let error = $state<string | null>(null);
  let made = $state<{ token: string; client: Pick<ClientView, 'name' | 'expiresAt'> } | null>(null);
  let copied = $state<'yes' | 'no' | null>(null);
  let field = $state<HTMLInputElement>();

  /** How long the page may stay hidden before the token is cleared from it. */
  const HIDDEN_CLEAR_MS = 10 * 60 * 1000;

  /** Removes the token from memory and from the page at once (not at the next render). */
  function forget() {
    if (field) field.value = '';
    if (made === null) return;
    flushSync(() => done());
  }

  onMount(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onVisibility = () => {
      if (timer !== null) clearTimeout(timer);
      timer = document.visibilityState === 'hidden' ? setTimeout(forget, HIDDEN_CLEAR_MS) : null;
    };
    const onPageShow = (e: PageTransitionEvent) => {
      if (e.persisted) forget();
    };
    window.addEventListener('pagehide', forget);
    window.addEventListener('pageshow', onPageShow);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      if (timer !== null) clearTimeout(timer);
      window.removeEventListener('pagehide', forget);
      window.removeEventListener('pageshow', onPageShow);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  });

  async function create() {
    working = true;
    error = null;
    copied = null;
    try {
      made = await accountApi<{ token: string; client: ClientView }>('POST', '/clients', {
        name: name.trim(),
        expiresInDays: days,
      });
      name = '';
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      working = false;
    }
  }

  async function copy() {
    if (!made) return;
    try {
      await navigator.clipboard.writeText(made.token);
      copied = 'yes';
    } catch {
      // No clipboard access: select it so the person can copy it themselves.
      field?.select();
      copied = 'no';
    }
  }

  function done() {
    made = null;
    copied = null;
    days = DEFAULT_TOKEN_DAYS;
  }
</script>

{#if made}
  <div class="made" data-testid="token-made">
    <p>
      <strong>A token for “{made.client.name}”</strong>, working until
      {made.client.expiresAt ? formatDate(made.client.expiresAt) : 'it is revoked'}.
    </p>
    <p class="notice" role="alert">
      Copy it now: it will not be shown again. Anyone who has it can read and change your second
      brains, so give it only to the machine it is for.
    </p>
    <div class="copy">
      <label for="made-token" class="visually-hidden">The token</label>
      <input
        id="made-token"
        bind:this={field}
        class="token"
        type="text"
        readonly
        value={made.token}
        spellcheck="false"
        autocomplete="off"
        data-testid="token-value"
        onfocus={(e) => (e.currentTarget as HTMLInputElement).select()}
      />
      <button type="button" class="primary" onclick={copy} data-testid="token-copy">Copy</button>
    </div>
    <p class="hint" role="status">
      {#if copied === 'yes'}
        Copied.
      {:else if copied === 'no'}
        This browser didn’t allow copying; the token is selected, so copy it with your keyboard.
      {/if}
    </p>
    <p class="hint">
      On that machine, keep it in the place its agent reads secrets from, and send it as
      <code>Authorization: Bearer …</code>. It is listed on the
      <a href={resolve('/clients')}>Clients</a> page, where you can renew or revoke it.
    </p>
    <button type="button" onclick={done} data-testid="token-done">Done</button>
  </div>
{:else}
  <form
    class="maker"
    onsubmit={(e) => {
      e.preventDefault();
      void create();
    }}
  >
    <p>
      For an agent or a machine that can’t wait for <code>somememos login</code> to be approved: make
      a token here and copy it there. It works for every second brain of your account.
    </p>
    <div class="field">
      <label for="token-name">Name this client</label>
      <input
        id="token-name"
        type="text"
        maxlength="100"
        autocomplete="off"
        placeholder="For example, Hermes on the Mac mini"
        bind:value={name}
        data-testid="token-name"
      />
    </div>
    <fieldset class="days">
      <legend>It works for</legend>
      {#each TOKEN_DAYS as d (d)}
        <label>
          <input type="radio" name="token-days" value={d} bind:group={days} />
          {d} days
        </label>
      {/each}
    </fieldset>
    <div class="row">
      <button
        type="submit"
        class="primary"
        disabled={working || name.trim() === ''}
        data-testid="token-create"
      >
        {working ? 'Making…' : 'Make a token'}
      </button>
    </div>
    {#if error}<p class="notice error" role="alert">{error}</p>{/if}
  </form>
{/if}

<style>
  .maker,
  .made {
    display: grid;
    gap: var(--space-3);
    max-inline-size: 34rem;
  }

  .maker p,
  .made p {
    margin: 0;
  }

  .made > button {
    justify-self: start;
  }

  .days {
    border: 0;
    margin: 0;
    padding: 0;
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-1) var(--space-4);
  }

  .days legend {
    font-weight: 600;
    font-size: 0.9rem;
    margin-bottom: var(--space-1);
  }

  .days label {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    font-weight: 400;
    min-block-size: var(--target);
  }

  .copy {
    display: flex;
    gap: var(--space-2);
  }

  .token {
    flex: 1;
    min-inline-size: 0;
    font-family: var(--font-mono);
    font-size: 0.85rem;
  }
</style>
