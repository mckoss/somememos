// Property tests for the name table and the stored and visible forms of text.
// All names and text are invented.

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { wikiLinkSpans } from '../markdown/index.js';
import {
  NameTable,
  ROOT_FOLDER_ID,
  createFolderRecord,
  createLinkRecord,
  createNoteRecord,
  deleteRecord,
  idGenerator,
  linkedIds,
  mergeRecord,
  moveRecord,
  readBack,
  render,
  renameRecord,
  resolveTarget,
  respell,
  retargetRecord,
  seededRandom,
  type NameEntry,
  type NameRecord,
  type NameView,
} from './index.js';

// Duplicates across folders, case and Unicode variants, characters special to
// wiki-links, and names that look like attachments or markdown files.
const NOTE_NAMES = [
  'Alpha',
  'alpha',
  'ALPHA',
  'Café',
  'CAFÉ',
  'Ünïcode',
  'note one',
  'Idea',
  'x.y',
  'Foo#bar',
  'a|b',
  'br[ack]et',
  'tick`s',
  'photo.png',
  'Notes.md',
  'Beta',
  'beta',
  'CLAUDE',
  'Agents',
  'ß',
  'Straße',
];
const FOLDER_NAMES = ['memos', 'Memos', 'deep', 'Projects', 'café', 'x.md', 'a#b'];
const DANGLING_NAMES = ['Someday', 'someday', 'projects/Plan', 'a:b', 'Alpha', 'idea', 'x.y'];
const TYPED_TARGETS = [
  'nothing here',
  'Nothing Here.md',
  '../memos/Alpha',
  './Alpha',
  'memos/alpha',
  'deep/Idea',
  'photo.png',
  'scan.PDF',
  'CAFE\u0301',
  'id:n_0000000000000000',
  'id:f_root',
  'projects/plan',
];
const HEADINGS = [undefined, 'Part', '  spaced  heading ', '^block1'];
const LABELS = [undefined, 'label', ' two words ', 'a\\|b'];

type Op =
  | { t: 'note' | 'folder' | 'link' | 'dangling'; a: number; b: number; c: number }
  | { t: 'rename' | 'move' | 'delete' | 'retarget' | 'merge'; a: number; b: number; c: number };

const opArb: fc.Arbitrary<Op> = fc.record({
  t: fc.constantFrom(
    'note',
    'note',
    'note',
    'folder',
    'folder',
    'link',
    'dangling',
    'rename',
    'move',
    'delete',
    'retarget',
    'merge',
  ),
  a: fc.nat(),
  b: fc.nat(),
  c: fc.nat(),
});

const pick = <T>(list: readonly T[], i: number): T | undefined =>
  list.length === 0 ? undefined : list[i % list.length];

function placedFolders(t: NameView): string[] {
  return [ROOT_FOLDER_ID, ...t.folders().map((e) => e.id)];
}

/** The record an op stands for in the table's current state, or null when it has nothing to act on. */
function recordFor(t: NameTable, op: Op, newId: ReturnType<typeof idGenerator>): NameRecord | null {
  const folder = pick(placedFolders(t), op.a) as string;
  const placed = t.entries().filter((e) => e.parent !== null);
  const notes = t.entries().filter((e) => e.object === 'note');
  switch (op.t) {
    case 'note':
      return createNoteRecord(newId('note'), folder, pick(NOTE_NAMES, op.b) as string);
    case 'folder':
      return createFolderRecord(newId('folder'), folder, pick(FOLDER_NAMES, op.b) as string);
    case 'dangling':
      return createNoteRecord(newId('note'), null, pick(DANGLING_NAMES, op.b) as string);
    case 'link': {
      const target = pick(notes, op.c);
      if (!target) return null;
      return createLinkRecord(newId('link'), folder, pick(NOTE_NAMES, op.b) as string, target.id);
    }
    case 'rename': {
      const e = pick(placed, op.c);
      if (!e) return null;
      const names = e.object === 'folder' ? FOLDER_NAMES : NOTE_NAMES;
      return renameRecord(e, pick(names, op.b) as string);
    }
    case 'move': {
      const e = pick(placed, op.c);
      if (!e) return null;
      const names = e.object === 'folder' ? FOLDER_NAMES : NOTE_NAMES;
      return moveRecord(e, folder, op.b % 2 === 0 ? undefined : (pick(names, op.b) as string));
    }
    case 'delete': {
      const e = pick(placed, op.c);
      return e ? deleteRecord(e) : null;
    }
    case 'retarget': {
      const link = pick(
        placed.filter((e) => e.object === 'link'),
        op.c,
      );
      const target = pick(notes, op.b);
      return link && target ? retargetRecord(link, target.id) : null;
    }
    case 'merge': {
      // Mostly what the server merges (an unplaced note, an empty folder),
      // sometimes what it must refuse (into itself, a placed note, into an alias).
      const candidates = t.entries().filter((e) => e.object !== 'link');
      const likely = [
        ...t.unplacedNotes(),
        ...t.folders().filter((x) => t.children(x.id).length === 0),
      ];
      const e = pick(op.c % 4 === 0 ? candidates : likely, op.c);
      if (!e) return null;
      const into =
        op.a % 7 === 0
          ? pick(t.aliases(), op.b)?.id
          : pick(
              candidates.filter((x) => x.object === e.object),
              op.b,
            )?.id;
      return into === undefined ? null : mergeRecord(e, into);
    }
  }
}

interface Built {
  table: NameTable;
  accepted: { record: NameRecord; seq: number }[];
  rejected: number;
}

/** Applies ops in order with increasing (gapped) sequence numbers, checking that a rejection changes nothing. */
function build(ops: readonly Op[], seed: number, table = new NameTable()): Built {
  const newId = idGenerator(seededRandom(seed));
  const accepted: Built['accepted'] = [];
  let rejected = 0;
  for (const op of ops) {
    const record = recordFor(table, op, newId);
    if (!record) continue;
    const seq = table.revision + 1 + (op.a % 3);
    const before = table.entries();
    const revision = table.revision;
    const result = table.apply(record, seq);
    if (result.ok) accepted.push({ record, seq });
    else {
      rejected++;
      expect(table.revision).toBe(revision);
      expect(table.entries()).toEqual(before);
    }
  }
  return { table, accepted, rejected };
}

/** Everything a view says about every object, for comparing tables. */
function dump(view: NameView) {
  return {
    revision: view.revision,
    entries: view.entries(),
    aliases: view.aliases().map((e) => [e.id, e.into, view.resolveAlias(e.id)]),
    paths: view.entries().map((e) => [e.id, view.path(e.id), view.noteFor(e.id)]),
    lookups: view.entries().map((e) => {
      const p = view.path(e.id);
      return p === null ? null : [view.lookup(p), view.lookupNote(p)];
    }),
    dangling: view.unplacedNotes().map((e: NameEntry) => e.name),
  };
}

// Visible text: links (and embeds) with targets drawn from the table's names
// and paths and from typed spellings, with headings and labels, some inside
// code spans or fences, mixed with prose.
interface PieceSpec {
  kind: number;
  target: number;
  heading: number;
  label: number;
  embed: boolean;
  sep: number;
}
const pieceArb: fc.Arbitrary<PieceSpec> = fc.record({
  kind: fc.nat(9),
  target: fc.nat(),
  heading: fc.nat(),
  label: fc.nat(),
  embed: fc.boolean(),
  sep: fc.nat(3),
});

function targetsFor(view: NameView): string[] {
  const out = new Set<string>([...NOTE_NAMES, ...DANGLING_NAMES, ...TYPED_TARGETS]);
  for (const e of [...view.notes(), ...view.links()]) {
    const path = view.path(e.id);
    if (path !== null) {
      out.add(path.slice(0, -3));
      out.add(path.toLowerCase());
    }
  }
  return [...out];
}

function visibleText(view: NameView, pieces: readonly PieceSpec[]): string {
  const targets = targetsFor(view);
  const seps = [' ', '\n', '\n\n', ' and '];
  return pieces
    .map((p) => {
      const heading = pick(HEADINGS, p.heading);
      const label = pick(LABELS, p.label);
      let inner = p.kind === 9 ? '' : (pick(targets, p.target) as string);
      if (heading !== undefined) inner += `#${heading}`;
      if (label !== undefined) inner += `|${label}`;
      if (inner === '') inner = '#Only a heading';
      const link = `${p.embed ? '!' : ''}[[${inner}]]`;
      const sep = seps[p.sep] as string;
      switch (p.kind) {
        case 0:
          return `\`${link}\`${sep}`;
        case 1:
          return `\n\`\`\`\n${link}\n\`\`\`\n${sep}`;
        case 2:
          return `Some prose, ${link}.${sep}`;
        default:
          return `${link}${sep}`;
      }
    })
    .join('');
}

function sourceFor(view: NameView, i: number): string {
  const note = pick(view.notes(), i);
  return note ? note.id : 'memos/Somewhere.md';
}

const runs = { numRuns: 150 };

describe('name table properties', () => {
  it('replaying the same records gives the same table', () => {
    fc.assert(
      fc.property(fc.array(opArb, { maxLength: 60 }), fc.nat(), (ops, seed) => {
        const { table, accepted } = build(ops, seed);
        const again = new NameTable();
        for (const { record, seq } of accepted) expect(again.apply(record, seq).ok).toBe(true);
        expect(dump(again)).toEqual(dump(table));
      }),
      runs,
    );
  });

  it('reads as of an earlier revision exactly as a table built from the prefix', () => {
    fc.assert(
      fc.property(
        fc.array(opArb, { maxLength: 50 }),
        fc.nat(),
        fc.nat(),
        fc.array(pieceArb, { maxLength: 10 }),
        (ops, seed, cut, pieces) => {
          const { table, accepted } = build(ops, seed);
          const k = accepted.length === 0 ? 0 : cut % (accepted.length + 1);
          const prefix = new NameTable();
          for (const { record, seq } of accepted.slice(0, k)) prefix.apply(record, seq);
          const seq = k === 0 ? 0 : (accepted[k - 1] as { seq: number }).seq;
          const asOf = table.asOf(seq);
          expect(dump(asOf)).toEqual(dump(prefix));
          const text = visibleText(prefix, pieces);
          const src = sourceFor(prefix, seed);
          const a = readBack(text, asOf, src, { newId: idGenerator(seededRandom(1)) });
          const b = readBack(text, prefix, src, { newId: idGenerator(seededRandom(1)) });
          expect(a).toEqual(b);
          expect(render(a.text, asOf)).toBe(render(b.text, prefix));
        },
      ),
      runs,
    );
  });
});

describe('stored and visible text properties', () => {
  it('render then read back returns the same stored text', () => {
    let rejections = 0;
    const spellings = { name: 0, path: 0, id: 0, link: 0 };
    fc.assert(
      fc.property(
        fc.array(opArb, { maxLength: 50 }),
        fc.nat(),
        fc.array(pieceArb, { maxLength: 14 }),
        (ops, seed, pieces) => {
          const { table, rejected } = build(ops, seed);
          rejections += rejected;
          const src = sourceFor(table, seed);
          const visible = visibleText(table, pieces);
          const first = readBack(visible, table, src, {
            newId: idGenerator(seededRandom(seed + 7919)),
          });
          for (const r of first.records) expect(table.apply(r, table.revision + 1).ok).toBe(true);
          const stored = first.text;

          const rendered = render(stored, table);
          expect(readBack(rendered, table, src)).toEqual({ text: stored, records: [] });
          // Reading back stored text changes nothing, and is stable.
          expect(readBack(stored, table, src)).toEqual({ text: stored, records: [] });
          expect(render(readBack(rendered, table, src).text, table)).toBe(rendered);
          // Only targets change: the links line up, with headings and labels kept.
          const a = wikiLinkSpans(visible);
          const b = wikiLinkSpans(stored);
          const c = wikiLinkSpans(rendered);
          expect(b.map(shape)).toEqual(a.map(shape));
          expect(c.map(shape)).toEqual(a.map(shape));
          for (const span of c) {
            if (span.target.startsWith('id:')) spellings.id++;
            else if (span.target.includes('/')) spellings.path++;
            else spellings.name++;
          }
          spellings.link += table.links().length;
          // Every linked id is a note the table knows.
          for (const id of linkedIds(stored)) {
            if (id !== 'n_0000000000000000') expect(table.get(id)?.object).toBe('note');
          }
          // The same stored text renders the same from any revision's own view.
          expect(render(stored, table.snapshot())).toBe(rendered);
        },
      ),
      runs,
    );
    // The generated cases reach every kind of spelling, links and rejections.
    expect(rejections).toBeGreaterThan(0);
    for (const count of Object.values(spellings)) expect(count).toBeGreaterThan(0);
  });

  it('respelling never changes what a link points to, and changes nothing it need not', () => {
    let changedRuns = 0;
    fc.assert(
      fc.property(
        fc.array(opArb, { maxLength: 40 }),
        fc.array(opArb, { minLength: 1, maxLength: 12 }),
        fc.nat(),
        fc.array(pieceArb, { maxLength: 12 }),
        fc.array(pieceArb, { maxLength: 6 }),
        (ops, later, seed, pieces, typed) => {
          const { table } = build(ops, seed);
          const src = sourceFor(table, seed);
          const first = readBack(visibleText(table, pieces), table, src, {
            newId: idGenerator(seededRandom(seed + 7919)),
          });
          for (const r of first.records) table.apply(r, table.revision + 1);
          const before = table.snapshot();
          // A working file: rendered text, plus links typed since.
          const working = `${render(first.text, before)}\n\n${visibleText(before, typed)}`;

          // Renames, moves, deletes and retargets of notes, folders and links.
          build(
            later.map((op): Op => ({
              ...op,
              t: (['rename', 'move', 'delete', 'retarget', 'merge'] as const)[
                (op.a + op.b + op.c) % 5
              ] as Op['t'],
            })),
            seed + 1,
            table,
          );
          const after = table.snapshot();

          const out = respell(working, before, after, src);
          expect(out.changed).toBe(out.text !== working);
          if (out.changed) changedRuns++;
          const was = wikiLinkSpans(working);
          const now = wikiLinkSpans(out.text);
          expect(now.map(shape)).toEqual(was.map(shape));
          was.forEach((span, i) => {
            const next = now[i] as (typeof now)[number];
            const r0 = resolveTarget(before, span.target, src);
            if (r0.kind !== 'id') {
              expect(next.target).toBe(span.target);
              return;
            }
            const r1 = resolveTarget(after, next.target, src);
            const same = after.resolveAlias(r0.id);
            expect(r1).toMatchObject({ kind: 'id', id: same });
            const unchanged = resolveTarget(after, span.target, src);
            if (unchanged.kind === 'id' && unchanged.id === same) {
              expect(next.target).toBe(span.target);
            }
          });
          // With no change of names, nothing changes.
          expect(respell(working, before, before, src)).toEqual({ text: working, changed: false });
          expect(respell(out.text, after, after, src)).toEqual({ text: out.text, changed: false });
        },
      ),
      runs,
    );
    expect(changedRuns).toBeGreaterThan(0);
  });

  it('a link to an alias renders and reads back as its survivor, never as the alias', () => {
    let aliasLinks = 0;
    fc.assert(
      fc.property(
        fc.array(opArb, { maxLength: 60 }),
        fc.nat(),
        fc.array(fc.nat(), { minLength: 1, maxLength: 8 }),
        (ops, seed, picks) => {
          const { table } = build(ops, seed);
          // Every run links at least one alias: a dangling target merged into
          // a note (made first when the ops left none), as a server records two
          // replicas' targets for one name.
          const newId = idGenerator(seededRandom(seed + 1));
          let survivor = table.entries().find((e) => e.object === 'note')?.id;
          if (survivor === undefined) {
            survivor = newId('note');
            table.apply(createNoteRecord(survivor, null, 'survivor'), table.revision + 1);
          }
          const alias = newId('note');
          for (const r of [
            createNoteRecord(alias, null, 'merged target'),
            mergeRecord({ id: alias, object: 'note', parent: null, name: null }, survivor),
          ]) {
            expect(table.apply(r, table.revision + 1).ok).toBe(true);
          }
          const ids = [
            ...table.aliases().filter((e) => e.object === 'note'),
            ...table.entries().filter((e) => e.object === 'note'),
          ].map((e) => e.id);
          const chosen = [alias, ...picks.map((p) => pick(ids, p) as string)];
          aliasLinks += chosen.filter((x) => table.isAlias(x)).length;
          const stored = chosen.map((x, i) => `[[id:${x}#h${i}|l${i}]]`).join(' and ');
          const src = sourceFor(table, seed);
          const canonical = chosen.map((x) => table.resolveAlias(x));
          // Reading back stored text canonicalizes it, and is then stable.
          const back = readBack(stored, table, src);
          expect(back.records).toEqual([]);
          expect(linkedIds(back.text)).toEqual([...new Set(canonical)]);
          expect(linkedIds(stored, table)).toEqual([...new Set(canonical)]);
          for (const x of linkedIds(back.text)) expect(table.isAlias(x)).toBe(false);
          // Rendering treats an alias exactly as its survivor.
          const rendered = render(stored, table);
          expect(rendered).toBe(render(back.text, table));
          expect(readBack(rendered, table, src)).toEqual({ text: back.text, records: [] });
        },
      ),
      runs,
    );
    expect(aliasLinks).toBeGreaterThan(0);
  });
});

function shape(s: ReturnType<typeof wikiLinkSpans>[number]) {
  return { heading: s.heading, alias: s.alias, embed: s.embed, line: s.line };
}
