<script lang="ts">
  // What the upgrade to permanent ids did on this device (PLAN.md section 4,
  // "Migration" and "Upgrading"), said once in plain words: what was
  // converted, which notes had to take another name and why, and what sync
  // still has to do. Shown until the person dismisses it.
  import { resolve } from '$app/paths';
  import type { UpgradeNotice } from '#lib/brain/host.ts';
  import { brain, host } from '#lib/ui/brain.svelte.ts';
  import { plural } from '#lib/ui/format.ts';
  import { encodeNotePath } from '#lib/ui/paths.ts';

  let notice = $state<UpgradeNotice | null>(null);

  $effect(() => {
    void brain.revision;
    if (!brain.ready) return;
    void (async () => {
      try {
        notice = await (await host()).upgradeNotice();
      } catch {
        notice = null;
      }
    })();
  });

  const why = (reason: string): string =>
    reason === 'name-taken'
      ? 'another note in that folder has the same name apart from capitals'
      : reason === 'folder-clash'
        ? 'a folder there has the same name'
        : reason === 'extension'
          ? 'its file name did not end in .md'
          : 'its name had characters a note name can’t have';

  async function dismiss() {
    try {
      notice = await (await host()).dismissUpgradeNotice();
    } catch {
      notice = null;
    }
  }
</script>

{#if notice && notice.convertedAt > 0}
  <div class="notice upgrade" role="status" data-testid="upgrade-notice">
    <p>
      <strong>This second brain was upgraded.</strong>
      Every note now keeps a permanent id, so renaming or moving a note or a folder never changes another
      note. {plural(notice.notes, 'note')} and {plural(notice.folders, 'folder')} on this device were
      converted; nothing was lost.
    </p>
    {#if notice.renamed.length > 0}
      <p>
        {notice.renamed.length === 1
          ? 'One note had to take another name:'
          : `${notice.renamed.length} notes had to take other names:`}
      </p>
      <ul>
        {#each notice.renamed.slice(0, 50) as r (r.from)}
          <li>
            <code>{r.from}</code> is now
            <a href={resolve('/note/[...path]', { path: encodeNotePath(r.to) })}>
              <code>{r.to}</code>
            </a>
            ({why(r.reason)})
          </li>
        {/each}
      </ul>
      {#if notice.renamed.length > 50}<p>…and {notice.renamed.length - 50} more.</p>{/if}
    {/if}
    {#if notice.leftOut.length > 0}
      <p>
        {plural(notice.leftOut.length, 'file')} that {notice.leftOut.length === 1 ? 'was' : 'were'} not
        a note (not markdown, or in no folder with a role) {notice.leftOut.length === 1
          ? 'is'
          : 'are'} kept aside on this device but no longer shown.
      </p>
    {/if}
    {#if notice.sync === 'restart'}
      <p>
        This device synced with a server. Its copy will be downloaded again from the server at the
        next sync; nothing here was waiting to be sent.
      </p>
    {:else if notice.sync === 'export-first'}
      <p>
        This device has changes the server hasn’t received, and sync is stopped so they aren’t lost.
        <a href="{resolve('/more')}#export">Export everything</a> to keep them, then start again from
        the server (in More, under Sync).
      </p>
    {/if}
    <button type="button" onclick={dismiss}>Got it</button>
  </div>
{/if}

<style>
  .upgrade {
    display: grid;
    gap: var(--space-2);
    margin-bottom: var(--space-3);
  }

  .upgrade p,
  .upgrade ul {
    margin: 0;
  }

  .upgrade ul {
    padding-inline-start: 1.2rem;
  }

  .upgrade code {
    overflow-wrap: anywhere;
  }

  .upgrade button {
    justify-self: start;
  }
</style>
