<script lang="ts">
  // A field for a note's or a folder's name (PLAN.md section 6, "Revised
  // 2026-11-29"). What is typed becomes a name by core's rule as it is
  // typed: a space is a hyphen at once, capitals become lower case, other
  // punctuation is dropped. One hyphen at the end is kept while typing, so
  // the next word follows it; the caller trims it (`finalName`).
  //
  // Nothing is rewritten while an input method is composing a word (phone
  // keyboards and many languages compose); the word is turned into a name
  // when it is committed.
  import type { Snippet } from 'svelte';
  import { names } from '@somememos/core';

  let {
    id,
    label,
    value = $bindable(''),
    problem = null,
    hint,
    input = $bindable(),
    placeholder = '',
    onkeydown,
    labelHidden = false,
  }: {
    id: string;
    label: string;
    /** The name as shown: possibly with one hyphen at the end while typing. */
    value?: string;
    /** Why the name can't be used, shown beside the field. */
    problem?: string | null;
    /** Shown under the field (the path the name gives, say). */
    hint?: Snippet;
    input?: HTMLInputElement;
    placeholder?: string;
    onkeydown?: (e: KeyboardEvent) => void;
    labelHidden?: boolean;
  } = $props();

  function rewrite(el: HTMLInputElement) {
    const raw = el.value;
    const next = names.slugName(raw, { partial: true });
    if (next === raw) {
      value = raw;
      return;
    }
    // Keep the cursor after the same text it was after.
    const caret = el.selectionStart ?? raw.length;
    const before = names.slugName(raw.slice(0, caret), { partial: true });
    value = next;
    el.value = next;
    const at = Math.min(before.length, next.length);
    try {
      el.setSelectionRange(at, at);
    } catch {
      // Not focused or not a text input: nothing to keep.
    }
  }

  function oninput(e: Event) {
    const el = e.currentTarget as HTMLInputElement;
    if ((e as InputEvent).isComposing) {
      value = el.value;
      return;
    }
    rewrite(el);
  }
</script>

<div class="field name-field">
  <label for={id} class:visually-hidden={labelHidden}>{label}</label>
  <input
    {id}
    bind:this={input}
    type="text"
    {value}
    {placeholder}
    {oninput}
    oncompositionend={(e) => rewrite(e.currentTarget)}
    {onkeydown}
    autocomplete="off"
    autocapitalize="none"
    autocorrect="off"
    spellcheck="false"
    inputmode="text"
    enterkeyhint="next"
    maxlength={120}
    aria-invalid={problem ? 'true' : undefined}
    aria-describedby="{id}-rule{hint ? ` ${id}-hint` : ''}{problem ? ` ${id}-problem` : ''}"
  />
  <span class="hint rule" id="{id}-rule">Lower-case words joined by hyphens.</span>
  {#if hint}<span class="hint" id="{id}-hint">{@render hint()}</span>{/if}
  {#if problem}<span class="problem" id="{id}-problem" role="alert">{problem}</span>{/if}
</div>

<style>
  .name-field input {
    font-family: var(--font-mono);
    min-block-size: 44px;
  }

  .rule {
    font-size: 0.8rem;
  }

  .problem {
    color: var(--danger);
    font-size: 0.85rem;
    font-weight: 600;
  }
</style>
