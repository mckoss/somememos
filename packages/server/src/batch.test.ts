// One change set from a remote client (./batch.ts) through the real HTTP
// handler, against Postgres and a git repository: visible text read back at
// `asOf`, all or none, one change record, one git commit, one range of
// mutation numbers. Invented content.

import { join } from 'node:path';
import { storage } from '@somememos/core';
import { expect, it } from 'vitest';
import { runGit } from './git.js';
import { type TestServer, createBrain, describePg, testServer } from './test-env.testing.js';

const B = '/api/brains/garden';

async function put(server: TestServer, path: string, text: string) {
  const r = await server.request('PUT', `${B}/notes/${path}`, { text });
  expect(r.status).toBe(200);
  return r.body as { id: string; hash: string; namesRevision: number };
}

async function read(server: TestServer, ref: string) {
  return (await server.request('GET', `${B}/notes/${ref}?record=false`)).body;
}

async function commitCount(server: TestServer): Promise<number> {
  const out = await runGit(join(server.dataDir, 'brains', 'garden'), [
    'rev-list',
    '--count',
    'HEAD',
  ]);
  return Number(out.trim());
}

describePg('change sets', () => {
  it('applies writes, a delete and moves as one change, one commit, one mutation range', async () => {
    const server = await testServer();
    await createBrain(server, 'garden');
    const a = await put(server, 'memos/a.md', '# A\n');
    const b = await put(server, 'memos/b.md', '# B\n');
    const c = await put(server, 'memos/c.md', '# C\n');
    await put(server, 'memos/deep/d.md', '# D\n');
    const commitsBefore = await commitCount(server);
    const changesBefore = (await server.request('GET', `${B}/log?all=true`)).body.changes.length;
    const before = (await server.request('GET', B)).body.mutation as number;
    const folder = (await server.request('GET', `${B}/folders`)).body.folders.find(
      (f: { path: string }) => f.path === 'memos/deep',
    ).id;

    const r = await server.request('POST', `${B}/changes`, {
      asOf: before,
      message: 'update notes at once',
      ops: [
        { op: 'write', id: a.id, text: '# A\n\nmore, see [[c]] and [[d]]\n', baseHash: a.hash },
        { op: 'write', path: 'memos/new.md', text: '# New\n\n[[a]]\n', baseHash: null },
        { op: 'delete', id: b.id, baseHash: b.hash },
        { op: 'move', id: c.id, to: 'memos/sea.md' },
        { op: 'move', id: folder, to: 'memos/deeper' },
      ],
    });
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('saved');
    expect(r.body.results.map((x: { status: string }) => x.status)).toEqual([
      'applied',
      'applied',
      'applied',
      'applied',
      'applied',
    ]);
    expect(r.body.results[3]).toMatchObject({ op: 'move', id: c.id, path: 'memos/sea.md' });
    expect(r.body.mutation).toBe(Number(r.headers.get('x-somememos-mutation')));
    expect(r.body.mutation).toBeGreaterThan(before);
    expect(r.body.change.message).toBe('update notes at once');
    const created = r.body.results[1].id as string;
    const d = (await read(server, 'memos/deeper/d.md')).id;
    expect([...r.body.change.notes].sort()).toEqual([a.id, b.id, c.id, d, created].sort());
    expect(await commitCount(server)).toBe(commitsBefore + 1);
    const log = (await server.request('GET', `${B}/log?all=true`)).body.changes;
    expect(log.length).toBe(changesBefore + 1);
    const titles = (await server.request('GET', `${B}/titles`)).body.notes.map(
      (n: { path: string }) => n.path,
    );
    expect(titles).toEqual(['memos/a.md', 'memos/deeper/d.md', 'memos/new.md', 'memos/sea.md']);
    // Links typed at `asOf` resolve as they were then, and render by the names now.
    expect((await read(server, a.id)).text).toBe('# A\n\nmore, see [[sea]] and [[d]]\n');
    // The note versions took consecutive mutation numbers in one commit.
    const { rows } = await server.pool.query<{ mutation: string; commit: string }>(
      'SELECT mutation, commit FROM note_versions WHERE brain_id = $1 AND mutation > $2 ORDER BY mutation',
      ['garden', before],
    );
    expect(new Set(rows.map((x) => x.commit)).size).toBe(1);
    const ms = rows.map((x) => Number(x.mutation));
    expect(ms).toEqual(ms.map((_, i) => (ms[0] as number) + i));

    // The same request again: nothing new.
    const again = await server.request('POST', `${B}/changes`, {
      asOf: r.body.mutation,
      ops: [{ op: 'write', path: 'memos/new.md', text: '# New\n\n[[a]]\n', baseHash: null }],
    });
    expect(again.body).toMatchObject({ status: 'saved', change: null });
    expect(again.body.results[0]).toMatchObject({ status: 'unchanged', id: created });
    expect(await commitCount(server)).toBe(commitsBefore + 1);
  });

  it('reads text back at asOf: a link typed before a rename still finds its note', async () => {
    const server = await testServer();
    await createBrain(server, 'garden');
    const kiln = await put(server, 'memos/kiln.md', '# Kiln\n');
    const note = await put(server, 'memos/log.md', '# Log\n');
    const asOf = (await read(server, note.id)).namesRevision as number;
    // Renamed after the client read its files...
    const moved = await server.request('POST', `${B}/move`, {
      from: 'memos/kiln.md',
      to: 'memos/oven.md',
    });
    expect(moved.status).toBe(200);
    expect(moved.body.namesRevision).toBeGreaterThan(asOf);
    // ...so `[[kiln]]` typed at `asOf` is the same note, now called oven.
    const r = await server.request('POST', `${B}/changes`, {
      asOf,
      ops: [{ op: 'write', id: note.id, text: '# Log\n\nfired [[kiln]]\n', baseHash: note.hash }],
    });
    expect(r.status).toBe(200);
    const after = await read(server, note.id);
    expect(after.text).toBe('# Log\n\nfired [[oven]]\n');
    expect(after.links.map((l: { id: string }) => l.id)).toEqual([kiln.id]);
    // The same text at the current names makes a dangling target instead.
    const now = await server.request('PUT', `${B}/notes/memos/log.md`, {
      text: '# Log\n\nfired [[kiln]]\n',
      baseHash: after.hash,
    });
    expect(now.body.status).toBe('saved');
    expect((await read(server, note.id)).links[0]).toMatchObject({ dangling: true });
    // An asOf ahead of the counter is refused.
    const ahead = await server.request('POST', `${B}/changes`, {
      asOf: 10_000,
      ops: [{ op: 'delete', id: note.id, baseHash: after.hash }],
    });
    expect(ahead.status).toBe(400);
  });

  it('a stale base on one note refuses the whole set and returns every stale version', async () => {
    const server = await testServer();
    await createBrain(server, 'garden');
    const a = await put(server, 'memos/a.md', '# A\n');
    const b = await put(server, 'memos/b.md', '# B\n');
    await put(server, 'memos/b.md', '# B, changed elsewhere, see [[a]]\n');
    const commits = await commitCount(server);
    const asOf = (await server.request('GET', B)).body.mutation;
    const r = await server.request('POST', `${B}/changes`, {
      asOf,
      message: 'should not land',
      ops: [
        { op: 'write', id: a.id, text: '# A2\n', baseHash: a.hash },
        { op: 'write', id: b.id, text: '# B2\n', baseHash: b.hash },
        { op: 'write', path: 'memos/fresh.md', text: '# Fresh\n', baseHash: null },
      ],
    });
    expect(r.status).toBe(409);
    expect(r.body.status).toBe('conflict');
    const current = (await read(server, b.id)) as { hash: string };
    expect(r.body.conflicts).toEqual([
      {
        index: 1,
        id: b.id,
        path: 'memos/b.md',
        status: 'stale',
        reason: null,
        currentHash: current.hash,
        currentText: '# B, changed elsewhere, see [[a]]\n',
      },
    ]);
    expect(r.body.mutation).toBe(asOf);
    expect(await commitCount(server)).toBe(commits);
    expect((await read(server, a.id)).text).toBe('# A\n');
    expect((await server.request('GET', `${B}/notes/memos/fresh.md?record=false`)).status).toBe(
      404,
    );
  });

  it('a move the names refuse rolls the whole set back', async () => {
    const server = await testServer();
    await createBrain(server, 'garden');
    const a = await put(server, 'memos/a.md', '# A\n');
    const b = await put(server, 'memos/b.md', '# B\n');
    const asOf = (await server.request('GET', B)).body.mutation;
    const commits = await commitCount(server);
    const r = await server.request('POST', `${B}/changes`, {
      asOf,
      ops: [
        { op: 'write', id: a.id, text: '# A, edited\n', baseHash: a.hash },
        { op: 'move', id: b.id, to: 'memos/A.md' },
      ],
    });
    expect(r.status).toBe(409);
    expect(r.body.conflicts).toEqual([
      {
        index: 1,
        id: b.id,
        path: 'memos/b.md',
        status: 'rejected',
        reason: 'name-taken',
        currentHash: null,
        currentText: null,
      },
    ]);
    expect((await read(server, a.id)).text).toBe('# A\n');
    expect(await commitCount(server)).toBe(commits);
    expect((await server.request('GET', B)).body.mutation).toBe(asOf);
  });

  it('refuses invalid sets before anything runs', async () => {
    const server = await testServer();
    await createBrain(server, 'garden');
    const post = (body: unknown) => server.request('POST', `${B}/changes`, body);
    const hash = await storage.contentHash('a');
    const id = 'n_0000000000000001';
    expect((await post({ asOf: 0, ops: [] })).status).toBe(400);
    expect((await post({ ops: [{ op: 'delete', id, baseHash: hash }] })).status).toBe(400);
    expect(
      (await post({ asOf: 0, ops: [{ op: 'write', path: '../x.md', text: '', baseHash: null }] }))
        .status,
    ).toBe(400);
    expect(
      (
        await post({
          asOf: 0,
          ops: [
            { op: 'write', id, text: 'a', baseHash: null },
            { op: 'delete', id, baseHash: hash },
          ],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await post({
          asOf: 0,
          ops: [{ op: 'write', path: 'private/x.md', text: 'a', baseHash: null }],
        })
      ).status,
    ).toBe(403);
    expect((await post({ asOf: 0, ops: [{ op: 'move', id, to: '../x.md' }] })).status).toBe(400);
    expect((await post({ asOf: 0, ops: [{ op: 'move', path: 'memos/x.md' }] })).status).toBe(400);
  });
});
