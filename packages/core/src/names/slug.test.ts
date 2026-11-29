// The slug rule for names (PLAN.md section 6, "Revised 2026-11-29").
// All names are invented.

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { CONVENTIONAL_NAMES, MAX_SLUG_LENGTH, isSlug, slugName, slugify } from './index.js';

describe('isSlug', () => {
  it('accepts lower-case words joined by single hyphens', () => {
    for (const name of [
      'sweet-basil',
      'basil',
      '2026-11-29',
      'v2',
      'über-uns',
      'ταξίδι',
      'हिन्दी',
      '東京-2',
    ]) {
      expect(isSlug(name), name).toBe(true);
    }
  });

  it('refuses spaces, capitals, punctuation and stray hyphens', () => {
    for (const name of [
      '',
      'Sweet basil',
      'sweet basil',
      'Basil',
      'sweet_basil',
      'sweet--basil',
      '-basil',
      'basil-',
      'basil.md',
      'a/b',
      'notes (copy)',
      "don't",
      'Über',
    ]) {
      expect(isSlug(name), name).toBe(false);
    }
  });

  it('allows the conventional names in capitals, and only exactly', () => {
    for (const name of CONVENTIONAL_NAMES) expect(isSlug(name)).toBe(true);
    expect(isSlug('Agents')).toBe(false);
    expect(isSlug('README-2')).toBe(false);
    expect(isSlug('readme')).toBe(true);
  });
});

describe('slugify', () => {
  it('makes a slug from typed text', () => {
    expect(slugify('Sweet Basil!')).toBe('sweet-basil');
    expect(slugify('  Café au lait ')).toBe('cafe-au-lait');
    expect(slugify("Mike's notes: part 2")).toBe('mikes-notes-part-2');
    expect(slugify('a/b\\c.d_e')).toBe('a-b-c-d-e');
    expect(slugify('Q&A')).toBe('qa');
    expect(slugify('Ｆｕｌｌ　ｗｉｄｔｈ')).toBe('full-width');
    expect(slugify('Ἀθῆναι')).toBe('αθηναι');
    expect(slugify('한국어 메모')).toBe('한국어-메모');
    expect(slugify('!!!')).toBe('');
    expect(slugify('')).toBe('');
  });

  it('keeps one trailing hyphen while typing', () => {
    expect(slugify('sweet ', { partial: true })).toBe('sweet-');
    expect(slugify('sweet   ', { partial: true })).toBe('sweet-');
    expect(slugify('sweet b', { partial: true })).toBe('sweet-b');
    expect(slugify(' ', { partial: true })).toBe('');
    expect(slugify('sweet ')).toBe('sweet');
  });

  it('cuts long text', () => {
    expect(Array.from(slugify('word '.repeat(40))).length).toBeLessThanOrEqual(MAX_SLUG_LENGTH);
    expect(slugify('abcdef', { maxLength: 3 })).toBe('abc');
    expect(slugify('ab cdef', { maxLength: 3 })).toBe('ab');
  });
});

describe('slugName', () => {
  it('keeps a slug or a conventional name as typed, and slugifies the rest', () => {
    expect(slugName('README')).toBe('README');
    expect(slugName(' AGENTS ')).toBe('AGENTS');
    expect(slugName('sweet-basil')).toBe('sweet-basil');
    expect(slugName('Sweet Basil')).toBe('sweet-basil');
    expect(slugName('Agents')).toBe('agents');
    expect(slugName('sweet ', { partial: true })).toBe('sweet-');
  });
});

// Text with the characters that matter here: capitals, spaces, separators,
// punctuation, accents, other scripts, astral characters and lone marks.
const PIECES = [
  'a',
  'Z',
  'é',
  'É',
  'ß',
  'İ',
  'ǅ',
  'ﬁ',
  '²',
  'Ⅻ',
  '7',
  ' ',
  '\t',
  '\n',
  '-',
  '—',
  '_',
  '/',
  '\\',
  '.',
  ':',
  "'",
  '’',
  '!',
  '?',
  '(',
  '#',
  '[[',
  '́',
  '़',
  'ि',
  'क',
  '東',
  '한',
  '𝔄',
  '😀',
  'Ω',
  'ς',
  '‍',
];
const text = fc.oneof(
  fc.array(fc.constantFrom(...PIECES), { maxLength: 40 }).map((parts) => parts.join('')),
  fc.string({ unit: 'grapheme', maxLength: 40 }),
  fc.string({ unit: 'binary', maxLength: 40 }),
);

describe('slug properties', () => {
  it('making a slug is idempotent', () => {
    fc.assert(
      fc.property(text, (t) => {
        const once = slugify(t);
        expect(slugify(once)).toBe(once);
        expect(slugName(once)).toBe(once);
      }),
      { numRuns: 2000 },
    );
  });

  it('its result is a slug, or empty', () => {
    fc.assert(
      fc.property(text, (t) => {
        const s = slugify(t);
        if (s !== '') expect(isSlug(s), JSON.stringify(s)).toBe(true);
        const n = slugName(t);
        if (n !== '') expect(isSlug(n), JSON.stringify(n)).toBe(true);
      }),
      { numRuns: 2000 },
    );
  });

  it('never contains a space, a capital or a path separator', () => {
    fc.assert(
      fc.property(text, fc.boolean(), (t, partial) => {
        const s = slugify(t, { partial });
        expect(s).not.toMatch(/\s/u);
        expect(s).not.toMatch(/[/\\]/);
        expect(s.toLowerCase()).toBe(s);
        expect(s).not.toMatch(/\p{Lu}|\p{Lt}/u);
        expect(Array.from(s).length).toBeLessThanOrEqual(MAX_SLUG_LENGTH + 1);
      }),
      { numRuns: 2000 },
    );
  });

  it('typing it out keeps the same slug: the partial form leads to the final one', () => {
    fc.assert(
      fc.property(text, (t) => {
        const partial = slugify(t, { partial: true });
        expect(slugify(partial)).toBe(slugify(t));
      }),
      { numRuns: 2000 },
    );
  });
});
