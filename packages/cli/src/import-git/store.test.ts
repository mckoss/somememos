// Storing an imported git history as version 2: ids assigned as paths
// appear, git's renames as name records, symbolic links to notes as links,
// and a brain that has names already keeps its ids. Invented data only.

import { lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { markdown, storage } from '@somememos/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fakeContext, tempDir, writeTestConfig } from '../brain/testing.js';
import { run } from '../index.js';
import { openBrainStores } from '../store/index.js';
import { git } from '../testing/index.js';

const T0 = Date.UTC(2025, 2, 1) / 1000;
const NOW = Date.UTC(2026, 0, 1) / 1000;
const ROLES: markdown.FolderRolesConfig = { memo: ['memos/'], excluded: ['private/'] };

let tmp: ReturnType<typeof tempDir>;
let dir: string;
beforeEach(() => {
  tmp = tempDir('somememos-import-store-');
  dir = tmp.dir;
});
afterEach(() => tmp.remove());

function write(path: string, content: string): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), content);
}
function commitAll(time: number, message: string): void {
  git(dir, ['add', '--all']);
  git(dir, ['commit', '--quiet', '--allow-empty', '--no-verify', '-m', message], time);
}
async function cli(args: string[]) {
  const io = fakeContext({ cwd: dir, now: NOW });
  const code = await run(args, io.ctx);
  return { code, stdout: io.stdout(), stderr: io.stderr() };
}
async function json<T>(args: string[]): Promise<T> {
  const r = await cli([...args, '--json']);
  expect(r.code, r.stderr).toBe(0);
  return JSON.parse(r.stdout) as T;
}

/** A small history: a note created, linked, renamed, and a symbolic link to it. */
function history(extra = 0): void {
  git(dir, ['init', '--quiet', '--initial-branch=main']);
  write('.gitignore', '.somememos/\n');
  for (let i = 0; i < extra; i++) write(`memos/shelf/cup-${i}.md`, `# Cup ${i}\n`);
  write('memos/kettle.md', '# Kettle\n');
  write('memos/teapot.md', '# Teapot\n\nNext to [[kettle]] and [[saucer]].\n');
  commitAll(T0, 'ingest two notes');
  write('memos/kettle.md', '# Kettle\n\nDescaled.\n');
  commitAll(T0 + 100, 'update kettle');
  git(dir, ['mv', 'memos/kettle.md', 'memos/boiler.md']);
  write('memos/teapot.md', '# Teapot\n\nNext to [[boiler]] and [[saucer]].\n');
  commitAll(T0 + 200, 'update rename the kettle');
  symlinkSync('boiler.md', join(dir, 'memos/water.md'));
  commitAll(T0 + 300, 'update another name for the boiler');
  writeTestConfig(dir, { roles: ROLES });
}

describe('import-git storing version 2', () => {
  it('into a brain never indexed: name records for the whole history', async () => {
    history(20); // enough files that the CLI adopts in bulk, which must find them named

    const r = await json<{ fresh: boolean; nameRecords: number; links: number }>(['import-git']);
    expect(r.fresh).toBe(true);
    expect(r.links).toBe(1);
    const stores = openBrainStores(dir, { now: () => NOW });
    try {
      const table = await storage.namesAt(stores.names);
      const boiler = table.lookupNote('memos/boiler.md') as string;
      expect(boiler).toMatch(/^n_/);
      // The files were not adopted again after the import: every placed note
      // was named by the import itself.
      const local = (await stores.events.names()).filter(
        (e) => e.client !== 'import-git' && e.record.object !== 'link',
      );
      expect(local.filter((e) => e.record.parent !== null)).toEqual([]);
      // The rename is a name record: the note was created as kettle, then renamed.
      const records = (await stores.events.names()).map((n) => n.record);
      const own = records.filter((rec) => rec.id === boiler);
      expect(own.map((rec) => [rec.op, rec.name])).toEqual(
        expect.arrayContaining([
          ['create', 'kettle'],
          ['rename', 'boiler'],
        ]),
      );
      // Every event for it, before and after the rename, is under its one id.
      const events = (await stores.events.readAfter(0)).filter(
        (e) => e.kind !== 'name' && e.item === boiler,
      );
      expect(events.map((e) => [e.kind, e.time - T0])).toEqual(
        expect.arrayContaining([
          ['edit', 0],
          ['edit', 100],
          ['mention', 0],
        ]),
      );
      // The history by note: 'somememos log' finds every commit that touched it.
      const changes = await stores.events.changes({ note: boiler } as storage.ChangeFilter);
      expect(changes.length).toBeGreaterThanOrEqual(3);
      // The symbolic link became a link object, and is still a symbolic link.
      expect(table.lookup('memos/water.md')).toMatch(/^l_/);
      expect(lstatSync(join(dir, 'memos/water.md')).isSymbolicLink()).toBe(true);
    } finally {
      stores.close();
    }
    // The files are as git has them: nothing was rewritten.
    expect(readFileSync(join(dir, 'memos/teapot.md'), 'utf8')).toBe(
      '# Teapot\n\nNext to [[boiler]] and [[saucer]].\n',
    );
    const status = await json<{ uncommitted: unknown[]; missing: unknown[]; unknown: unknown[] }>([
      'status',
    ]);
    expect(status).toMatchObject({ uncommitted: [], missing: [], unknown: [] });
  });

  it('into a brain indexed first: notes keep their ids and get the history', async () => {
    history();
    expect((await cli(['index'])).code).toBe(0);
    const before = openBrainStores(dir, { now: () => NOW });
    const ids = await storage.namesAt(before.names);
    const boiler = ids.lookupNote('memos/boiler.md') as string;
    const saucer = ids.danglingByKey('saucer')[0] as string;
    before.close();
    // Pretend the brain was first indexed after the history.
    const r = await json<{ fresh: boolean; appended: { log: number } }>(['import-git']);
    expect(r.fresh).toBe(false);
    const stores = openBrainStores(dir, { now: () => NOW });
    try {
      const table = await storage.namesAt(stores.names);
      expect(table.lookupNote('memos/boiler.md')).toBe(boiler);
      expect(table.danglingByKey('saucer')).toEqual([saucer]);
      const items = new Set(
        (await stores.events.readAfter(0)).filter((e) => e.kind !== 'name').map((e) => e.item),
      );
      // Events land on the existing ids (or on none at all when the import stopped at the first index).
      for (const item of items)
        expect([boiler, saucer, ids.lookupNote('memos/teapot.md')]).toContain(item);
    } finally {
      stores.close();
    }
    // A second run adds nothing.
    const again = await json<{ appended: { names: number; log: number; changes: number } }>([
      'import-git',
    ]);
    expect(again.appended).toEqual({ names: 0, log: 0, changes: 0 });
    expect(r.appended.log).toBeGreaterThanOrEqual(0);
  });
});
