// Offline copies (clone, sync) and remote working folders, against an
// in-process stand-in for the server (../testing/fake-server.ts): sync is
// core's reference model server, the engine routes a server-side engine.
// All content is invented.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fakeContext, tempDir, writeNote } from '../brain/testing.js';
import { EXIT_FAILURE, EXIT_OK, run } from '../index.js';
import { type FakeServer, createFakeServer } from '../testing/fake-server.js';
import { setFetchForTests } from './client.js';

const NOW = 1_760_000_000;
const SERVER = 'http://127.0.0.1:9';
const TOKEN = 'tok-fake-0123456789';
const ROLES = { memo: ['memos/', 'wiki/'], excluded: ['private/'] };

let tmp: ReturnType<typeof tempDir>;
let fake: FakeServer;
let now: number;

beforeEach(() => {
  tmp = tempDir('somememos-remote-');
  now = NOW;
  fake = createFakeServer({ brainId: 'garden', roles: ROLES, now: () => now });
  setFetchForTests(fake.fetch);
});
afterEach(() => {
  setFetchForTests(null);
  tmp.remove();
});

async function cli(cwd: string, args: string[]) {
  const io = fakeContext({ cwd, now: () => now, env: { SOMEMEMOS_TOKEN: TOKEN, HOME: tmp.dir } });
  const code = await run(args, io.ctx);
  const r = { code, stdout: io.stdout(), stderr: io.stderr() };
  for (const text of [r.stdout, r.stderr]) expect(text).not.toContain(TOKEN);
  return r;
}
async function ok(cwd: string, args: string[]) {
  const r = await cli(cwd, args);
  expect(r.code, `${args.join(' ')}: ${r.stderr}`).toBe(EXIT_OK);
  return r;
}
const read = (dir: string, path: string) => readFileSync(join(dir, path), 'utf8');

describe('clone and sync on protocol 2', () => {
  it('carries notes, renames and folder moves between two copies, respelling links', async () => {
    const a = join(tmp.dir, 'a');
    const b = join(tmp.dir, 'b');
    await ok(tmp.dir, ['clone', SERVER, 'garden', a, '--name', 'phone']);
    await ok(tmp.dir, ['clone', SERVER, 'garden', b, '--name', 'laptop']);

    writeNote(a, 'wiki/compost.md', '# Compost\n\nTurn it weekly.\n', now - 10);
    writeNote(a, 'memos/garden.md', '# Garden\n\nSee [[compost]] and [[mulch]].\n', now - 10);
    await ok(a, ['commit', '-m', 'ingest two notes']);
    const pushed = JSON.parse((await ok(a, ['sync', '--json'])).stdout) as {
      pushed: { ops: number; applied: number };
    };
    expect(pushed.pushed.applied).toBe(pushed.pushed.ops);
    expect(pushed.pushed.ops).toBeGreaterThan(0);

    await ok(b, ['sync']);
    expect(read(b, 'wiki/compost.md')).toBe('# Compost\n\nTurn it weekly.\n');
    expect(read(b, 'memos/garden.md')).toBe('# Garden\n\nSee [[compost]] and [[mulch]].\n');

    // B edits the garden note and does not commit; A moves the whole wiki folder.
    now += 60;
    writeNote(
      b,
      'memos/garden.md',
      '# Garden\n\nSee [[compost]] and [[mulch]]. Edited here.\n',
      now - 5,
    );
    const moved = await ok(a, ['mv', 'wiki', 'memos/wiki', '-m', 'update one folder']);
    expect(moved.stdout).toContain('moved folder wiki -> memos/wiki');
    expect(existsSync(join(a, 'wiki'))).toBe(false);
    expect(read(a, 'memos/wiki/compost.md')).toBe('# Compost\n\nTurn it weekly.\n');
    // The role pattern that named the folder followed it.
    const config = JSON.parse(read(a, '.somememos/config.json')) as { roles: { memo: string[] } };
    expect(config.roles.memo).toContain('memos/wiki/');
    await ok(a, ['sync']);

    // B takes the move: the file moves, and nothing is reported as changed
    // but B's own edit, which is kept.
    const synced = await ok(b, ['sync']);
    expect(synced.code).toBe(EXIT_OK);
    expect(existsSync(join(b, 'wiki/compost.md'))).toBe(false);
    expect(read(b, 'memos/wiki/compost.md')).toBe('# Compost\n\nTurn it weekly.\n');
    expect(read(b, 'memos/garden.md')).toBe(
      '# Garden\n\nSee [[compost]] and [[mulch]]. Edited here.\n',
    );
    const status = JSON.parse((await ok(b, ['status', '--json'])).stdout) as {
      uncommitted: { path: string }[];
      missing: unknown[];
      unknown: unknown[];
    };
    expect(status.uncommitted.map((n) => n.path)).toEqual(['memos/garden.md']);
    expect(status.missing).toEqual([]);
    expect(status.unknown).toEqual([]);

    // A rename that makes a name ambiguous respells the files that link to it.
    now += 60;
    writeNote(a, 'memos/compost.md', '# Another compost\n', now - 5);
    await ok(a, ['commit', '-m', 'ingest a second compost']);
    await ok(a, ['sync']);
    await ok(b, ['commit', '-m', 'update garden']);
    await ok(b, ['sync']);
    await ok(a, ['sync']);
    expect(read(a, 'memos/garden.md')).toBe(
      '# Garden\n\nSee [[memos/wiki/compost]] and [[mulch]]. Edited here.\n',
    );
  });

  it('refuses a copy converted from version 1, saying how to start again', async () => {
    const a = join(tmp.dir, 'a');
    await ok(tmp.dir, ['clone', SERVER, 'garden', a]);
    const { openBrainStores } = await import('../store/index.js');
    const stores = openBrainStores(a);
    await stores.meta.set('cli.v1ConvertedClone', String(NOW));
    stores.close();
    const r = await cli(a, ['sync']);
    expect(r.code).toBe(EXIT_FAILURE);
    expect(r.stderr).toContain('upgraded from somememos 0.6 or earlier');
    expect(r.stderr).toContain(`somememos clone ${SERVER} garden <new folder>`);
  });
});

describe('a remote working folder', () => {
  async function seedServer() {
    await fake.engine.saveNote('memos/kettle.md', '# Kettle\n\nDescale monthly.\n');
    await fake.engine.saveNote('memos/teapot.md', '# Teapot\n\nNext to [[kettle]].\n');
  }

  it('reads, commits, follows server renames, and keeps a stale commit beside it', async () => {
    await seedServer();
    const work = join(tmp.dir, 'work');
    await ok(tmp.dir, ['connect', SERVER, 'garden', work]);
    expect((await ok(work, ['read', 'memos/teapot.md'])).stdout).toBe(
      '# Teapot\n\nNext to [[kettle]].\n',
    );
    expect(read(work, 'memos/teapot.md')).toBe('# Teapot\n\nNext to [[kettle]].\n');
    const names = JSON.parse(read(work, '.somememos/names.json')) as { names: unknown[] };
    expect(names.names.length).toBeGreaterThan(0);

    // An edit is committed with its base, by id.
    writeFileSync(
      join(work, 'memos/teapot.md'),
      '# Teapot\n\nNext to [[kettle]]. Warm it first.\n',
    );
    const committed = await ok(work, ['commit', '-m', 'update warm the pot']);
    expect(committed.stdout).toContain('committed 1 note (update)');
    expect((await fake.engine.readNote('memos/teapot.md', { record: false })).text).toBe(
      '# Teapot\n\nNext to [[kettle]]. Warm it first.\n',
    );

    // Someone renames the kettle on the server: the next command that sees
    // the new names respells the working file, which is still untouched.
    now += 60;
    await fake.engine.move('memos/kettle.md', 'memos/boiler.md');
    await ok(work, ['read', 'memos/boiler.md', '--no-record']);
    expect(read(work, 'memos/teapot.md')).toBe('# Teapot\n\nNext to [[boiler]]. Warm it first.\n');
    const status = JSON.parse((await ok(work, ['status', '--json'])).stdout) as {
      workingFolder: { edited: string[]; new: string[]; missing: string[] };
    };
    expect(status.workingFolder).toMatchObject({ edited: [], new: [], missing: [] });

    // A rename from here moves the file too, edits and all.
    writeFileSync(join(work, 'memos/teapot.md'), '# Teapot\n\nNext to [[boiler]]. Edited.\n');
    const mv = await ok(work, ['mv', 'memos/teapot.md', 'memos/pot.md', '-m', 'update shorter']);
    expect(mv.stdout).toContain('moved memos/teapot.md -> memos/pot.md');
    expect(existsSync(join(work, 'memos/teapot.md'))).toBe(false);
    expect(read(work, 'memos/pot.md')).toBe('# Teapot\n\nNext to [[boiler]]. Edited.\n');

    // A stale commit: the server's version is saved beside the file.
    now += 60;
    const pot = await fake.engine.readNote('memos/pot.md', { record: false });
    await fake.engine.saveNote(pot.id, '# Teapot\n\nChanged on the server.\n', {
      baseHash: pot.hash,
    });
    const stale = await cli(work, ['commit', '-m', 'update my edit']);
    expect(stale.code).toBe(EXIT_FAILURE);
    expect(read(work, 'memos/pot.server.md')).toBe('# Teapot\n\nChanged on the server.\n');
    expect(stale.stderr).toContain('merge it into');
  });

  it('holds back a new file while a note is missing, and says what to run', async () => {
    await seedServer();
    const work = join(tmp.dir, 'work');
    await ok(tmp.dir, ['connect', SERVER, 'garden', work]);
    await ok(work, ['read', 'memos/kettle.md']);
    // Renamed with another tool: missing plus new.
    const { renameSync } = await import('node:fs');
    renameSync(join(work, 'memos/kettle.md'), join(work, 'memos/boiler.md'));
    const r = await ok(work, ['commit', '-m', 'update']);
    expect(r.stdout).toContain('nothing to commit');
    expect(r.stderr).toContain('somememos mv memos/kettle.md memos/boiler.md');
    // Saying so: mv on the server, and the folder is in step.
    await ok(work, ['mv', 'memos/kettle.md', 'memos/boiler.md']);
    expect((await fake.engine.readNote('memos/boiler.md', { record: false })).text).toBe(
      '# Kettle\n\nDescale monthly.\n',
    );
    const status = JSON.parse((await ok(work, ['status', '--json'])).stdout) as {
      workingFolder: { edited: string[]; new: string[]; missing: string[] };
    };
    expect(status.workingFolder).toMatchObject({ edited: [], new: [], missing: [] });
  });

  it('makes, reads through and removes a link on the server', async () => {
    await seedServer();
    const work = join(tmp.dir, 'work');
    await ok(tmp.dir, ['connect', SERVER, 'garden', work]);
    const made = await ok(work, ['ln', 'memos/kettle.md', 'memos/boiler.md']);
    expect(made.stdout).toBe('linked memos/boiler.md -> memos/kettle.md\n');
    expect((await fake.engine.links()).map((l) => l.path)).toEqual(['memos/boiler.md']);
    // Reading through the link places the note's own file.
    const read = await ok(work, ['read', 'memos/boiler.md', '--no-record']);
    expect(read.stdout).toBe('# Kettle\n\nDescale monthly.\n');
    expect(existsSync(join(work, 'memos/kettle.md'))).toBe(true);
    const names = JSON.parse(readFileSync(join(work, '.somememos/names.json'), 'utf8')) as {
      names: { record: { object: string } }[];
    };
    expect(names.names.some((n) => n.record.object === 'link')).toBe(true);
    await ok(work, ['rm', 'memos/boiler.md']);
    expect(await fake.engine.links()).toEqual([]);
    expect((await fake.engine.readNote('memos/kettle.md', { record: false })).text).toBe(
      '# Kettle\n\nDescale monthly.\n',
    );
  });

  it('says to update when the server speaks another protocol', async () => {
    const work = join(tmp.dir, 'work');
    await ok(tmp.dir, ['connect', SERVER, 'garden', work]);
    const old = fake.fetch;
    setFetchForTests(
      async () =>
        new Response(
          JSON.stringify({ error: { code: 'protocol-mismatch', message: 'update somememos' } }),
          {
            status: 426,
          },
        ),
    );
    const r = await cli(work, ['status']);
    setFetchForTests(old);
    expect(r.code).toBe(EXIT_FAILURE);
    expect(r.stderr).toContain('update somememos');
  });
});
