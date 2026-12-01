// A note's one-line description (`noteDescription`). All text is invented.

import { describe, expect, it } from 'vitest';
import { cutAtWord, firstSentence, noteDescription } from './summary.js';

describe('noteDescription', () => {
  it('takes a front matter description or summary, else the first sentence', () => {
    expect(noteDescription('---\ndescription: Tag every release.\n---\n\n# R\n\nBody.\n')).toBe(
      'Tag every release.',
    );
    expect(noteDescription("---\nsummary: 'Quoted, kept.'\n---\nBody.\n")).toBe('Quoted, kept.');
    expect(noteDescription('# Tabs\n\nUse two spaces. Never tabs.\n')).toBe('Use two spaces.');
    expect(noteDescription('# Kiln\n\nSee [[glaze|the glaze]] first! Then fire.\n')).toBe(
      'See the glaze first!',
    );
    // Lists and quotes before the paragraph, and HTML comments, are skipped.
    expect(noteDescription('# A\n\n- item\n\n<!-- aside -->Plain text here\n')).toBe(
      'Plain text here',
    );
    expect(noteDescription('# Only a heading\n')).toBeNull();
    expect(noteDescription('')).toBeNull();
    // A block scalar is not a one-line value: the paragraph is used.
    expect(noteDescription('---\ndescription: >\n  folded\n---\nFirst line.\n')).toBe(
      'First line.',
    );
  });

  it('never returns more than one line of 200 characters, cut on a word boundary', () => {
    const long = `${'word '.repeat(80)}end`;
    const d = noteDescription(`# Long\n\n${long}\n`) as string;
    expect(d.length).toBeLessThanOrEqual(200);
    expect(d.endsWith('word…')).toBe(true);
    expect(noteDescription('Two\nlines of one paragraph.\n')).toBe('Two lines of one paragraph.');
  });

  it('splits sentences only before a capital, digit or opening quote', () => {
    expect(firstSentence('Use e.g. this one. Next.')).toBe('Use e.g. this one.');
    expect(firstSentence('No end')).toBe('No end');
    expect(cutAtWord('short', 10)).toBe('short');
  });
});
