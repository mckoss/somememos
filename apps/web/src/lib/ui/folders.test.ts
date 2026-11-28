import { describe, expect, it } from 'vitest';
import { cleanFolderPath, previewFolderMove, rewritePattern } from './folders.ts';

describe('rewritePattern', () => {
  it('rewrites patterns that start with the folder, and only those', () => {
    expect(rewritePattern('memos/**', 'memos', 'notes')).toBe('notes/**');
    expect(rewritePattern('memos', 'memos', 'notes')).toBe('notes');
    expect(rewritePattern('./memos/*.md', 'memos', 'archive/memos')).toBe('./archive/memos/*.md');
    expect(rewritePattern('memos-old/**', 'memos', 'notes')).toBe('memos-old/**');
    expect(rewritePattern('**/*.md', 'memos', 'notes')).toBe('**/*.md');
  });
});

describe('previewFolderMove', () => {
  const inside = {
    notes: ['garden/beans.md', 'garden/herbs/basil.md', 'gardening.md', 'kitchen/soup.md'],
    folders: ['garden', 'garden/herbs', 'kitchen'],
    others: ['garden/legumes.md'],
  };

  it('counts what moves with the folder', () => {
    const p = previewFolderMove('garden', 'outdoors', inside, {
      memo: ['garden/**', 'kitchen/**'],
    });
    expect(p).toEqual({
      notes: 2,
      folders: 1,
      others: 1,
      patterns: [{ role: 'memo', from: 'garden/**', to: 'outdoors/**' }],
    });
  });

  it('changes no pattern when nothing moves', () => {
    expect(previewFolderMove('garden', 'garden', inside, { memo: ['garden/**'] }).patterns).toEqual(
      [],
    );
  });

  it('cleans typed folder paths', () => {
    expect(cleanFolderPath(' /a//b/ ')).toBe('a/b');
  });
});
