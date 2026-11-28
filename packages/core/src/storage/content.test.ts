import { describe, expect, it } from 'vitest';
import {
  contentFingerprint,
  contentHash,
  createMemoryFileStore,
  createMemoryTextStore,
  sha256Hex,
  utf8Length,
} from './content.js';

const A = 'n_a000000000000000';
const B = 'n_b000000000000000';

describe('content hashing', () => {
  it('is SHA-256 of the UTF-8 text, hex (the same as the CLI has always stored)', async () => {
    expect(await contentHash('café\n')).toBe(
      '7b49b9e063bd91a4f9252b413261f5557b9c570aa61516989499f64a62dbcdd6',
    );
    expect(await sha256Hex(new TextEncoder().encode('café\n'))).toBe(await contentHash('café\n'));
    expect(utf8Length('café')).toBe(5);
  });

  it('fingerprints by the store token, else size, mtime and hash', () => {
    expect(contentFingerprint({ size: 3, mtime: 9, fingerprint: 'x' })).toBe('x');
    expect(contentFingerprint({ size: 3, mtime: 9, hash: 'h' })).toBe('3:9:h');
    expect(contentFingerprint({ size: 3, mtime: 9 })).toBe('3:9:');
  });
});

describe('createMemoryTextStore', () => {
  it('writes, lists and removes stored text by note id, byte for byte', async () => {
    const texts = createMemoryTextStore({ now: () => 50 });
    const text = `# Ünïcode\r\n\ttabs  [[id:${B}|b]]\n`;
    const entry = await texts.write(A, text);
    expect(entry).toEqual({
      id: A,
      size: utf8Length(text),
      mtime: 50,
      hash: await contentHash(text),
    });
    await texts.write(B, 'b', { mtime: 7 });
    expect((await texts.list()).map((e) => e.id).sort()).toEqual([A, B]);
    expect(await texts.stat(B)).toMatchObject({ mtime: 7 });
    expect(await texts.remove(B)).toBe(true);
    expect(await texts.remove(B)).toBe(false);
    expect(await texts.stat(B)).toBeUndefined();
    expect(await texts.read(A)).toBe(text);
    expect(texts.snapshot()).toEqual({ [A]: text });
  });
});

describe('createMemoryFileStore', () => {
  it('writes, lists, renames and removes files by path', async () => {
    const files = createMemoryFileStore({ now: () => 50 });
    await files.write('memos/a.md', 'a');
    await files.write('memos/b.md', 'b', { mtime: 7 });
    expect((await files.list()).map((e) => e.path).sort()).toEqual(['memos/a.md', 'memos/b.md']);
    await files.rename('memos/b.md', 'memos/c.md');
    expect(await files.stat('memos/c.md')).toMatchObject({ mtime: 7 });
    expect(() => files.rename('memos/b.md', 'memos/x.md')).toThrow(RangeError);
    expect(() => files.rename('memos/c.md', 'memos/a.md')).toThrow(RangeError);
    expect(await files.remove('memos/c.md')).toBe(true);
    expect(files.snapshot()).toEqual({ 'memos/a.md': 'a' });
  });
});
