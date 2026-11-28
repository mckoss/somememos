// A property of the CLI's local stack (SQLite files and the brain's folder as
// core's working folder over the file system, with link files kept by
// ./link-files.ts): after any sequence of saves, edits made with other
// tools, moves of notes and folders, links and deletes,
//
// - every file on disk reads back to the stored hash its note has, except the
//   files edited with another tool since the last index pass;
// - the next index pass reports as changed exactly the notes so edited, so a
//   respelled link never looks like an edit;
// - every link is a symbolic link that leads to its note's file.
//
// All content is invented.

import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { engine as E, indexing, type markdown, storage } from '@somememos/core';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createFsFileStore } from '../indexer/index.js';
import { openBrainStores } from '../store/index.js';
import { reconcileLinkFiles } from './link-files.js';
import { tempDir, writeTestConfig } from './testing.js';

const ROLES: markdown.FolderRolesConfig = { memo: ['memos/'], excluded: ['private/'] };
const WORDS = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'];
const FOLDERS = ['memos', 'memos/p', 'memos/q', 'memos/p/r'];

const op = fc.record({
  kind: fc.constantFrom(
    'save',
    'save',
    'edit',
    'edit',
    'move',
    'rename',
    'folder',
    'link',
    'unlink',
    'delete',
    'index',
  ),
  a: fc.nat(7),
  b: fc.nat(7),
});

describe('the local working folder', () => {
  it(
    'property: files read back to their stored hash, and only edited files look changed',
    { timeout: 300_000 },
    async () => {
      await fc.assert(
        fc.asyncProperty(fc.array(op, { minLength: 1, maxLength: 30 }), async (ops) => {
          const tmp = tempDir('somememos-property-');
          let now = 1_760_000_000;
          const config = writeTestConfig(tmp.dir, { roles: ROLES });
          const stores = openBrainStores(tmp.dir, { now: () => now });
          const files = createFsFileStore(tmp.dir);
          const working = storage.createWorkingFolder({
            files,
            names: stores.names,
            meta: stores.meta,
          });
          const engine = E.createEngine({ stores, text: working, config, now: () => now });
          const links = () => reconcileLinkFiles({ root: tmp.dir, engine, meta: stores.meta });
          /**
           * Notes edited with another tool and not since overwritten by a
           * save. Nothing here commits, so each stays uncommitted once a
           * pass (any engine call that indexes) has seen it.
           */
          const edited = new Set<string>();
          // A move's (or a link's) change record lists the notes it moved (or
          // linked to), and covers an uncommitted edit of theirs too (core's
          // engine; reported as a gap).
          const moved = (r: { readonly change: { readonly notes: readonly string[] } }) => {
            for (const id of r.change.notes) edited.delete(id);
          };
          /** The uncommitted notes are exactly the edited ones still placed: respelling is never an edit. */
          const checkUncommitted = async () => {
            const table = await storage.namesAt(stores.names);
            const uncommitted = new Set(await indexing.readUncommitted(stores.meta));
            for (const id of uncommitted) {
              expect(edited.has(id), `uncommitted but never edited: ${table.path(id) ?? id}`).toBe(
                true,
              );
            }
            for (const id of edited) {
              if (table.path(id) !== null)
                expect(uncommitted.has(id), `edited, not uncommitted: ${id}`).toBe(true);
            }
          };
          try {
            await engine.index();
            for (const [step, o] of ops.entries()) {
              now += 60;
              const notes = (await engine.noteTitles()).filter((t) => t.role === 'memo');
              const pick = notes[o.a % Math.max(1, notes.length)];
              const word = WORDS[o.b % WORDS.length] as string;
              try {
                if (o.kind === 'save') {
                  const name = WORDS[o.a % WORDS.length] as string;
                  const path = `${FOLDERS[o.b % FOLDERS.length]}/${name}.md`;
                  const r = await engine.saveNote(
                    path,
                    `# ${name}\n\nSee [[${word}]] (${step}).\n`,
                  );
                  // A save writes the whole file: an edit made to it before is replaced.
                  if (r.status !== 'conflict') edited.delete(r.id);
                } else if (o.kind === 'edit' && pick) {
                  const file = join(tmp.dir, pick.path);
                  const text = readFileSync(file, 'utf8');
                  writeFileSync(file, `${text}Also [[${word}]] ${step}.\n`);
                  edited.add(pick.id);
                } else if (o.kind === 'rename' && pick) {
                  moved(
                    await engine.move(
                      pick.id,
                      `${pick.path.slice(0, pick.path.lastIndexOf('/'))}/${word}.md`,
                    ),
                  );
                } else if (o.kind === 'move' && pick) {
                  moved(
                    await engine.move(
                      pick.id,
                      `${FOLDERS[o.b % FOLDERS.length]}/${pick.path.slice(pick.path.lastIndexOf('/') + 1)}`,
                    ),
                  );
                } else if (o.kind === 'folder') {
                  const folders = (await engine.folders()).filter((f) => f.path !== 'memos');
                  const f = folders[o.a % Math.max(1, folders.length)];
                  if (f) moved(await engine.move(f.id, `memos/${['p', 'q', 's', 't'][o.b % 4]}`));
                } else if (o.kind === 'link' && pick) {
                  moved(await engine.createLink(pick.id, `memos/${word}-link.md`));
                } else if (o.kind === 'unlink') {
                  const all = await engine.links();
                  const l = all[o.a % Math.max(1, all.length)];
                  if (l) moved(await engine.deleteLink(l.id));
                } else if (o.kind === 'delete' && pick && !edited.has(pick.id)) {
                  await engine.deleteNote(pick.id);
                } else if (o.kind === 'index') {
                  const s = await engine.index();
                  for (const id of s.changed)
                    expect(edited.has(id), `changed but not edited: ${id}`).toBe(true);
                  await checkUncommitted();
                }
              } catch (error) {
                if (!E.isEngineError(error)) throw error;
              }
              await links();
            }

            const last = await engine.index();
            for (const id of last.changed)
              expect(edited.has(id), `changed but not edited: ${id}`).toBe(true);
            await checkUncommitted();
            // Every file reads back to its note's stored hash.
            for (const n of await stores.notes.listNotes()) {
              const stored = await working.read(n.id);
              expect(stored, n.path).toBeDefined();
              expect(await storage.contentHash(stored as string), n.path).toBe(n.contentHash);
            }
            // And a pass right after finds nothing changed.
            expect((await engine.index()).changed).toEqual([]);
            expect(last.missing).toEqual([]);
            expect(last.unknown).toEqual([]);
            // Links are symbolic links to their notes' files.
            await links();
            for (const l of await engine.links()) {
              if (l.broken || l.targetPath === null) continue;
              const full = join(tmp.dir, l.path);
              expect(lstatSync(full).isSymbolicLink(), l.path).toBe(true);
              expect(readFileSync(full, 'utf8')).toBe(
                readFileSync(join(tmp.dir, l.targetPath), 'utf8'),
              );
            }
          } finally {
            await stores.close();
            tmp.remove();
          }
        }),
        { numRuns: 100, seed: 1 },
      );
    },
  );
});
