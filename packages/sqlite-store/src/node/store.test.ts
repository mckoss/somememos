import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { names, storage } from '@somememos/core';
import {
  describeStorageConformance,
  expectScoresClose,
  testId,
} from '@somememos/core/testing/storage';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EVENTS_SCHEMA_VERSION } from '../schema.js';
import { open } from './database.js';
import { type OpenSqliteFilesOptions, type SqliteFileStores, openSqliteFiles } from './files.js';

/** The two files in `dir`, as the CLI lays them out. */
function filesIn(dir: string): { eventsPath: string; indexPath: string } {
  return { eventsPath: join(dir, 'events.sqlite'), indexPath: join(dir, 'index.sqlite') };
}

function openBrainStores(
  dir: string,
  options: Omit<OpenSqliteFilesOptions, 'eventsPath' | 'indexPath'> = {},
): SqliteFileStores {
  mkdirSync(dir, { recursive: true });
  return openSqliteFiles({ ...filesIn(dir), ...options });
}

// The conformance suite, against SQLite with the node:sqlite driver (fresh
// temp files per open) and, for comparison, the in-memory reference.
describeStorageConformance(
  'sqlite (node:sqlite)',
  () => {
    const dirs: string[] = [];
    const dirOf = new Map<storage.Stores, string>();
    return {
      open(options) {
        const dir = mkdtempSync(join(tmpdir(), 'somememos-store-'));
        dirs.push(dir);
        const stores = openBrainStores(dir, options);
        dirOf.set(stores, dir);
        return stores;
      },
      reopen(stores, options) {
        const dir = dirOf.get(stores) as string;
        const again = openBrainStores(dir, options);
        dirOf.set(again, dir);
        return again;
      },
      dispose() {
        for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
      },
    };
  },
  { numRuns: 25 },
);

describeStorageConformance('memory (from sqlite-store)', () => ({
  open: (options) => storage.createMemoryStores(options),
  reopen: (stores, options) =>
    storage.createMemoryStores({ ...options, data: (stores as storage.MemoryStores).data }),
}));

const T = 1_800_000_000;
const NOTES = ['kettle', 'teapot', 'saucer', 'ladle', 'whisk'].map((k) => testId('n', k));

/** An invented log: events on a few notes, with name entries in between. */
function inventedLog(): storage.LogInput[] {
  const entries: storage.LogInput[] = [];
  NOTES.forEach((id, i) => {
    entries.push({
      id: `name-${i}`,
      kind: 'name',
      record: names.createNoteRecord(id, names.ROOT_FOLDER_ID, `note ${i}`),
      time: T - 10_000,
      client: 'c',
    });
  });
  for (let k = 0; k < 60; k++) {
    const kind = (['read', 'edit', 'mention'] as const)[k % 3] as 'read' | 'edit' | 'mention';
    entries.push({
      id: `e-${k}`,
      kind,
      item: NOTES[(k * 7) % NOTES.length] as string,
      time: T - 9_000 + k * 97,
      client: 'c',
    });
  }
  return entries;
}

describe('openSqliteFiles', () => {
  let dir: string;
  const opened: SqliteFileStores[] = [];
  const openHere = (options?: Parameters<typeof openBrainStores>[1]): SqliteFileStores => {
    const s = openBrainStores(dir, options);
    opened.push(s);
    return s;
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'somememos-brain-'));
  });
  afterEach(() => {
    for (const s of opened.splice(0)) s.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('creates the two files', () => {
    const s = openHere();
    const paths = filesIn(dir);
    expect(s.eventsPath).toBe(paths.eventsPath);
    expect(existsSync(paths.eventsPath)).toBe(true);
    expect(existsSync(paths.indexPath)).toBe(true);
    expect(s.indexCreated).toBe(true);
    expect(s.converted).toBeNull();
    expect(s.storedV1Conversion()).toBeUndefined();
    s.close();
    expect(openHere().indexCreated).toBe(false);
  });

  it('rebuilds the same scores after index.sqlite is deleted', async () => {
    let s = openHere({ now: () => T });
    const log = inventedLog();
    // Append in several batches, folding as we go.
    for (let i = 0; i < log.length; i += 17) {
      await s.events.append(log.slice(i, i + 17));
      await storage.foldPending(s.events, s.scores, { batchSize: 9 });
    }
    const incremental = await s.scores.getAll();
    expect(incremental.size).toBe(NOTES.length);
    s.close();

    unlinkSync(s.indexPath);
    s = openHere({ now: () => T });
    expect(s.indexCreated).toBe(true);
    expect((await s.scores.foldState()).cursor).toBe(0);
    await storage.foldPending(s.events, s.scores);
    expectScoresClose(await s.scores.getAll(), incremental);
  });

  it('keeps name entries, their state and the names history in events.sqlite', async () => {
    let s = openHere({ now: () => T });
    await s.events.append(inventedLog());
    await s.events.settleNames([
      { id: 'name-0', state: 'accepted', mutation: 4 },
      { id: 'name-1', state: 'rejected', reason: 'name-taken' },
    ]);
    const refreshed = await storage.refreshNames(s.events, s.names);
    expect(refreshed).toBeDefined();
    const head = await s.names.head();
    expect(head).toBeGreaterThan(0);
    s.close();
    unlinkSync(s.indexPath);

    s = openHere({ now: () => T });
    expect(await s.names.head()).toBe(head);
    const replay = await s.events.names();
    expect(replay.map((n) => n.id)).toEqual(['name-0', 'name-2', 'name-3', 'name-4']);
    expect(replay[0]).toMatchObject({ state: 'accepted', mutation: 4, reason: null });
    const counts = await s.events.countByKind();
    expect(counts.name).toBe(NOTES.length);
  });

  it('drops and recreates index.sqlite tables on a schema version change', async () => {
    let s = openHere({ now: () => T });
    await s.notes.upsertNote({
      id: NOTES[0] as string,
      path: 'memos/a.md',
      title: 'A',
      contentHash: 'h',
      mtime: 1,
      role: 'memo',
      date: null,
    });
    await s.events.append([
      { id: 'e', kind: 'read', item: NOTES[0] as string, time: 1, client: 'c' },
    ]);
    s.close();
    const db = open(s.indexPath);
    db.run(`UPDATE meta SET value = '0' WHERE key = 'schema_version'`);
    db.exec(`CREATE TABLE leftover (x INTEGER)`);
    db.close();

    s = openHere();
    expect(s.indexCreated).toBe(true);
    expect(await s.notes.listNotes()).toEqual([]);
    expect(await s.events.lastSeq()).toBe(1);
    const check = open(s.indexPath);
    const tables = check.all<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table'`,
    );
    check.close();
    expect(tables.map((t) => t.name)).not.toContain('leftover');
  });

  it('refuses an events.sqlite with another schema version, changing nothing', async () => {
    let s = openHere();
    await s.events.append([
      { id: 'e', kind: 'read', item: NOTES[0] as string, time: 1, client: 'c' },
    ]);
    s.close();
    const db = open(s.eventsPath);
    db.run(`UPDATE meta SET value = '99' WHERE key = 'schema_version'`);
    db.close();

    expect(() => openHere()).toThrow(storage.MigrationRequiredError);
    expect(() => openHere()).toThrow(/migration is required/);
    const after = open(s.eventsPath);
    expect(after.get<{ n: number }>(`SELECT count(*) AS n FROM events`)?.n).toBe(1);
    after.run(`UPDATE meta SET value = :v WHERE key = 'schema_version'`, {
      v: String(EVENTS_SCHEMA_VERSION),
    });
    after.close();
    s = openHere();
    expect(await s.events.lastSeq()).toBe(1);
  });

  it('refuses an events.sqlite that is not an event log', () => {
    const { eventsPath } = filesIn(dir);
    const db = open(eventsPath);
    db.exec(`CREATE TABLE something (x INTEGER)`);
    db.close();
    expect(() => openHere()).toThrow(/not a somememos event log/);
  });

  it('stores positions compactly', async () => {
    const s = openHere();
    await s.terms.replaceSections(NOTES[0] as string, 'Lantern', [
      { heading: null, body: Array.from({ length: 50 }, () => 'harbor').join(' ') },
    ]);
    s.close();
    const db = open(s.indexPath);
    const row = db.get<{ n: number }>(
      `SELECT length(positions) AS n FROM postings WHERE term = 'harbor'`,
    );
    db.close();
    expect(row?.n).toBe(50);
  });
});
