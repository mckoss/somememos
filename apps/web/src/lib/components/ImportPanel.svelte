<script lang="ts">
  import type { ImportFile, ImportResult } from '#lib/brain/host.ts';
  import Icon from './Icon.svelte';
  import RolesEditor, { rolesToText, type RolesText } from './RolesEditor.svelte';
  import { brain, changed, host } from '#lib/ui/brain.svelte.ts';
  import { readZip } from '#lib/brain/zip.ts';
  import { errorMessage } from '#lib/ui/errors.ts';
  import { plural } from '#lib/ui/format.ts';
  import {
    canPickDirectory,
    classifyForImport,
    filesFromDirectoryPicker,
    filesFromDrop,
    filesFromInput,
    isHiddenPath,
    normalizePicked,
    roleProblems,
    rolesFromText,
    type ImportRole,
    type PickedFile,
  } from '#lib/ui/import.ts';

  type Phase = 'choose' | 'review' | 'working' | 'done';

  /** True for an `events.jsonl` in export format 2 (it starts with its `format` line). */
  function isIdExport(log: string): boolean {
    const first = log.slice(0, Math.max(0, log.indexOf('\n')) || log.length).trim();
    try {
      const head = JSON.parse(first) as { type?: unknown; version?: unknown };
      return head.type === 'format' && typeof head.version === 'number' && head.version >= 2;
    } catch {
      return false;
    }
  }

  let phase = $state<Phase>('choose');
  let picked = $state<PickedFile[]>([]);
  let rolesText = $state<RolesText>(rolesToText(brain.roles));
  let progress = $state({ done: 0, total: 0, stage: '' });
  let result = $state<(ImportResult & { excluded: number }) | null>(null);
  let error = $state<string | null>(null);
  let dragging = $state(false);
  let input = $state<HTMLInputElement>();
  const pickerAvailable = canPickDirectory();

  const roles = $derived(rolesFromText(rolesText));
  const problems = $derived(roleProblems(roles));
  const valid = $derived(Object.keys(problems).length === 0);
  const classified = $derived.by(() => {
    if (!valid) return null;
    try {
      return classifyForImport(
        picked.map((f) => f.path),
        roles,
      );
    } catch {
      return null;
    }
  });
  const counts = $derived.by(() => {
    const c: Record<ImportRole, number> = {
      memo: 0,
      dated: 0,
      source: 0,
      blog: 0,
      guide: 0,
      excluded: 0,
      none: 0,
    };
    for (const role of classified?.values() ?? []) c[role] += 1;
    return c;
  });
  const toImport = $derived(
    counts.memo + counts.dated + counts.source + counts.blog + counts.guide,
  );

  function choose(files: PickedFile[]) {
    error = null;
    result = null;
    if (files.length === 0) {
      error = 'That folder has no files in it.';
      return;
    }
    rolesText = rolesToText(brain.roles);
    // Every way of picking a folder ends here, so a leftover top folder
    // (`vault/memos/a.md`) is dropped the same way for all of them.
    picked = normalizePicked(files, rolesFromText(rolesText));
    phase = 'review';
  }

  // A zip made by "Export everything": its notes go through the same review
  // as a folder, and its events.jsonl is imported after them.
  let zipLog = $state<string | null>(null);
  let logAdded = $state<number | null>(null);
  let zipInput = $state<HTMLInputElement>();

  async function chooseZip(file: File) {
    error = null;
    try {
      const entries = readZip(new Uint8Array(await file.arrayBuffer()));
      const log = entries.find((e) => e.name === 'events.jsonl');
      const decoder = new TextDecoder('utf-8', { fatal: true });
      zipLog = log ? decoder.decode(log.data) : null;
      // Each note becomes its own Blob, so the archive's buffer can go.
      choose(
        entries
          .filter((e) => e.name !== 'events.jsonl' && !isHiddenPath(e.name))
          .map((e) => ({
            path: e.name,
            file: new File([e.data as Uint8Array<ArrayBuffer>], e.name.split('/').pop() ?? e.name),
          })),
      );
    } catch (err) {
      zipLog = null;
      error = errorMessage(err);
    } finally {
      if (zipInput) zipInput.value = '';
    }
  }

  async function pickWithApi() {
    const files = await filesFromDirectoryPicker();
    if (files) choose(files);
  }

  async function onDrop(e: DragEvent) {
    e.preventDefault();
    dragging = false;
    if (!e.dataTransfer) return;
    try {
      choose(await filesFromDrop(e.dataTransfer.items));
    } catch (err) {
      error = errorMessage(err);
    }
  }

  async function runImport() {
    if (!classified || !valid) return;
    phase = 'working';
    error = null;
    try {
      const h = await host();
      const current = JSON.stringify(h.engine.config.roles);
      if (JSON.stringify(roles) !== current) {
        progress = { done: 0, total: 0, stage: 'Applying folder roles…' };
        await h.updateConfig({ ...h.engine.config, roles } as typeof h.engine.config);
      }
      // Excluded and unassigned files are never read, let alone stored.
      const wanted = picked.filter((f) => {
        const role = classified.get(f.path);
        return role !== undefined && role !== 'excluded' && role !== 'none';
      });
      const now = Math.floor(Date.now() / 1000);
      // Read lazily, so a large folder never sits in memory all at once.
      async function* read(): AsyncGenerator<ImportFile> {
        for (const f of wanted) {
          yield {
            path: f.path,
            text: await f.file.text(),
            mtime: Math.min(now, Math.floor(f.file.lastModified / 1000)),
          };
        }
      }
      logAdded = null;
      // An export in format 2 names every note by its permanent id: its event
      // log goes in first, so each file lands on the note (and the activity)
      // it belongs to. A format 1 export (notes by path) goes in after the
      // files, so its paths can be matched to the notes they name.
      const idsFirst = zipLog !== null && isIdExport(zipLog);
      if (idsFirst && zipLog !== null) {
        progress = { done: 0, total: 0, stage: 'Importing the event log…' };
        const added = await h.engine.importLog(zipLog);
        logAdded = added.log.appended + added.changes.appended;
        zipLog = null;
      }
      progress = { done: 0, total: wanted.length, stage: 'Importing' };
      const r = await h.importFiles(read(), {
        onProgress: (p) => {
          progress =
            p.phase === 'writing'
              ? { done: p.done, total: p.total ?? wanted.length, stage: 'Importing' }
              : {
                  done: 0,
                  total: 0,
                  stage: p.phase === 'indexing' ? 'Indexing notes…' : 'Finishing…',
                };
        },
      });
      if (zipLog !== null) {
        progress = { done: 0, total: 0, stage: 'Importing the event log…' };
        const added = await h.engine.importLog(zipLog);
        logAdded = added.log.appended + added.changes.appended;
        zipLog = null;
      }
      result = { ...r, excluded: counts.excluded };
      phase = 'done';
      await changed();
    } catch (err) {
      error = errorMessage(err);
      phase = 'review';
    }
  }

  function reset() {
    picked = [];
    result = null;
    zipLog = null;
    logAdded = null;
    phase = 'choose';
    if (input) input.value = '';
  }
</script>

<div class="import">
  {#if phase === 'choose'}
    <div
      class="drop"
      class:dragging
      role="group"
      aria-label="Choose a folder to import"
      ondragover={(e) => {
        e.preventDefault();
        dragging = true;
      }}
      ondragleave={() => (dragging = false)}
      ondrop={onDrop}
    >
      <Icon name="folder" size={32} />
      <p>Choose the folder that holds your markdown notes, or drop it here.</p>
      <div class="row">
        <!-- One button. Where the browser can open a folder directly (File
             System Access), that is used: it reads in place and skips the
             folder input's "upload these files?" prompt, which is misleading
             here since nothing leaves the device. -->
        <button
          type="button"
          class="primary picker"
          onclick={() => (pickerAvailable ? void pickWithApi() : input?.click())}
        >
          Choose a folder
        </button>
        <input
          bind:this={input}
          class="visually-hidden"
          type="file"
          webkitdirectory
          multiple
          tabindex="-1"
          aria-label="Folder to import"
          data-testid="import-folder"
          onchange={(e) => {
            const list = e.currentTarget.files;
            if (list) choose(filesFromInput(list));
          }}
        />
        <label class="button">
          Import a .zip export
          <input
            bind:this={zipInput}
            class="visually-hidden"
            type="file"
            accept=".zip,application/zip"
            data-testid="import-zip"
            onchange={(e) => {
              const f = e.currentTarget.files?.[0];
              if (f) void chooseZip(f);
            }}
          />
        </label>
      </div>
      <p class="hint">
        Files are read on this device and nothing is uploaded. Next, you can mark private folders as
        excluded before anything is read.
      </p>
    </div>
  {:else if phase === 'review'}
    <div class="review">
      <p>
        <strong>{plural(picked.length, 'file')} found.</strong>
        Check which folders hold what before importing. Excluded folders are not read at all.
      </p>
      <RolesEditor bind:value={rolesText} {counts} />
      <p class="summary" role="status">
        {plural(toImport, 'note')} will be imported{counts.excluded
          ? `, ${counts.excluded} excluded`
          : ''}{counts.none
          ? `, ${counts.none} left out (not markdown, or in no folder above)`
          : ''}.
      </p>
      <div class="row">
        <button
          type="button"
          class="primary"
          onclick={runImport}
          disabled={!valid || toImport === 0}
        >
          Import {plural(toImport, 'note')}
        </button>
        <button type="button" onclick={reset}>Choose another folder</button>
      </div>
    </div>
  {:else if phase === 'working'}
    <div class="working" role="status" aria-live="polite">
      <p>{progress.stage}{progress.total ? ` ${progress.done} of ${progress.total}` : ''}</p>
      <progress max={progress.total || undefined} value={progress.total ? progress.done : undefined}
      ></progress>
    </div>
  {:else if result}
    <div class="done" role="status">
      <p>
        <Icon name="check" />
        <strong>Imported {plural(result.imported, 'note')}.</strong>
        {#if result.skipped}{plural(result.skipped, 'file')} skipped.{/if}
        {#if result.excluded}{result.excluded} excluded files were never read.{/if}
        {#if logAdded !== null}Added {plural(logAdded, 'record')} from the event log.{/if}
      </p>
      {#if result.renamed.length > 0}
        <div class="notice" data-testid="import-renamed">
          <p>
            {result.renamed.length === 1
              ? 'One file was imported under another name:'
              : `${result.renamed.length} files were imported under other names:`}
          </p>
          <ul>
            {#each result.renamed.slice(0, 50) as r (r.from)}
              <li>
                <code>{r.from}</code> is now <code>{r.to}</code>
                <span class="hint">
                  {r.reason === 'name-taken'
                    ? '(another file in that folder has the same name apart from capitals)'
                    : '(its folder already exists, spelled this way)'}
                </span>
              </li>
            {/each}
          </ul>
          {#if result.renamed.length > 50}<p>…and {result.renamed.length - 50} more.</p>{/if}
          <p>Rename any of them from the note’s page if you prefer another name.</p>
        </div>
      {/if}
      <p class="hint">
        A first import is the starting point: it adds no activity. Notes gain activity as you read,
        edit and link them.
      </p>
      <button type="button" onclick={reset}>Import another folder</button>
    </div>
  {/if}
  {#if error}<p class="notice error" role="alert">{error}</p>{/if}
</div>

<style>
  .import {
    display: grid;
    gap: var(--space-3);
  }

  .drop {
    display: grid;
    justify-items: center;
    gap: var(--space-2);
    padding: var(--space-5) var(--space-4);
    border: 2px dashed var(--border-strong);
    border-radius: var(--radius);
    text-align: center;
    color: var(--text-muted);
  }

  .drop.dragging {
    border-color: var(--accent);
    background: var(--accent-soft);
  }

  .drop p {
    margin: 0;
  }

  .drop .row {
    justify-content: center;
  }

  .review,
  .done,
  .working {
    display: grid;
    gap: var(--space-3);
  }

  .review p,
  .done p,
  .working p {
    margin: 0;
  }

  .summary {
    font-weight: 600;
  }

  .done button {
    justify-self: start;
  }

  progress {
    inline-size: 100%;
    block-size: 0.75rem;
    accent-color: var(--accent);
  }

  .done p :global(svg) {
    vertical-align: -0.25em;
    color: var(--up);
  }
</style>
