// Converting a version 1 brain on the server (./convert.ts), from a fixture
// written in the version 1 shapes: a database migrated to schema 5 only,
// filled with raw version 1 rows, and a git repository of visible text by
// path. The server then migrates to 6 and converts the brain on its first
// use. All data is invented.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { storage } from '@somememos/core';
import { MIGRATIONS, logFormat, migrate } from '@somememos/pg-store';
import type pg from 'pg';
import { expect, it } from 'vitest';
import { FailureLimiter } from './auth.js';
import { OWNER_ID } from './auth.js';
import { CONVERSION_MESSAGE, V1_PATHS_FILE } from './convert.js';
import { BrainRepo, ORPHAN_REF_PREFIX, runGit } from './git.js';
import { createApp } from './http.js';
import { NAMES_FILE } from './names-file.js';
import {
  T0,
  TEST_ROLES,
  TOKEN,
  type TestServer,
  clock,
  describePg,
  serverConfig,
  tempDir,
  testClient,
  testPool,
} from './test-env.testing.js';

const T = T0 - 30 * 86_400;
const LAMP = '# Lamp\n\nNext to [[harbor]].\n';
const HARBOR_1 = '# Harbor\n\nSee [[lamp]] and [[Ember Plan]].\n';
const HARBOR_2 = '# Harbor\n\nSee [[lantern]] and [[Ember Plan]].\n';
const LANTERN = '# Lantern\n\nNext to [[harbor]], brighter.\n';

/** Writes a version 1 brain: its repository (by path) and its rows (version 1 shapes). */
async function writeV1Brain(pool: pg.Pool, dataDir: string, brainId: string) {
  const repo = new BrainRepo(join(dataDir, 'brains', brainId));
  await repo.init();
  const put = (path: string, text: string) => {
    const full = join(repo.dir, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
  };
  put('memos/lamp.md', LAMP);
  put('memos/harbor.md', HARBOR_1);
  await repo.stageAll();
  const g1 = await repo.commit({ author: 'phone', time: T, message: 'ingest two notes' }, T);
  await runGit(repo.dir, ['mv', 'memos/lamp.md', 'memos/lantern.md']);
  put('memos/lantern.md', LANTERN);
  put('memos/harbor.md', HARBOR_2);
  // A file no client could have sent (not markdown): the conversion leaves it where it is.
  put('attachments/kiln.txt', 'cone six\n');
  await repo.stageAll();
  const g2 = await repo.commit({ author: 'phone', time: T + 500, message: 'update rename' }, T);

  const q = (text: string, values: unknown[] = []) => pool.query(text, values);
  const hash = storage.contentHash;
  await q(
    `INSERT INTO brains (brain_id, created_at, event_seq, change_seq, mutation_seq)
     VALUES ($1, $2, 5, 2, 11)`,
    [brainId, T],
  );
  await q(`INSERT INTO index_state (brain_id) VALUES ($1)`, [brainId]);
  await q(
    `INSERT INTO server_brains (brain_id, owner_id, config, git_head, created_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [brainId, OWNER_ID, JSON.stringify({ roles: TEST_ROLES }), g2, T],
  );
  const events: [string, string, string, number, string | null, number][] = [
    ['e1', 'edit', 'memos/lamp.md', T, null, 5],
    ['e2', 'edit', 'memos/harbor.md', T, null, 6],
    ['r1', 'rename', 'memos/lamp.md', T + 500, 'memos/lantern.md', 7],
    ['e3', 'read', 'memos/lantern.md', T + 600, null, 8],
    ['e4', 'mention', 'ember plan', T, null, 9],
  ];
  for (const [i, [id, kind, item, time, target, mutation]] of events.entries()) {
    await q(
      `INSERT INTO events (brain_id, seq, id, kind, item, time, client, target, mutation)
       VALUES ($1, $2, $3, $4, $5, $6, 'phone', $7, $8)`,
      [brainId, i + 1, id, kind, item, time, target, mutation],
    );
  }
  const changes: [string, number, string, string[], number][] = [
    ['c1', T, 'ingest two notes', ['memos/harbor.md', 'memos/lamp.md'], 10],
    ['c2', T + 500, 'update rename', ['memos/harbor.md', 'memos/lamp.md', 'memos/lantern.md'], 11],
  ];
  for (const [i, [id, time, message, paths, mutation]] of changes.entries()) {
    await q(
      `INSERT INTO changes (brain_id, seq, id, time, client, message, op, mutation)
       VALUES ($1, $2, $3, $4, 'phone', $5, NULL, $6)`,
      [brainId, i + 1, id, time, message, mutation],
    );
    for (const path of paths) {
      await q(`INSERT INTO change_paths (brain_id, change_seq, path) VALUES ($1, $2, $3)`, [
        brainId,
        i + 1,
        path,
      ]);
    }
  }
  // The old index's dangling link, with the form it was written in.
  await q(
    `INSERT INTO links (brain_id, source, target, dangling, display)
     VALUES ($1, 'memos/harbor.md', 'ember plan', true, 'Ember Plan')`,
    [brainId],
  );
  const versions: [number, string, string | null, string | null, string][] = [
    [1, 'memos/lamp.md', await hash(LAMP), null, g1],
    [2, 'memos/harbor.md', await hash(HARBOR_1), null, g1],
    [3, 'memos/lamp.md', null, 'memos/lantern.md', g2],
    [3, 'memos/lantern.md', await hash(LANTERN), null, g2],
    [4, 'memos/harbor.md', await hash(HARBOR_2), null, g2],
  ];
  for (const [mutation, path, h, renamedTo, commit] of versions) {
    await q(
      `INSERT INTO note_versions (brain_id, mutation, path, hash, renamed_to, commit)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [brainId, mutation, path, h, renamedTo, commit],
    );
  }
  return { repo, g1, g2 };
}

/** A database at schema 5 with version 1 brains in it, and an app (schema 6) over it. */
async function v1Server(
  brains: readonly string[],
  options: { beforeDatabaseCommit?: (brainId: string) => void } = {},
) {
  const pool = await testPool();
  await migrate(
    pool,
    MIGRATIONS.filter((m) => m.version <= 5),
  );
  const dataDir = tempDir();
  const fixtures = new Map<string, Awaited<ReturnType<typeof writeV1Brain>>>();
  for (const id of brains) fixtures.set(id, await writeV1Brain(pool, dataDir, id));
  const now = clock();
  const app = createApp({
    config: serverConfig(dataDir),
    pool,
    now,
    limiter: new FailureLimiter({ perAddress: 10_000, total: 100_000 }),
    ...(options.beforeDatabaseCommit ? { beforeDatabaseCommit: options.beforeDatabaseCommit } : {}),
    log: { error: () => undefined, info: () => undefined, warn: () => undefined },
  });
  await app.start();
  const server: TestServer = {
    app,
    pool,
    dataDir,
    now,
    async request(method, path, body, opts = {}) {
      const headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` };
      const protocol = opts.protocol === undefined ? '2' : opts.protocol;
      if (protocol !== null) headers['x-somememos-protocol'] = protocol;
      if (body !== undefined) headers['content-type'] = 'application/json';
      const r = await app.handle(
        new Request(`http://somememos.test${path}`, {
          method,
          headers,
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        }),
        { clientAddress: '127.0.0.1' },
      );
      const text = await r.text();
      return { status: r.status, body: text ? JSON.parse(text) : null, headers: r.headers };
    },
  };
  return { server, fixtures };
}

describePg('converting a version 1 brain', () => {
  it(
    'converts on first use: notes by id, names.json, one commit, the history kept',
    { timeout: 60_000 },
    async () => {
      const { server, fixtures } = await v1Server(['harbor']);
      const { repo, g1, g2 } = fixtures.get('harbor')!;
      // A version 1 client is refused plainly, and nothing is touched.
      const old = await server.request(
        'POST',
        '/api/brains/harbor/sync',
        { since: 0 },
        {
          protocol: null,
        },
      );
      expect([old.status, old.body.error.code]).toEqual([426, 'protocol-mismatch']);
      expect(await logFormat(server.pool, 'harbor')).toBe(1);
      expect(await repo.head()).toBe(g2);

      // The first request converts it, then answers.
      const titles = await server.request('GET', '/api/brains/harbor/titles');
      expect(titles.status).toBe(200);
      expect(await logFormat(server.pool, 'harbor')).toBe(2);
      const notes = titles.body.notes as { id: string; path: string }[];
      expect(notes.map((n) => n.path)).toEqual(['memos/harbor.md', 'memos/lantern.md']);
      const [harbor, lantern] = notes.map((n) => n.id) as [string, string];

      // One commit by the server on top of version 1's, holding only ids and names.
      const head = (await repo.head()) as string;
      expect((await runGit(repo.dir, ['rev-parse', `${head}^`])).trim()).toBe(g2);
      expect((await runGit(repo.dir, ['log', '-1', '--format=%an|%B', head])).trim()).toBe(
        `server|${CONVERSION_MESSAGE}`,
      );
      expect([...(await repo.listTree(head)).keys()].sort()).toEqual(
        [`${harbor}.md`, `${lantern}.md`, NAMES_FILE, V1_PATHS_FILE, 'attachments/kiln.txt'].sort(),
      );
      const stored = await runGit(repo.dir, ['show', `${head}:${harbor}.md`]);
      expect(stored).toMatch(
        new RegExp(
          `^# Harbor\\n\\nSee \\[\\[id:${lantern}\\]\\] and \\[\\[id:n_[0-9a-z]{16}\\]\\]\\.\\n$`,
        ),
      );
      const read = await server.request('GET', `/api/brains/harbor/notes/${harbor}?record=false`);
      expect(read.body.text).toBe(HARBOR_2);

      // Every converted note has a version at the conversion's one mutation number.
      const { rows } = await server.pool.query<{ mutation: string; note: string }>(
        `SELECT mutation, note FROM note_versions WHERE brain_id = 'harbor' AND commit = $1`,
        [head],
      );
      expect(rows.map((r) => r.note).sort()).toEqual([harbor, lantern].sort());
      expect(new Set(rows.map((r) => r.mutation)).size).toBe(1);
      const counter = (await server.request('GET', '/api/brains/harbor')).body.mutation;
      expect(Number(rows[0]?.mutation)).toBe(counter);

      // Events and change records kept their ids, now about note ids; scores rebuilt.
      const status = (await server.request('GET', '/api/brains/harbor/status')).body;
      expect(status.events).toMatchObject({ edit: 2, read: 1, mention: 1 });
      expect(status.changes).toBe(2);
      const log = (await server.request('GET', '/api/brains/harbor/log?all=true')).body.changes;
      expect(log.map((c: { message: string }) => c.message)).toEqual([
        'update rename',
        'ingest two notes',
      ]);

      // History follows the note back through version 1's rename, by path then.
      const history = (await server.request('GET', `/api/brains/harbor/notes/${lantern}/history`))
        .body;
      expect(
        history.versions.map((v: { commit: string; path: string; format: number }) => [
          v.commit === head ? 'conversion' : v.commit === g2 ? 'g2' : v.commit === g1 ? 'g1' : '?',
          v.path,
          v.format,
        ]),
      ).toEqual([
        ['conversion', 'memos/lantern.md', 2],
        ['g2', 'memos/lantern.md', 1],
        ['g1', 'memos/lamp.md', 1],
      ]);
      const past = (
        await server.request('GET', `/api/brains/harbor/notes/${lantern}/versions/${g1}`)
      ).body;
      expect(past).toMatchObject({ format: 1, stored: null, text: LAMP, path: 'memos/lamp.md' });
      // Restoring a version 1 version reads it back at the current names.
      const restored = await server.request('POST', `/api/brains/harbor/notes/${lantern}/restore`, {
        commit: g1,
      });
      expect(restored.body.status).toBe('saved');
      const lamp = await server.request('GET', `/api/brains/harbor/notes/${lantern}?record=false`);
      expect(lamp.body.text).toBe(LAMP);
      expect(lamp.body.links.map((l: { id: string }) => l.id)).toEqual([harbor]);

      // Idempotent: nothing more happens on later requests.
      const after = await repo.head();
      await server.request('GET', '/api/brains/harbor/titles');
      expect(await repo.head()).toBe(after);

      // A fresh copy downloads the converted brain.
      const copy = testClient(server, 'harbor', 'laptop');
      await copy.sync();
      expect((await copy.engine.noteTitles()).map((t) => t.path)).toEqual([
        'memos/harbor.md',
        'memos/lantern.md',
      ]);
      expect((await copy.engine.readNote(harbor, { record: false })).text).toBe(HARBOR_2);
    },
  );

  it(
    'is crash safe: a conversion that dies before the database commit is redone',
    { timeout: 60_000 },
    async () => {
      let crash = true;
      const { server, fixtures } = await v1Server(['ember'], {
        beforeDatabaseCommit: () => {
          if (crash) throw new Error('simulated crash after the conversion commit');
        },
      });
      const { repo, g2 } = fixtures.get('ember')!;
      const failed = await server.request('GET', '/api/brains/ember/titles');
      expect(failed.status).toBe(500);
      expect(await logFormat(server.pool, 'ember')).toBe(1);
      expect(await repo.head()).toBe(g2);
      expect(await repo.isClean()).toBe(true);
      const kept = (
        await runGit(repo.dir, ['for-each-ref', '--format=%(refname)', ORPHAN_REF_PREFIX])
      ).trim();
      expect(kept.split('\n')).toHaveLength(1);

      crash = false;
      const titles = await server.request('GET', '/api/brains/ember/titles');
      expect(titles.status).toBe(200);
      expect(titles.body.notes.map((n: { path: string }) => n.path)).toEqual([
        'memos/harbor.md',
        'memos/lantern.md',
      ]);
      expect(await logFormat(server.pool, 'ember')).toBe(2);
      // The redone conversion gives the same ids (they derive from the data).
      const head = (await repo.head()) as string;
      const lost = kept.slice(ORPHAN_REF_PREFIX.length);
      expect((await runGit(repo.dir, ['ls-tree', '--name-only', head])).trim()).toBe(
        (await runGit(repo.dir, ['ls-tree', '--name-only', lost])).trim(),
      );
    },
  );
});
