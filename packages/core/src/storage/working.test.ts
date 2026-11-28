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
import { META_RESPELL_JOURNAL, createMemoryFileStore } from './content.js';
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
});
