// Remote mode and clone/sync against the real server's handler
// (`@somememos/server`, as apps/web mounts it) on a local port, with a
// Postgres schema of its own: the smoke test of docs/server.md's routes.
// Skipped without SOMEMEMOS_TEST_DATABASE_URL. All content is invented.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, afterEach, expect, it } from 'vitest';
import { fakeContext, tempDir, writeNote } from '../brain/testing.js';
import { EXIT_FAILURE, EXIT_OK, run } from '../index.js';
import { TEST_TOKEN, type TestServer, describePg, startTestServer } from '../testing/server.js';

const NOW = Math.floor(Date.now() / 1000) - 3600;
const ROLES = { memo: ['memos/', 'wiki/'], excluded: ['private/'] };

describePg(
  'remote mode and sync against the real server',
  () => {
    let server: TestServer;
    let tmp: ReturnType<typeof tempDir>;
    let n = 0;
    let brainId = '';

    beforeAll(async () => {
      server = await startTestServer({ now: NOW });
    });
    afterAll(() => server?.close());
    beforeEach(async () => {
      tmp = tempDir('somememos-real-');
      brainId = `garden-${++n}`;
      await server.createBrain(brainId, ROLES);
    });
    afterEach(() => tmp.remove());

    async function cli(cwd: string, args: string[]) {
      const io = fakeContext({
        cwd,
        now: NOW,
        env: { SOMEMEMOS_TOKEN: TEST_TOKEN, HOME: tmp.dir },
      });
      const code = await run(args, io.ctx);
      const r = { code, stdout: io.stdout(), stderr: io.stderr() };
      for (const t of [r.stdout, r.stderr]) expect(t).not.toContain(TEST_TOKEN);
      return r;
    }
    async function ok(cwd: string, args: string[]) {
      const r = await cli(cwd, args);
      expect(r.code, `${args.join(' ')}: ${r.stderr}`).toBe(EXIT_OK);
      return r;
    }
    const api = (method: string, path: string, body?: unknown) =>
      server.request(method, `/api/brains/${brainId}${path}`, body);
    const read = (dir: string, path: string) => readFileSync(join(dir, path), 'utf8');

    it('a working folder: read, commit, a server rename, mv, ln, rm, a stale commit', async () => {
      expect(
        (await api('PUT', '/notes/memos/kettle.md', { text: '# Kettle\n\nDescale.\n' })).status,
      ).toBe(200);
      expect(
        (await api('PUT', '/notes/memos/teapot.md', { text: '# Teapot\n\nNext to [[kettle]].\n' }))
          .status,
      ).toBe(200);
      const work = join(tmp.dir, 'work');
      await ok(tmp.dir, ['connect', server.url, brainId, work]);
      expect((await ok(work, ['read', 'memos/teapot.md'])).stdout).toBe(
        '# Teapot\n\nNext to [[kettle]].\n',
      );
      writeFileSync(join(work, 'memos/teapot.md'), '# Teapot\n\nNext to [[kettle]]. Warm it.\n');
      expect((await ok(work, ['commit', '-m', 'update warm the pot'])).stdout).toContain(
        'committed 1 note (update)',
      );

      // A rename on the server respells the untouched working file.
      const moved = await api('POST', '/move', { from: 'memos/kettle.md', to: 'memos/boiler.md' });
      expect(moved.status, JSON.stringify(moved.body)).toBe(200);
      await ok(work, ['read', 'memos/boiler.md', '--no-record']);
      expect(read(work, 'memos/teapot.md')).toBe('# Teapot\n\nNext to [[boiler]]. Warm it.\n');
      const status = JSON.parse((await ok(work, ['status', '--json'])).stdout) as {
        workingFolder: { edited: string[]; new: string[]; missing: string[] };
      };
      expect(status.workingFolder).toMatchObject({ edited: [], new: [], missing: [] });

      // mv from here, edits and all.
      writeFileSync(join(work, 'memos/teapot.md'), '# Teapot\n\nNext to [[boiler]]. Edited.\n');
      await ok(work, ['mv', 'memos/teapot.md', 'memos/pot.md', '-m', 'update shorter']);
      expect(existsSync(join(work, 'memos/teapot.md'))).toBe(false);
      expect(read(work, 'memos/pot.md')).toBe('# Teapot\n\nNext to [[boiler]]. Edited.\n');
      await ok(work, ['commit', '-m', 'update edited']);
      const pot = (await api('GET', '/notes/memos/pot.md?record=false')).body as { text: string };
      expect(pot.text).toBe('# Teapot\n\nNext to [[boiler]]. Edited.\n');

      // A link, read through, then removed.
      await ok(work, ['ln', 'memos/boiler.md', 'memos/kettle.md']);
      expect(((await api('GET', '/links')).body as { links: unknown[] }).links).toHaveLength(1);
      await ok(work, ['rm', 'memos/kettle.md']);
      expect(((await api('GET', '/links')).body as { links: unknown[] }).links).toHaveLength(0);

      // A stale commit keeps the server's version beside the file.
      const current = (await api('GET', '/notes/memos/pot.md?record=false')).body as {
        hash: string;
      };
      await api('PUT', '/notes/memos/pot.md', {
        text: '# Teapot\n\nChanged on the server.\n',
        baseHash: current.hash,
      });
      writeFileSync(join(work, 'memos/pot.md'), '# Teapot\n\nMine.\n');
      const stale = await cli(work, ['commit', '-m', 'update mine']);
      expect(stale.code).toBe(EXIT_FAILURE);
      expect(read(work, 'memos/pot.server.md')).toBe('# Teapot\n\nChanged on the server.\n');

      // history and rm of a note.
      const history = await ok(work, ['history', 'memos/boiler.md']);
      expect(history.stdout.trim().split('\n').length).toBeGreaterThanOrEqual(1);
      await ok(work, ['rm', 'memos/boiler.md', '-m', 'lint remove']);
      expect((await api('GET', '/notes/memos/boiler.md?record=false')).status).toBe(404);
    });

    it('two clones carry notes, a folder move and its respelling', async () => {
      const a = join(tmp.dir, 'a');
      const b = join(tmp.dir, 'b');
      await ok(tmp.dir, ['clone', server.url, brainId, a, '--name', 'phone']);
      await ok(tmp.dir, ['clone', server.url, brainId, b, '--name', 'laptop']);
      writeNote(a, 'wiki/compost.md', '# Compost\n\nTurn it weekly.\n', NOW - 10);
      writeNote(a, 'memos/garden.md', '# Garden\n\nSee [[compost]] and [[mulch]].\n', NOW - 10);
      await ok(a, ['commit', '-m', 'ingest two notes']);
      await ok(a, ['sync']);
      await ok(b, ['sync']);
      expect(read(b, 'memos/garden.md')).toBe('# Garden\n\nSee [[compost]] and [[mulch]].\n');
      writeNote(b, 'memos/garden.md', '# Garden\n\nSee [[compost]] and [[mulch]]. B.\n', NOW - 5);
      await ok(a, ['mv', 'wiki', 'memos/wiki', '-m', 'update one folder']);
      await ok(a, ['sync']);
      await ok(b, ['sync']);
      expect(read(b, 'memos/wiki/compost.md')).toBe('# Compost\n\nTurn it weekly.\n');
      expect(existsSync(join(b, 'wiki/compost.md'))).toBe(false);
      expect(read(b, 'memos/garden.md')).toBe('# Garden\n\nSee [[compost]] and [[mulch]]. B.\n');
      const status = JSON.parse((await ok(b, ['status', '--json'])).stdout) as {
        uncommitted: { path: string }[];
        missing: unknown[];
      };
      expect(status.uncommitted.map((x) => x.path)).toEqual(['memos/garden.md']);
      expect(status.missing).toEqual([]);
    });
  },
  { timeout: 120_000 },
);
