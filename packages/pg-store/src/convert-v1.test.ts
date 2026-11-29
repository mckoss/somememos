// Converting a format 1 brain in place (./convert-v1.ts). The fixture is
// written with the version 1 shapes: the database is migrated to schema 5
// only (the shipped SQL of migrations 1 to 5, in ./schema.ts), filled with
// raw version 1 rows, then migrated to 6 and converted. All data is invented.

import { names, storage, timescore } from '@somememos/core';
import { expectScoresClose, modelScores } from '@somememos/core/testing/storage';
import type pg from 'pg';
import { beforeAll, expect, it } from 'vitest';
import { convertBrainV1, mapNoteVersions } from './convert-v1.js';
import { query } from './db.js';
import { migrate } from './migrate.js';
import { MIGRATIONS } from './schema.js';
import { createPgStores, createPgTextStore } from './stores.js';
import {
  describePg,
  newBrainId,
  newSchemaName,
  poolFor,
  snapshotBrain,
  warnIfSkipped,
} from './test-db.testing.js';

warnIfSkipped();

const NOW = 1_800_000_000;
const T = NOW - 30 * 86_400;

// -- The version 1 brain

interface V1Event {
  id: string;
  kind: 'read' | 'edit' | 'mention' | 'rename';
  item: string;
  to?: string;
  time: number;
}

/**
 * The log: a note renamed (lamp → lantern), a same-second chain (a → b and
 * b → c at one second, which moves a's history to b and b's to c), a dangling
 * key that became a note (cobalt idea), one that stayed dangling (ember
 * plan), a deleted note (old), and events after a rename that stay with the
 * old path's next note.
 */
const LOG: V1Event[] = [
  { id: 'e01', kind: 'edit', item: 'memos/lamp.md', time: T },
  { id: 'e02', kind: 'read', item: 'memos/lamp.md', time: T + 100 },
  { id: 'e03', kind: 'mention', item: 'ember plan', time: T + 200 },
  { id: 'e04', kind: 'mention', item: 'cobalt idea', time: T + 300 },
  { id: 'e05', kind: 'edit', item: 'memos/harbor.md', time: T + 400 },
  { id: 'r01', kind: 'rename', item: 'memos/lamp.md', to: 'memos/lantern.md', time: T + 500 },
  { id: 'e06', kind: 'read', item: 'memos/lantern.md', time: T + 600 },
  { id: 'e07', kind: 'edit', item: 'memos/a.md', time: T + 700 },
  { id: 'e08', kind: 'edit', item: 'memos/b.md', time: T + 800 },
  { id: 'r02', kind: 'rename', item: 'memos/a.md', to: 'memos/b.md', time: T + 900 },
  { id: 'r03', kind: 'rename', item: 'memos/b.md', to: 'memos/c.md', time: T + 900 },
  { id: 'e09', kind: 'read', item: 'memos/b.md', time: T + 1000 },
  { id: 'e10', kind: 'edit', item: 'memos/old.md', time: T + 1100 },
  { id: 'r04', kind: 'rename', item: 'cobalt idea', to: 'memos/cobalt idea.md', time: T + 1200 },
  { id: 'e11', kind: 'edit', item: 'memos/cobalt idea.md', time: T + 1200 },
  { id: 'e12', kind: 'read', item: 'memos/lamp.md', time: T + 1300 }, // after the rename: a new lamp
  { id: 'e13', kind: 'mention', item: 'ember plan', time: T + 1400 },
  { id: 'e14', kind: 'read', item: 'memos/harbor.md', time: T + 1400 },
  { id: 'e15', kind: 'read', item: 'diary/2027/01/2027-01-15.md', time: T + 1500 },
];

const TEXTS: Record<string, string> = {
  'memos/harbor.md': '# Harbor\n\nSee [[lantern]] and [[Ember Plan]].\n',
  'memos/lantern.md': '# Lantern\n\nBack to [[harbor]].\n',
  'memos/b.md': '# B\n\nWas a.\n',
  'memos/c.md': '# C\n\nWas b.\n',
  'memos/cobalt idea.md': '# Cobalt idea\n\nPlanted from [[2027-01-15]].\n',
  'diary/2027/01/2027-01-15.md': 'Planted [[cobalt idea]] today.\n',
};

const CHANGES = [
  {
    id: 'c1',
    time: T + 400,
    message: 'update harbor notes',
    op: 'update',
    paths: ['memos/harbor.md'],
  },
  {
    id: 'c2',
    time: T + 500,
    message: null,
    op: null,
    paths: ['memos/lamp.md', 'memos/lantern.md'],
  },
  {
    id: 'c3',
    time: T + 1600,
    message: `${storage.V1_CONFLICT_COPY_MESSAGE}memos/harbor.md`,
    op: null,
    paths: ['memos/harbor.conflict-phone-2027-01-15.md'],
  },
];

/** The version 1 rename rule, written out again from PLAN.md (not core's code). */
function v1Resolve(item: string, time: number): string {
  const renames = LOG.filter((e) => e.kind === 'rename').sort(
    (a, b) => a.time - b.time || (a.id < b.id ? -1 : 1),
  );
  let current = item;
  let next = renames.find((r) => r.item === current && r.time >= time);
  while (next) {
    const at: number = next.time;
    current = next.to as string;
    next = renames.find((r) => r.item === current && r.time > at);
  }
  return current;
}

/**
 * A log whose replayed history cannot place one note at its first name: d
 * becomes a and c becomes d in one second, and c is read later. Nothing of
 * it is current. Every event must still name a note the table holds.
 */
const SWAP_LOG: V1Event[] = [
  { id: 's2', kind: 'rename', item: 'notes/d.md', to: 'memos/a.md', time: T },
  { id: 's3', kind: 'read', item: 'memos/c.md', time: T + 2 },
  { id: 's1', kind: 'rename', item: 'memos/c.md', to: 'notes/d.md', time: T },
];

interface V1Fixture {
  readonly log: readonly V1Event[];
  readonly changes: typeof CHANGES;
  readonly texts: Readonly<Record<string, string>>;
}
const FIXTURE: V1Fixture = { log: LOG, changes: CHANGES, texts: TEXTS };

/** Writes a version 1 brain with raw SQL in the version 1 shapes. */
async function writeV1Brain(
  pool: pg.Pool,
  brainId: string,
  { log: LOG, changes: CHANGES, texts: TEXTS }: V1Fixture = FIXTURE,
): Promise<void> {
  const q = (text: string, values: unknown[] = []) => query(pool, text, values);
  await q(
    `INSERT INTO brains (brain_id, created_at, event_seq, change_seq, mutation_seq)
     VALUES ($1, $2, $3, $4, 200)`,
    [brainId, T, LOG.length, CHANGES.length],
  );
  await q(
    `INSERT INTO index_state (brain_id, fold_cursor, half_lives) VALUES ($1, 3, '{"day":86400}')`,
    [brainId],
  );
  for (const [i, e] of LOG.entries()) {
    await q(
      `INSERT INTO events (brain_id, seq, id, kind, item, time, client, target, mutation)
       VALUES ($1, $2, $3, $4, $5, $6, 'phone', $7, $8)`,
      [brainId, i + 1, e.id, e.kind, e.item, e.time, e.to ?? null, 10 + i],
    );
  }
  for (const [i, c] of CHANGES.entries()) {
    await q(
      `INSERT INTO changes (brain_id, seq, id, time, client, message, op, mutation)
       VALUES ($1, $2, $3, $4, 'phone', $5, $6, $7)`,
      [brainId, i + 1, c.id, c.time, c.message, c.op, 50 + i],
    );
    for (const path of c.paths) {
      await q(`INSERT INTO change_paths (brain_id, change_seq, path) VALUES ($1, $2, $3)`, [
        brainId,
        i + 1,
        path,
      ]);
    }
  }
  for (const [path, text] of Object.entries(TEXTS)) {
    await q(
      `INSERT INTO content (brain_id, path, text, size, mtime, hash) VALUES ($1, $2, $3, $4, $5, $6)`,
      [brainId, path, text, storage.utf8Length(text), T + 1700, await storage.contentHash(text)],
    );
  }
  const versions: [number, string, string | null, string | null, string][] = [
    [100, 'memos/lamp.md', 'h1', null, 'g1'],
    [101, 'memos/lamp.md', null, 'memos/lantern.md', 'g2'],
    [101, 'memos/lantern.md', 'h1', null, 'g2'],
    [102, 'memos/lantern.md', 'h2', null, 'g3'],
    [103, 'memos/old.md', 'h3', null, 'g4'],
    [104, 'memos/old.md', null, null, 'g5'],
    [105, 'memos/harbor.md', 'h4', null, 'g6'],
    [106, 'memos/lamp.md', 'h5', null, 'g7'], // a new note at the old path
  ];
  for (const [mutation, path, hash, renamedTo, commit] of versions) {
    await q(
      `INSERT INTO note_versions (brain_id, mutation, path, hash, renamed_to, commit)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [brainId, mutation, path, hash, renamedTo, commit],
    );
  }
  // The old index: a note, a dangling link with its display form, a score.
  await q(
    `INSERT INTO notes (brain_id, path, title, content_hash, mtime, role, date)
     VALUES ($1, 'memos/harbor.md', 'Harbor', 'x', $2, 'memo', NULL)`,
    [brainId, T],
  );
  await q(
    `INSERT INTO links (brain_id, source, target, dangling, display)
     VALUES ($1, 'memos/harbor.md', 'ember plan', true, 'Ember Plan')`,
    [brainId],
  );
  await q(
    `INSERT INTO scores (brain_id, item, kind, half_life, log_score)
     VALUES ($1, 'memos/harbor.md', 'edit', 'day', 1)`,
    [brainId],
  );
}

let pool: pg.Pool;
const brain = newBrainId('v1');
const other = newBrainId('v1-other');
const swap = newBrainId('v1-swap');

describePg('converting a version 1 brain', () => {
  beforeAll(async () => {
    pool = await poolFor(newSchemaName());
    await migrate(
      pool,
      MIGRATIONS.filter((m) => m.version <= 5),
    );
    await writeV1Brain(pool, brain);
    await writeV1Brain(pool, other);
    await writeV1Brain(pool, swap, { log: SWAP_LOG, changes: [], texts: {} });
    expect(
      (
        await migrate(
          pool,
          MIGRATIONS.filter((m) => m.version <= 6),
        )
      ).applied,
    ).toEqual([6]);
    await migrate(pool); // and the later ones
  }, 60_000);

  it('marks existing brains as format 1, which the stores refuse', async () => {
    const { rows } = await query<{ brain_id: string; log_format: number }>(
      pool,
      `SELECT brain_id, log_format FROM brains ORDER BY brain_id`,
    );
    expect(rows.map((r) => r.log_format)).toEqual([1, 1, 1]);
    await expect(createPgStores({ pool, brainId: brain, now: () => NOW })).rejects.toThrow(
      storage.MigrationRequiredError,
    );
    // Derived data is gone for every brain; the display form was kept for the conversion.
    expect((await query(pool, `SELECT 1 FROM scores`)).rowCount).toBe(0);
    expect(
      (await query(pool, `SELECT display FROM v1_dangling_names WHERE brain_id = $1`, [brain]))
        .rows,
    ).toEqual([{ display: 'Ember Plan' }]);
    // A brain made after the migration is format 2.
    const fresh = newBrainId('v2');
    const s = await createPgStores({ pool, brainId: fresh, now: () => NOW });
    await s.close();
    expect(
      (await query(pool, `SELECT log_format FROM brains WHERE brain_id = $1`, [fresh])).rows,
    ).toEqual([{ log_format: 2 }]);
  });

  it('rolls a failed conversion back whole, so a retry starts over', async () => {
    const before = await snapshotBrain(pool, brain);
    await pool.query(`CREATE FUNCTION fail_once() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'disk full (invented)'; END $$`);
    await pool.query(
      `CREATE TRIGGER fail_once BEFORE INSERT ON content FOR EACH ROW EXECUTE FUNCTION fail_once()`,
    );
    try {
      await expect(convertBrainV1(pool, brain, { now: NOW })).rejects.toThrow(/disk full/);
    } finally {
      await pool.query(`DROP TRIGGER fail_once ON content`);
      await pool.query(`DROP FUNCTION fail_once()`);
    }
    expect(await snapshotBrain(pool, brain)).toBe(before);
  });

  it(
    'converts in place: scores fold to the version 1 scores, path mapped to id',
    { timeout: 60_000 },
    async () => {
      const otherBefore = await snapshotBrain(pool, other);
      // Two at once: one converts, the other waits on the lock and finds it done.
      const [first, second] = await Promise.all([
        convertBrainV1(pool, brain, { now: NOW }),
        convertBrainV1(pool, brain, { now: NOW }),
      ]);
      const results = [first, second];
      expect(results.filter((r) => r.converted)).toHaveLength(1);
      const r = results.find((x) => x.converted);
      if (!r?.converted) throw new Error('not converted');
      expect(await snapshotBrain(pool, other)).toBe(otherBefore);

      const ids = r.ids;
      const H = ids['memos/harbor.md'] as string;
      const L = ids['memos/lantern.md'] as string;
      expect(L).toBe(storage.v1NoteId('memos/lantern.md'));
      expect(r.report).toMatchObject({
        events: LOG.length - 4,
        changes: CHANGES.length,
        conflictOf: 1,
        renames: { applied: 4, ignored: 0 },
        renamed: [],
      });

      const s = await createPgStores({ pool, brainId: brain, now: () => NOW });
      try {
        // The log: events in order with their numbers, then the name entries, accepted.
        const log = await s.events.readAfter(0);
        expect(log.map((e) => e.seq)).toEqual(log.map((_, i) => i + 1));
        const events = log.filter((e) => e.kind !== 'name') as storage.StoredEvent[];
        const v1Events = LOG.filter((e) => e.kind !== 'rename');
        expect(events.map((e) => e.id)).toEqual(v1Events.map((e) => e.id));
        for (const [i, e] of events.entries()) {
          const v1 = v1Events[i] as V1Event;
          expect(e.item, e.id).toBe(storage.v1NoteId(v1Resolve(v1.item, v1.time)));
        }
        const { rows: numbered } = await query<{ id: string; mutation: number }>(
          pool,
          `SELECT id, mutation FROM events WHERE brain_id = $1 AND kind <> 'name' ORDER BY seq`,
          [brain],
        );
        expect(numbered.map((x) => x.mutation)).toEqual(v1Events.map((e) => 10 + LOG.indexOf(e)));
        const named = await s.events.names();
        expect(named).toHaveLength(r.names.length);
        expect(named.every((n) => n.state === 'accepted')).toBe(true);
        expect(named.map((n) => n.mutation)).toEqual(named.map((_, i) => 201 + i));
        expect(r.nameMutations).toEqual({ first: 201, last: 200 + r.names.length });
        expect(await s.events.lastSeq()).toBe(events.length + named.length);
        expect(await s.events.countByKind()).toMatchObject({ name: named.length });

        // The name table the server replays (accepted entries by mutation).
        const table = new names.NameTable();
        for (const n of named) expect(table.apply(n.record, n.mutation as number).ok).toBe(true);
        for (const path of Object.keys(TEXTS)) expect(table.path(ids[path] as string)).toBe(path);
        // Every event and change record names a note the table holds.
        for (const e of events) expect(table.get(e.item)?.object, e.id).toBe('note');
        for (const c of await s.events.changes()) {
          for (const n of [...c.notes, ...(c.conflictOf ? [c.conflictOf] : [])]) {
            expect(table.get(n)?.object, c.id).toBe('note');
          }
        }
        expect(table.path(storage.v1NoteId('ember plan'))).toBeNull();
        expect(table.path(storage.v1NoteId('memos/old.md'))).toBeNull();

        // Scores: exactly the version 1 scores, with each path mapped to its id.
        const model = LOG.filter((e) => e.kind !== 'rename').map((e, i): storage.LogEntry => ({
          seq: i + 1,
          id: e.id,
          kind: e.kind as timescore.EventKind,
          item: storage.v1NoteId(v1Resolve(e.item, e.time)),
          time: e.time,
          client: 'phone',
        }));
        await storage.foldPending(s.events, s.scores);
        expectScoresClose(await s.scores.getAll(), modelScores(model));
        await storage.rebuildScores(s.events, s.scores, { burstWindow: 600 });
        expectScoresClose(await s.scores.getAll(), modelScores(model, timescore.HALF_LIVES, 600));
        // Only history moved: lamp's early events are lantern's; the later read is a new lamp's.
        expect((await s.scores.getItem(L))?.day).toMatchObject({ edit: expect.any(Number) });
        expect([...(await s.scores.getAll()).keys()]).toContain(storage.v1NoteId('memos/lamp.md'));

        // Change records: notes by id, the conflict copy's original.
        const changes = await s.events.changes();
        expect(changes.map((c) => [c.id, c.seq])).toEqual([
          ['c3', 3],
          ['c2', 2],
          ['c1', 1],
        ]);
        expect(changes[0]?.conflictOf).toBe(H);
        expect(changes[1]?.notes).toEqual([L].sort());
        expect((await s.events.changes({ note: H })).map((c) => c.id)).toEqual(['c1']);

        // Text: the stored form, by id.
        const text = await createPgTextStore({ pool, brainId: brain, now: () => NOW });
        const stored = await text.read(H);
        expect(stored).toBe(r.stored[H]);
        expect(stored).toContain(`[[id:${L}`);
        expect(stored).not.toContain('[[lantern]]');
        expect(stored).toContain(`id:${storage.v1NoteId('ember plan')}`);
        expect((await text.list()).map((e) => e.id).sort()).toEqual(
          Object.keys(TEXTS)
            .map((p) => ids[p] as string)
            .sort(),
        );
        expect((await text.stat(H))?.mtime).toBe(T + 1700);

        // Note versions by id; the rename is no longer a version.
        const { rows: versions } = await query(
          pool,
          `SELECT mutation, note, hash, commit FROM note_versions WHERE brain_id = $1 ORDER BY mutation`,
          [brain],
        );
        const lamp = storage.v1NoteId('memos/lamp.md');
        const old = storage.v1NoteId('memos/old.md');
        expect(versions).toEqual([
          { mutation: 100, note: L, hash: 'h1', commit: 'g1' },
          { mutation: 102, note: L, hash: 'h2', commit: 'g3' },
          { mutation: 103, note: old, hash: 'h3', commit: 'g4' },
          { mutation: 104, note: old, hash: null, commit: 'g5' },
          { mutation: 105, note: H, hash: 'h4', commit: 'g6' },
          { mutation: 106, note: lamp, hash: 'h5', commit: 'g7' },
        ]);

        // Nothing of version 1 is left for this brain; derived data starts over.
        for (const table of [
          'change_paths',
          'content_v1',
          'note_versions_v1',
          'v1_dangling_names',
        ]) {
          const n = await query(pool, `SELECT 1 FROM ${table} WHERE brain_id = $1`, [brain]);
          expect(n.rowCount, table).toBe(0);
        }
        expect(await s.notes.listNotes()).toEqual([]);
      } finally {
        await s.close();
      }

      // Idempotent.
      const after = await snapshotBrain(pool, brain);
      expect(await convertBrainV1(pool, brain, { now: NOW + 5 })).toEqual({ converted: false });
      expect(await snapshotBrain(pool, brain)).toBe(after);
      await expect(convertBrainV1(pool, 'no such brain', { now: NOW })).rejects.toThrow(RangeError);
    },
  );

  it('converts a brain whose text lives elsewhere, from the paths and texts given', async () => {
    const r = await convertBrainV1(pool, other, {
      now: NOW,
      paths: ['memos/harbor.md', 'memos/lantern.md'],
      texts: new Map([['memos/harbor.md', 'Only [[lantern]] now.\n']]),
      stampNames: false,
    });
    if (!r.converted) throw new Error('not converted');
    expect(r.nameMutations).toBeNull();
    const L = r.ids['memos/lantern.md'] as string;
    expect(r.stored[r.ids['memos/harbor.md'] as string]).toMatch(
      new RegExp(`^Only \\[\\[id:${L}[^\\]]*\\]\\] now\\.\\n$`),
    );
    const s = await createPgStores({ pool, brainId: other, now: () => NOW });
    try {
      expect((await s.events.names()).every((n) => n.state === 'pending')).toBe(true);
      expect(r.table.path(storage.v1NoteId('memos/b.md'))).toBeNull();
    } finally {
      await s.close();
    }
    // Only notes it has text for are written to the text store (here, the one given).
    const text = await createPgTextStore({ pool, brainId: other });
    expect((await text.list()).map((e) => e.id)).toEqual([r.ids['memos/harbor.md']]);
  });
});

describePg('converting a version 1 brain whose history cannot be replayed whole', () => {
  it('still makes a note for every event', async () => {
    const r = await convertBrainV1(pool, swap, { now: NOW, paths: [], texts: new Map() });
    if (!r.converted) throw new Error('not converted');
    const s = await createPgStores({ pool, brainId: swap, now: () => NOW });
    try {
      const named = await s.events.names();
      const table = new names.NameTable();
      for (const n of named) expect(table.apply(n.record, n.mutation as number).ok).toBe(true);
      const events = (await s.events.readAfter(0)).filter(
        (e) => e.kind !== 'name',
      ) as storage.StoredEvent[];
      expect(events.map((e) => e.item)).toEqual([storage.v1NoteId('memos/c.md')]);
      for (const e of events) expect(table.get(e.item)).toMatchObject({ object: 'note' });
      expect(r.report).toMatchObject({ notes: 3, placed: 0, unplaced: 3 });
    } finally {
      await s.close();
    }
  });
});

it('maps note versions through renames, newest first', () => {
  const idOf = (path: string) => `id(${path})`;
  expect(
    mapNoteVersions(
      [
        { mutation: 1, path: 'x', hash: 'a', renamed_to: null, commit: 'c1' },
        { mutation: 2, path: 'x', hash: null, renamed_to: 'y', commit: 'c2' },
        { mutation: 2, path: 'y', hash: 'b', renamed_to: null, commit: 'c2' },
        { mutation: 3, path: 'y', hash: null, renamed_to: 'x', commit: 'c3' },
        { mutation: 3, path: 'x', hash: 'b', renamed_to: null, commit: 'c3' },
        { mutation: 4, path: 'y', hash: 'c', renamed_to: null, commit: 'c4' },
      ],
      idOf,
    ),
  ).toEqual([
    // x's first version, its rename to y with new text, and back with none.
    { mutation: 1, note: 'id(x)', hash: 'a', commit: 'c1' },
    { mutation: 2, note: 'id(x)', hash: 'b', commit: 'c2' },
    { mutation: 4, note: 'id(y)', hash: 'c', commit: 'c4' },
  ]);
});
