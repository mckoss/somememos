import { describe, expect, it } from 'vitest';
import { createRoleClassifier } from '../markdown/roles.js';
import { hasNonMarkdownExtension } from '../markdown/paths.js';
import { ROOT_FOLDER_ID, derivedId as idFor } from '../names/ids.js';
import { createFolderRecord, createNoteRecord, renameRecord } from '../names/records.js';
import { NameTable } from '../names/table.js';
import { parseBrainConfig } from '../storage/config.js';
import { createMemoryTextStore, type NoteTextStore } from '../storage/content.js';
import { createMemoryStores } from '../storage/memory.js';
import { derivedId, listNotes, runIndexPass } from './pass.js';

// All data here is invented.
const config = parseBrainConfig({
  clientId: 'c',
  roles: { memo: ['memos/'], excluded: ['private/'] },
});
const memos = idFor('folder', 'memos');
const priv = idFor('folder', 'private');
const n = (name: string) => idFor('note', name);

/** A table with memos/ and private/, and the given notes in memos/. */
function table(...names: string[]): NameTable {
  const t = new NameTable();
  let seq = 0;
  t.apply(createFolderRecord(memos, ROOT_FOLDER_ID, 'memos'), ++seq);
  t.apply(createFolderRecord(priv, ROOT_FOLDER_ID, 'private'), ++seq);
  for (const name of names) t.apply(createNoteRecord(n(name), memos, name), ++seq);
  return t;
}

describe('derivedId', () => {
  it('is ix- plus SHA-256 of the parts joined by NUL (ids already in event logs)', async () => {
    expect(await derivedId('edit', 'memos/a.md', '', 'abc', 100)).toBe(
      'ix-1f0e3ea20eafce17379a21955a4e0f41d13479ce863b7fb2603d9912ce491b76',
    );
  });
});

describe('attachment targets', () => {
  it('have an extension other than .md with a letter in it', () => {
    for (const t of ['photo.png', 'a/b/scan.PDF', 'drawing.excalidraw', ' x.jpeg ']) {
      expect(hasNonMarkdownExtension(t), t).toBe(true);
    }
    for (const t of ['note', 'note.md', 'v1.2', 'Dr. Smith', '.hidden', 'a.b/c']) {
      expect(hasNonMarkdownExtension(t), t).toBe(false);
    }
  });
});

describe('listNotes', () => {
  it('lists placed notes by their current path, leaving out excluded and unplaced ones', async () => {
    const t = table('a');
    t.apply(createNoteRecord(n('secret'), priv, 'secret'), 10);
    t.apply(createNoteRecord(n('dangling'), null, 'dangling'), 11);
    const text = createMemoryTextStore({ now: () => 1 });
    for (const name of ['a', 'secret', 'dangling']) await text.write(n(name), 'x');
    const listing = await listNotes(text, t, createRoleClassifier(config.roles));
    expect([...listing.values()].map((f) => [f.id, f.path])).toEqual([[n('a'), 'memos/a.md']]);
  });
});

describe('runIndexPass', () => {
  it('re-reads the given ids even when their fingerprint did not change', async () => {
    const t = table('a', 'b');
    const files = createMemoryTextStore({ now: () => 100 });
    // A store whose fingerprint never changes (a coarse clock and no hash).
    const coarse: NoteTextStore = {
      ...files,
      list: async () =>
        (await files.list()).map((e) => ({
          id: e.id,
          size: e.size,
          mtime: e.mtime,
          fingerprint: 'same',
        })),
    };
    const stores = createMemoryStores({ now: () => 200 });
    const pass = (ids?: string[]) =>
      runIndexPass({
        stores,
        text: coarse,
        config,
        names: t,
        namesRevision: t.revision,
        now: () => 200,
        ...(ids ? { ids } : {}),
      });
    await files.write(n('a'), '# A\n');
    await pass();
    await files.write(n('a'), `# A\n\n[[id:${n('b')}]]\n`);
    expect((await pass()).indexed).toBe(0);
    const seen = await pass([n('a')]);
    expect(seen).toMatchObject({ indexed: 1, events: { edit: 1, mention: 1 } });
    const events = (await stores.events.readAfter(0)).map((e) => [
      e.kind,
      'item' in e ? e.item : null,
    ]);
    expect(events).toEqual([
      ['edit', n('a')],
      ['mention', n('b')],
    ]);
  });

  it('renders the notes linking to a renamed note again, logging nothing', async () => {
    const t = table('tea', 'garden');
    const text = createMemoryTextStore({ now: () => 100 });
    const stores = createMemoryStores({ now: () => 300 });
    await text.write(n('tea'), '# Tea\n');
    await text.write(n('garden'), `# Garden\n\nBrew [[id:${n('tea')}]] daily.\n`);
    const pass = (names: NameTable) =>
      runIndexPass({
        stores,
        text,
        config,
        names,
        namesRevision: names.revision,
        namesAt: async (rev) => names.asOf(rev),
        now: () => 300,
      });
    await pass(t);
    const before = await stores.terms.sectionsOf(n('garden'));
    expect(before.map((s) => s.body).join(' ')).toContain('[[tea]]');
    t.apply(renameRecord(t.get(n('tea'))!, 'Infusion'), t.revision + 1);
    const after = await pass(t);
    expect(after).toMatchObject({ indexed: 0, rerendered: 1, events: { edit: 0, mention: 0 } });
    const sections = await stores.terms.sectionsOf(n('garden'));
    expect(sections.map((s) => s.body).join(' ')).toContain('[[Infusion]]');
    expect((await stores.notes.getNote(n('tea')))?.path).toBe('memos/Infusion.md');
    expect(await stores.events.lastSeq()).toBe(0);
  });
});
