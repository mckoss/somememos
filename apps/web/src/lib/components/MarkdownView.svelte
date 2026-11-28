<script lang="ts">
  import { resolve } from '$app/paths';
  import { brain, linkIndex } from '#lib/ui/brain.svelte.ts';
  import { renderMarkdown } from '#lib/ui/markdown.ts';
  import { danglingNotePath, encodeNotePath } from '#lib/ui/paths.ts';

  let { text, path, label }: { text: string; path: string; label?: string } = $props();

  // Visible text names notes by their current names (the engine renders it
  // so), and the editor's preview by whatever was typed: both resolve with
  // the engine's rules, other names of notes included. A name that holds a
  // character a link can't spell stays `id:…` in the text.
  const html = $derived.by(() => {
    const index = linkIndex();
    return renderMarkdown(text, {
      resolveLink: (target) => {
        const byId = /^id:(n_[0-9a-z]+)$/.exec(target)?.[1];
        const known = byId
          ? brain.titles.find((t) => t.id === byId)?.path
          : (() => {
              const r = index.resolve(target, path);
              return r.kind === 'note' ? r.path : undefined;
            })();
        if (known !== undefined) {
          return {
            href: resolve('/note/[...path]', { path: encodeNotePath(known) }),
            exists: true,
          };
        }
        const create = byId ? null : danglingNotePath(target, brain.roles);
        return {
          href: create ? resolve('/edit/[...path]', { path: encodeNotePath(create) }) : '#',
          exists: false,
        };
      },
    });
  });
</script>

<div class="prose" role={label ? 'region' : undefined} aria-label={label}>
  <!-- renderMarkdown sanitizes its output with DOMPurify. -->
  <!-- eslint-disable-next-line svelte/no-at-html-tags -->
  {@html html}
</div>
