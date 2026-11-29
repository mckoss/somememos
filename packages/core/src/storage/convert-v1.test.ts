// The one-time conversion of a version 1 brain. The central property: the
// converted log folds to exactly the version 1 scores, note by note, through
// renames (same-second ones included), whatever order the log was in. All
// paths and text are invented.

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { NameTable } from '../names/table.js';
import { HALF_LIVES } from '../timescore/halfLives.js';
import type { ItemScores } from '../timescore/events.js';
import { EVENT_KINDS, type EventKind } from '../timescore/kinds.js';
import { combineAll, eventScore } from '../timescore/timescore.js';
import { expectScoresClose } from './conformance.testing.js';
import {
  V1_CONFLICT_COPY_MESSAGE,
  convertV1,
  v1NoteId,
  type ConvertV1Input,
  type V1Change,
  type V1LogEntry,
} from './convert-v1.js';
import { foldPending } from './fold.js';
import { createMemoryStores } from './memory.js';
import { refreshNames } from './names.js';

const NOW = 1_800_000_000;
/** Cases for the main property; `SOMEMEMOS_CONVERT_RUNS=5000` runs more. */
const RUNS = Number(
  (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env
    .SOMEMEMOS_CONVERT_RUNS ?? 1000,
);
const ITEMS = ['memos/a.md', 'memos/b.md', 'memos/c.md', 'some key', 'notes/d.md', 'Other Key'];

/**
 * Version 1 scoring, written from its rule (the 0.6 conformance model): an
 * event for `a` at `t` follows the rename of `a` with the earliest time >= t
 * (smallest id among renames of `a` at that second), then from the new name
 * the rename with the earliest time strictly after that one, and so on.
 */
function v1Scores(log: readonly V1LogEntry[], window = 0): Map<string, ItemScores<string>> {
  const renames = log.filter((e) => e.kind === 'rename');
  const lists = new Map<string, { kind: EventKind; time: number }[]>();
  for (const e of log) {
    if (e.kind === 'rename') continue;
    let item = e.item;
    let after = (r: V1LogEntry): boolean => r.time >= e.time;
    for (;;) {
      const next = renames
        .filter((r) => r.item === item && after(r))
        .sort((a, b) => a.time - b.time || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0];
      if (!next) break;
      item = next.to as string;
      const at = next.time;
      after = (r) => r.time > at;
    }
    lists.set(item, [...(lists.get(item) ?? []), { kind: e.kind, time: e.time }]);
  }
  const out = new Map<string, ItemScores<string>>();
  for (const [item, events] of lists) {
    const scores: ItemScores<string> = {};
    for (const [name, h] of Object.entries(HALF_LIVES)) {
      const byKind: Partial<Record<EventKind, number>> = {};
      for (const kind of EVENT_KINDS) {
        const times = events
          .filter((x) => x.kind === kind)
          .map((x) => x.time)
          .sort((a, b) => a - b);
        const kept: number[] = [];
        for (const t of times) {
          const last = kept.at(-1);
          if (window === 0 || last === undefined || t - last >= window) kept.push(t);
        }
        if (kept.length > 0) byKind[kind] = combineAll(kept.map((t) => eventScore(1, t, h)));
      }
      scores[name] = byKind;
    }
    out.set(item, scores);
  }
  return out;
}

type Draft =
  | { kind: EventKind; item: string; time: number }
  | { kind: 'rename'; item: string; to: string; time: number };

// A few seconds, so same-second renames, chains, swaps and events at a rename's second are common.
const timeArb = fc.oneof(
  fc.constantFrom(NOW - 7200, NOW - 3600, NOW - 3, NOW - 1),
  fc.integer({ min: NOW - 86_400, max: NOW - 1 }),
);
const draftArb: fc.Arbitrary<Draft> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constantFrom(...EVENT_KINDS),
      item: fc.constantFrom(...ITEMS),
      time: timeArb,
    }),
  },
  {
    weight: 2,
    arbitrary: fc
      .record({
        kind: fc.constant('rename' as const),
        item: fc.constantFrom(...ITEMS),
        to: fc.constantFrom(...ITEMS.filter((i) => i.endsWith('.md'))),
        time: timeArb,
      })
      .filter((r) => r.item !== r.to),
  },
);

const changeArb = fc.record({
  time: timeArb,
  paths: fc.subarray(
    ITEMS.filter((i) => i.endsWith('.md')),
    { minLength: 1 },
  ),
  conflictOf: fc.option(fc.constantFrom(...ITEMS.filter((i) => i.endsWith('.md'))), {
    nil: null,
  }),
});

const toLog = (drafts: readonly Draft[], seed: number): V1LogEntry[] =>
  drafts.map((d, i) => {
    // Ids in no relation to the order.
    const id = `v1-${(i * 7919 + seed) % 100_003}`;
    return d.kind === 'rename'
      ? { id, kind: 'rename', item: d.item, to: d.to, time: d.time, client: 'laptop' }
      : { id, kind: d.kind, item: d.item, time: d.time, client: 'laptop' };
  });

/** The converted brain, stored and folded in memory stores. */
async function load(input: ConvertV1Input, window = 0) {
  const result = convertV1(input);
  const stores = createMemoryStores({ now: () => NOW });
  await stores.events.append([...result.events, ...result.names]);
  await stores.events.appendChanges(result.changes);
  await foldPending(stores.events, stores.scores, { burstWindow: window });
  return { result, stores };
}

function shuffle<T>(list: readonly T[], seed: number): T[] {
  const out = [...list];
  let x = seed + 1;
  for (let i = out.length - 1; i > 0; i--) {
    x = (x * 1103515245 + 12345) % 2147483648;
    const j = x % (i + 1);
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

const tableDump = (t: NameTable) =>
  t.entries().map(({ seq: _seq, ...e }) => ({ ...e, path: t.path(e.id) }));

describe('convertV1', () => {
  it(
    'folds to the version 1 scores for every note, with renames, same-second ones included (property)',
    { timeout: 120_000 },
    async () => {
      let renamed = 0;
      await fc.assert(
        fc.asyncProperty(
          fc.array(draftArb, { maxLength: 40 }),
          fc.subarray(ITEMS.filter((i) => i.endsWith('.md'))),
          fc.integer({ min: 0, max: 1_000_000 }),
          fc.constantFrom(0, 3600),
          fc.array(changeArb, { maxLength: 4 }),
          async (drafts, current, seed, window, changeDrafts) => {
            const log = toLog(drafts, seed);
            renamed += log.filter((e) => e.kind === 'rename').length;
            const changes: V1Change[] = changeDrafts.map((c, i) => ({
              id: `ch-${i}`,
              time: c.time,
              client: 'laptop',
              message: c.conflictOf === null ? null : V1_CONFLICT_COPY_MESSAGE + c.conflictOf,
              op: null,
              paths: c.paths,
            }));
            const { result, stores } = await load(
              { log, changes, paths: current, now: NOW },
              window,
            );
            const v1 = v1Scores(log, window);
            // Each final version 1 item is one note, and the scores agree.
            const mapped = new Map<string, ItemScores<string>>();
            for (const [item, scores] of v1) {
              const id = result.idOf(item);
              expect(id).toBe(v1NoteId(item));
              expect(mapped.has(id)).toBe(false);
              mapped.set(id, scores);
            }
            expectScoresClose(await stores.scores.getAll(), mapped);

            // Every name entry applies, in order, to the table returned.
            const replayed = NameTable.fromRecords(result.names.map((e) => e.record));
            expect(tableDump(replayed)).toEqual(tableDump(result.table));
            const refreshed = await refreshNames(stores.events, stores.names);
            expect(refreshed.refused).toEqual([]);
            expect(tableDump(refreshed.table)).toEqual(tableDump(result.table));
            // Every current path is a placed note at its path; every other item is unplaced.
            for (const p of current) {
              expect(result.placedAt[p]).toBe(p);
              expect(result.table.lookupNote(p)).toBe(result.ids[p]);
              expect(result.ids[p]).toBe(result.idOf(p));
            }
            expect(result.table.notes().length).toBe(current.length);
            expect(result.report.renamed).toEqual([]);
            // Every event and change names a note the table knows, and every
            // final version 1 item is a note in it (placed or not).
            expect(result.events.length).toBe(log.filter((e) => e.kind !== 'rename').length);
            for (const e of result.events) expect(result.table.get(e.item)?.object).toBe('note');
            for (const ch of result.changes) {
              for (const n of ch.notes) expect(result.table.get(n)?.object).toBe('note');
              if (ch.conflictOf != null) {
                expect(result.table.get(ch.conflictOf)?.object).toBe('note');
              }
            }
            for (const item of v1.keys()) {
              expect(result.table.get(v1NoteId(item))?.object).toBe('note');
            }
            expect(result.report.notes).toBe(result.report.placed + result.report.unplaced);
            expect(result.table.notes().length + result.table.unplacedNotes().length).toBe(
              result.report.notes,
            );
            // Converting the same data in another order gives the same notes and names.
            const again = convertV1({
              log: shuffle(log, seed),
              changes,
              paths: shuffle(current, seed),
              now: NOW,
            });
            expect(again.names).toEqual(result.names);
            expect(again.ids).toEqual(result.ids);
            expect(new Map(again.events.map((e) => [e.id, e.item]))).toEqual(
              new Map(result.events.map((e) => [e.id, e.item])),
            );
          },
        ),
        { numRuns: RUNS },
      );
      expect(renamed).toBeGreaterThan(0);
    },
  );

  it('treats renames in one second as simultaneous: a swap, and a chain that does not continue', async () => {
    const T = NOW - 100;
    const log: V1LogEntry[] = [
      { id: 'e1', kind: 'read', item: 'memos/a.md', time: T - 10, client: 'c' },
      { id: 'e2', kind: 'edit', item: 'memos/b.md', time: T - 5, client: 'c' },
      { id: 'e3', kind: 'read', item: 'memos/c.md', time: T, client: 'c' },
      // a and b swap in one second; c has two renames in that second, and
      // the one with the smaller id (c→d) is the one that applies.
      { id: 'r1', kind: 'rename', item: 'memos/a.md', to: 'memos/b.md', time: T, client: 'c' },
      { id: 'r2', kind: 'rename', item: 'memos/b.md', to: 'memos/a.md', time: T, client: 'c' },
      { id: 'r3', kind: 'rename', item: 'memos/c.md', to: 'memos/d.md', time: T, client: 'c' },
      { id: 'r4', kind: 'rename', item: 'memos/c.md', to: 'memos/e.md', time: T, client: 'c' },
      { id: 'e4', kind: 'read', item: 'memos/a.md', time: T + 1, client: 'c' },
    ];
    const current = ['memos/a.md', 'memos/b.md', 'memos/d.md'];
    const { result, stores } = await load({ log, paths: current, now: NOW });
    // a's read went to b, b's edit to a; c's read (at the rename's second) to d.
    const byId = await stores.scores.getAll();
    expect(byId.get(result.ids['memos/b.md'] as string)?.day?.read).toBeDefined();
    expect(byId.get(result.ids['memos/b.md'] as string)?.day?.edit).toBeUndefined();
    expect(byId.get(result.ids['memos/a.md'] as string)?.day?.edit).toBeDefined();
    expect(byId.get(result.ids['memos/d.md'] as string)?.day?.read).toBeDefined();
    expect(result.events.find((e) => e.id === 'e4')?.item).toBe(result.ids['memos/a.md']);
    expect(result.report.renames).toEqual({ applied: 3, ignored: 1 });
    // The swap cannot be history in a table that keeps names unique; the end state is right.
    expect(result.table.path(result.ids['memos/a.md'] as string)).toBe('memos/a.md');
    expect(result.table.path(result.ids['memos/b.md'] as string)).toBe('memos/b.md');
    expectScoresClose(byId, new Map([...v1Scores(log)].map(([k, v]) => [v1NoteId(k), v])));
  });

  it('creates a note whose first place is still taken in its second, so its events have a note', async () => {
    // d becomes a and c becomes d in one second (c's rename replayed first,
    // while d is still taken, so it is skipped); c is read later. In history
    // c's note would start at memos/c.md, which the note renamed from c (now
    // d) never left. Nothing is current, so the final state places
    // nothing: c's note must still exist, unplaced.
    const T = NOW - 3;
    const log: V1LogEntry[] = [
      { id: 'r2', kind: 'rename', item: 'notes/d.md', to: 'memos/a.md', time: T, client: 'c' },
      { id: 'e1', kind: 'read', item: 'memos/c.md', time: T + 2, client: 'c' },
      { id: 'r1', kind: 'rename', item: 'memos/c.md', to: 'notes/d.md', time: T, client: 'c' },
    ];
    const { result, stores } = await load({ log, paths: [], now: NOW });
    const c = result.idOf('memos/c.md');
    expect(result.events.map((e) => e.item)).toEqual([c]);
    expect(result.table.get(c)).toMatchObject({ object: 'note', parent: null, name: 'c' });
    expect(result.report).toMatchObject({ notes: 3, placed: 0, unplaced: 3 });
    expectScoresClose(
      await stores.scores.getAll(),
      new Map([...v1Scores(log)].map(([k, v]) => [v1NoteId(k), v])),
    );
  });

  it('carries a dangling key over to the note made from it, and keeps a dangling one unplaced', async () => {
    const log: V1LogEntry[] = [
      { id: 'm1', kind: 'mention', item: 'garden plan', time: NOW - 500, client: 'c' },
      {
        id: 'r1',
        kind: 'rename',
        item: 'garden plan',
        to: 'memos/Garden Plan.md',
        time: NOW - 400,
        client: 'c',
      },
      { id: 'e1', kind: 'edit', item: 'memos/Garden Plan.md', time: NOW - 300, client: 'c' },
      { id: 'm2', kind: 'mention', item: 'compost', time: NOW - 200, client: 'c' },
    ];
    const texts = new Map([
      [
        'memos/Garden Plan.md',
        '# Garden plan\n\nSee [[Compost|the heap]] and [[private/Diary]].\n',
      ],
      ['memos/Index.md', '[[garden plan#Beds]] and [[Nowhere Yet]] and `[[not a link]]`.\n'],
    ]);
    const { result } = await load({
      log,
      paths: ['memos/Garden Plan.md', 'memos/Index.md'],
      texts,
      danglingNames: new Map([['compost', 'Compost']]),
      keepTarget: (target) => target.startsWith('private/'),
      now: NOW,
    });
    const garden = result.ids['memos/Garden Plan.md'] as string;
    const compost = result.idOf('compost');
    expect(result.idOf('garden plan', NOW - 600)).toBe(garden);
    expect(result.idOf('garden plan')).toBe(v1NoteId('garden plan'));
    expect(result.events.map((e) => e.item)).toEqual([garden, garden, compost]);
    expect(result.table.get(compost)).toMatchObject({ parent: null, name: 'Compost' });
    expect(result.stored[garden]).toBe(
      `# Garden plan\n\nSee [[id:${compost}|the heap]] and [[private/Diary]].\n`,
    );
    const nowhere = result.table.danglingByKey('nowhere yet')[0] as string;
    expect(result.stored[result.ids['memos/Index.md'] as string]).toBe(
      `[[id:${garden}#Beds]] and [[id:${nowhere}]] and \`[[not a link]]\`.\n`,
    );
    expect(nowhere).toBe(v1NoteId('nowhere yet'));
    expect(result.report.danglingCreated).toBe(1);
    // History: created unplaced, then given its folder when the note was made.
    const history = result.names.filter((e) => e.record.id === garden).map((e) => e.record.op);
    expect(history).toEqual(['create', 'create']);
    expect(result.names.find((e) => e.record.id === garden)?.record.parent).toBeNull();
  });

  it('maps change records, and parses the original of a conflict copy', async () => {
    const changes: V1Change[] = [
      {
        id: 'c1',
        time: NOW - 50,
        client: 'c',
        message: 'update both',
        op: 'update',
        paths: ['memos/a.md', 'memos/b.md'],
      },
      {
        id: 'c2',
        time: NOW - 40,
        client: 'phone',
        message: `${V1_CONFLICT_COPY_MESSAGE}memos/a.md`,
        op: null,
        paths: ['memos/a.conflict-phone-2027-01-15.md'],
      },
    ];
    const log: V1LogEntry[] = [
      {
        id: 'r',
        kind: 'rename',
        item: 'memos/a.md',
        to: 'memos/z.md',
        time: NOW - 30,
        client: 'c',
      },
    ];
    const { result, stores } = await load({
      log,
      changes,
      paths: ['memos/z.md', 'memos/b.md', 'memos/a.conflict-phone-2027-01-15.md'],
      now: NOW,
    });
    const z = result.ids['memos/z.md'] as string;
    expect(result.changes[0]?.notes).toEqual([z, result.ids['memos/b.md']]);
    expect(result.changes[1]).toMatchObject({
      conflictOf: z,
      notes: [result.ids['memos/a.conflict-phone-2027-01-15.md']],
    });
    expect(result.report.conflictOf).toBe(1);
    expect((await stores.events.changes({ note: z })).map((c) => c.id)).toEqual(['c1']);
    // a was renamed to z: one note, its history following the rename.
    expect(
      result.names.filter((e) => e.record.id === z).map((e) => [e.record.op, e.record.name]),
    ).toEqual([
      ['create', 'a'],
      ['rename', 'z'],
    ]);
  });

  it('renames what version 2 cannot place, and says so', async () => {
    const paths = [
      'memos/Tea.md',
      'memos/tea.md',
      'a/x.md',
      'a/x.md/inner.md',
      'memos/time: 10.md',
      'memos/Shout.MD',
    ];
    const { result } = await load({ log: [], paths, now: NOW });
    const date = new Date(NOW * 1000).toISOString().slice(0, 10);
    expect(
      Object.fromEntries(result.report.renamed.map((r) => [r.from, [r.to, r.reason]])),
    ).toEqual({
      'memos/tea.md': [`memos/tea.conflict-migration-${date}.md`, 'name-taken'],
      'a/x.md/inner.md': ['a/x.md-folder/inner.md', 'folder-clash'],
      'memos/time: 10.md': ['memos/time- 10.md', 'invalid-name'],
      'memos/Shout.MD': ['memos/Shout.md', 'extension'],
    });
    for (const p of paths) {
      expect(result.table.lookupNote(result.placedAt[p] as string)).toBe(result.ids[p]);
    }
    expect(new Set(Object.values(result.ids)).size).toBe(paths.length);
  });

  it('makes a deleted note an unplaced one that keeps its name', async () => {
    const log: V1LogEntry[] = [
      { id: 'e', kind: 'edit', item: 'old/Gone.md', time: NOW - 10, client: 'c' },
    ];
    const { result } = await load({ log, paths: [], now: NOW });
    const gone = result.idOf('old/Gone.md');
    expect(result.table.get(gone)).toMatchObject({ parent: null, name: 'Gone' });
    expect(result.names.map((e) => e.record.op)).toEqual(['create', 'create', 'delete']);
    expect(result.report).toMatchObject({ notes: 1, placed: 0, unplaced: 1, folders: 1 });
  });
});
