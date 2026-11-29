// `NamesReplay` (the engine's incremental refresh) against the reference full
// replay: two copies of one brain receive the same log entries, one refreshed
// by each, and after every refresh both hold the same table, the same head
// and the same revision history. Invented names only.

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ROOT_FOLDER_ID, derivedId } from '../names/ids.js';
import {
  createFolderRecord,
  createNoteRecord,
  deleteRecord,
  moveRecord,
  renameRecord,
  type NameRecord,
} from '../names/records.js';
import type { NameTable } from '../names/table.js';
import { createMemoryStores } from './memory.js';
import { NamesReplay, refreshNamesByFullReplay } from './names.js';
import type { NameInput, Stores } from './types.js';

const NOW = 1_800_000_000;
const NAMES = ['Alpha', 'alpha', 'Beta', 'Gamma', 'notes'];
const note = (k: number) => derivedId('note', `replay-note-${k}`);
const folder = (k: number) => derivedId('folder', `replay-folder-${k}`);

type Step =
  | { t: 'local' | 'remote'; op: number; k: number; name: number; folder: number; m: number }
  | { t: 'settle'; k: number; accept: boolean; m: number }
  | { t: 'event' }
  | { t: 'refresh' };

const draft = {
  op: fc.nat(5),
  k: fc.nat(4),
  name: fc.nat(NAMES.length - 1),
  folder: fc.nat(2),
  m: fc.integer({ min: 1, max: 40 }),
};
const stepArb: fc.Arbitrary<Step> = fc.oneof(
  { weight: 6, arbitrary: fc.record({ t: fc.constant('local' as const), ...draft }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('remote' as const), ...draft }) },
  {
    weight: 2,
    arbitrary: fc.record({
      t: fc.constant('settle' as const),
      k: fc.nat(),
      accept: fc.boolean(),
      m: fc.integer({ min: 1, max: 40 }),
    }),
  },
  { weight: 2, arbitrary: fc.constant({ t: 'event' as const }) },
  { weight: 4, arbitrary: fc.constant({ t: 'refresh' as const }) },
);

function recordFor(t: NameTable, s: { op: number; k: number; name: number; folder: number }) {
  const folders = [ROOT_FOLDER_ID, ...t.folders().map((e) => e.id)];
  const parent = folders[s.folder % folders.length] as string;
  const name = NAMES[s.name] as string;
  const found = t.get(note(s.k));
  const placed = found && found.parent !== null ? found : undefined;
  switch (s.op) {
    case 0:
    case 1:
      return createNoteRecord(note(s.k), parent, name);
    case 2:
      return createFolderRecord(folder(s.k), parent, name);
    case 3:
      return placed ? renameRecord(placed, name) : createNoteRecord(note(s.k), null, name);
    case 4:
      return placed ? moveRecord(placed, parent) : createNoteRecord(note(s.k), null, name);
    default:
      return placed ? deleteRecord(placed) : createNoteRecord(note(s.k), parent, name);
  }
}

const dump = (t: NameTable) => ({
  revision: t.revision,
  entries: t.entries(),
  aliases: t.aliases(),
  paths: t.entries().map((e) => [e.id, t.path(e.id)]),
});

const history = async (s: Stores) => ({
  head: await s.names.head(),
  revisions: await s.names.revisionsAfter(0),
});

describe('the incremental names refresh', () => {
  it('always gives the table and revision history a full replay gives (property)', async () => {
    let incremental = 0;
    await fc.assert(
      fc.asyncProperty(fc.array(stepArb, { maxLength: 40 }), async (steps) => {
        const a = createMemoryStores({ now: () => NOW });
        const b = createMemoryStores({ now: () => NOW });
        const replay = new NamesReplay();
        let settled = false;
        let i = 0;
        let table = (await replay.refresh(a.events, a.names)).table;
        const check = async () => {
          // A settlement can reorder the replay without appending: the engine
          // refreshes in full after one, and so does this test.
          const r = await replay.refresh(a.events, a.names, { full: settled });
          if (!settled) incremental++;
          settled = false;
          const ref = await refreshNamesByFullReplay(b.events, b.names);
          expect(dump(r.table)).toEqual(dump(ref.table));
          expect(r.head).toBe(ref.head);
          expect(r.previous).toBe(ref.previous);
          expect(r.changed).toBe(ref.changed);
          expect(r.forked).toBe(ref.forked);
          expect(r.refused.map((x) => x.entry)).toEqual(ref.refused.map((x) => x.entry));
          expect(await history(a)).toEqual(await history(b));
          table = r.table;
        };
        for (const step of steps) {
          if (step.t === 'refresh') {
            await check();
            continue;
          }
          let entries: NameInput[] | null = null;
          if (step.t === 'local' || step.t === 'remote') {
            const record: NameRecord = recordFor(table, step);
            entries = [
              {
                id: `e${i++}`,
                kind: 'name',
                record,
                time: NOW - 1,
                client: 'c',
                ...(step.t === 'remote' ? { mutation: step.m } : {}),
              },
            ];
          }
          for (const s of [a, b]) {
            if (entries) await s.events.append(entries);
            else if (step.t === 'event') {
              await s.events.append([
                { id: `v${i}`, kind: 'read', item: note(0), time: NOW - 1, client: 'c' },
              ]);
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
            }
          }
          if (step.t === 'event') i++;
          if (step.t === 'settle') settled = true;
        }
        await check();
      }),
      { numRuns: 400 },
    );
    expect(incremental).toBeGreaterThan(0);
  });
});
