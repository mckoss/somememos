// The table's live head indexes against the snapshot's own (built from the
// history): whatever records arrive, and whatever `tryApply` tries and
// undoes, reading the table at its head says exactly what a frozen snapshot
// of that revision says once the table has moved on. Invented names only.

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { normalizeDanglingKey } from '../markdown/resolve.js';
import { ROOT_FOLDER_ID, derivedId } from './ids.js';
import {
  createFolderRecord,
  createLinkRecord,
  createNoteRecord,
  deleteRecord,
  mergeRecord,
  moveRecord,
  renameRecord,
  retargetRecord,
  type NameRecord,
} from './records.js';
import { NameTable, type NameView } from './table.js';

const NAMES = ['Alpha', 'alpha', 'Beta', 'Gamma', 'delta', 'Delta', 'notes', 'x'];
const note = (k: number) => derivedId('note', `live-note-${k}`);
const folder = (k: number) => derivedId('folder', `live-folder-${k}`);
const link = (k: number) => derivedId('link', `live-link-${k}`);

type Draft = { op: number; k: number; j: number; name: number; folder: number };
const draftArb: fc.Arbitrary<Draft> = fc.record({
  op: fc.nat(11),
  k: fc.nat(6),
  j: fc.nat(6),
  name: fc.nat(NAMES.length - 1),
  folder: fc.nat(4),
});

/** A record for the draft (it may or may not apply). */
function recordFor(t: NameView, d: Draft): NameRecord {
  const folders = [ROOT_FOLDER_ID, ...t.folders().map((e) => e.id)];
  const parent = folders[d.folder % folders.length] as string;
  const name = NAMES[d.name] as string;
  const n = t.get(note(d.k));
  const placedNote = n && n.parent !== null && n.id === note(d.k) ? n : undefined;
  const l = t.get(link(d.k));
  const fo = t.get(folder(d.k));
  switch (d.op) {
    case 0:
    case 1:
      return createNoteRecord(note(d.k), parent, name);
    case 2:
      return createNoteRecord(note(d.k), null, name);
    case 3:
      return createFolderRecord(folder(d.k), parent, name);
    case 4:
      return placedNote ? renameRecord(placedNote, name) : createNoteRecord(note(d.k), null, name);
    case 5:
      return placedNote
        ? moveRecord(placedNote, parent)
        : createFolderRecord(folder(d.k), parent, name);
    case 6:
      return placedNote ? deleteRecord(placedNote) : createNoteRecord(note(d.k), parent, name);
    case 7:
      return createLinkRecord(link(d.k), parent, name, note(d.j));
    case 8:
      return l && l.parent !== null
        ? retargetRecord(l, note(d.j))
        : createLinkRecord(link(d.k), parent, name, note(d.j));
    case 9:
      return mergeRecord({ id: note(d.k), object: 'note', parent: null, name: null }, note(d.j));
    case 10:
      return fo && fo.parent !== null && fo.id === folder(d.k)
        ? mergeRecord(fo, folder(d.j))
        : createFolderRecord(folder(d.k), parent, name);
    default:
      return fo && fo.parent !== null && fo.id === folder(d.k)
        ? moveRecord(fo, parent, name)
        : createFolderRecord(folder(d.k), parent, name);
  }
}

const ALL_IDS = [
  ROOT_FOLDER_ID,
  ...[0, 1, 2, 3, 4, 5, 6].flatMap((k) => [note(k), folder(k), link(k)]),
];

/** Everything a view says, through every read. */
function dump(v: NameView) {
  const keys = new Set(NAMES.map((x) => normalizeDanglingKey(x)));
  const paths = new Set<string>();
  for (const id of ALL_IDS) {
    const p = v.path(id);
    if (p !== null) {
      paths.add(p);
      paths.add(p.toUpperCase());
    }
  }
  const s = v.snapshot();
  return {
    revision: v.revision,
    entries: v.entries(),
    aliases: v.aliases(),
    notes: v.notes(),
    unplaced: v.unplacedNotes(),
    folders: v.folders(),
    links: v.links(),
    byId: ALL_IDS.map((id) => ({
      id,
      get: v.get(id),
      alias: v.resolveAlias(id),
      isAlias: v.isAlias(id),
      path: v.path(id),
      children: v.children(id),
      linksTo: v.linksTo(id),
      noteFor: v.noteFor(id),
      aliasesOf: s.aliasesOf(id).sort(),
    })),
    keys: [...keys].map((k) => ({ k, dangling: v.danglingByKey(k), named: s.withNameKey(k) })),
    lookups: [...paths].sort().map((p) => [p, v.lookup(p), v.lookupNote(p)]),
  };
}

describe('the live head indexes', () => {
  it('read exactly what a frozen snapshot of the same revision reads (property)', async () => {
    await fc.assert(
      fc.property(
        fc.array(fc.record({ d: draftArb, trial: fc.boolean(), more: draftArb }), {
          maxLength: 40,
        }),
        (steps) => {
          const t = new NameTable();
          let seq = 0;
          for (const step of steps) {
            if (step.trial) {
              // A trial changes nothing, applied or not.
              const before = dump(t);
              const records = [recordFor(t, step.d), recordFor(t, step.more)];
              const r = t.tryApply(records, t.revision + 1);
              expect(typeof r.ok).toBe('boolean');
              expect(dump(t)).toEqual(before);
              continue;
            }
            const live = dump(t);
            const at = t.revision;
            const result = t.apply(recordFor(t, step.d), (seq += 2));
            if (!result.ok) {
              expect(dump(t)).toEqual(live);
              continue;
            }
            // The former head, now read from the history.
            expect(dump(t.asOf(at))).toEqual(live);
            // And a copy reads as the table does.
            expect(dump(t.clone())).toEqual(dump(t));
          }
          // The head through a snapshot, and once more after the table moves on.
          const head = dump(t);
          expect(dump(t.snapshot())).toEqual(head);
          const s = t.snapshot();
          t.apply(createFolderRecord(folder(99), ROOT_FOLDER_ID, 'zz-later'), seq + 2);
          expect(dump(s)).toEqual(head);
        },
      ),
      { numRuns: 300 },
    );
  });

  it('changedSince names what the records in between named', () => {
    const t = new NameTable();
    t.apply(createFolderRecord(folder(1), ROOT_FOLDER_ID, 'a'), 1);
    t.apply(createNoteRecord(note(1), folder(1), 'one'), 2);
    t.apply(createNoteRecord(note(2), null, 'two'), 5);
    t.apply(renameRecord(t.get(note(1)) as NonNullable<ReturnType<NameTable['get']>>, 'uno'), 7);
    expect(t.changedSince(2)).toEqual([note(2), note(1)]);
    expect(t.asOf(5).changedSince(1)).toEqual([note(1), note(2)]);
    expect(t.changedSince(7)).toEqual([]);
    expect(t.hasRevision(5)).toBe(true);
    expect(t.hasRevision(4)).toBe(false);
    expect(t.hasRevision(0)).toBe(true);
  });
});
