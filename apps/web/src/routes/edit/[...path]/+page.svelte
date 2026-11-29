<script lang="ts">
  // The editor for a note (#lib/components/NoteEditor.svelte). A path that
  // names no note opens a new note named from it, in its folder.
  import { page } from '$app/state';
  import NoteEditor from '#lib/components/NoteEditor.svelte';
</script>

<NoteEditor path={page.params.path ?? ''} />
