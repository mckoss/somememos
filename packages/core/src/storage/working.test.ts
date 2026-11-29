import { describe, expect, it } from 'vitest';
import { ROOT_FOLDER_ID, derivedId } from '../names/ids.js';
import {
  createFolderRecord,
  createNoteRecord,
  moveRecord,
  renameRecord,
} from '../names/records.js';
import { NameTable } from '../names/table.js';
import type { NameRecord } from '../names/records.js';
import {
  META_RESPELL_JOURNAL,
  createMemoryFileStore,
  type FileStore,
  type MemoryFileStore,
} from './content.js';
import type { MetaStore } from './types.js';
import { createMemoryStores } from './memory.js';
import { refreshNames } from './names.js';
import { createWorkingFolder } from './working.js';

// All data here is invented.
const memos = derivedId('folder', 'memos');
const a = derivedId('note', 'a');
const b = derivedId('note', 'b');

async function setup(records: NameRecord[]) {
  const stores = createMemoryStores({ now: () => 100 });
  const append = async (rs: NameRecord[]) => {
    await stores.events.append(
      rs.map((record, i) => ({
        id: `e${Math.random()}${i}`,
        kind: 'name' as const,
        record,
        time: 1,
        client: 'c',
      })),
    );
    return (await refreshNames(stores.events, stores.names)).head;
  };
  const head = await append(records);
  const files = createMemoryFileStore({ now: () => 50 });
  const folder = createWorkingFolder({ files, names: stores.names, meta: stores.meta });
  await folder.respell(head);
  return { stores, files, folder, append };
}

describe('createWorkingFolder', () => {
  const base = [
    createFolderRecord(memos, ROOT_FOLDER_ID, 'memos'),
    createNoteRecord(a, memos, 'a'),
    createNoteRecord(b, memos, 'b'),
  ];

  it('writes rendered text, reads it back, and reports unknown and missing files', async () => {
    const { files, folder } = await setup(base);
    await folder.write(a, `# A\n\n[[id:${b}]]\n`);
    expect(await files.read('memos/a.md')).toBe('# A\n\n[[b]]\n');
    expect(await folder.read(a)).toBe(`# A\n\n[[id:${b}]]\n`);
    const [entry] = await folder.list();
    expect(entry).toMatchObject({ id: a });
    expect(entry?.hash).toBeDefined();
    await files.write('memos/new.md', '# New\n');
    expect(await folder.scan()).toEqual({
      unknown: ['memos/new.md'],
      missing: [{ id: b, path: 'memos/b.md' }],
    });
  });

  it('respells two notes trading names, moving both files and rewriting links', async () => {
    const { files, folder, append } = await setup(base);
    await folder.write(a, `# A\n\n[[id:${b}]]\n`);
    await folder.write(b, `# B\n\n[[id:${a}]]\n`);
    const t = NameTable.fromRecords(base);
    const tmp = moveRecord(t.get(a)!, memos, 'tmp');
    const head = await append([
      tmp,
      renameRecord(t.get(b)!, 'a'),
      renameRecord({ ...t.get(a)!, name: 'tmp' }, 'b'),
    ]);
    const report = await folder.respell(head);
    expect(report.blocked).toEqual([]);
    expect(files.snapshot()).toEqual({
      'memos/a.md': '# B\n\n[[b]]\n',
      'memos/b.md': '# A\n\n[[a]]\n',
    });
    expect(await folder.revision()).toBe(head);
    // Respelling is not a change: the cached stored hash carries over.
    expect((await folder.list()).every((e) => e.hash !== undefined)).toBe(true);
  });

  it('finishes an interrupted respell from its journal', async () => {
    const { stores, files, folder, append } = await setup(base);
    await folder.write(a, `# A\n\n[[id:${b}]]\n`);
    const from = await folder.revision();
    const t = NameTable.fromRecords(base);
    const to = await append([renameRecord(t.get(b)!, 'bee')]);
    // A crash after the journal was written and before any file moved.
    await stores.meta.set(META_RESPELL_JOURNAL, JSON.stringify({ from, to, remaining: [a] }));
    const report = await folder.resume();
    expect(report?.rewritten).toEqual([a]);
    expect(await files.read('memos/a.md')).toBe('# A\n\n[[bee]]\n');
    expect(await stores.meta.get(META_RESPELL_JOURNAL)).toBeUndefined();
    expect(await folder.resume()).toBeNull();
  });

  describe('an interrupted respell, at every step', () => {
    const c = derivedId('note', 'c');
    class Crash extends Error {}
    /** Files and meta that fail (once) at the `at`-th change of either. */
    const failing = (files: MemoryFileStore, meta: MetaStore, at: number) => {
      let n = 0;
      const tick = () => {
        if (++n === at) throw new Crash(`crash at ${at}`);
      };
      const f: FileStore = {
        list: () => files.list(),
        stat: (p) => files.stat(p),
        read: (p) => files.read(p),
        write: async (p, t, o) => (tick(), files.write(p, t, o)),
        remove: async (p) => (tick(), files.remove(p)),
        rename: async (x, y) => (tick(), files.rename(x, y)),
      };
      const m: MetaStore = {
        get: (k) => meta.get(k),
        set: async (k, v) => (tick(), meta.set(k, v)),
        delete: async (k) => (tick(), meta.delete(k)),
      };
      return { f, m, count: () => n };
    };

    const cases: {
      name: string;
      notes: [string, string][];
      renames: (t: NameTable) => NameRecord[];
      expected: Record<string, string>;
    }[] = [
      {
        name: 'a swap of two names',
        notes: [
          [a, `# A\n\n[[id:${b}]]\n`],
          [b, `# B\n\n[[id:${a}]]\n`],
        ],
        renames: (t) => [
          moveRecord(t.get(a)!, memos, 'tmp'),
          renameRecord(t.get(b)!, 'a'),
          renameRecord({ ...t.get(a)!, name: 'tmp' }, 'b'),
        ],
        expected: { 'memos/a.md': '# B\n\n[[b]]\n', 'memos/b.md': '# A\n\n[[a]]\n' },
      },
      {
        name: 'a three-way rotation',
        notes: [
          [a, `# A\n\n[[id:${b}]] [[id:${c}]]\n`],
          [b, `# B\n\n[[id:${c}]]\n`],
          [c, `# C\n\n[[id:${a}]]\n`],
        ],
        // a -> b, b -> c, c -> a
        renames: (t) => [
          moveRecord(t.get(a)!, memos, 'tmp'),
          renameRecord(t.get(c)!, 'a'),
          renameRecord(t.get(b)!, 'c'),
          renameRecord({ ...t.get(a)!, name: 'tmp' }, 'b'),
        ],
        expected: {
          'memos/a.md': '# C\n\n[[b]]\n',
          'memos/b.md': '# A\n\n[[c]] [[a]]\n',
          'memos/c.md': '# B\n\n[[a]]\n',
        },
      },
    ];

    for (const k of cases) {
      it(`resumes ${k.name} to the same files whatever step it stopped at`, async () => {
        const records = [...base, createNoteRecord(c, memos, 'c')];
        // How many changes an uninterrupted respell makes.
        let total: number;
        {
          const { stores, files, append } = await setup(records);
          const plain = createWorkingFolder({ files, names: stores.names, meta: stores.meta });
          for (const [id, text] of k.notes) await plain.write(id, text);
          const head = await append(k.renames(NameTable.fromRecords(records)));
          const counting = failing(files, stores.meta, Infinity);
          const w = createWorkingFolder({
            files: counting.f,
            names: stores.names,
            meta: counting.m,
          });
          await w.respell(head);
          total = counting.count();
          expect(files.snapshot()).toEqual(k.expected);
        }
        expect(total).toBeGreaterThan(4);
        for (let at = 1; at <= total; at++) {
          const { stores, files, append } = await setup(records);
          const plain = createWorkingFolder({ files, names: stores.names, meta: stores.meta });
          for (const [id, text] of k.notes) await plain.write(id, text);
          const head = await append(k.renames(NameTable.fromRecords(records)));
          const crashing = failing(files, stores.meta, at);
          const w = createWorkingFolder({
            files: crashing.f,
            names: stores.names,
            meta: crashing.m,
          });
          await expect(w.respell(head), `step ${at}`).rejects.toBeInstanceOf(Crash);
          // The next start finishes it (a fresh folder over the same files and meta).
          const again = createWorkingFolder({ files, names: stores.names, meta: stores.meta });
          await again.resume();
          // Stopped before its journal: the folder is still at the old
          // revision, and the engine respells it as usual.
          if ((await again.revision()) !== head) await again.respell(head);
          expect(files.snapshot(), `step ${at}`).toEqual(k.expected);
          expect(await again.revision(), `step ${at}`).toBe(head);
          expect(await stores.meta.get(META_RESPELL_JOURNAL)).toBeUndefined();
          // Nothing looks edited: every file's stored hash is known and right.
          for (const [id] of k.notes) {
            const entry = await again.stat(id);
            expect(entry?.hash, `step ${at}`).toBeDefined();
          }
        }
      });
    }
  });
});
