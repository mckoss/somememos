// The storage conformance suite, version 2 (keyed by permanent id). Every
// implementation of the storage interfaces runs it: memory (core), SQLite
// (@somememos/sqlite-store, with the node:sqlite driver and the WebAssembly
// driver in a browser), and Postgres (@somememos/pg-store).
//
//   import { describeStorageConformance } from '@somememos/core/testing/storage';
//   describeStorageConformance('sqlite', () => harness);
//
// This module imports vitest and fast-check, so it is test-only: it is not
// part of core's built `dist` (tsconfig.build.json excludes `*.testing.ts`)
// and is exported only under the `source` condition that tests resolve with.
//
// Scores are compared with a tolerance of `SCORE_TOLERANCE_ULPS` ulps of the
// larger log score: incremental folding combines scores in a different order
// than a rebuild, so they agree to rounding, not bit for bit.
//
// All text here is invented.

import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MemoryKeywordIndex } from '../keyword/memory-index.js';
import { MAX_TERM_LENGTH } from '../keyword/tokenize.js';
import { searchSource } from '../keyword/search.js';
import { ROOT_FOLDER_ID } from '../names/ids.js';
import {
  createFolderRecord,
  createNoteRecord,
  deleteRecord,
  moveRecord,
  renameRecord,
  type NameRecord,
} from '../names/records.js';
import { NameTable } from '../names/table.js';
import { HALF_LIVES } from '../timescore/halfLives.js';
import { FutureEventError, InvalidEventError, type ItemScores } from '../timescore/events.js';
import { EVENT_KINDS, type EventKind } from '../timescore/kinds.js';
import { combine, combineAll, eventScore } from '../timescore/timescore.js';
import { foldPending, rebuildScores } from './fold.js';
import { namesAt, refreshNames } from './names.js';
import {
  BurstWindowMismatchError,
  FoldConflictError,
  HalfLifeMismatchError,
  NamesConflictError,
  type Awaitable,
  type ChangeInput,
  type EventInput,
  type HalfLives,
  type LogEntry,
  type LogInput,
  type NameInput,
  type NameRevision,
  type NameSettlement,
  type NoteRecord,
  type ScoreStore,
  type SectionInput,
  type Stores,
  type StoresOptions,
} from './types.js';
import { changeOp, sectionId } from './validate.js';

/** How an implementation under test opens stores. */
export interface StorageHarness {
  /** Opens stores over a new, empty location (a fresh database, a temp directory). */
  open(options?: StoresOptions): Awaitable<Stores>;
  /**
   * Opens the location that `stores` (already closed by the caller) used,
   * again, with `options`. Data written before must still be there.
   */
  reopen(stores: Stores, options?: StoresOptions): Awaitable<Stores>;
  /** Releases everything this harness opened. Called after each test. */
  dispose?(): Awaitable<void>;
}

export interface ConformanceOptions {
  /** fast-check runs per property. Default 25. */
  readonly numRuns?: number;
  /** Per-test timeout in ms. Default 60000. */
  readonly timeout?: number;
}

/** Scores may differ by this many ulps of the larger log score. */
export const SCORE_TOLERANCE_ULPS = 64;

/** Whether two log scores agree within `SCORE_TOLERANCE_ULPS` ulps. */
export function scoresClose(a: number, b: number): boolean {
  if (a === b) return true;
  const scale = Math.max(1, Math.abs(a), Math.abs(b));
  return Math.abs(a - b) <= SCORE_TOLERANCE_ULPS * Number.EPSILON * scale;
}

/** Throws unless both score tables have the same items, half-lives and kinds, with close values. */
export function expectScoresClose(
  actual: ReadonlyMap<string, ItemScores<string>>,
  expected: ReadonlyMap<string, ItemScores<string>>,
): void {
  expect([...actual.keys()].sort()).toEqual([...expected.keys()].sort());
  for (const [item, exp] of expected) {
    const act = actual.get(item) as ItemScores<string>;
    expect(Object.keys(act).sort(), item).toEqual(Object.keys(exp).sort());
    for (const hl of Object.keys(exp)) {
      const e = exp[hl] ?? {};
      const a = act[hl] ?? {};
      expect(Object.keys(a).sort(), `${item} ${hl}`).toEqual(Object.keys(e).sort());
      for (const kind of Object.keys(e) as EventKind[]) {
        const ok = scoresClose(a[kind] as number, e[kind] as number);
        if (!ok) {
          expect.fail(`${item} ${hl} ${kind}: ${a[kind]} is not close to ${e[kind]}`);
        }
      }
    }
  }
}

/**
 * A readable fixed id for tests: `testId('n', 'alpha')` is
 * `n_a1pha00000000000`. Letters outside the id alphabet (i, l, o, u) are
 * swapped for ones inside it.
 */
export function testId(prefix: 'n' | 'f' | 'l', key: string): string {
  const swap: Record<string, string> = { i: 'j', l: '1', o: '0', u: 'v' };
  const body = key
    .toLowerCase()
    .replace(/[ilou]/g, (c) => swap[c] as string)
    .replace(/[^0-9a-hjkmnp-tv-z]/g, '')
    .slice(0, 16)
    .padEnd(16, '0');
  return `${prefix}_${body}`;
}

/**
 * The scores a log folds to, written from the rule, not the code: every
 * event adds 1 to its (note id, kind) at its time; with a burst window, of
 * one note's events of one kind in time order, an event counts only when it
 * is the first or at least `window` after the last counted one. Name entries
 * count nothing.
 */
export function modelScores(
  entries: readonly LogEntry[],
  halfLives: HalfLives = HALF_LIVES,
  burstWindow = 0,
): Map<string, ItemScores<string>> {
  const lists = new Map<string, { kind: EventKind; time: number }[]>();
  for (const e of entries) {
    if (e.kind === 'name') continue;
    lists.set(e.item, [...(lists.get(e.item) ?? []), { kind: e.kind, time: e.time }]);
  }
  const out = new Map<string, ItemScores<string>>();
  for (const item of [...lists.keys()].sort()) {
    const events = lists.get(item) as { kind: EventKind; time: number }[];
    const scores: ItemScores<string> = {};
    for (const [name, h] of Object.entries(halfLives)) {
      const byKind: Partial<Record<EventKind, number>> = {};
      for (const kind of EVENT_KINDS) {
        const mine = keepBursts(
          events.filter((x) => x.kind === kind).map((x) => x.time),
          burstWindow,
        );
        if (mine.length > 0) byKind[kind] = combineAll(mine.map((t) => eventScore(1, t, h)));
      }
      scores[name] = byKind;
    }
    out.set(item, scores);
  }
  return out;
}

/** The burst rule, written out independently: in time order, keep a time when it is the first or at least `window` after the last kept one. */
function keepBursts(times: readonly number[], window: number): number[] {
  if (window === 0) return [...times];
  const kept: number[] = [];
  for (const t of [...times].sort((a, b) => a - b)) {
    const last = kept[kept.length - 1];
    if (last === undefined || t - last >= window) kept.push(t);
  }
  return kept;
}

// ---------------------------------------------------------------------------
// Invented data

const NOW = 1_800_000_000;
const T0 = NOW - 3 * 365 * 86_400;
const CLIENT = 'test-client';
const n = (key: string): string => testId('n', key);
const f = (key: string): string => testId('f', key);
const R = ROOT_FOLDER_ID;

const X = n('x');
const Y = n('y');
const Z = n('z');
const ITEMS = [n('alpha'), n('beta'), n('gamma'), n('delta topic'), n('delta')];

const ev = (id: string, kind: EventKind, item: string, time: number): EventInput => ({
  id,
  kind,
  item,
  time,
  client: CLIENT,
});
const nm = (id: string, record: NameRecord, time = NOW - 1, mutation?: number): NameInput => ({
  id,
  kind: 'name',
  record,
  time,
  client: CLIENT,
  ...(mutation !== undefined ? { mutation } : {}),
});

type Draft = { kind: EventKind; item: string; time: number } | { kind: 'name'; time: number };

/** Times from a handful of seconds half the time, so equal times are common; otherwise anywhere in the range. */
const timeArb = (min: number, max: number): fc.Arbitrary<number> =>
  fc.oneof(
    fc.constantFrom(min, max, max - 3, max - 3600, Math.round((min + max) / 2)),
    fc.integer({ min, max }),
  );

const draftArbIn = (min: number, max: number, eventWeight: number): fc.Arbitrary<Draft> =>
  fc.oneof(
    {
      weight: eventWeight,
      arbitrary: fc.record({
        kind: fc.constantFrom(...EVENT_KINDS),
        item: fc.constantFrom(...ITEMS),
        time: timeArb(min, max),
      }),
    },
    // Name entries are in the log too; they fold to nothing.
    {
      weight: 1,
      arbitrary: fc.record({ kind: fc.constant('name' as const), time: timeArb(min, max) }),
    },
  );
const draftArb = draftArbIn(T0, NOW, 6);
/** Drafts packed into a few hours, so that bursts and late events are common. */
const burstDraftArb = draftArbIn(NOW - 6 * 3600, NOW, 8);

function toInputs(drafts: readonly Draft[], prefix = 'e'): LogInput[] {
  return drafts.map((d, i) =>
    d.kind === 'name'
      ? nm(`${prefix}${i}`, createNoteRecord(n(`${prefix}nm${i}`), null, `Topic ${i}`), d.time)
      : ev(`${prefix}${i}`, d.kind, d.item, d.time),
  );
}

const WORDS = [
  'lantern',
  'harbor',
  'orbit',
  'maple',
  'compost',
  'tomato',
  'tomatoes',
  'planting',
  'planted',
  'river',
  'quartz',
  'violin',
  'pebble',
  'meadow',
  'glacier',
  'cobalt',
  'saffron',
  'tundra',
  'ember',
  'falcon',
];

const textArb = (min: number, max: number): fc.Arbitrary<string> =>
  fc.array(fc.constantFrom(...WORDS), { minLength: min, maxLength: max }).map((w) => w.join(' '));

const sectionArb: fc.Arbitrary<SectionInput> = fc.record({
  heading: fc.option(textArb(1, 3), { nil: null }),
  body: textArb(0, 25),
});

const NOTE_IDS = [n('one'), n('two'), n('three'), n('diary 2026 01 02')];

type TermOp =
  | { op: 'replace'; note: string; title: string; sections: SectionInput[] }
  | { op: 'remove'; note: string };

const termOpArb: fc.Arbitrary<TermOp> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      op: fc.constant('replace' as const),
      note: fc.constantFrom(...NOTE_IDS),
      title: textArb(1, 3),
      sections: fc.array(sectionArb, { minLength: 0, maxLength: 4 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      op: fc.constant('remove' as const),
      note: fc.constantFrom(...NOTE_IDS),
    }),
  },
);

const QUERIES = [
  'tomato',
  'lantern harbor',
  'planting river quartz',
  '"maple compost"',
  '"tomatoes planted" ember',
  'saffron',
  'glacier falcon tundra cobalt',
];

const note = (id: string, path: string, overrides: Partial<NoteRecord> = {}): NoteRecord => ({
  id,
  path,
  title: `Title of ${path}`,
  contentHash: `hash-${path}`,
  mtime: NOW - 100,
  role: 'memo',
  date: null,
  ...overrides,
});

/** Runs `fn` as a promise, so a synchronous throw becomes a rejection. */
const settle = <T>(fn: () => T): Promise<unknown> => Promise.resolve().then(fn);

function wrapScores(inner: ScoreStore, overrides: Partial<ScoreStore>): ScoreStore {
  return {
    foldState: () => inner.foldState(),
    getItem: (item) => inner.getItem(item),
    getAll: () => inner.getAll(),
    applyFold: (batch) => inner.applyFold(batch),
    burstState: (items) => inner.burstState(items),
    clear: () => inner.clear(),
    ...overrides,
  };
}

async function snapshotAll(stores: Stores) {
  return {
    notes: await stores.notes.listNotes(),
    links: await stores.notes.danglingTargets(),
    stats: await stores.terms.statistics(),
    scores: await stores.scores.getAll(),
    state: await stores.scores.foldState(),
  };
}

/** Everything a table says, for comparing tables (whatever sequence numbers each was built with). */
function dumpTable(t: NameTable) {
  const strip = ({ seq: _seq, ...rest }: { seq: number }) => rest;
  return {
    entries: t.entries().map(strip),
    aliases: t.aliases().map(strip),
    paths: t.entries().map((e) => [e.id, t.path(e.id)]),
  };
}

// ---------------------------------------------------------------------------
// Name entries for the properties: a small brain's renames, moves and deletes

type NameDraft =
  | { op: 'note'; k: number; folder: number; name: number }
  | { op: 'folder'; k: number; folder: number; name: number }
  | { op: 'rename' | 'move' | 'delete'; k: number; folder: number; name: number };

const NAMES = ['Alpha', 'alpha', 'Beta', 'Gamma', 'Delta', 'notes'];
const nameDraftArb: fc.Arbitrary<NameDraft> = fc.record({
  op: fc.constantFrom('note', 'note', 'folder', 'rename', 'move', 'delete'),
  k: fc.nat(5),
  folder: fc.nat(3),
  name: fc.nat(NAMES.length - 1),
}) as fc.Arbitrary<NameDraft>;

/** A record for the draft against `t` (which it does not change), or null when it has nothing to act on. */
function nameRecordFor(t: NameTable, d: NameDraft): NameRecord {
  const folders = [R, ...t.folders().map((e) => e.id)];
  const folder = folders[d.folder % folders.length] as string;
  const name = NAMES[d.name] as string;
  const noteId = n(`note${d.k}`);
  const found = t.get(noteId);
  const existing = found && found.parent !== null ? found : undefined;
  switch (d.op) {
    case 'note':
      return createNoteRecord(noteId, folder, name);
    case 'folder':
      return createFolderRecord(f(`folder${d.k}`), folder, name);
    case 'rename':
      return existing ? renameRecord(existing, name) : createNoteRecord(noteId, null, name);
    case 'move':
      return existing ? moveRecord(existing, folder) : createNoteRecord(noteId, null, name);
    case 'delete':
      return existing ? deleteRecord(existing) : createNoteRecord(noteId, null, name);
  }
}

// ---------------------------------------------------------------------------
// The suite

/**
 * Registers the conformance tests for one storage implementation. Call it at
 * the top level of a test file.
 */
export function describeStorageConformance(
  name: string,
  makeHarness: () => Awaitable<StorageHarness>,
  options: ConformanceOptions = {},
): void {
  const numRuns = options.numRuns ?? 25;
  const timeout = options.timeout ?? 60_000;

  describe(`storage conformance: ${name}`, () => {
    let harness: StorageHarness;
    let open: Stores[] = [];

    const openStores = async (opts?: StoresOptions): Promise<Stores> => {
      const stores = await harness.open({ now: () => NOW, ...opts });
      open.push(stores);
      return stores;
    };
    const reopen = async (stores: Stores, opts?: StoresOptions): Promise<Stores> => {
      await stores.close();
      const again = await harness.reopen(stores, { now: () => NOW, ...opts });
      open.push(again);
      return again;
    };

    beforeEach(async () => {
      harness = await makeHarness();
      open = [];
    });
    afterEach(async () => {
      for (const s of open) {
        try {
          await s.close();
        } catch {
          // already closed
        }
      }
      await harness.dispose?.();
    });

    // -- Event log ----------------------------------------------------------

    describe('event log', () => {
      it(
        'appends events and name entries in order and reads them after a cursor',
        { timeout },
        async () => {
          const s = await openStores();
          expect(await s.events.lastSeq()).toBe(0);
          const created = createNoteRecord(X, R, 'Harbor');
          const r = await s.events.append([
            ev('a', 'read', X, NOW - 50),
            ev('b', 'edit', X, NOW - 40),
            nm('c', created, NOW - 30),
            ev('d', 'mention', Y, NOW),
          ]);
          expect(r).toEqual({ appended: 4, duplicates: 0 });
          const all = await s.events.readAfter(0);
          expect(all).toEqual([
            { seq: 1, id: 'a', kind: 'read', item: X, time: NOW - 50, client: CLIENT },
            { seq: 2, id: 'b', kind: 'edit', item: X, time: NOW - 40, client: CLIENT },
            {
              seq: 3,
              id: 'c',
              kind: 'name',
              record: created,
              time: NOW - 30,
              client: CLIENT,
              state: 'pending',
              mutation: null,
              reason: null,
            },
            { seq: 4, id: 'd', kind: 'mention', item: Y, time: NOW, client: CLIENT },
          ]);
          expect((await s.events.readAfter(2)).map((e) => e.id)).toEqual(['c', 'd']);
          expect((await s.events.readAfter(1, { limit: 2 })).map((e) => e.id)).toEqual(['b', 'c']);
          expect(await s.events.readAfter(4)).toEqual([]);
          expect(await s.events.lastSeq()).toBe(4);
          expect(await s.events.countByKind()).toEqual({ read: 1, edit: 1, mention: 1, name: 1 });
        },
      );

      it(
        'ignores an id it already has, within and across batches, events and names alike',
        { timeout },
        async () => {
          const s = await openStores();
          await s.events.append([ev('a', 'read', X, NOW - 5)]);
          const r = await s.events.append([
            ev('a', 'edit', Y, NOW - 1),
            ev('b', 'read', X, NOW - 4),
            ev('b', 'read', X, NOW - 4),
            nm('a', createNoteRecord(Z, R, 'Z'), NOW - 2),
          ]);
          expect(r).toEqual({ appended: 1, duplicates: 3 });
          const all = await s.events.readAfter(0);
          expect(all.map((e) => [e.seq, e.id, e.kind])).toEqual([
            [1, 'a', 'read'],
            [2, 'b', 'read'],
          ]);
        },
      );

      it(
        'stores the first copy of each id, whatever the batches (property)',
        { timeout },
        async () => {
          await fc.assert(
            fc.asyncProperty(
              fc.array(
                fc.array(fc.tuple(fc.integer({ min: 0, max: 15 }), draftArb), { maxLength: 8 }),
                { maxLength: 5 },
              ),
              async (batches) => {
                const s = await openStores();
                const expected: string[] = [];
                const seen = new Set<string>();
                for (const batch of batches) {
                  const inputs = batch.map(([k, d]) => toInputs([d], `id${k}-`)[0] as LogInput);
                  // toInputs suffixes the index (always 0 here), so ids repeat when k does.
                  await s.events.append(inputs);
                  for (const e of inputs) {
                    if (!seen.has(e.id)) {
                      seen.add(e.id);
                      expected.push(e.id);
                    }
                  }
                }
                const all = await s.events.readAfter(0);
                expect(all.map((e) => e.id)).toEqual(expected);
                expect(all.map((e) => e.seq)).toEqual(expected.map((_, i) => i + 1));
                await s.close();
              },
            ),
            { numRuns },
          );
        },
      );

      it(
        'rejects future-dated and invalid entries, storing nothing from the batch',
        { timeout },
        async () => {
          const s = await openStores();
          await expect(
            settle(() =>
              s.events.append([ev('ok', 'read', X, NOW), ev('late', 'read', X, NOW + 1)]),
            ),
          ).rejects.toBeInstanceOf(FutureEventError);
          await expect(
            settle(() => s.events.append([nm('r', createNoteRecord(X, R, 'X'), NOW + 60)])),
          ).rejects.toBeInstanceOf(FutureEventError);
          const bad: unknown[] = [
            { id: 'k', kind: 'like', item: X, time: NOW, client: CLIENT },
            { id: 't', kind: 'read', item: X, time: NOW - 0.5, client: CLIENT },
            { id: 'n', kind: 'read', item: X, time: Number.NaN, client: CLIENT },
            { id: '', kind: 'read', item: X, time: NOW, client: CLIENT },
            { id: 'i', kind: 'read', item: '', time: NOW, client: CLIENT },
            { id: 'p', kind: 'read', item: 'memos/x.md', time: NOW, client: CLIENT },
            { id: 'f', kind: 'read', item: f('memos'), time: NOW, client: CLIENT },
            { id: 'c', kind: 'read', item: X, time: NOW, client: '' },
            { id: 'x'.repeat(201), kind: 'read', item: X, time: NOW, client: CLIENT },
            { id: 'r', kind: 'rename', item: X, to: Y, time: NOW, client: CLIENT },
            { id: 'm', kind: 'name', time: NOW, client: CLIENT },
            nm('bad-id', { op: 'create', id: 'n_nope', object: 'note', parent: R, name: 'X' }),
            nm('bad-name', createNoteRecord(X, R, 'a/b')),
            nm('bad-op', { op: 'swap' as never, id: X, object: 'note', parent: R, name: 'X' }),
            nm('bad-mutation', createNoteRecord(X, R, 'X'), NOW, 0),
            { ...nm('bad-mutation-2', createNoteRecord(X, R, 'X')), mutation: 1.5 },
          ];
          for (const entry of bad) {
            await expect(
              settle(() => s.events.append([ev('fine', 'read', X, NOW), entry as LogInput])),
              JSON.stringify(entry),
            ).rejects.toBeInstanceOf(InvalidEventError);
          }
          // The clock can be overridden per call.
          await expect(
            settle(() => s.events.append([ev('later', 'read', X, NOW + 10)], { now: NOW + 5 })),
          ).rejects.toBeInstanceOf(FutureEventError);
          expect(await s.events.readAfter(0)).toEqual([]);
          await s.events.append([ev('later', 'read', X, NOW + 10)], { now: NOW + 10 });
          expect(await s.events.lastSeq()).toBe(1);
        },
      );

      it('keeps the log across a reopen', { timeout }, async () => {
        let s = await openStores();
        await s.events.append([
          ev('a', 'read', X, NOW - 5),
          nm('b', createNoteRecord(X, R, 'Harbor'), NOW),
          nm('c', createNoteRecord(Y, R, 'Maple'), NOW, 7),
        ]);
        await s.events.settleNames([{ id: 'b', state: 'rejected', reason: 'name-taken' }]);
        await s.events.appendChanges([
          { id: 'c1', time: NOW, client: CLIENT, message: 'update x', op: 'update', notes: [X] },
        ]);
        await s.meta.set('first-indexed', String(NOW));
        const before = await s.events.readAfter(0);
        s = await reopen(s);
        expect(await s.events.readAfter(0)).toEqual(before);
        expect((await s.events.changes()).map((c) => c.id)).toEqual(['c1']);
        expect(await s.meta.get('first-indexed')).toBe(String(NOW));
      });
    });

    // -- Name entries -------------------------------------------------------

    describe('name entries', () => {
      const folder = createFolderRecord(f('memos'), R, 'memos');
      const harbor = createNoteRecord(X, f('memos'), 'Harbor');
      const maple = createNoteRecord(Y, R, 'Maple');
      const idea = createNoteRecord(Z, null, 'Idea');

      it(
        'stores a name entry as pending, or as accepted when it carries a mutation',
        { timeout },
        async () => {
          const s = await openStores();
          await s.events.append([nm('p', harbor, NOW - 2), nm('a', folder, NOW - 3, 5)]);
          const all = await s.events.readAfter(0);
          expect(all).toMatchObject([
            { id: 'p', state: 'pending', mutation: null, reason: null, record: harbor },
            { id: 'a', state: 'accepted', mutation: 5, reason: null, record: folder },
          ]);
          // The server's copy of a pending entry is a duplicate: settle it instead.
          expect(await s.events.append([nm('p', harbor, NOW - 2, 9)])).toEqual({
            appended: 0,
            duplicates: 1,
          });
          expect((await s.events.readAfter(0))[0]).toMatchObject({ state: 'pending' });
        },
      );

      it(
        'replays accepted entries by mutation, then pending ones by seq, and skips rejected ones',
        { timeout },
        async () => {
          const s = await openStores();
          await s.events.append([
            nm('p1', harbor, NOW - 9),
            nm('a7', maple, NOW - 8, 7),
            ev('e', 'read', X, NOW - 7),
            nm('p2', idea, NOW - 6),
            nm('a3', folder, NOW - 5, 3),
            nm('a7b', createNoteRecord(n('w'), R, 'Wren'), NOW - 4, 7),
            nm('p3', deleteRecord({ ...maple, parent: R }), NOW - 3),
          ]);
          await s.events.settleNames([{ id: 'p2', state: 'rejected', reason: 'claimed' }]);
          expect((await s.events.names()).map((e) => e.id)).toEqual([
            'a3',
            'a7',
            'a7b',
            'p1',
            'p3',
          ]);
          expect((await s.events.names({ pending: false })).map((e) => e.id)).toEqual([
            'a3',
            'a7',
            'a7b',
          ]);
          expect((await s.events.names({ afterMutation: 3 })).map((e) => e.id)).toEqual([
            'a7',
            'a7b',
          ]);
          expect((await s.events.names({ throughMutation: 6 })).map((e) => e.id)).toEqual(['a3']);
          expect(
            (await s.events.names({ afterMutation: 3, pending: true })).map((e) => e.id),
          ).toEqual(['a7', 'a7b', 'p1', 'p3']);
          expect((await s.events.names({ afterMutation: 7 })).map((e) => e.id)).toEqual([]);
          const rejected = (await s.events.readAfter(0)).find((e) => e.id === 'p2');
          expect(rejected).toMatchObject({ state: 'rejected', reason: 'claimed', mutation: null });
        },
      );

      it(
        'settles pending entries once, replacing the record with the one the server applied',
        { timeout },
        async () => {
          const s = await openStores();
          await s.events.append([nm('p1', harbor), nm('p2', maple), nm('a', folder, NOW, 1)]);
          const conflictName = createNoteRecord(Y, R, 'Maple.conflict-phone-2027-01-15');
          const r = await s.events.settleNames([
            { id: 'p1', state: 'accepted', mutation: 4 },
            { id: 'p2', state: 'accepted', mutation: 3, record: conflictName },
            { id: 'a', state: 'rejected', reason: 'invalid' }, // already accepted: unchanged
            { id: 'missing', state: 'accepted', mutation: 9 },
          ]);
          expect(r).toEqual({ settled: 2, ignored: 2 });
          expect(await s.events.names()).toMatchObject([
            { id: 'a', mutation: 1, record: folder },
            { id: 'p2', mutation: 3, state: 'accepted', record: conflictName },
            { id: 'p1', mutation: 4, state: 'accepted', record: harbor },
          ]);
          // Settling again changes nothing.
          expect(
            await s.events.settleNames([{ id: 'p1', state: 'rejected', reason: 'name-taken' }]),
          ).toEqual({ settled: 0, ignored: 1 });
          const bad: unknown[] = [
            { id: 'p1', state: 'accepted', mutation: 0 },
            { id: 'p1', state: 'accepted', mutation: 2.5 },
            { id: 'p1', state: 'rejected', reason: 'because' },
            { id: 'p1', state: 'pending' },
            { id: '', state: 'accepted', mutation: 2 },
            { id: 'p1', state: 'accepted', mutation: 2, record: { ...harbor, name: '' } },
          ];
          await s.events.append([nm('p9', idea)]);
          for (const b of bad) {
            await expect(
              settle(() =>
                s.events.settleNames([
                  { id: 'p9', state: 'accepted', mutation: 8 },
                  b as NameSettlement,
                ]),
              ),
              JSON.stringify(b),
            ).rejects.toBeInstanceOf(RangeError);
          }
          // A refused batch settles nothing.
          expect((await s.events.names()).at(-1)).toMatchObject({ id: 'p9', state: 'pending' });
        },
      );

      it(
        'unsettles accepted entries back to pending, keeping records and rejections',
        { timeout },
        async () => {
          const s = await openStores();
          if (!s.events.unsettleNames) return; // optional: a store that never syncs as a copy
          const conflictName = createNoteRecord(Y, R, 'Maple.conflict-phone-2027-01-15');
          await s.events.append([nm('a', folder, NOW, 5), nm('p1', harbor), nm('p2', maple)]);
          await s.events.settleNames([
            { id: 'p1', state: 'rejected', reason: 'name-taken' },
            { id: 'p2', state: 'accepted', mutation: 2, record: conflictName },
          ]);
          expect(await s.events.unsettleNames()).toBe(2);
          expect(await s.events.names()).toMatchObject([
            { id: 'a', state: 'pending', mutation: null, record: folder },
            { id: 'p2', state: 'pending', mutation: null, record: conflictName },
          ]);
          const p1 = (await s.events.readAfter(0)).find((e) => e.id === 'p1');
          expect(p1).toMatchObject({ state: 'rejected', reason: 'name-taken' });
          expect(await s.events.unsettleNames()).toBe(0);
          // They settle again like any pending entry.
          expect(await s.events.settleNames([{ id: 'a', state: 'accepted', mutation: 9 }])).toEqual(
            { settled: 1, ignored: 0 },
          );
          const again = await reopen(s);
          expect((await again.events.names()).map((e) => [e.id, e.state])).toEqual([
            ['a', 'accepted'],
            ['p2', 'pending'],
          ]);
        },
      );

      it('never folds a name entry into scores', { timeout }, async () => {
        const s = await openStores();
        await s.events.append([nm('n1', harbor), ev('e', 'read', X, NOW - 1), nm('n2', maple)]);
        const r = await foldPending(s.events, s.scores);
        expect(r).toMatchObject({ events: 1, cursor: 3 });
        expect([...(await s.scores.getAll()).keys()]).toEqual([X]);
      });
    });

    // -- The names-revision history -----------------------------------------

    describe('names revisions', () => {
      const rev = (
        revision: number,
        parent: number,
        entry: string,
        record: NameRecord,
      ): NameRevision => ({
        revision,
        parent,
        entry,
        record,
      });
      const a = createFolderRecord(f('memos'), R, 'memos');
      const b = createNoteRecord(X, f('memos'), 'Harbor');
      const c = createNoteRecord(Y, R, 'Maple');

      it('stores revisions, walks chains and moves the head', { timeout }, async () => {
        const s = await openStores();
        expect(await s.names.head()).toBe(0);
        expect(await s.names.chain()).toEqual([]);
        expect(await s.names.chain(0)).toEqual([]);
        await s.names.advance({
          fromHead: 0,
          revisions: [rev(1, 0, 'ea', a), rev(2, 1, 'eb', b)],
          head: 2,
        });
        expect(await s.names.head()).toBe(2);
        // A fork from revision 1, with a gap in the numbers.
        await s.names.advance({ fromHead: 2, revisions: [rev(5, 1, 'ec', c)], head: 5 });
        expect(await s.names.head()).toBe(5);
        expect((await s.names.chain()).map((r) => r.revision)).toEqual([1, 5]);
        expect((await s.names.chain(2)).map((r) => r.entry)).toEqual(['ea', 'eb']);
        expect(await s.names.get(2)).toEqual(rev(2, 1, 'eb', b));
        expect(await s.names.get(3)).toBeUndefined();
        expect((await s.names.revisionsAfter(1)).map((r) => r.revision)).toEqual([2, 5]);
        await expect(settle(() => s.names.chain(3))).rejects.toBeInstanceOf(RangeError);
        // The head may move back to a stored revision without new ones.
        await s.names.advance({ fromHead: 5, revisions: [], head: 2 });
        expect(await s.names.head()).toBe(2);
        expect(dumpTable(await namesAt(s.names, 5))).toEqual(
          dumpTable(
            NameTable.fromRecords([
              { ...a, seq: 1 },
              { ...c, seq: 5 },
            ]),
          ),
        );
      });

      it('refuses a stale head, and invalid revisions, changing nothing', { timeout }, async () => {
        const s = await openStores();
        await s.names.advance({ fromHead: 0, revisions: [rev(1, 0, 'ea', a)], head: 1 });
        await expect(
          settle(() => s.names.advance({ fromHead: 0, revisions: [rev(2, 1, 'eb', b)], head: 2 })),
        ).rejects.toBeInstanceOf(NamesConflictError);
        const bad = [
          { fromHead: 1, revisions: [rev(1, 0, 'eb', b)], head: 1 }, // not above the highest
          { fromHead: 1, revisions: [rev(3, 2, 'eb', b)], head: 3 }, // parent not stored
          { fromHead: 1, revisions: [rev(3, 3, 'eb', b)], head: 3 }, // parent not smaller
          { fromHead: 1, revisions: [rev(3, 1, 'eb', b), rev(2, 1, 'ec', c)], head: 3 }, // not increasing
          { fromHead: 1, revisions: [rev(3, 1, '', b)], head: 3 }, // no entry id
          { fromHead: 1, revisions: [rev(3, 1, 'eb', { ...b, name: '' })], head: 3 },
          { fromHead: 1, revisions: [rev(3, 1, 'eb', b)], head: 4 }, // head not stored
          { fromHead: 1, revisions: [rev(2.5, 1, 'eb', b)], head: 2.5 },
        ];
        for (const update of bad) {
          await expect(
            settle(() => s.names.advance(update)),
            JSON.stringify(update),
          ).rejects.toBeInstanceOf(RangeError);
        }
        expect(await s.names.head()).toBe(1);
        expect((await s.names.revisionsAfter(0)).map((r) => r.revision)).toEqual([1]);
      });

      it('keeps the history across a reopen and a reset of the index', { timeout }, async () => {
        let s = await openStores();
        await s.names.advance({
          fromHead: 0,
          revisions: [rev(1, 0, 'ea', a), rev(2, 1, 'eb', b)],
          head: 2,
        });
        await s.resetIndex();
        expect(await s.names.head()).toBe(2);
        s = await reopen(s);
        expect((await s.names.chain()).map((r) => r.record)).toEqual([a, b]);
      });

      it(
        'follows the log: a new revision per record, a fork when the order changes',
        { timeout },
        async () => {
          const s = await openStores();
          await s.events.append([nm('ea', a), nm('eb', b)]);
          let r = await refreshNames(s.events, s.names);
          expect(r).toMatchObject({
            previous: 0,
            head: 2,
            changed: true,
            forked: false,
            refused: [],
          });
          expect(r.table.path(X)).toBe('memos/Harbor.md');
          expect(await refreshNames(s.events, s.names)).toMatchObject({ head: 2, changed: false });

          // Another replica's folder, accepted ahead of both pending entries.
          await s.events.append([nm('other', createFolderRecord(f('other'), R, 'Memos'), NOW, 1)]);
          r = await refreshNames(s.events, s.names);
          // `Memos` takes the name first, so the pending folder clashes and the
          // pending note has no folder: both are refused until the server says.
          expect(r).toMatchObject({ previous: 2, head: 3, changed: true, forked: true });
          expect(r.refused.map((x) => [x.entry, x.rejection.reason])).toEqual([
            ['ea', 'name-taken'],
            ['eb', 'missing-parent'],
          ]);
          expect(r.table.lookup('memos')).toBe(f('other'));
          // The old revisions are still there, and still mean what they meant.
          expect((await namesAt(s.names, 2)).path(X)).toBe('memos/Harbor.md');
          expect((await s.names.chain(3)).map((x) => x.entry)).toEqual(['other']);

          // The server rejects the folder and accepts the note, put in `Memos`.
          await s.events.settleNames([
            { id: 'ea', state: 'rejected', reason: 'name-taken' },
            { id: 'eb', state: 'accepted', mutation: 2, record: { ...b, parent: f('other') } },
          ]);
          r = await refreshNames(s.events, s.names);
          expect(r).toMatchObject({ previous: 3, head: 4, forked: false, refused: [] });
          expect(r.table.path(X)).toBe('Memos/Harbor.md');
          expect((await s.names.chain()).map((x) => [x.revision, x.entry])).toEqual([
            [3, 'other'],
            [4, 'eb'],
          ]);
        },
      );

      it(
        'moves to a new revision even when the replay shrinks to an older table',
        { timeout },
        async () => {
          const s = await openStores();
          await s.events.append([nm('ea', a), nm('eb', b)]);
          await refreshNames(s.events, s.names);
          await s.events.settleNames([{ id: 'eb', state: 'rejected', reason: 'name-taken' }]);
          const r = await refreshNames(s.events, s.names);
          expect(r).toMatchObject({ previous: 2, head: 3, forked: true, changed: true });
          expect((await s.names.chain()).map((x) => [x.revision, x.parent, x.entry])).toEqual([
            [3, 0, 'ea'],
          ]);
          expect(dumpTable(r.table)).toEqual(dumpTable(await namesAt(s.names, 1)));
        },
      );

      it(
        'revisions only grow, every head stays readable, and the head is the replay (property)',
        { timeout },
        async () => {
          type Step =
            | { t: 'local'; d: NameDraft }
            | { t: 'remote'; d: NameDraft; m: number }
            | { t: 'settle'; k: number; accept: boolean; m: number }
            | { t: 'refresh' };
          const stepArb: fc.Arbitrary<Step> = fc.oneof(
            {
              weight: 4,
              arbitrary: fc.record({ t: fc.constant('local' as const), d: nameDraftArb }),
            },
            {
              weight: 2,
              arbitrary: fc.record({
                t: fc.constant('remote' as const),
                d: nameDraftArb,
                m: fc.integer({ min: 1, max: 30 }),
              }),
            },
            {
              weight: 2,
              arbitrary: fc.record({
                t: fc.constant('settle' as const),
                k: fc.nat(),
                accept: fc.boolean(),
                m: fc.integer({ min: 1, max: 30 }),
              }),
            },
            { weight: 3, arbitrary: fc.constant({ t: 'refresh' as const }) },
          );
          let forks = 0;
          await fc.assert(
            fc.asyncProperty(fc.array(stepArb, { maxLength: 30 }), async (steps) => {
              const s = await openStores();
              const heads: { revision: number; table: ReturnType<typeof dumpTable> }[] = [];
              let highest = 0;
              let i = 0;
              const check = async () => {
                const r = await refreshNames(s.events, s.names);
                if (r.forked) forks++;
                // The head is the replay of the log, keeping what applies.
                const replay = new NameTable();
                for (const e of await s.events.names()) replay.apply(e.record, replay.revision + 1);
                expect(dumpTable(r.table)).toEqual(dumpTable(replay));
                expect(await s.names.head()).toBe(r.head);
                if (r.changed && r.head !== 0) {
                  expect(r.head).toBeGreaterThan(highest);
                  highest = r.head;
                }
                heads.push({ revision: r.head, table: dumpTable(r.table) });
              };
              for (const step of steps) {
                const table = (await refreshNames(s.events, s.names)).table;
                if (step.t === 'local') {
                  await s.events.append([nm(`l${i++}`, nameRecordFor(table, step.d))]);
                } else if (step.t === 'remote') {
                  await s.events.append([nm(`r${i++}`, nameRecordFor(table, step.d), NOW, step.m)]);
                } else if (step.t === 'settle') {
                  const pending = (await s.events.names()).filter((e) => e.state === 'pending');
                  const e = pending[step.k % Math.max(1, pending.length)];
                  if (e) {
                    await s.events.settleNames([
                      step.accept
                        ? { id: e.id, state: 'accepted', mutation: step.m }
                        : { id: e.id, state: 'rejected', reason: 'name-taken' },
                    ]);
                  }
                } else {
                  await check();
                }
              }
              await check();
              // Every head ever recorded still reads back as the table it was.
              for (const h of heads) {
                expect(dumpTable(await namesAt(s.names, h.revision))).toEqual(h.table);
              }
              await s.close();
            }),
            // Enough runs that sync reorders (forks) are sure to happen.
            { numRuns: Math.max(numRuns, 50) },
          );
          expect(forks).toBeGreaterThan(0);
        },
      );
    });

    // -- Change records -----------------------------------------------------

    describe('change records', () => {
      const change = (
        id: string,
        time: number,
        message: string | null,
        notes: string[],
        conflictOf?: string | null,
      ): ChangeInput => ({
        id,
        time,
        client: CLIENT,
        message,
        op: changeOp(message),
        notes,
        ...(conflictOf !== undefined ? { conflictOf } : {}),
      });
      const maple = n('maple');
      const mapleSource = n('maple source');
      const harbor = n('harbor');
      const diary = n('diary 2026 01 02');

      it('derives the op from the first word with changeOp', () => {
        expect(changeOp('ingest three new sources')).toBe('ingest');
        expect(changeOp('  lint\nfix links')).toBe('lint');
        expect(changeOp('Ingest capitalized')).toBeNull();
        expect(changeOp('rewrote things')).toBeNull();
        expect(changeOp(null)).toBeNull();
        expect(changeOp('')).toBeNull();
        expect(changeOp('garden notes', ['garden'])).toBe('garden');
      });

      it(
        'appends idempotently and filters by note, op and time, newest first',
        { timeout },
        async () => {
          const s = await openStores();
          const r = await s.events.appendChanges([
            change('c1', NOW - 300, 'ingest the maple source', [mapleSource, maple]),
            change('c2', NOW - 200, 'update harbor notes', [harbor, harbor]),
            change('c3', NOW - 200, null, [diary], null),
            change('c4', NOW - 100, 'session planting day', [maple, harbor]),
            change('c5', NOW - 90, 'sync conflict', [n('maple copy')], maple),
            change('c1', NOW - 50, 'duplicate id', [n('other')]),
          ]);
          expect(r).toEqual({ appended: 5, duplicates: 1 });
          const all = await s.events.changes();
          expect(all.map((c) => c.id)).toEqual(['c5', 'c4', 'c3', 'c2', 'c1']);
          expect(all.find((c) => c.id === 'c2')).toEqual({
            seq: 2,
            id: 'c2',
            time: NOW - 200,
            client: CLIENT,
            message: 'update harbor notes',
            op: 'update',
            notes: [harbor],
            conflictOf: null,
          });
          expect(all.find((c) => c.id === 'c1')?.notes).toEqual([mapleSource, maple].sort());
          expect(all.find((c) => c.id === 'c3')).toMatchObject({ message: null, op: null });
          expect(all.find((c) => c.id === 'c5')?.conflictOf).toBe(maple);
          const ids = async (filter: Parameters<Stores['events']['changes']>[0]) =>
            (await s.events.changes(filter)).map((c) => c.id);
          expect(await ids({ note: maple })).toEqual(['c4', 'c1']);
          expect(await ids({ op: 'update' })).toEqual(['c2']);
          expect(await ids({ since: NOW - 200 })).toEqual(['c5', 'c4', 'c3', 'c2']);
          expect(await ids({ until: NOW - 200 })).toEqual(['c1']);
          expect(await ids({ since: NOW - 250, until: NOW - 100 })).toEqual(['c3', 'c2']);
          expect(await ids({ note: harbor, op: 'session' })).toEqual(['c4']);
          expect(await ids({ limit: 2 })).toEqual(['c5', 'c4']);
          expect(await ids({ note: n('none') })).toEqual([]);
        },
      );

      it('rejects future-dated and invalid change records', { timeout }, async () => {
        const s = await openStores();
        await expect(
          settle(() =>
            s.events.appendChanges([change('ok', NOW, null, []), change('f', NOW + 1, null, [])]),
          ),
        ).rejects.toBeInstanceOf(FutureEventError);
        for (const bad of [
          { ...change('p', NOW, null, []), notes: [''] },
          { ...change('p', NOW, null, []), notes: ['memos/x.md'] },
          { ...change('q', NOW, null, []), conflictOf: 'memos/x.md' },
          { ...change('t', NOW, null, []), time: 1.5 },
        ]) {
          await expect(settle(() => s.events.appendChanges([bad]))).rejects.toBeInstanceOf(
            InvalidEventError,
          );
        }
        expect(await s.events.changes()).toEqual([]);
      });
    });

    // -- Scores and folding ---------------------------------------------------

    describe('folding', () => {
      it('folds unweighted per-kind scores for every half-life', { timeout }, async () => {
        const s = await openStores();
        await s.events.append([
          ev('a', 'read', X, NOW - 86_400),
          ev('b', 'read', X, NOW),
          ev('c', 'edit', X, NOW - 10),
          ev('d', 'mention', Y, NOW - 20),
        ]);
        const result = await foldPending(s.events, s.scores);
        expect(result).toEqual({ events: 4, cursor: 4, batches: 1, rebuilt: false, conflicts: 0 });
        expect(await s.scores.foldState()).toEqual({ cursor: 4, halfLives: { ...HALF_LIVES } });
        const x = await s.scores.getItem(X);
        expect(Object.keys(x ?? {}).sort()).toEqual(['day', 'month', 'week', 'year']);
        const day = HALF_LIVES.day;
        expect(x?.day?.read).toBe(
          combine(eventScore(1, NOW - 86_400, day), eventScore(1, NOW, day)),
        );
        expect(x?.day?.edit).toBe(eventScore(1, NOW - 10, day));
        expect(x?.day?.mention).toBeUndefined();
        expect(await s.scores.getItem(Z)).toBeUndefined();
        expect([...(await s.scores.getAll()).keys()]).toEqual([X, Y].sort());
        // Nothing new: nothing changes.
        expect(await foldPending(s.events, s.scores)).toMatchObject({
          events: 0,
          batches: 0,
          cursor: 4,
        });
      });

      it(
        'incremental folding equals a rebuild and the model, with name entries in the log (property)',
        { timeout },
        async () => {
          await fc.assert(
            fc.asyncProperty(
              fc.array(draftArb, { maxLength: 60 }),
              fc.array(fc.integer({ min: 1, max: 12 }), { minLength: 1, maxLength: 8 }),
              fc.integer({ min: 1, max: 7 }),
              async (drafts, chunks, batchSize) => {
                const s = await openStores();
                const inputs = toInputs(drafts);
                let at = 0;
                let c = 0;
                while (at < inputs.length) {
                  const k = chunks[c++ % chunks.length] as number;
                  await s.events.append(inputs.slice(at, at + k));
                  at += k;
                  await foldPending(s.events, s.scores, { batchSize });
                }
                await foldPending(s.events, s.scores, { batchSize });
                const incremental = await s.scores.getAll();
                expect((await s.scores.foldState()).cursor).toBe(inputs.length);
                expectScoresClose(incremental, modelScores(await s.events.readAfter(0)));

                const rebuilt = await rebuildScores(s.events, s.scores);
                expect(rebuilt).toMatchObject({
                  events: drafts.filter((d) => d.kind !== 'name').length,
                });
                expectScoresClose(await s.scores.getAll(), incremental);
                await s.close();
              },
            ),
            { numRuns },
          );
        },
      );

      it(
        'resumes after a crash between reading and committing, counting nothing twice',
        { timeout },
        async () => {
          const s = await openStores();
          await s.events.append([ev('a', 'read', X, NOW - 9), ev('b', 'edit', Y, NOW - 8)]);
          await foldPending(s.events, s.scores);
          const before = await s.scores.getAll();
          await s.events.append([
            ev('c', 'read', X, NOW - 7),
            nm('d', createNoteRecord(Y, R, 'Maple'), NOW - 6),
            ev('e', 'read', Z, NOW - 5),
          ]);
          const crashing = wrapScores(s.scores, {
            applyFold: () => {
              throw new Error('simulated crash');
            },
          });
          await expect(foldPending(s.events, crashing)).rejects.toThrow('simulated crash');
          expect((await s.scores.foldState()).cursor).toBe(2);
          expectScoresClose(await s.scores.getAll(), before);

          await foldPending(s.events, s.scores);
          expect((await s.scores.foldState()).cursor).toBe(5);
          expectScoresClose(await s.scores.getAll(), modelScores(await s.events.readAfter(0)));
        },
      );

      it(
        'applies a batch atomically: an invalid op rolls back the ops before it',
        { timeout },
        async () => {
          const s = await openStores();
          await s.events.append([ev('a', 'read', X, NOW - 9)]);
          await foldPending(s.events, s.scores);
          const before = await snapshotAll(s);
          for (const bad of [
            { type: 'add', item: X, kind: 'read', halfLife: 'day', logScore: Number.NaN },
            { type: 'add', item: 'memos/x.md', kind: 'read', halfLife: 'day', logScore: 1 },
            { type: 'move', from: X, to: Y },
            { type: 'last', item: X, kind: 'read', time: 1.5 },
          ]) {
            await expect(
              settle(() =>
                s.scores.applyFold({
                  fromCursor: 1,
                  toCursor: 2,
                  halfLives: HALF_LIVES,
                  ops: [
                    { type: 'add', item: X, kind: 'read', halfLife: 'day', logScore: 1 },
                    bad as never,
                  ],
                }),
              ),
              JSON.stringify(bad),
            ).rejects.toBeInstanceOf(RangeError);
          }
          expect(await snapshotAll(s)).toEqual(before);
        },
      );

      it('refuses a batch computed from a stale cursor', { timeout }, async () => {
        const s = await openStores();
        await s.events.append([ev('a', 'read', X, NOW - 9)]);
        await foldPending(s.events, s.scores);
        const before = await snapshotAll(s);
        await expect(
          settle(() =>
            s.scores.applyFold({
              fromCursor: 0,
              toCursor: 1,
              halfLives: HALF_LIVES,
              ops: [{ type: 'add', item: X, kind: 'read', halfLife: 'day', logScore: 5 }],
            }),
          ),
        ).rejects.toBeInstanceOf(FoldConflictError);
        expect(await snapshotAll(s)).toEqual(before);
      });

      it(
        'retries when another folder commits first, counting nothing twice',
        { timeout },
        async () => {
          const s = await openStores();
          await s.events.append([ev('a', 'read', X, NOW - 9), ev('b', 'read', X, NOW - 8)]);
          let raced = false;
          const racing = wrapScores(s.scores, {
            applyFold: async (batch) => {
              if (!raced) {
                raced = true;
                // Another process folds the same entries first.
                await foldPending(s.events, s.scores);
                await s.events.append([ev('c', 'edit', X, NOW - 7)]);
              }
              return s.scores.applyFold(batch);
            },
          });
          const result = await foldPending(s.events, racing);
          expect(result.conflicts).toBe(1);
          expect(result.events).toBe(1); // only "c"; the other folder counted "a" and "b"
          expect((await s.scores.foldState()).cursor).toBe(3);
          expectScoresClose(await s.scores.getAll(), modelScores(await s.events.readAfter(0)));
        },
      );

      it('rebuilds when the half-lives change, or throws if asked to', { timeout }, async () => {
        const s = await openStores();
        await s.events.append([ev('a', 'read', X, NOW - 9)]);
        await foldPending(s.events, s.scores);
        const custom = { hour: 3600, day: 86_400 };
        await expect(
          foldPending(s.events, s.scores, { halfLives: custom, onHalfLifeMismatch: 'throw' }),
        ).rejects.toBeInstanceOf(HalfLifeMismatchError);
        await expect(
          settle(() =>
            s.scores.applyFold({ fromCursor: 1, toCursor: 1, halfLives: custom, ops: [] }),
          ),
        ).rejects.toBeInstanceOf(HalfLifeMismatchError);
        const r = await foldPending(s.events, s.scores, { halfLives: custom });
        expect(r).toMatchObject({ rebuilt: true, events: 1, cursor: 1 });
        expect(await s.scores.foldState()).toEqual({ cursor: 1, halfLives: custom });
        const x = await s.scores.getItem(X);
        expect(Object.keys(x ?? {}).sort()).toEqual(['day', 'hour']);
        expect(x?.hour?.read).toBe(eventScore(1, NOW - 9, 3600));
      });

      it('clears scores and the cursor', { timeout }, async () => {
        const s = await openStores();
        await s.events.append([ev('a', 'read', X, NOW - 9)]);
        await foldPending(s.events, s.scores);
        await s.scores.clear();
        expect(await s.scores.foldState()).toEqual({ cursor: 0, halfLives: null });
        expect((await s.scores.getAll()).size).toBe(0);
        expect(await s.events.lastSeq()).toBe(1);
      });
    });

    describe('the burst rule', () => {
      const H = 3600;
      const day = HALF_LIVES.day as number;

      it(
        'counts one event per window per item and kind, and keeps the state',
        { timeout },
        async () => {
          const s = await openStores();
          await s.events.append([
            ev('a', 'edit', X, NOW - 5000),
            ev('b', 'edit', X, NOW - 4000), // within the hour after a: dropped
            ev('c', 'edit', X, NOW - 1400), // 3600 after a: counts
            ev('d', 'read', X, NOW - 4000), // another kind: counts
            ev('e', 'edit', Y, NOW - 4000), // another item: counts
            ev('f', 'edit', X, NOW - 1400), // same second as c: dropped
          ]);
          const r = await foldPending(s.events, s.scores, { burstWindow: H });
          expect(r).toMatchObject({ events: 6, collapsed: 2, cursor: 6, rebuilt: false });
          expect(await s.scores.foldState()).toEqual({
            cursor: 6,
            halfLives: { ...HALF_LIVES },
            burstWindow: H,
          });
          const x = await s.scores.getItem(X);
          expect(x?.day?.edit).toBe(
            combineAll([NOW - 5000, NOW - 1400].map((t) => eventScore(1, t, day))),
          );
          expect(x?.day?.read).toBe(eventScore(1, NOW - 4000, day));
          expect(await s.scores.burstState([X, Y, Z])).toEqual(
            new Map([
              [X, { read: NOW - 4000, edit: NOW - 1400 }],
              [Y, { edit: NOW - 4000 }],
            ]),
          );
          // Later events decide from the stored state; a name entry changes nothing.
          await s.events.append([
            ev('g', 'edit', X, NOW - 1000), // dropped
            nm('rename', createNoteRecord(Y, R, 'Renamed')),
            ev('h', 'edit', X, NOW), // 1400 after c: dropped
            ev('i', 'edit', Y, NOW - 400), // 3600 after e: counts
          ]);
          const r2 = await foldPending(s.events, s.scores, { burstWindow: H });
          expect(r2).toMatchObject({ events: 3, collapsed: 2, cursor: 10 });
          expect(r2.refolded).toBeUndefined();
          expectScoresClose(
            await s.scores.getAll(),
            modelScores(await s.events.readAfter(0), HALF_LIVES, H),
          );
          expect(await s.scores.burstState([Y])).toEqual(new Map([[Y, { edit: NOW - 400 }]]));
          await s.scores.clear();
          expect(await s.scores.burstState([X, Y])).toEqual(new Map());
          expect(await s.scores.foldState()).toEqual({ cursor: 0, halfLives: null });
        },
      );

      it(
        'incremental folding equals a rebuild and the model, with late events (property)',
        { timeout },
        async () => {
          await fc.assert(
            fc.asyncProperty(
              fc.array(burstDraftArb, { maxLength: 50 }),
              fc.array(fc.integer({ min: 1, max: 10 }), { minLength: 1, maxLength: 6 }),
              fc.integer({ min: 1, max: 7 }),
              fc.constantFrom(60, H),
              async (drafts, chunks, batchSize, window) => {
                const s = await openStores();
                const inputs = toInputs(drafts);
                let at = 0;
                let c = 0;
                while (at < inputs.length) {
                  const k = chunks[c++ % chunks.length] as number;
                  await s.events.append(inputs.slice(at, at + k));
                  at += k;
                  await foldPending(s.events, s.scores, { batchSize, burstWindow: window });
                }
                await foldPending(s.events, s.scores, { batchSize, burstWindow: window });
                const incremental = await s.scores.getAll();
                expect((await s.scores.foldState()).cursor).toBe(inputs.length);
                const model = modelScores(await s.events.readAfter(0), HALF_LIVES, window);
                expectScoresClose(incremental, model);
                const state = await s.scores.burstState([...incremental.keys()]);

                await rebuildScores(s.events, s.scores, { burstWindow: window });
                expectScoresClose(await s.scores.getAll(), incremental);
                expect(await s.scores.burstState([...incremental.keys()])).toEqual(state);
                await s.close();
              },
            ),
            { numRuns },
          );
        },
      );

      it(
        'gives the same scores whatever order the entries arrive in (property)',
        { timeout },
        async () => {
          await fc.assert(
            fc.asyncProperty(
              fc.array(burstDraftArb, { minLength: 1, maxLength: 30 }),
              fc.integer({ min: 0, max: 1_000_000 }),
              fc.constantFrom(0, 3, H),
              fc.integer({ min: 1, max: 4 }),
              async (drafts, seed, window, chunk) => {
                // Ids in no relation to the input order.
                const inputs = toInputs(drafts).map((e, i) => ({
                  ...e,
                  id: `id-${(i * 7919 + seed) % 100_003}`,
                }));
                // A seeded shuffle: a second arrival order of the same entries.
                const shuffled = [...inputs];
                let x = seed + 1;
                for (let i = shuffled.length - 1; i > 0; i--) {
                  x = (x * 1103515245 + 12345) % 2147483648;
                  const j = x % (i + 1);
                  [shuffled[i], shuffled[j]] = [shuffled[j] as LogInput, shuffled[i] as LogInput];
                }
                const results: Map<string, ItemScores<string>>[] = [];
                for (const order of [inputs, shuffled]) {
                  const s = await openStores();
                  for (let i = 0; i < order.length; i += chunk) {
                    await s.events.append(order.slice(i, i + chunk));
                    await foldPending(s.events, s.scores, { burstWindow: window, batchSize: 2 });
                  }
                  const incremental = await s.scores.getAll();
                  results.push(incremental);
                  expectScoresClose(
                    incremental,
                    modelScores(await s.events.readAfter(0), HALF_LIVES, window),
                  );
                  await rebuildScores(s.events, s.scores, { burstWindow: window });
                  expectScoresClose(await s.scores.getAll(), incremental);
                  await s.close();
                }
                expectScoresClose(
                  results[1] as Map<string, ItemScores<string>>,
                  results[0] as Map<string, ItemScores<string>>,
                );
              },
            ),
            { numRuns },
          );
        },
      );

      it(
        'refolds canonically when a late event lands before a counted one',
        { timeout },
        async () => {
          const s = await openStores();
          await s.events.append([
            ev('a', 'edit', X, NOW - 7000),
            ev('b', 'edit', X, NOW - 3000), // counts (4000 after a)
          ]);
          await foldPending(s.events, s.scores, { burstWindow: H });
          // Synced late: an edit between them. Now b is within the hour of it.
          await s.events.append([ev('late', 'edit', X, NOW - 5000)]);
          const r = await foldPending(s.events, s.scores, { burstWindow: H });
          expect(r.refolded).toBe(true);
          const x = await s.scores.getItem(X);
          // a counts; late is 2000 after a: dropped; b is 4000 after a: counts. Same as before.
          expect(x?.day?.edit).toBeCloseTo(
            combineAll([NOW - 7000, NOW - 3000].map((t) => eventScore(1, t, day))),
            9,
          );
          await s.events.append([ev('early', 'edit', X, NOW - 9000)]);
          await foldPending(s.events, s.scores, { burstWindow: H });
          // early counts; a is 2000 after it: dropped; late is 4000 after early: counts; b is 2000 after late: dropped.
          expect((await s.scores.getItem(X))?.day?.edit).toBeCloseTo(
            combineAll([NOW - 9000, NOW - 5000].map((t) => eventScore(1, t, day))),
            9,
          );
          expect(await s.scores.burstState([X])).toEqual(new Map([[X, { edit: NOW - 5000 }]]));
        },
      );

      it('rebuilds when the window changes, or throws if asked to', { timeout }, async () => {
        const s = await openStores();
        await s.events.append([ev('a', 'read', X, NOW - 90), ev('b', 'read', X, NOW - 50)]);
        await foldPending(s.events, s.scores);
        expect(await s.scores.foldState()).toEqual({ cursor: 2, halfLives: { ...HALF_LIVES } });
        await expect(
          foldPending(s.events, s.scores, { burstWindow: 60, onHalfLifeMismatch: 'throw' }),
        ).rejects.toBeInstanceOf(BurstWindowMismatchError);
        await expect(
          settle(() =>
            s.scores.applyFold({
              fromCursor: 2,
              toCursor: 2,
              halfLives: HALF_LIVES,
              burstWindow: 60,
              ops: [],
            }),
          ),
        ).rejects.toBeInstanceOf(BurstWindowMismatchError);
        const r = await foldPending(s.events, s.scores, { burstWindow: 60 });
        expect(r).toMatchObject({ rebuilt: true, events: 2, collapsed: 1 });
        expect((await s.scores.foldState()).burstWindow).toBe(60);
        expect((await s.scores.getItem(X))?.day?.read).toBe(eventScore(1, NOW - 90, day));
        const back = await foldPending(s.events, s.scores, { burstWindow: 0 });
        expect(back).toMatchObject({ rebuilt: true, events: 2 });
        expect(back.collapsed).toBeUndefined();
        expect(await s.scores.foldState()).toEqual({ cursor: 2, halfLives: { ...HALF_LIVES } });
        expect(await s.scores.burstState([X])).toEqual(new Map());
      });

      it(
        'with a window of 0, folds exactly as without the rule (property)',
        { timeout },
        async () => {
          await fc.assert(
            fc.asyncProperty(
              fc.array(burstDraftArb, { maxLength: 40 }),
              fc.integer({ min: 1, max: 5 }),
              async (drafts, batchSize) => {
                const inputs = toInputs(drafts);
                const fold = async (opts: Parameters<typeof foldPending>[2]) => {
                  const s = await openStores();
                  for (let i = 0; i < inputs.length; i += 4) {
                    await s.events.append(inputs.slice(i, i + 4));
                    await foldPending(s.events, s.scores, { batchSize, ...opts });
                  }
                  const out = {
                    scores: await s.scores.getAll(),
                    state: await s.scores.foldState(),
                    burst: await s.scores.burstState(ITEMS),
                  };
                  await s.close();
                  return out;
                };
                const plain = await fold({});
                const zero = await fold({ burstWindow: 0 });
                expect(zero).toEqual(plain);
                expect(zero.burst.size).toBe(0);
                expect('burstWindow' in zero.state).toBe(false);
                // And exactly the model's every-event scores (no event is dropped).
                const s = await openStores();
                await s.events.append(inputs);
                await rebuildScores(s.events, s.scores, { burstWindow: 0 });
                expectScoresClose(
                  await s.scores.getAll(),
                  modelScores(await s.events.readAfter(0)),
                );
                await s.close();
              },
            ),
            { numRuns },
          );
        },
      );

      it(
        'retries when another folder commits first, counting nothing twice',
        { timeout },
        async () => {
          const s = await openStores();
          await s.events.append([ev('a', 'read', X, NOW - 9000), ev('b', 'read', X, NOW - 8000)]);
          let raced = false;
          const racing = wrapScores(s.scores, {
            applyFold: async (batch) => {
              if (!raced) {
                raced = true;
                await foldPending(s.events, s.scores, { burstWindow: H });
                await s.events.append([ev('c', 'read', X, NOW - 100)]);
              }
              return s.scores.applyFold(batch);
            },
          });
          const result = await foldPending(s.events, racing, { burstWindow: H });
          expect(result).toMatchObject({ conflicts: 1, events: 1, collapsed: 0 });
          expectScoresClose(
            await s.scores.getAll(),
            modelScores(await s.events.readAfter(0), HALF_LIVES, H),
          );
          expect(await s.scores.burstState([X])).toEqual(new Map([[X, { read: NOW - 100 }]]));
        },
      );
    });

    // -- Notes and links -----------------------------------------------------

    describe('notes and links', () => {
      const A = n('a');
      const B = n('b');
      const C = n('c');
      const D = n('d');
      const COBALT = n('cobalt idea');
      const EMBER = n('ember plan');

      it('upserts, reads, lists and removes notes by id', { timeout }, async () => {
        const s = await openStores();
        await s.notes.upsertNote(note(B, 'memos/b.md'));
        await s.notes.upsertNote(note(A, 'memos/a.md', { title: 'First' }));
        await s.notes.upsertNote(
          note(D, 'diary/2026/01/2026-01-02.md', { role: 'dated', date: '2026-01-02' }),
        );
        // Renamed: the same id at a new path, with a new title.
        await s.notes.upsertNote(note(A, 'memos/z.md', { title: 'Renamed', contentHash: 'h2' }));
        expect(await s.notes.getNote(A)).toEqual(
          note(A, 'memos/z.md', { title: 'Renamed', contentHash: 'h2' }),
        );
        expect(await s.notes.getNote(C)).toBeUndefined();
        expect((await s.notes.listNotes()).map((x) => x.path)).toEqual([
          'diary/2026/01/2026-01-02.md',
          'memos/b.md',
          'memos/z.md',
        ]);
        expect((await s.notes.listNotes({ role: 'dated' }))[0]?.date).toBe('2026-01-02');
        expect(await s.notes.removeNote(B)).toBe(true);
        expect(await s.notes.removeNote(B)).toBe(false);
        expect((await s.notes.listNotes()).length).toBe(2);
        for (const bad of [
          note('memos/x.md', 'memos/x.md'),
          note(f('x'), 'memos/x.md'),
          note(C, ''),
          note(C, 'memos/x.md', { mtime: 1.5 }),
          note(C, 'memos/x.md', { role: 'excluded' as never }),
          note(C, 'memos/x.md', { date: 'yesterday' }),
          note(C, 'memos/x.md', { contentHash: '' }),
        ]) {
          await expect(settle(() => s.notes.upsertNote(bad))).rejects.toBeInstanceOf(RangeError);
        }
      });

      it('replaces links and answers backlinks and dangling counts', { timeout }, async () => {
        const s = await openStores();
        await s.notes.replaceLinks(A, [
          { target: B, dangling: false },
          { target: COBALT, dangling: true },
          { target: B, dangling: false },
        ]);
        await s.notes.replaceLinks(B, [
          { target: COBALT, dangling: true },
          { target: EMBER, dangling: true },
        ]);
        await s.notes.replaceLinks(C, [{ target: EMBER, dangling: true }]);
        await s.notes.replaceLinks(D, [{ target: COBALT, dangling: true }]);
        expect(await s.notes.linksFrom(A)).toEqual(
          [
            { target: B, dangling: false },
            { target: COBALT, dangling: true },
          ].sort((x, y) => (x.target < y.target ? -1 : 1)),
        );
        expect(await s.notes.backlinks(COBALT)).toEqual([A, B, D].sort());
        expect(await s.notes.backlinks(B)).toEqual([A]);
        expect(await s.notes.danglingTargets()).toEqual([
          { id: COBALT, count: 3 },
          { id: EMBER, count: 2 },
        ]);
        await s.notes.replaceLinks(A, [{ target: C, dangling: false }]);
        expect(await s.notes.backlinks(B)).toEqual([]);
        await s.notes.upsertNote(note(D, 'memos/d.md'));
        await s.notes.removeNote(D);
        expect(await s.notes.linksFrom(D)).toEqual([]);
        expect(await s.notes.danglingTargets()).toEqual([
          { id: EMBER, count: 2 },
          { id: COBALT, count: 1 },
        ]);
        // A target linked dangling by one note and placed by another (a pass
        // in progress) counts only where flagged.
        await s.notes.replaceLinks(D, [{ target: EMBER, dangling: false }]);
        expect((await s.notes.danglingTargets())[0]).toEqual({ id: EMBER, count: 2 });
        // Ties go by id.
        await s.notes.replaceLinks(C, [{ target: COBALT, dangling: true }]);
        expect(await s.notes.danglingTargets()).toEqual([
          { id: COBALT, count: 2 },
          { id: EMBER, count: 1 },
        ]);
        await s.notes.replaceLinks(B, []);
        await s.notes.replaceLinks(C, []);
        expect(await s.notes.danglingTargets()).toEqual([]);
        for (const bad of ['', 'memos/x.md', f('memos')]) {
          await expect(
            settle(() => s.notes.replaceLinks(A, [{ target: bad, dangling: true }])),
          ).rejects.toBeInstanceOf(RangeError);
        }
      });

      it('keeps notes and links across a reopen', { timeout }, async () => {
        let s = await openStores();
        await s.notes.upsertNote(note(A, 'memos/a.md'));
        await s.notes.replaceLinks(A, [{ target: COBALT, dangling: true }]);
        s = await reopen(s);
        expect(await s.notes.getNote(A)).toEqual(note(A, 'memos/a.md'));
        expect(await s.notes.danglingTargets()).toEqual([{ id: COBALT, count: 1 }]);
      });
    });

    // -- Term index ------------------------------------------------------------

    describe('term index', () => {
      const GARDEN = n('garden');
      const ONE = n('one');
      const TWO = n('two');

      it('stores sections with stable ids', { timeout }, async () => {
        const s = await openStores();
        await s.terms.replaceSections(GARDEN, 'Garden plans', [
          { heading: null, body: 'Tomatoes need sun.', startLine: 1, endLine: 2 },
          { heading: 'Planting', body: 'Planted tomatoes by the river.', startLine: 3, endLine: 6 },
        ]);
        const id = sectionId(GARDEN, 1);
        expect(id).toBe(`${GARDEN}#1`);
        expect(await s.terms.getSection(id)).toEqual({
          id,
          note: GARDEN,
          index: 1,
          title: 'Garden plans',
          heading: 'Planting',
          body: 'Planted tomatoes by the river.',
          startLine: 3,
          endLine: 6,
          lengths: { title: 2, heading: 1, body: 5 },
        });
        expect((await s.terms.sectionsOf(GARDEN)).map((x) => x.heading)).toEqual([
          null,
          'Planting',
        ]);
        expect(await s.terms.getSection(`${GARDEN}#7`)).toBeUndefined();
        expect(await s.terms.getSection('nonsense')).toBeUndefined();
        expect(await s.terms.removeSections(GARDEN)).toBe(true);
        expect(await s.terms.removeSections(GARDEN)).toBe(false);
        expect(await s.terms.sectionsOf(GARDEN)).toEqual([]);
        await expect(
          settle(() => s.terms.replaceSections('memos/garden.md', 'X', [])),
        ).rejects.toBeInstanceOf(RangeError);
      });

      it('does not index or search for an over-long word', { timeout }, async () => {
        const s = await openStores();
        const BLOB = n('blob');
        // One 600 KB word: far more than a Postgres index row can hold.
        const huge = 'w'.repeat(600_000);
        const long = `${'v'.repeat(MAX_TERM_LENGTH)}x`;
        await s.terms.replaceSections(BLOB, `Lichen ${long}`, [
          { heading: null, body: `granite ${huge} lichen moss` },
        ]);
        expect(await s.terms.documentFrequency('granit')).toBe(1);
        expect(await s.terms.documentFrequency(huge)).toBe(0);
        expect(await s.terms.documentFrequency(long)).toBe(0);
        const fresh = new MemoryKeywordIndex();
        for (const sec of await s.terms.sectionsOf(BLOB)) {
          fresh.add(sec.id, { title: sec.title, heading: sec.heading ?? '', body: sec.body });
        }
        for (const q of ['lichen', '"granite lichen"', '"lichen moss"', long, `granite ${huge}`]) {
          expect(await searchSource(s.terms, q), q.slice(0, 40)).toEqual(fresh.search(q));
        }
        // The word is skipped, not removed: a phrase does not match across it.
        expect(await searchSource(s.terms, '"granite lichen"')).toEqual([]);
        expect((await searchSource(s.terms, long)).length).toBe(0);
        expect((await searchSource(s.terms, `granite ${huge}`)).map((h) => h.id)).toEqual([
          `${BLOB}#0`,
        ]);
      });

      it(
        'matches a fresh MemoryKeywordIndex after any replaces and removes (property)',
        { timeout },
        async () => {
          await fc.assert(
            fc.asyncProperty(fc.array(termOpArb, { maxLength: 12 }), async (ops) => {
              const s = await openStores();
              const final = new Map<string, { title: string; sections: SectionInput[] }>();
              for (const op of ops) {
                if (op.op === 'replace') {
                  await s.terms.replaceSections(op.note, op.title, op.sections);
                  final.set(op.note, { title: op.title, sections: op.sections });
                } else {
                  await s.terms.removeSections(op.note);
                  final.delete(op.note);
                }
              }
              const fresh = new MemoryKeywordIndex();
              for (const [id, { title, sections }] of [...final].sort(([a], [b]) =>
                a < b ? -1 : 1,
              )) {
                sections.forEach((sec, i) =>
                  fresh.add(sectionId(id, i), {
                    title,
                    heading: sec.heading ?? '',
                    body: sec.body,
                  }),
                );
              }
              expect(await s.terms.statistics()).toEqual(fresh.statistics());
              expect(await s.terms.corpusStats()).toEqual(fresh.corpusStats());
              for (const q of QUERIES) {
                expect(await searchSource(s.terms, q), q).toEqual(fresh.search(q));
                expect(await searchSource(s.terms, q, { mode: 'all' }), q).toEqual(
                  fresh.search(q, { mode: 'all' }),
                );
              }
              await s.close();
            }),
            { numRuns },
          );
        },
      );

      it(
        'answers postings with positions, and a phrase query matches the reference',
        { timeout },
        async () => {
          const s = await openStores();
          await s.terms.replaceSections(ONE, 'Maple compost', [
            { heading: 'Tomatoes planted', body: 'tomatoes planted near the maple compost pile' },
            { heading: null, body: 'compost then maple, never maple compost together' },
          ]);
          await s.terms.replaceSections(TWO, 'Harbor', [
            { heading: 'Lantern', body: 'maple and compost separately' },
          ]);
          const postings = [...(await s.terms.postings('mapl', { withPositions: true }))].sort(
            (a, b) => (a.id < b.id ? -1 : 1),
          );
          expect(postings.map((p) => [p.id, p.tf, p.positions])).toEqual(
            [
              [
                `${ONE}#0`,
                { title: 1, heading: 0, body: 1 },
                { title: [0], heading: [], body: [4] },
              ],
              [
                `${ONE}#1`,
                { title: 1, heading: 0, body: 2 },
                { title: [0], heading: [], body: [2, 4] },
              ],
              [
                `${TWO}#0`,
                { title: 0, heading: 0, body: 1 },
                { title: [], heading: [], body: [0] },
              ],
            ].sort((a, b) => ((a[0] as string) < (b[0] as string) ? -1 : 1)),
          );
          expect(await s.terms.documentFrequency('mapl')).toBe(3);
          expect(await s.terms.documentFrequency('absent')).toBe(0);
          const fresh = new MemoryKeywordIndex();
          for (const id of [ONE, TWO]) {
            for (const sec of await s.terms.sectionsOf(id)) {
              fresh.add(sec.id, { title: sec.title, heading: sec.heading ?? '', body: sec.body });
            }
          }
          const hits = await searchSource(s.terms, '"maple compost"');
          expect(hits).toEqual(fresh.search('"maple compost"'));
          expect(hits.map((h) => h.id)).toEqual([`${ONE}#1`, `${ONE}#0`]);
        },
      );

      it('records its analyzer and reports a mismatch until reset', { timeout }, async () => {
        let s = await openStores({ analyzer: { stem: true } });
        expect(s.terms.analyzer).toMatchObject({ stem: true });
        expect(s.terms.analyzerMismatch({ stem: true })).toBeNull();
        expect(s.terms.analyzerMismatch()).toBeNull();
        await s.terms.replaceSections(ONE, 'Tomatoes', [{ heading: null, body: 'planting' }]);
        s = await reopen(s, { analyzer: { stem: false } });
        expect(s.terms.analyzer).toMatchObject({ stem: true });
        expect(s.terms.analyzerMismatch({ stem: false })).toMatchObject({
          stored: { stem: true },
          requested: { stem: false },
        });
        // Writes keep using the stored analyzer, so the index stays consistent.
        await s.terms.replaceSections(TWO, 'Tomatoes', [{ heading: null, body: 'planting' }]);
        expect(await s.terms.documentFrequency('plant')).toBe(2);
        await s.resetIndex({ analyzer: { stem: false } });
        expect(s.terms.analyzer).toMatchObject({ stem: false });
        expect(s.terms.analyzerMismatch({ stem: false })).toBeNull();
        await s.terms.replaceSections(ONE, 'Tomatoes', [{ heading: null, body: 'planting' }]);
        expect(await s.terms.documentFrequency('planting')).toBe(1);
        s = await reopen(s, { analyzer: { stem: false } });
        expect(s.terms.analyzer).toMatchObject({ stem: false });
      });

      it('adopts the requested analyzer when the index is empty', { timeout }, async () => {
        let s = await openStores({ analyzer: { stem: true } });
        s = await reopen(s, { analyzer: { stem: false } });
        expect(s.terms.analyzer).toMatchObject({ stem: false });
        expect(s.terms.analyzerMismatch({ stem: false })).toBeNull();
      });
    });

    // -- The aggregate -------------------------------------------------------------

    describe('stores', () => {
      it('keeps meta and index meta apart', { timeout }, async () => {
        const s = await openStores();
        await s.meta.set('k', 'durable');
        await s.indexMeta.set('k', 'derived');
        expect(await s.meta.get('k')).toBe('durable');
        expect(await s.indexMeta.get('k')).toBe('derived');
        await s.meta.set('k', 'durable 2');
        expect(await s.meta.get('k')).toBe('durable 2');
        await s.indexMeta.delete('k');
        expect(await s.indexMeta.get('k')).toBeUndefined();
        expect(await s.meta.get('missing')).toBeUndefined();
      });

      it('commits an index transaction, or rolls all of it back', { timeout }, async () => {
        const s = await openStores();
        const EMBER = n('ember plan');
        await s.events.append([ev('a', 'read', X, NOW - 9)]);
        const result = await s.indexTransaction(async () => {
          await s.notes.upsertNote(note(X, 'memos/x.md'));
          await s.notes.replaceLinks(X, [{ target: EMBER, dangling: true }]);
          await s.indexTransaction(() =>
            s.terms.replaceSections(X, 'X', [{ heading: null, body: 'harbor lantern' }]),
          );
          await foldPending(s.events, s.scores);
          return 'done';
        });
        expect(result).toBe('done');
        const committed = await snapshotAll(s);
        expect(committed.notes.length).toBe(1);
        expect(committed.state.cursor).toBe(1);

        await s.events.append([ev('b', 'read', X, NOW - 8)]);
        await expect(
          s.indexTransaction(async () => {
            await s.notes.upsertNote(note(Y, 'memos/y.md'));
            await s.notes.removeNote(X);
            await s.notes.replaceLinks(Y, [{ target: n('cobalt idea'), dangling: true }]);
            await s.terms.replaceSections(X, 'X', [{ heading: null, body: 'glacier' }]);
            await s.terms.replaceSections(Y, 'Y', [{ heading: 'Meadow', body: 'violin' }]);
            await s.indexMeta.set('scan', 'partial');
            await foldPending(s.events, s.scores);
            throw new Error('index pass failed');
          }),
        ).rejects.toThrow('index pass failed');
        expect(await snapshotAll(s)).toEqual(committed);
        expect(await s.indexMeta.get('scan')).toBeUndefined();
        expect(await s.notes.linksFrom(X)).toEqual([{ target: EMBER, dangling: true }]);
        expect(await searchSource(s.terms, 'harbor')).toHaveLength(1);
        expect(await searchSource(s.terms, 'glacier')).toHaveLength(0);
        // Events are not covered by the index transaction.
        expect(await s.events.lastSeq()).toBe(2);
        // And the stores still work afterwards.
        await foldPending(s.events, s.scores);
        expect((await s.scores.foldState()).cursor).toBe(2);
      });

      it(
        'resets derived data, keeps original data, and rebuilds the same scores',
        { timeout },
        async () => {
          let s = await openStores();
          await s.events.append([
            ev('a', 'read', X, NOW - 900),
            ev('b', 'mention', Z, NOW - 800),
            nm('c', createNoteRecord(Z, R, 'Tundra'), NOW - 700),
            ev('d', 'edit', Z, NOW - 600),
          ]);
          await s.events.appendChanges([
            { id: 'c1', time: NOW, client: CLIENT, message: null, op: null, notes: [X] },
          ]);
          await refreshNames(s.events, s.names);
          await s.meta.set('client', CLIENT);
          await s.indexMeta.set('scan', 'done');
          await s.notes.upsertNote(note(X, 'memos/x.md'));
          await s.notes.replaceLinks(X, [{ target: Z, dangling: false }]);
          await s.terms.replaceSections(X, 'X', [{ heading: null, body: 'tundra' }]);
          await foldPending(s.events, s.scores, { batchSize: 1 });
          const scores = await s.scores.getAll();

          await s.resetIndex();
          expect(await s.notes.listNotes()).toEqual([]);
          expect(await s.notes.linksFrom(X)).toEqual([]);
          expect((await s.terms.statistics()).sectionCount).toBe(0);
          expect(await s.scores.foldState()).toEqual({ cursor: 0, halfLives: null });
          expect((await s.scores.getAll()).size).toBe(0);
          expect(await s.indexMeta.get('scan')).toBeUndefined();
          expect(await s.events.lastSeq()).toBe(4);
          expect((await s.events.changes()).length).toBe(1);
          expect(await s.meta.get('client')).toBe(CLIENT);
          expect(await s.names.head()).toBe(1);

          s = await reopen(s);
          await foldPending(s.events, s.scores);
          expectScoresClose(await s.scores.getAll(), scores);
          expect((await namesAt(s.names)).path(Z)).toBe('Tundra.md');
        },
      );

      it('keeps derived data across a reopen', { timeout }, async () => {
        let s = await openStores();
        await s.events.append([ev('a', 'read', X, NOW - 9)]);
        await s.notes.upsertNote(note(X, 'memos/x.md'));
        await s.notes.replaceLinks(X, [{ target: n('saffron'), dangling: true }]);
        await s.terms.replaceSections(X, 'X', [{ heading: 'Falcon', body: 'quartz pebble' }]);
        await s.indexMeta.set('scan', 'done');
        await foldPending(s.events, s.scores);
        const before = await snapshotAll(s);
        s = await reopen(s);
        expect(await snapshotAll(s)).toEqual(before);
        expect(await s.indexMeta.get('scan')).toBe('done');
        expect(await searchSource(s.terms, 'quartz')).toHaveLength(1);
      });
    });
  });
}
