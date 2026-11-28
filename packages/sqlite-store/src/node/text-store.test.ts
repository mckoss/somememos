// The `content` table as a NoteTextStore (stored form by note id), as the
// web app keeps it. The engine conformance suite runs over it again once the
// engine is on ids (milestone I).

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storage } from '@somememos/core';
import { testId } from '@somememos/core/testing/storage';
import { afterEach, describe, expect, it } from 'vitest';
import { createSqliteStores, createSqliteTextStore } from '../stores.js';
import { open } from './database.js';

const A = testId('n', 'cafe');
const B = testId('n', 'bread');

describe('the content table', () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('stores the stored form byte for byte with size, mtime and hash, beside the event log', async () => {
    dir = mkdtempSync(join(tmpdir(), 'somememos-content-'));
    const path = join(dir, 'events.sqlite');
    let events = open(path);
    // Created before the stores: the event log's schema comes first.
    let content = createSqliteTextStore(events, { now: () => 1000 });
    const text = `# Café\r\n\r\nSee [[id:${B}|bread]] ✓\n`;
    const entry = await content.write(A, text);
    expect(entry).toEqual({
      id: A,
      size: new TextEncoder().encode(text).length,
      mtime: 1000,
      hash: await storage.contentHash(text),
    });
    await content.write(B, 'b', { mtime: 5 });
    expect(await content.list()).toEqual([
      { id: B, size: 1, mtime: 5, hash: await storage.contentHash('b') },
      entry,
    ]);
    expect(await content.stat(B)).toMatchObject({ mtime: 5 });
    expect(await content.stat(testId('n', 'none'))).toBeUndefined();
    expect(await content.remove(B)).toBe(true);
    expect(await content.remove(B)).toBe(false);
    events.close();

    events = open(path);
    const stores = createSqliteStores({ events, index: open(':memory:') });
    content = createSqliteTextStore(events);
    expect(await content.read(A)).toBe(text);
    expect(await content.read(B)).toBeUndefined();
    expect(await stores.events.lastSeq()).toBe(0);
    stores.close();
  });
});
