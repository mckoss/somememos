// Local mode on permanent ids, through `run`: upgrading a version 1 brain,
// moving notes and folders, links (another name for a note) as symbolic links
// or copies kept in step, and finishing an interrupted respell. All content is
// invented.

import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { storage } from '@somememos/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { open as openDatabase } from '../../../sqlite-store/src/node/database.js';
import { writeV1Events } from '../../../sqlite-store/src/node/v1-fixture.testing.js';
import { fakeContext, tempDir, writeNote, writeTestConfig } from '../brain/testing.js';
import { EXIT_OK, run } from '../index.js';
import { brainPaths, openBrainStores } from '../store/index.js';

const NOW = 1_760_000_000;
const ROLES = { memo: ['memos/', 'wiki/'], excluded: ['private/'] };

let tmp: ReturnType<typeof tempDir>;
let dir: string;
beforeEach(() => {
  tmp = tempDir('somememos-identity-');
  dir = tmp.dir;
});
afterEach(() => tmp.remove());

async function cli(args: string[], env: Record<string, string> = {}) {
  const io = fakeContext({ cwd: dir, env, now: NOW });
  const code = await run(args, io.ctx);
  return { code, stdout: io.stdout(), stderr: io.stderr() };
}
async function ok(args: string[], env: Record<string, string> = {}) {
  const r = await cli(args, env);
  expect(r.code, `${args.join(' ')}: ${r.stderr}`).toBe(EXIT_OK);
  return r;
}
async function json<T>(args: string[], env: Record<string, string> = {}) {
  return JSON.parse((await ok([...args, '--json'], env)).stdout) as T;
}
const read = (path: string) => readFileSync(join(dir, path), 'utf8');

describe('upgrading a version 1 brain', () => {
  it('converts in place, keeps a backup, moves the files it must, and says so', async () => {
    writeTestConfig(dir, { roles: ROLES });
    writeNote(dir, 'memos/kettle.md', '# Kettle\n\nNext to [[teapot]].\n', NOW - 500);
    writeNote(dir, 'memos/teapot.md', '# Teapot\n', NOW - 500);
    writeNote(dir, 'memos/Notes.MD', '# Notes\n', NOW - 500);
    const db = openDatabase(brainPaths(dir).eventsPath);
    writeV1Events(db, {
      events: [
        { id: 'e1', kind: 'edit', item: 'memos/old-kettle.md', time: NOW - 900, client: 'c' },
        {
          id: 'e2',
          kind: 'rename',
          item: 'memos/old-kettle.md',
          to: 'memos/kettle.md',
          time: NOW - 800,
          client: 'c',
        },
        { id: 'e3', kind: 'edit', item: 'memos/kettle.md', time: NOW - 700, client: 'c' },
        { id: 'e4', kind: 'mention', item: 'memos/teapot.md', time: NOW - 700, client: 'c' },
      ],
      changes: [
        {
          id: 'c1',
          time: NOW - 700,
          client: 'c',
          message: 'update the kettle',
          op: 'update',
          paths: ['memos/kettle.md'],
        },
      ],
      userMeta: { 'indexer.uncommitted': JSON.stringify(['memos/teapot.md']) },
    });
    db.close();

    const r = await ok(['status']);
    expect(r.stderr).toContain('somememos: converted this brain to version 2');
    expect(r.stderr).toContain('moved memos/Notes.MD to memos/Notes.md');
    const backup = join(dir, '.somememos', 'events.v1.sqlite');
    expect(r.stderr).toContain(`the version 1 event log is kept at ${backup}`);
    expect(existsSync(backup)).toBe(true);
    expect(read('memos/Notes.md')).toBe('# Notes\n');
    expect(existsSync(join(dir, 'memos/Notes.MD'))).toBe(false);
    // The files keep their text; the uncommitted list now names the note by id.
    expect(read('memos/kettle.md')).toBe('# Kettle\n\nNext to [[teapot]].\n');
    const status = await json<{
      uncommitted: { path: string }[];
      missing: unknown[];
      unknown: unknown[];
      events: { edit: number };
    }>(['status']);
    expect(status.uncommitted.map((n) => n.path)).toEqual(['memos/teapot.md']);
    expect(status).toMatchObject({ missing: [], unknown: [], events: { edit: 2 } });
    // The rename's history followed the note: both edits are under one id.
    const log = await json<{ changes: { paths: string[] }[] }>(['log', 'memos/kettle.md']);
    expect(log.changes).toHaveLength(1);
    // A second open says nothing more.
    expect((await ok(['status'])).stderr).not.toContain('converted');
  });
});

describe('mv', () => {
  beforeEach(async () => {
    writeTestConfig(dir, { roles: ROLES });
    writeNote(dir, 'wiki/compost.md', '# Compost\n\nSee [[mulch]].\n', NOW - 100);
    writeNote(dir, 'wiki/mulch.md', '# Mulch\n', NOW - 100);
    writeFileSync(join(dir, 'wiki/photo.png'), 'not really a picture');
    writeNote(dir, 'memos/garden.md', '# Garden\n\n[[compost]], [[wiki/mulch]].\n', NOW - 100);
    await ok(['index']);
  });

  it('moves a whole folder on disk, respells only what must change, and rewrites its role pattern', async () => {
    // An uncommitted edit in a linking file is respelled too, and stays uncommitted.
    writeNote(
      dir,
      'memos/garden.md',
      '# Garden\n\n[[compost]], [[wiki/mulch]]. Edited.\n',
      NOW - 5,
    );
    const r = await ok(['mv', 'wiki', 'memos/wiki', '-m', 'update one folder for lasting notes']);
    expect(r.stdout).toBe(
      [
        'moved folder wiki -> memos/wiki',
        '  2 notes inside',
        '  role pattern wiki/ is now memos/wiki/',
        '',
      ].join('\n'),
    );
    expect(existsSync(join(dir, 'wiki'))).toBe(false);
    expect(read('memos/wiki/photo.png')).toBe('not really a picture');
    expect(read('memos/wiki/compost.md')).toBe('# Compost\n\nSee [[mulch]].\n');
    // Every link still finds its note as typed ([[wiki/mulch]] from memos/
    // now reads as memos/wiki/mulch), so no file needed respelling.
    expect(read('memos/garden.md')).toBe('# Garden\n\n[[compost]], [[wiki/mulch]]. Edited.\n');
    const config = JSON.parse(read('.somememos/config.json')) as { roles: { memo: string[] } };
    expect(config.roles.memo).toEqual(['memos/', 'memos/wiki/']);
    const status = await json<{ uncommitted: { path: string }[]; missing: unknown[] }>(['status']);
    expect(status.uncommitted.map((n) => n.path)).toEqual(['memos/garden.md']);
    expect(status.missing).toEqual([]);
  });

  it('moves a note into a folder by naming the folder, and refuses a name without .md', async () => {
    await ok(['mv', 'wiki/mulch.md', 'memos/']);
    expect(read('memos/mulch.md')).toBe('# Mulch\n');
    // [[wiki/mulch]] would find nothing now: it is respelled to the note's name.
    expect(read('memos/garden.md')).toBe('# Garden\n\n[[compost]], [[mulch]].\n');
    const bad = await cli(['mv', 'memos/mulch.md', 'memos/straw']);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain('give the new name with .md');
  });

  it('refuses a new name that is not lower-case words joined by hyphens, and shows one it takes', async () => {
    writeNote(dir, 'memos/Old Name.md', '# Old\n', NOW - 50);
    await ok(['index']);
    const bad = await cli(['mv', 'wiki/mulch.md', 'wiki/Straw Mulch.md']);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain(
      'the new name "Straw Mulch" is not lower-case words joined by hyphens; use wiki/straw-mulch.md',
    );
    expect(existsSync(join(dir, 'wiki/mulch.md'))).toBe(true);
    const folder = await cli(['mv', 'wiki', 'Lasting Notes']);
    expect(folder.code).toBe(2);
    expect(folder.stderr).toContain('use lasting-notes');
    // A slug or a conventional name is taken; a move that keeps an old name is too.
    await ok(['mv', 'wiki/mulch.md', 'wiki/straw-mulch.md']);
    await ok(['mv', 'wiki/compost.md', 'wiki/README.md']);
    await ok(['mv', 'memos/Old Name.md', 'wiki/']);
    expect(read('wiki/Old Name.md')).toBe('# Old\n');
    await ok(['mv', 'wiki/Old Name.md', 'wiki/old-name.md']);
  });

  it('holds the folders a move makes on the way to the rule, never those that exist', async () => {
    writeNote(dir, 'memos/Field Notes/day-one.md', '# Day one\n', NOW - 50);
    await ok(['index']);
    // A new folder on the way, even under a new name that follows the rule.
    const made = await cli(['mv', 'wiki/mulch.md', 'wiki/Garden Beds/straw-mulch.md']);
    expect(made.code).toBe(2);
    expect(made.stderr).toContain(
      'the new folder "Garden Beds" is not lower-case words joined by hyphens; use wiki/garden-beds/straw-mulch.md',
    );
    const deeper = await cli(['mv', 'wiki/mulch.md', 'wiki/beds/Raised Ones/mulch.md']);
    expect(deeper.code).toBe(2);
    expect(deeper.stderr).toContain('use wiki/beds/raised-ones/mulch.md');
    const both = await cli(['mv', 'wiki/mulch.md', 'wiki/Garden Beds/Straw Mulch.md']);
    expect(both.stderr).toContain('use wiki/garden-beds/straw-mulch.md');
    // A folder move makes its parents too.
    const folder = await cli(['mv', 'wiki', 'Old Stuff/wiki']);
    expect(folder.code).toBe(2);
    expect(folder.stderr).toContain('the new folder "Old Stuff"');
    expect(existsSync(join(dir, 'wiki/mulch.md'))).toBe(true);
    // A folder that exists is never checked, in any spelling of its case.
    await ok(['mv', 'wiki/mulch.md', 'memos/Field Notes/mulch.md']);
    await ok(['mv', 'memos/Field Notes/mulch.md', 'memos/field notes/straw.md']);
    expect(existsSync(join(dir, 'memos/Field Notes/straw.md'))).toBe(true);
    await ok(['mv', 'memos/Field Notes/straw.md', 'wiki/garden-beds/straw.md']);
    expect(existsSync(join(dir, 'wiki/garden-beds/straw.md'))).toBe(true);
  });
});

describe('commit and names', () => {
  it('warns about a new note or folder whose name is not a slug, and commits it', async () => {
    writeTestConfig(dir, { roles: ROLES });
    writeNote(dir, 'memos/tidy-name.md', '# Tidy\n', NOW - 100);
    await ok(['commit', '-m', 'ingest first']);
    writeNote(dir, 'memos/Field Notes/Day One.md', '# Day one\n', NOW - 50);
    writeNote(dir, 'memos/second-tidy.md', '# Second\n', NOW - 50);
    const r = await ok(['commit', '-m', 'ingest more']);
    expect(r.stdout).toContain('committed 2 notes');
    expect(r.stderr).toContain(
      'somememos: warning: memos/Field Notes/Day One.md: the name of this new note is not lower-case words joined by hyphens; committed as it is (to rename it: somememos mv "memos/Field Notes/Day One.md" memos/Field Notes/day-one.md)',
    );
    expect(r.stderr).toContain('memos/Field Notes: the name of this new folder is not');
    expect(r.stderr).not.toContain('second-tidy');
    expect(r.stderr).not.toContain('tidy-name');
    // An existing name is never warned about again.
    writeNote(dir, 'memos/Field Notes/Day One.md', '# Day one\n\nMore.\n', NOW - 10);
    const again = await ok(['commit', '-m', 'update']);
    expect(again.stderr).not.toContain('warning');
  });
});

describe('ln: another name for a note', () => {
  beforeEach(async () => {
    writeTestConfig(dir, { roles: ROLES });
    writeNote(dir, 'memos/agents.md', '# Agents\n\nBe brief.\n', NOW - 100);
    await ok(['index']);
  });

  it('is a relative symbolic link, kept right when the note moves; a deleted note leaves it broken', async () => {
    const made = await ok(['ln', 'memos/agents.md', 'memos/claude.md']);
    expect(made.stdout).toBe('linked memos/claude.md -> memos/agents.md\n');
    expect(lstatSync(join(dir, 'memos/claude.md')).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(dir, 'memos/claude.md'))).toBe('agents.md');
    // Read through the link: one note.
    const note = await json<{ path: string; notePath: string }>(['read', 'memos/claude.md']);
    expect(note).toMatchObject({ path: 'memos/claude.md', notePath: 'memos/agents.md' });

    await ok(['mv', 'memos/agents.md', 'wiki/guide.md']);
    expect(readlinkSync(join(dir, 'memos/claude.md'))).toBe('../wiki/guide.md');
    expect(read('memos/claude.md')).toBe('# Agents\n\nBe brief.\n');

    await ok(['rm', 'wiki/guide.md']);
    const status = await ok(['status']);
    expect(status.stdout).toContain('broken links: 1 link whose note is gone');
    expect(status.stdout).toContain('  memos/claude.md');

    writeNote(dir, 'memos/other.md', '# Other\n', NOW - 5);
    await ok(['ln', '--retarget', 'memos/claude.md', 'memos/other.md']);
    expect(readlinkSync(join(dir, 'memos/claude.md'))).toBe('other.md');
    const removed = await ok(['rm', 'memos/claude.md']);
    expect(removed.stdout).toBe(
      'removed the link memos/claude.md; its note memos/other.md is unchanged\n',
    );
    expect(existsSync(join(dir, 'memos/claude.md'))).toBe(false);
    expect(read('memos/other.md')).toBe('# Other\n');
  });

  it('falls back to a copy kept in step where symbolic links cannot be made, and says so', async () => {
    const env = { SOMEMEMOS_LINK_COPIES: '1' };
    const made = await ok(['ln', 'memos/agents.md', 'memos/claude.md'], env);
    expect(made.stdout).toBe('linked memos/claude.md -> memos/agents.md (a copy kept in step)\n');
    expect(made.stderr).toContain('symbolic links cannot be made here');
    expect(lstatSync(join(dir, 'memos/claude.md')).isFile()).toBe(true);
    // An edit to the note reaches the copy; an edit to the copy reaches the note.
    writeFileSync(join(dir, 'memos/agents.md'), '# Agents\n\nBe brief. Really.\n');
    await ok(['status'], env);
    expect(read('memos/claude.md')).toBe('# Agents\n\nBe brief. Really.\n');
    writeFileSync(join(dir, 'memos/claude.md'), '# Agents\n\nBe brief, and kind.\n');
    const status = await json<{ uncommitted: { path: string }[] }>(['status'], env);
    expect(read('memos/agents.md')).toBe('# Agents\n\nBe brief, and kind.\n');
    expect(status.uncommitted.map((n) => n.path)).toEqual(['memos/agents.md']);
  });

  it('makes a symbolic link made by hand into a link', async () => {
    symlinkSync('agents.md', join(dir, 'memos/gemini.md'));
    const r = await ok(['status']);
    expect(r.stderr).toContain('memos/gemini.md is a symbolic link to a note: it is now a link');
    const status = await json<{ unknown: unknown[] }>(['status']);
    expect(status.unknown).toEqual([]);
  });
});

describe('an interrupted respell', () => {
  it('puts back a file a crash left under its temporary name', async () => {
    writeTestConfig(dir, { roles: ROLES });
    writeNote(dir, 'memos/kettle.md', '# Kettle\n', NOW - 100);
    await ok(['index']);
    const stores = openBrainStores(dir);
    const table = await storage.namesAt(stores.names);
    const id = table.lookupNote('memos/kettle.md') as string;
    const revision = await stores.names.head();
    await stores.meta.set(
      storage.META_RESPELL_JOURNAL,
      JSON.stringify({ from: revision, to: revision, remaining: [id] }),
    );
    stores.close();
    renameSync(join(dir, 'memos/kettle.md'), join(dir, `memos/kettle.md.respell-${id}`));
    const status = await json<{ missing: unknown[]; unknown: unknown[]; uncommitted: unknown[] }>([
      'status',
    ]);
    expect(status).toMatchObject({ missing: [], unknown: [], uncommitted: [] });
    expect(read('memos/kettle.md')).toBe('# Kettle\n');
    expect(readdirSync(join(dir, 'memos'))).toEqual(['kettle.md']);
  });
});
