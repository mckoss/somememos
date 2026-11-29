import { describe, expect, it } from 'vitest';
import type { engine } from '@somememos/core';
import {
  ancestorIds,
  buildRows,
  checkNewName,
  findFolder,
  findMatch,
  folderCount,
  listFolders,
  nameIsFree,
  PAGE_SIZE,
  type TreeFolder,
} from './tree.ts';
import { newNoteIn } from './paths.ts';

const note = (id: string, path: string, title: string): engine.TreeNote => ({
  kind: 'note',
  id: id as engine.TreeNote['id'],
  name: path.split('/').pop() as string,
  path,
  role: 'memo',
  title,
});

const folder = (
  id: string,
  path: string,
  entries: engine.TreeEntry[],
  role: engine.TreeFolder['role'] = 'memo',
): TreeFolder => {
  const notes = entries.filter((e) => e.kind === 'note').length;
  const sub = entries.filter((e): e is TreeFolder => e.kind === 'folder');
  return {
    kind: 'folder',
    id: id as TreeFolder['id'],
    name: path.split('/').pop() ?? '',
    path,
    role,
    notes,
    total: notes + sub.reduce((n, f) => n + f.total, 0),
    folders: sub.length,
    entries,
  };
};

const garden = folder('f_garden', 'memos/garden', [
  note('n_basil', 'memos/garden/Basil.md', 'Basil'),
  note('n_tom', 'memos/garden/tomatoes.md', 'Heirloom tomatoes'),
]);
const memos = folder('f_memos', 'memos', [garden, note('n_soup', 'memos/soup.md', 'Lentil soup')]);
const diary = folder('f_diary', 'diary', [], 'dated');
const root = folder('f_root', '', [memos, diary], null);

const keys = (rows: ReturnType<typeof buildRows>['rows']) => rows.map((r) => r.key);

describe('the Browse outline', () => {
  it('shows only what is inside open folders', () => {
    expect(keys(buildRows(root, { open: new Set() }).rows)).toEqual(['f_memos', 'f_diary']);
    expect(keys(buildRows(root, { open: new Set(['f_memos']) }).rows)).toEqual([
      'f_memos',
      'f_garden',
      'n_soup',
      'f_diary',
    ]);
    // A folder inside a closed one stays hidden even when it is open itself.
    expect(keys(buildRows(root, { open: new Set(['f_garden']) }).rows)).toEqual([
      'f_memos',
      'f_diary',
    ]);
  });

  it('gives each row its level and its place among its siblings', () => {
    const { rows } = buildRows(root, { open: new Set(['f_memos', 'f_garden']) });
    const basil = rows.find((r) => r.key === 'n_basil');
    expect(basil).toMatchObject({ level: 3, pos: 1, size: 2 });
    expect(rows[0]).toMatchObject({ level: 1, pos: 1, size: 2, open: true });
  });

  it('opens the folders that hold a match, and marks where it matched', () => {
    const { rows, matches } = buildRows(root, { open: new Set(), filter: 'TOMA' });
    expect(keys(rows)).toEqual(['f_memos', 'f_garden', 'n_tom']);
    expect(matches).toBe(1);
    const tom = rows[2];
    expect(tom?.type === 'entry' && tom.match).toEqual([9, 13]);
  });

  it('lets a folder be closed while filtering, and opened to show all it holds', () => {
    const closed = buildRows(root, {
      open: new Set(),
      filter: 'tom',
      filterOpen: new Map([['f_garden', false]]),
    });
    expect(keys(closed.rows)).toEqual(['f_memos', 'f_garden']);
    const opened = buildRows(root, {
      open: new Set(),
      filter: 'garden',
      filterOpen: new Map([['f_garden', true]]),
    });
    expect(keys(opened.rows)).toEqual(['f_memos', 'f_garden', 'n_basil', 'n_tom']);
  });

  it('matches ignoring accents and capitals', () => {
    expect(findMatch('Crème brûlée', 'brulee')).toEqual([6, 12]);
    expect(findMatch('Basil', 'x')).toBeNull();
  });

  it('shows a large folder a page at a time', () => {
    const many = Array.from({ length: PAGE_SIZE + 5 }, (_, i) =>
      note(`n_${i}`, `big/${i}.md`, `Note ${i}`),
    );
    const big = folder('f_big', 'big', many);
    const top = folder('f_root', '', [big], null);
    const { rows } = buildRows(top, { open: new Set(['f_big']) });
    expect(rows).toHaveLength(PAGE_SIZE + 2);
    expect(rows.at(-1)).toMatchObject({ type: 'more', hidden: 5, pos: PAGE_SIZE + 1 });
    const all = buildRows(top, { open: new Set(['f_big']), shown: new Map([['f_big', 1000]]) });
    expect(all.rows).toHaveLength(PAGE_SIZE + 6);
  });

  it('finds folders and their ancestors', () => {
    expect(listFolders(root).map((f) => [f.folder.path, f.level])).toEqual([
      ['memos', 1],
      ['memos/garden', 2],
      ['diary', 1],
    ]);
    expect(findFolder(root, 'Memos/Garden')?.id).toBe('f_garden');
    expect(findFolder(root, '')?.id).toBe('f_root');
    expect(ancestorIds(root, 'n_basil')).toEqual(['f_memos', 'f_garden']);
  });

  it('tells whether a name is free, comparing file names ignoring capitals', () => {
    expect(nameIsFree(garden, 'basil.md')).toBe(false);
    expect(nameIsFree(garden, 'basil.md', 'n_basil')).toBe(true);
    // A folder `Basil` can sit beside the note `Basil.md`.
    expect(nameIsFree(garden, 'Basil')).toBe(true);
  });

  it('checks new names against the rule for names', () => {
    expect(checkNewName(' pesto ', 'note')).toEqual({ ok: true, name: 'pesto.md' });
    expect(checkNewName('Sweet Basil', 'note')).toEqual({ ok: true, name: 'sweet-basil.md' });
    expect(checkNewName('sweet-', 'folder')).toEqual({ ok: true, name: 'sweet' });
    expect(checkNewName('README', 'note')).toEqual({ ok: true, name: 'README.md' });
    expect(checkNewName('basil.md', 'note')).toEqual({ ok: true, name: 'basil.md' });
    expect(checkNewName('', 'note')).toEqual({ ok: false, reason: 'Type a name.' });
    expect(checkNewName('!!!', 'folder').ok).toBe(false);
  });

  it('compares names as the engine does: capitals ignored, accents not', () => {
    expect(nameIsFree(garden, 'BASIL.md')).toBe(false);
    expect(nameIsFree(garden, 'bäsil.md')).toBe(true);
  });

  it('counts notes in words', () => {
    expect(folderCount(memos)).toBe('3 notes');
    expect(folderCount(diary)).toBe('Empty');
    expect(folderCount(garden)).toBe('2 notes');
  });
});

describe('new notes in a folder', () => {
  const roles = {
    memo: ['memos/'],
    dated: ['diary/{YYYY}/{MM}/{YYYY}-{MM}-{DD}.md'],
    blog: ['blog/{YYYY}/{YYYY}-{MM}-{DD}-*.md', 'blog/'],
    guide: ['AGENTS.md', 'preferences/', 'skills/'],
  };
  const day = '2026-11-29';

  it('names a memo from its title, in any subfolder', () => {
    expect(newNoteIn('memos/garden', 'memo', 'Sweet Basil', day, roles)).toBe(
      'memos/garden/sweet-basil.md',
    );
    expect(newNoteIn('', 'memo', 'Top', day, {})).toBe('top.md');
  });

  it('names a blog post by date and title', () => {
    expect(newNoteIn('blog', 'blog', 'Why memos', day, roles)).toBe(
      'blog/2026/2026-11-29-why-memos.md',
    );
    expect(newNoteIn('blog/drafts', 'blog', 'Why memos', day, roles)).toBe(
      'blog/drafts/2026-11-29-why-memos.md',
    );
  });

  it('gives a skill a folder of its own', () => {
    expect(newNoteIn('skills', 'guide', 'Tidy imports', day, roles)).toBe(
      'skills/tidy-imports/SKILL.md',
    );
    expect(newNoteIn('preferences', 'guide', 'Commit messages', day, roles)).toBe(
      'preferences/commit-messages.md',
    );
  });

  it('leaves a dated folder to the diary', () => {
    expect(newNoteIn('diary', 'dated', 'Anything', day, roles)).toBeNull();
  });
});
