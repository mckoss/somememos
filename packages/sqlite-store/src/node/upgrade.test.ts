// Converting a version 1 `events.sqlite` in place (PLAN.md section 4,
// "Migration" and "Upgrading"). The version 1 files are built from the
// frozen version 1 schema (./v1-fixture.testing.ts). All data is invented.

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { names, storage, type timescore } from '@somememos/core';
import { expectScoresClose } from '@somememos/core/testing/storage';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SqlDriver } from '../driver.js';
import { EVENTS_SCHEMA_VERSION } from '../schema.js';
import { createSqliteStores, createSqliteTextStore, eventsSchemaVersion } from '../stores.js';
import { type Database, open } from './database.js';
import { openSqliteFiles, v1BackupPath } from './files.js';
import { type V1Brain, type V1Event, writeV1Events, writeV1Index } from './v1-fixture.testing.js';

const T0 = 1_700_000_000;
const NOW = T0 + 100_000;

const ev = (id: string, kind: V1Event['kind'], item: string, dt: number, to?: string): V1Event => ({
  id,
  kind,
  item,
  time: T0 + dt,
  client: 'laptop',
  ...(to ? { to } : {}),
});

/** An invented version 1 brain: renames (one at an event's own second, a same-second pair, a swap), a dangling key, a deleted note. */
const LOG: V1Event[] = [
  ev('e01', 'edit', 'memos/pot.md', 0),
  ev('e02', 'read', 'memos/pot.md', 10),
  ev('e03', 'edit', 'memos/kettle.md', 20),
  ev('e04', 'edit', 'memos/kettle.md', 21),
  ev('e05', 'edit', 'memos/gone.md', 30),
  ev('e06', 'mention', 'tea cosy', 50),
  ev('r01', 'rename', 'memos/pot.md', 100, 'memos/teapot.md'),
  ev('e07', 'read', 'memos/pot.md', 100),
  ev('e08', 'read', 'memos/teapot.md', 200),
  ev('e09', 'read', 'memos/kettle.md', 300),
  ev('e10', 'read', 'memos/a.md', 399),
  ev('r-b', 'rename', 'memos/a.md', 400, 'memos/b.md'),
  ev('r-a', 'rename', 'memos/a.md', 400, 'memos/c.md'),
  ev('e11', 'read', 'memos/x.md', 490),
  ev('e12', 'edit', 'memos/y.md', 491),
  ev('r-x', 'rename', 'memos/x.md', 500, 'memos/y.md'),
  ev('r-y', 'rename', 'memos/y.md', 500, 'memos/x.md'),
  ev('e13', 'mention', 'tea cosy', 600),
];
const CURRENT = ['memos/kettle.md', 'memos/teapot.md', 'memos/c.md', 'memos/x.md', 'memos/y.md'];

const BRAIN: V1Brain = {
  events: LOG,
  changes: [
    {
      id: 'c1',
      time: T0 + 20,
      client: 'laptop',
      message: 'update kettle',
      op: 'update',
      paths: ['memos/kettle.md'],
    },
    {
      id: 'c2',
      time: T0 + 250,
      client: 'laptop',
      message: `${storage.V1_CONFLICT_COPY_MESSAGE}memos/teapot.md`,
      op: null,
      paths: ['memos/teapot (copy).md'],
    },
  ],
  userMeta: { 'host.setting': 'kept as is' },
};

// -- Version 1 scores, from the version 1 rename rule written out again here

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const RENAMES = LOG.filter((e) => e.kind === 'rename');
const firstRename = (item: string, after: (t: number) => boolean): V1Event | undefined =>
  RENAMES.filter((r) => r.item === item && after(r.time)).sort(
    (a, b) => a.time - b.time || compare(a.id, b.id),
  )[0];

/** Where an event for `item` at `time` scored in version 1. */
function v1Resolve(item: string, time: number): string {
  let current = item;
  let next = firstRename(item, (t) => t >= time);
  while (next) {
    const at = next.time;
    current = next.to as string;
    next = firstRename(current, (t) => t > at);
  }
  return current;
}

/** The version 1 scores, keyed by final version 1 item. */
async function v1Scores(): Promise<Map<string, timescore.ItemScores<string>>> {
  const memory = storage.createMemoryStores({ now: () => NOW });
  const keyOf = new Map<string, string>();
  const fake = (key: string): string => {
    const id = names.derivedId('note', `v1-scores-test\0${key}`);
    keyOf.set(id, key);
    return id;
  };
  await memory.events.append(
    LOG.filter((e) => e.kind !== 'rename').map((e) => ({
      id: e.id,
      kind: e.kind as 'read' | 'edit' | 'mention',
      item: fake(v1Resolve(e.item, e.time)),
      time: e.time,
      client: e.client,
    })),
  );
  await storage.rebuildScores(memory.events, memory.scores);
  const out = new Map<string, timescore.ItemScores<string>>();
  for (const [id, scores] of await memory.scores.getAll()) out.set(keyOf.get(id) as string, scores);
  return out;
}

let dir: string;
const toClose: { close(): unknown }[] = [];
const keep = <T extends { close(): unknown }>(x: T): T => {
  toClose.push(x);
  return x;
};
const openDb = (name: string): Database => keep(open(join(dir, name)));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'somememos-v1-'));
});
afterEach(() => {
  for (const x of toClose.splice(0).reverse()) {
    try {
      x.close();
    } catch {
      // already closed
    }
  }
  rmSync(dir, { recursive: true, force: true });
});

function writeBrain(brain: V1Brain = BRAIN, withIndex = true): void {
  const events = open(join(dir, 'events.sqlite'));
  writeV1Events(events, brain);
  events.close();
  if (withIndex) {
    const index = open(join(dir, 'index.sqlite'));
    writeV1Index(index, [{ source: 'memos/kettle.md', key: 'tea cosy', display: 'Tea Cosy' }]);
    index.close();
  }
}

const openConverted = (v1: { paths: readonly string[] } | null = { paths: CURRENT }) =>
  keep(
    createSqliteStores({
      events: openDb('events.sqlite'),
      index: openDb('index.sqlite'),
      now: () => NOW,
      ...(v1 ? { v1 } : {}),
    }),
  );

const tableNames = (db: Database): string[] =>
  db
    .all<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`)
    .map((r) => r.name);

describe('converting a version 1 events.sqlite', () => {
  it('folds to the version 1 scores, note by note', async () => {
    writeBrain();
    const s = openConverted();
    const conversion = s.converted;
    expect(conversion).not.toBeNull();
    const idOf = (key: string): string => conversion?.ids[key] ?? storage.v1NoteId(key);

    await storage.rebuildScores(s.events, s.scores);
    const expected = new Map<string, timescore.ItemScores<string>>();
    for (const [key, scores] of await v1Scores()) expected.set(idOf(key), scores);
    expectScoresClose(await s.scores.getAll(), expected);

    // The cases spelled out: the rename at an event's own second, the
    // same-second pair (the smaller id applies), the swap.
    const events = (await s.events.readAfter(0)).filter((e) => e.kind !== 'name');
    const itemOf = (id: string) =>
      (events.find((e) => e.id === id) as storage.StoredEvent | undefined)?.item;
    expect(['e01', 'e02', 'e07', 'e08'].map(itemOf)).toEqual(
      Array(4).fill(idOf('memos/teapot.md')),
    );
    expect(itemOf('e10')).toBe(idOf('memos/c.md'));
    expect(itemOf('e11')).toBe(idOf('memos/y.md'));
    expect(itemOf('e12')).toBe(idOf('memos/x.md'));
    expect(itemOf('e05')).toBe(storage.v1NoteId('memos/gone.md'));
    expect(itemOf('e06')).toBe(storage.v1NoteId('tea cosy'));

    // Every event and change record names a note the converted table holds.
    await storage.refreshNames(s.events, s.names);
    const table = await storage.namesAt(s.names);
    for (const e of events as storage.StoredEvent[]) {
      expect(table.get(e.item)?.object, e.id).toBe('note');
    }
    for (const c of await s.events.changes()) {
      for (const n of [...c.notes, ...(c.conflictOf ? [c.conflictOf] : [])]) {
        expect(table.get(n)?.object, c.id).toBe('note');
      }
    }
  });

  it('makes a note for every event even when its history cannot be replayed whole', async () => {
    // d becomes a and c becomes d in one second, and c is read later; none
    // of it is current. Replaying history cannot place c's note at its first
    // name; it must exist all the same.
    writeBrain({
      events: [
        ev('s2', 'rename', 'notes/d.md', 0, 'memos/a.md'),
        ev('s3', 'read', 'memos/c.md', 2),
        ev('s1', 'rename', 'memos/c.md', 0, 'notes/d.md'),
      ],
    });
    const s = keep(
      createSqliteStores({
        events: openDb('events.sqlite'),
        index: openDb('index.sqlite'),
        now: () => NOW,
        v1: { paths: [] },
      }),
    );
    await storage.refreshNames(s.events, s.names);
    const table = await storage.namesAt(s.names);
    const events = (await s.events.readAfter(0)).filter(
      (e) => e.kind !== 'name',
    ) as storage.StoredEvent[];
    expect(events.map((e) => e.item)).toEqual([storage.v1NoteId('memos/c.md')]);
    expect(table.get(storage.v1NoteId('memos/c.md'))).toMatchObject({
      object: 'note',
      parent: null,
    });
  });

  it('keeps seqs, turns renames into name entries, maps change records, and keeps v1 tables', async () => {
    writeBrain();
    const s = openConverted();
    const conversion = s.converted as NonNullable<typeof s.converted>;
    expect(conversion.convertedAt).toBe(NOW);
    expect(conversion.report).toMatchObject({
      events: 13,
      changes: 2,
      conflictOf: 1,
      renames: { applied: 4, ignored: 1 },
      renamed: [],
    });
    expect(Object.keys(conversion.ids).sort()).toEqual([...CURRENT].sort());
    expect(conversion.contentLeftOut).toEqual([]);

    const log = await s.events.readAfter(0);
    // Every version 1 event keeps its seq; name entries follow the highest version 1 seq.
    const events = log.filter((e) => e.kind !== 'name');
    expect(events.map((e) => [e.id, e.seq])).toEqual(
      LOG.map((e, i) => [e.id, i + 1]).filter(([id]) => !String(id).startsWith('r')),
    );
    const nameEntries = log.filter((e): e is storage.StoredName => e.kind === 'name');
    expect(nameEntries.length).toBeGreaterThan(0);
    expect(Math.min(...nameEntries.map((n) => n.seq))).toBe(LOG.length + 1);
    for (const n of nameEntries) {
      expect(n).toMatchObject({
        state: 'pending',
        mutation: null,
        client: storage.V1_CONVERSION_CLIENT,
      });
    }
    // The dangling key keeps its display name from the old index.
    const cosy = nameEntries.filter((n) => n.record.id === storage.v1NoteId('tea cosy'));
    expect(cosy.at(-1)?.record).toMatchObject({ parent: null, name: 'Tea Cosy' });
    // The names replay to a table with every current path placed.
    await storage.refreshNames(s.events, s.names);
    const table = await storage.namesAt(s.names);
    for (const path of CURRENT) {
      expect(table.path(conversion.ids[path] as string)).toBe(path);
    }

    const changes = await s.events.changes();
    expect(changes.map((c) => [c.id, c.seq])).toEqual([
      ['c2', 2],
      ['c1', 1],
    ]);
    expect(changes[1]?.notes).toEqual([conversion.ids['memos/kettle.md']]);
    expect(changes[0]?.conflictOf).toBe(conversion.ids['memos/teapot.md']);
    expect(
      await s.events.changes({ note: conversion.ids['memos/kettle.md'] as string }),
    ).toHaveLength(1);

    expect(await s.meta.get('host.setting')).toBe('kept as is');
    expect(s.indexCreated).toBe(true);
    expect(s.storedV1Conversion()).toEqual(conversion);

    const db = openDb('events.sqlite');
    expect(tableNames(db)).toEqual(
      expect.arrayContaining([
        'v1_events',
        'v1_changes',
        'v1_change_paths',
        'events',
        'name_revisions',
      ]),
    );
    expect(db.get<{ n: number }>(`SELECT count(*) AS n FROM v1_events`)?.n).toBe(LOG.length);
    expect(
      db.get<{ value: string }>(`SELECT value FROM meta WHERE key = 'schema_version'`)?.value,
    ).toBe(String(EVENTS_SCHEMA_VERSION));
    // The old index is gone: its scores were by path.
    const index = openDb('index.sqlite');
    expect(index.get<{ n: number }>(`SELECT count(*) AS n FROM scores`)?.n).toBe(0);
  });

  it('is idempotent: a second open converts nothing and changes nothing', async () => {
    writeBrain();
    let s = openConverted();
    const first = s.converted;
    const lastSeq = await s.events.lastSeq();
    await s.notes.upsertNote({
      id: first?.ids['memos/kettle.md'] as string,
      path: 'memos/kettle.md',
      title: 'Kettle',
      contentHash: 'h',
      mtime: T0,
      role: 'memo',
      date: null,
    });
    s.close();

    s = openConverted(null);
    expect(s.converted).toBeNull();
    expect(s.indexCreated).toBe(false);
    expect(await s.notes.listNotes()).toHaveLength(1);
    expect(await s.events.lastSeq()).toBe(lastSeq);
    expect(s.storedV1Conversion()).toEqual(first);
    s.clearV1Conversion();
    expect(s.storedV1Conversion()).toBeUndefined();
  });

  it('is crash-safe: a conversion that fails part-way leaves version 1 as it was', async () => {
    writeBrain();
    const raw = openDb('events.sqlite');
    // A driver that fails on the very last write of the conversion.
    const failing: SqlDriver = {
      location: raw.location,
      get inTransaction() {
        return raw.inTransaction;
      },
      exec: (sql) => raw.exec(sql),
      prepare(sql) {
        const statement = raw.prepare(sql);
        return {
          run(params) {
            if (params?.key === 'v1_conversion') throw new Error('simulated crash');
            return statement.run(params);
          },
          get: (params) => statement.get(params),
          all: (params) => statement.all(params),
        };
      },
      transaction: (fn) => raw.transaction(() => fn()),
      close: () => raw.close(),
    };
    expect(() =>
      createSqliteStores({
        events: failing,
        index: openDb('index.sqlite'),
        now: () => NOW,
        v1: { paths: CURRENT },
      }),
    ).toThrow('simulated crash');
    expect(eventsSchemaVersion(raw)).toBe(1);
    expect(tableNames(raw)).not.toContain('v1_events');
    expect(
      raw.get<{ n: number }>(`SELECT count(*) AS n FROM events WHERE kind = 'rename'`)?.n,
    ).toBe(5);

    // Opening again converts.
    const s = openConverted();
    expect(s.converted?.report.events).toBe(13);
  });

  it('needs the current paths when the file has no content table, changing nothing', () => {
    writeBrain();
    expect(() => openConverted(null)).toThrow(storage.MigrationRequiredError);
    expect(() => openConverted(null)).toThrow(/current note paths/);
    const raw = openDb('events.sqlite');
    expect(eventsSchemaVersion(raw)).toBe(1);
    expect(() => createSqliteTextStore(raw)).toThrow(/open the stores first/);
  });

  it('calls a v1 input function only for a version 1 file', () => {
    let calls = 0;
    const v1 = () => {
      calls++;
      return { paths: CURRENT };
    };
    const s = keep(
      createSqliteStores({ events: openDb('new.sqlite'), index: openDb('i.sqlite'), v1 }),
    );
    expect(s.converted).toBeNull();
    expect(calls).toBe(0);
    writeBrain();
    keep(
      createSqliteStores({
        events: openDb('events.sqlite'),
        index: openDb('index.sqlite'),
        now: () => NOW,
        v1,
      }),
    );
    expect(calls).toBe(1);
  });

  it('places clashing current paths under new names and reports them', () => {
    writeBrain({
      events: [ev('e1', 'read', 'memos/Lamp.md', 0), ev('e2', 'read', 'memos/lamp.md', 1)],
    });
    const s = openConverted({ paths: ['memos/Lamp.md', 'memos/lamp.md'] });
    const renamed = s.converted?.report.renamed ?? [];
    expect(renamed).toHaveLength(1);
    expect(renamed[0]).toMatchObject({ from: 'memos/lamp.md', reason: 'name-taken' });
    expect(s.converted?.placedAt['memos/lamp.md']).toBe(renamed[0]?.to);
    expect(s.converted?.placedAt['memos/Lamp.md']).toBe('memos/Lamp.md');
  });

  it('converts the content table to stored form by note id (the web app)', async () => {
    writeBrain({
      ...BRAIN,
      content: [
        {
          path: 'memos/kettle.md',
          text: '# Kettle\n\nWarm the [[teapot]] under the [[Tea Cosy]].\n',
          mtime: T0 + 300,
        },
        { path: 'memos/teapot.md', text: '# Teapot\n', mtime: T0 + 200 },
        { path: 'memos/c.md', text: '# C\n', mtime: T0 + 400 },
        { path: 'memos/x.md', text: '# X\n', mtime: T0 + 500 },
        { path: 'memos/y.md', text: '# Y\n', mtime: T0 + 500 },
        { path: 'pictures/steam.png', text: 'not a note', mtime: T0 },
      ],
    });
    const s = openConverted(null);
    const conversion = s.converted as NonNullable<typeof s.converted>;
    expect(Object.keys(conversion.ids).sort()).toEqual([...CURRENT].sort());
    expect(conversion.contentLeftOut).toEqual(['pictures/steam.png']);

    const text = createSqliteTextStore(openDb('events.sqlite'), { now: () => NOW });
    const kettle = conversion.ids['memos/kettle.md'] as string;
    const teapot = conversion.ids['memos/teapot.md'] as string;
    const list = await text.list();
    expect(list.map((e) => e.id).sort()).toEqual(Object.values(conversion.ids).sort());
    // No hash until written again; the mtime is kept.
    expect(await text.stat(kettle)).toEqual({
      id: kettle,
      size: storage.utf8Length((await text.read(kettle)) as string),
      mtime: T0 + 300,
    });
    const stored = (await text.read(kettle)) as string;
    expect(stored).toContain(`id:${teapot}`);
    expect(stored).toContain(`id:${storage.v1NoteId('tea cosy')}`);
    expect(await text.read(teapot)).toBe('# Teapot\n');
    await text.write(teapot, '# Teapot\n');
    expect((await text.stat(teapot))?.hash).toBe(await storage.contentHash('# Teapot\n'));

    const raw = openDb('events.sqlite');
    expect(raw.get<{ n: number }>(`SELECT count(*) AS n FROM v1_content`)?.n).toBe(6);
  });
});

describe('openSqliteFiles on a version 1 brain', () => {
  it('copies events.sqlite to events.v1.sqlite before converting', async () => {
    writeBrain();
    const eventsPath = join(dir, 'events.sqlite');
    const s = keep(
      openSqliteFiles({
        eventsPath,
        indexPath: join(dir, 'index.sqlite'),
        now: () => NOW,
        v1: { paths: CURRENT },
      }),
    );
    expect(s.converted?.report.events).toBe(13);
    const backupPath = v1BackupPath(eventsPath);
    expect(backupPath).toBe(join(dir, 'events.v1.sqlite'));
    expect(existsSync(backupPath)).toBe(true);
    const backup = keep(open(backupPath));
    expect(eventsSchemaVersion(backup)).toBe(1);
    expect(backup.get<{ n: number }>(`SELECT count(*) AS n FROM events`)?.n).toBe(LOG.length);
    expect(await s.events.lastSeq()).toBeGreaterThan(LOG.length);
  });
});
