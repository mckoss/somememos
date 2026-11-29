// The rule for names a person or an agent gives a note or a folder (PLAN.md
// section 6, "Revised 2026-11-29"): a slug, lower-case letters and digits
// joined by single hyphens (`sweet-basil`, `2026-11-29`, `über-uns`).
// Letters of any script are allowed.
//
// The rule is applied only where a name is made or changed by someone (the
// web app's name field, `somememos mv`); name records, sync, the stores and
// import never check it, so a name that came from elsewhere is kept as it
// is. Isomorphic: no Node built-ins.

/** Names that tools look for by convention, allowed as they are, in capitals. */
export const CONVENTIONAL_NAMES: readonly string[] = [
  'AGENTS',
  'CLAUDE',
  'GEMINI',
  'SKILL',
  'README',
];

/** The longest slug `slugify` makes, in characters (code points). */
export const MAX_SLUG_LENGTH = 80;

// A word is a letter or digit, then letters, digits or combining marks (a
// vowel sign in Devanagari, say). Words are joined by single hyphens.
const WORD = String.raw`[\p{L}\p{N}][\p{L}\p{M}\p{N}]*`;
const SLUG = new RegExp(`^${WORD}(?:-${WORD})*$`, 'u');

/**
 * True when `name` (a folder name, or a note's name without `.md`) is a slug:
 * lower-case letters and digits joined by single hyphens, or one of the
 * conventional names (`AGENTS`, `README`, …) exactly.
 */
export function isSlug(name: string): boolean {
  if (typeof name !== 'string') return false;
  if (CONVENTIONAL_NAMES.includes(name)) return true;
  return SLUG.test(name) && name.toLowerCase() === name;
}

// Characters that separate words, and so become a hyphen. Anything else that
// is not a letter, digit or mark (`!`, `'`, `&`, `(`…) is dropped.
const SEPARATORS = /[\s\p{Pd}_/\\.:,;+|~=]+/gu;
const NOT_SLUG = /[^\p{L}\p{M}\p{N}-]+/gu;

export interface SlugifyOptions {
  /**
   * While the text is still being typed: keep one hyphen at the end, so
   * typing "sweet " shows `sweet-` and the next word follows it. Default false.
   */
  readonly partial?: boolean;
  /** The most characters kept (default `MAX_SLUG_LENGTH`). */
  readonly maxLength?: number;
}

/**
 * A slug made from typed text: accents taken off Latin letters (`Café` →
 * `cafe`), capitals made lower case, spaces and other separators made
 * hyphens, other punctuation dropped. Never contains a space, a capital or a
 * path separator. '' when nothing usable is left. Idempotent.
 */
export function slugify(text: string, options: SlugifyOptions = {}): string {
  const maxLength = Math.max(1, options.maxLength ?? MAX_SLUG_LENGTH);
  let s = String(text)
    .normalize('NFKD')
    .toLowerCase()
    .normalize('NFKD')
    // Accents on Latin letters come off; marks of other scripts stay.
    .replace(/[̀-ͯ]/g, '')
    .replace(/['’ʼ]/g, '')
    .replace(SEPARATORS, '-')
    .replace(NOT_SLUG, '')
    // A mark left without its letter (its letter was dropped) goes too.
    .replace(/(^|-)\p{M}+/gu, '$1')
    .replace(/-{2,}/g, '-')
    .replace(/^-+/, '')
    .normalize('NFC');
  const points = Array.from(s);
  if (points.length > maxLength) s = points.slice(0, maxLength).join('');
  // Lower-casing can give a capital back only for odd characters; one more
  // pass catches them.
  if (s.toLowerCase() !== s) s = s.toLowerCase();
  const trailing = options.partial === true && s.endsWith('-');
  s = s.replace(/-+$/, '');
  return trailing && s !== '' ? `${s}-` : s;
}

/**
 * A name from what a person typed: the text itself when it is already a
 * slug (a conventional name such as `README` included), else its slug.
 */
export function slugName(text: string, options: SlugifyOptions = {}): string {
  // While typing, a space at the end is the start of the next word.
  const typed = options.partial === true ? String(text).trimStart() : String(text).trim();
  return isSlug(typed) ? typed : slugify(typed, options);
}
