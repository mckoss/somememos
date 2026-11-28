// The brain repository, its text store by note id and `names.json`. No
// database needed. All note text is invented.

import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { names, storage } from '@somememos/core';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createGitTextStore, noteFile, noteOfFile, snapshotTextStore } from './git-text.js';
import { BrainRepo, ORPHAN_REF_PREFIX, commitMessage, runGit } from './git.js';
import { namesFileOf, parseNamesFile, serializeNamesFile, tableOfNamesFile } from './names-file.js';
import { tempDir } from './test-env.testing.js';

const T = 1_800_000_000;
const A = 'n_0000000000000000';
const B = 'n_1111111111111111';
const C = 'n_2222222222222222';

async function repo(): Promise<{ repo: BrainRepo; text: storage.NoteTextStore }> {
  const dir = join(tempDir(), 'brain');
  const r = new BrainRepo(dir);
  await r.init();
  return { repo: r, text: createGitTextStore(dir) };
}

describe('the git text store', () => {
  it('stores the stored form byte for byte as <id>.md, with mtimes and removes', async () => {
    const { text, repo: r } = await repo();
    const body = '# Kiln\r\n\nCafé ✓ — see [[id:n_1111111111111111|the glaze]]\n';
    const written = await text.write(A, body, { mtime: T });
    expect(written).toMatchObject({ id: A, mtime: T, size: storage.utf8Length(body) });
    expect(existsSync(join(r.dir, `${A}.md`))).toBe(true);
    expect(await text.read(A)).toBe(body);
    expect(await text.stat(B)).toBeUndefined();
    expect(await text.read(B)).toBeUndefined();
    await text.write(B, '# B\n');
    writeFileSync(join(r.dir, 'names.json'), '{}');
    writeFileSync(join(r.dir, 'photo.png'), 'not a note');
    writeFileSync(join(r.dir, 'memos.md'), 'not an id');
    expect((await text.list()).map((e) => e.id).sort()).toEqual([A, B]);
    expect(await text.remove(B)).toBe(true);
    expect(await text.remove(B)).toBe(false);
  });

  it('never reads or writes anything but a note id', async () => {
    const { text } = await repo();
    for (const bad of ['../x', '.git/config', 'memos/a.md', 'f_0000000000000000', 'n_short']) {
      expect(await text.read(bad)).toBeUndefined();
      await expect(async () => text.write(bad, 'x')).rejects.toThrow(RangeError);
    }
    expect(noteOfFile(`${A}.md`)).toBe(A);
    expect(noteOfFile(`x/${A}.md`)).toBeNull();
    expect(noteOfFile('names.json')).toBeNull();
    expect(noteFile(A)).toBe(`${A}.md`);
  });

  it('reads a recorded commit from the object store, refusing every write', async () => {
    const { text, repo: r } = await repo();
    await text.write(A, 'one');
    await r.stageAll();
    const first = await r.commit({ author: 'x', time: T, message: 'one' }, T);
    await text.write(A, 'two');
    const snap = snapshotTextStore(r, first);
    expect(await snap.read(A)).toBe('one');
    expect(await snap.read(B)).toBeUndefined();
    expect(() => snap.list()).toThrow(/working tree/);
    expect(() => snap.write(A, 'x')).toThrow(/working tree/);
  });
});

describe('names.json', () => {
  const table = () => {
    const t = new names.NameTable();
    let seq = 0;
    const apply = (r: names.NameRecord) => {
      const result = t.apply(r, ++seq);
      if (!result.ok) throw new Error(result.reason);
    };
    apply(names.createFolderRecord('f_0000000000000001', names.ROOT_FOLDER_ID, 'memos'));
    apply(names.createFolderRecord('f_0000000000000002', 'f_0000000000000001', 'deep'));
    apply(names.createNoteRecord(A, 'f_0000000000000002', 'Kiln'));
    apply(names.createNoteRecord(B, null, 'Glaze ideas'));
    apply(names.createLinkRecord('l_0000000000000001', names.ROOT_FOLDER_ID, 'KILN', A));
    // A folder made inside, then the outer folder moved under a later one.
    apply(names.createFolderRecord('f_0000000000000003', names.ROOT_FOLDER_ID, 'archive'));
    apply(
      names.moveRecord(
        { id: 'f_0000000000000001', object: 'folder', parent: names.ROOT_FOLDER_ID, name: 'memos' },
        'f_0000000000000003',
      ),
    );
    apply(names.mergeRecord({ id: C, object: 'note', parent: null, name: null }, B));
    return t;
  };

  it('rebuilds the same names: paths, links, unplaced notes and aliases', () => {
    const t = table();
    const file = namesFileOf(t, 42);
    const text = serializeNamesFile(file);
    expect(serializeNamesFile(namesFileOf(t, 42))).toBe(text); // deterministic
    const back = tableOfNamesFile(parseNamesFile(text));
    for (const id of [A, B, C, 'l_0000000000000001', 'f_0000000000000001']) {
      expect(back.path(id)).toBe(t.path(id));
    }
    expect(back.path(A)).toBe('archive/memos/deep/Kiln.md');
    expect(back.noteFor('l_0000000000000001')).toBe(A);
    expect(back.resolveAlias(C)).toBe(B);
    expect(back.get(B)?.name).toBe('Glaze ideas');
    expect(names.render(`[[id:${A}]] and [[id:${C}]]`, back)).toBe(
      names.render(`[[id:${A}]] and [[id:${C}]]`, t),
    );
    expect(() => parseNamesFile('{"format":9}')).toThrow(RangeError);
  });

  it('round-trips any table the records build (property)', () => {
    const ids = ['n_00000000000000a0', 'n_00000000000000a1', 'n_00000000000000a2'];
    const folders = ['f_00000000000000b0', 'f_00000000000000b1'];
    const nameArb = fc.constantFrom('a', 'B', 'c d', 'Émile', 'x.y');
    const op = fc.oneof(
      fc.record({ k: fc.constant('folder'), id: fc.constantFrom(...folders), name: nameArb }),
      fc.record({
        k: fc.constant('note'),
        id: fc.constantFrom(...ids),
        name: nameArb,
        placed: fc.boolean(),
      }),
      fc.record({ k: fc.constant('move'), id: fc.constantFrom(...ids, ...folders) }),
    );
    fc.assert(
      fc.property(fc.array(op, { maxLength: 25 }), (ops) => {
        const t = new names.NameTable();
        let seq = 0;
        for (const o of ops) {
          const parents = [names.ROOT_FOLDER_ID, ...folders.filter((f) => t.path(f) !== null)];
          const parent = parents[seq % parents.length] as string;
          let record: names.NameRecord;
          if (o.k === 'folder') record = names.createFolderRecord(o.id, parent, o.name as string);
          else if (o.k === 'note') {
            record = names.createNoteRecord(o.id, o.placed ? parent : null, o.name as string);
          } else {
            const e = t.get(o.id);
            if (!e || e.parent === null) continue;
            record = names.moveRecord(e, parent);
          }
          t.apply(record, ++seq);
        }
        const back = tableOfNamesFile(parseNamesFile(serializeNamesFile(namesFileOf(t, seq))));
        for (const id of [...ids, ...folders]) expect(back.path(id)).toBe(t.path(id));
      }),
      { numRuns: 200 },
    );
  });
});

describe('the brain repository', () => {
  it('makes one commit per change set, authored by the client, with no rename detection', async () => {
    const { repo: r, text } = await repo();
    expect(await r.head()).toBeNull();
    expect(await r.stageAll()).toEqual([]);
    await text.write(A, '# A\n');
    await text.write(B, '# B\n');
    expect(await r.stageAll()).toEqual([
      { status: 'added', path: `${A}.md` },
      { status: 'added', path: `${B}.md` },
    ]);
    const first = await r.commit(
      { author: 'phone-1', time: T - 100, message: 'ingest two notes' },
      T,
    );
    expect(await r.head()).toBe(first);
    expect(await r.isClean()).toBe(true);

    // Identical text under another id is never taken for a rename.
    await text.remove(A);
    await text.write(C, '# A\n');
    await text.write(B, '# B\n\nmore\n');
    expect(await r.stageAll()).toEqual([
      { status: 'deleted', path: `${A}.md` },
      { status: 'modified', path: `${B}.md` },
      { status: 'added', path: `${C}.md` },
    ]);
    const second = await r.commit(
      { author: 'laptop', time: T, message: 'update b\n\nand more' },
      T + 5,
    );

    const info = await r.commitInfo([second, first]);
    expect(info.get(first)).toEqual({
      commit: first,
      author: 'phone-1',
      time: T - 100,
      committedAt: T,
      message: 'ingest two notes',
    });
    expect(info.get(second)).toMatchObject({ author: 'laptop', time: T });
    const email = await runGit(r.dir, ['log', '-1', '--format=%ae|%cn|%ce', second]);
    expect(email.trim()).toBe(
      'laptop@clients.somememos.invalid|somememos server|server@somememos.invalid',
    );
    expect(
      await r.readAt([
        { commit: first, path: `${A}.md` },
        { commit: second, path: `${A}.md` },
        { commit: second, path: `${B}.md` },
      ]),
    ).toEqual(['# A\n', undefined, '# B\n\nmore\n']);
    expect([...(await r.listTree(second)).keys()].sort()).toEqual([`${B}.md`, `${C}.md`]);
  });

  it('runs no hooks, even ones placed in the repository', async () => {
    const { repo: r, text } = await repo();
    const marker = join(r.dir, 'hook-ran');
    for (const hook of ['pre-commit', 'post-commit']) {
      writeFileSync(join(r.dir, '.git', 'hooks', hook), `#!/bin/sh\ntouch ${marker}\n`, {
        mode: 0o755,
      });
    }
    await text.write(A, '# A\n');
    await r.stageAll();
    await r.commit({ author: 'x', time: T, message: 'm' }, T);
    expect(existsSync(marker)).toBe(false);
  });

  it('recovers to the recorded commit, keeping an unrecorded one under a ref', async () => {
    const { repo: r, text } = await repo();
    await text.write(A, '# A\n');
    await r.stageAll();
    const recorded = await r.commit({ author: 'x', time: T, message: 'one' }, T);
    expect(await r.recover(recorded)).toEqual({ recovered: false, unrecorded: null });

    // A commit made, then the process died before the database recorded it.
    await text.write(A, '# A\n\nchanged\n');
    await text.write(B, '# New\n');
    await r.stageAll();
    const lost = await r.commit({ author: 'x', time: T, message: 'two' }, T);
    // And a half-written change on top.
    await text.write(C, '# Half\n');

    expect(await r.recover(recorded)).toEqual({ recovered: true, unrecorded: lost });
    expect(await r.head()).toBe(recorded);
    expect(await r.isClean()).toBe(true);
    expect(await text.read(A)).toBe('# A\n');
    expect(await text.read(B)).toBeUndefined();
    expect(await text.read(C)).toBeUndefined();
    const kept = await runGit(r.dir, ['rev-parse', `${ORPHAN_REF_PREFIX}${lost}`]);
    expect(kept.trim()).toBe(lost);

    await r.recover(null);
    expect(await r.head()).toBeNull();
    expect(await text.list()).toEqual([]);
    await expect(r.recover('0'.repeat(40))).rejects.toThrow(/does not contain/);
  });

  it('keeps commit messages to plain text', () => {
    expect(commitMessage('')).toBe('(no message)\n');
    expect(commitMessage('a\r\nb\u0001c')).toBe('a\nb c\n');
  });
});
