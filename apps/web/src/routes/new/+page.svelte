<script lang="ts">
  // A new note, straight into the editor (PLAN.md section 6, "Revised
  // 2026-11-29"): in `?folder=`, else the memos folder. The `N` key comes
  // here, so writing a memo is one step.
  import { page } from '$app/state';
  import NoteEditor from '#lib/components/NoteEditor.svelte';

  const folder = $derived(page.url.searchParams.get('folder'));
</script>

{#key folder}
  <NoteEditor path={null} {folder} />
{/key}
