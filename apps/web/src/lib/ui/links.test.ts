import { describe, expect, it } from 'vitest';
import type { engine } from '@somememos/core';
import {
  createLinkIndex,
  createResolver,
  linkCompletions,
  linkTextFor,
  openLinkBefore,
} from './links.ts';

let n = 0;
const note = (path: string, title: string, role: engine.NoteRole): engine.NoteTitle => ({
  id: `n_${String(++n).padStart(16, '0')}`,
  path,
  title,
  role,
  date: null,
  published: null,
});

const titles = [
  note('memos/quince-grafting.md', 'Quince Grafting', 'memo'),
  note('memos/orchard/frost.md', 'Frost Dates', 'memo'),
  note('sources/frost.md', 'Frost (source)', 'source'),
  note('memos/cider.md', 'Pressing Cider', 'memo'),
];

describe('linkTextFor', () => {
  it('uses the file name when it is unique', () => {
    expect(linkTextFor('memos/quince-grafting.md', titles)).toBe('quince-grafting');
  });

  it('uses the path when names clash', () => {
    expect(linkTextFor('memos/orchard/frost.md', titles)).toBe('memos/orchard/frost');
  });

  it('counts other names of notes as clashes', () => {
    const others = [{ path: 'memos/cider.md', targetPath: null }];
    // A broken other name is not there for links.
    expect(linkTextFor('memos/cider.md', titles, others)).toBe('cider');
    const clash = [{ path: 'notes/cider.md', targetPath: 'memos/quince-grafting.md' }];
    expect(linkTextFor('memos/cider.md', titles, clash)).toBe('memos/cider');
  });
});

describe('linkCompletions', () => {
  it('ranks prefix matches first', () => {
    const out = linkCompletions('fro', titles);
    expect(out.map((c) => c.detail).sort()).toEqual(['memos/orchard/frost.md', 'sources/frost.md']);
    expect(linkCompletions('cider', titles)[0]?.insert).toBe('cider');
    expect(linkCompletions('press', titles)[0]?.label).toBe('Pressing Cider');
  });

  it('lists everything for an empty query', () => {
    expect(linkCompletions('', titles)).toHaveLength(4);
  });

  it('finds a note by another name and inserts the note’s own name', () => {
    const others = [{ path: 'memos/apple-wine.md', targetPath: 'memos/cider.md' }];
    const out = linkCompletions('apple', titles, 30, others);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ label: 'Pressing Cider', insert: 'cider' });
    expect(out[0]?.detail).toContain('also called memos/apple-wine.md');
  });
});

describe('openLinkBefore', () => {
  it('finds an unclosed link before the cursor', () => {
    expect(openLinkBefore('see [[qui')).toEqual({ typed: 'qui', from: 6 });
    expect(openLinkBefore('[[')).toEqual({ typed: '', from: 2 });
    expect(openLinkBefore('see [[done]] and')).toBeNull();
    expect(openLinkBefore('\\[[escaped')).toBeNull();
    expect(openLinkBefore('[[note#head')).toBeNull();
  });
});

describe('createResolver', () => {
  it('resolves with the engine rules', () => {
    const resolve = createResolver(
      titles.map((t) => t.path),
      'memos/a.md',
    );
    expect(resolve('Quince-Grafting')).toEqual({ kind: 'note', path: 'memos/quince-grafting.md' });
    expect(resolve('Compost Tea')).toEqual({ kind: 'missing', target: 'Compost Tea' });
  });

  it('follows another name to its note', () => {
    const resolve = createResolver(
      titles.map((t) => t.path),
      'memos/a.md',
      [{ path: 'CLAUDE.md', targetPath: 'memos/cider.md' }],
    );
    expect(resolve('CLAUDE')).toEqual({ kind: 'note', path: 'memos/cider.md' });
  });
});

describe('spelling', () => {
  it('round-trips: the spelling resolves to the note from anywhere', () => {
    const index = createLinkIndex(titles.map((t) => t.path));
    for (const t of titles) {
      for (const from of ['', 'memos/x.md', 'memos/orchard/y.md', 'sources/z.md']) {
        expect(index.resolve(index.spelling(t.path), from)).toEqual({ kind: 'note', path: t.path });
      }
    }
  });
});

describe('completion order', () => {
  it('puts memos before diary entries', () => {
    const out = linkCompletions('', [
      note('diary/2026/01/2026-01-01.md', '2026-01-01', 'dated'),
      note('memos/z.md', 'Zebra', 'memo'),
    ]);
    expect(out[0]?.detail).toBe('memos/z.md');
  });
});
