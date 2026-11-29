// Accounts mode binds every record to the authenticated client (PLAN.md
// section 8, "Before a second person can sign in"): a client never writes as
// another, a record id another client used is refused rather than dropped as
// a duplicate, records and commits carry the authenticated client, the
// change log and note history say who made each change and filter by it,
// storage errors say nothing about the server's disk, and limits per
// account hold. Core's model server agrees on the sync rules. Every person
// and note is invented.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { names } from '@somememos/core';
import { ClientIdTakenError, ModelSyncServer } from '@somememos/core/testing/brain';
import { expect, it } from 'vitest';
import { ADA, GRACE, accountsServer } from './accounts-env.testing.js';
import { runGit } from './git.js';
import { TEST_ROLES, describePg } from './test-env.testing.js';

const note = () => names.generateId('note');

describePg('a client writing as another client', () => {
  it('refuses another client’s copy id, a server-made id, and passes a copy on after revocation', async () => {
    const s = await accountsServer();
    const ada = await s.signIn(ADA);
    const one = await s.deviceToken(ada, 'box-one');
    const two = await s.deviceToken(ada, 'box-two');
    const oneId = (await s.fetch('GET', '/api/auth/me', { as: { token: one } })).body.client.id;
    const sync = (token: string, request: unknown) =>
      s.api('POST', '/api/brains/main/sync', { token }, request);
    const id = note();
    const t = s.now() - 5;

    // box-one claims the copy id "copy-a" by using it.
    const first = await sync(one, {
      since: 0,
      client: 'copy-a',
      events: [{ id: 'ev-1', kind: 'read', item: id, time: t, client: 'copy-a' }],
    });
    expect(first.status).toBe(200);
    // box-two may not write as copy-a: not as the request's client, an event's, a change's, or the header.
    for (const request of [
      { since: 0, client: 'copy-a' },
      {
        since: 0,
        client: 'copy-b',
        events: [{ id: 'ev-2', kind: 'read', item: id, time: t, client: 'copy-a' }],
      },
      { since: 0, client: 'copy-b', changes: [{ id: 'ch-2', time: t, client: 'copy-a' }] },
    ]) {
      const r = await sync(two, request);
      expect(r.status, JSON.stringify(request)).toBe(403);
      expect(r.body.error.code).toBe('client-mismatch');
    }
    const header = await s.api(
      'GET',
      '/api/brains/main/notes/memos/x.md',
      { token: two },
      undefined,
      {
        'x-somememos-client': 'copy-a',
      },
    );
    expect(header.status).toBe(403);
    // Nor as box-one's own client id, nor as the server.
    for (const other of [oneId, 'server']) {
      const r = await sync(two, { since: 0, client: other });
      expect(r.status, other).toBe(403);
    }
    // A record the brain already holds under its own client is a duplicate, whoever sends it
    // again (an export imported on another device): accepted, and still box-one's.
    const again = await sync(two, {
      since: 0,
      client: 'copy-b',
      events: [{ id: 'ev-1', kind: 'read', item: id, time: t, client: 'copy-a' }],
    });
    expect(again.status).toBe(200);
    const ev1 = await s.pool.query("SELECT auth_client FROM events WHERE id = 'ev-1'");
    expect(ev1.rows).toEqual([{ auth_client: oneId }]);
    // Its own copy id works; so does its own client id.
    expect((await sync(two, { since: 0, client: 'copy-b' })).status).toBe(200);
    // The clients list names the copy ids bound to each client, so a copy can label its records.
    const listed = (await s.fetch('GET', '/api/clients', { as: { session: ada } })).body
      .clients as { name: string; copies: string[] }[];
    expect(Object.fromEntries(listed.map((c) => [c.name, c.copies]))).toMatchObject({
      'box-one': ['copy-a'],
      'box-two': ['copy-b'],
    });

    // Once box-one is revoked, its copy may be taken by the client that replaces it.
    const list = (await s.fetch('GET', '/api/clients', { as: { session: ada } })).body.clients;
    const boxOne = list.find((c: { name: string }) => c.name === 'box-one');
    await s.fetch('POST', `/api/clients/${boxOne.id}/revoke`, { as: { session: ada } });
    expect((await sync(two, { since: 0, client: 'copy-a' })).status).toBe(200);
  });

  it('refuses a record id another client used, and records the authenticated client everywhere', async () => {
    const s = await accountsServer();
    const ada = await s.signIn(ADA);
    const one = await s.deviceToken(ada, 'box-one');
    const two = await s.deviceToken(ada, 'box-two');
    const oneId = (await s.fetch('GET', '/api/auth/me', { as: { token: one } })).body.client
      .id as string;
    const t = s.now() - 5;
    const folder = names.generateId('folder');
    const id = note();
    const nameOp = {
      seq: 1,
      op: 'name',
      id: 'entry-1',
      time: t,
      record: {
        op: 'create',
        id: folder,
        object: 'folder',
        parent: names.ROOT_FOLDER_ID,
        name: 'memos',
      },
    };
    const request = {
      since: 0,
      client: 'copy-a',
      ops: [nameOp],
      events: [{ id: 'ev-1', kind: 'read', item: id, time: t, client: 'copy-a' }],
      changes: [{ id: 'ch-1', time: t, client: 'copy-a', message: 'made a folder' }],
    };
    const r1 = await s.api('POST', '/api/brains/main/sync', { token: one }, request);
    expect(r1.status).toBe(200);
    expect(r1.body.results[0].status).toBe('applied');
    // A retry by the same copy is a duplicate.
    const retry = await s.api('POST', '/api/brains/main/sync', { token: one }, request);
    expect(retry.body.results[0].status).toBe('duplicate');

    // Another copy reusing the entry id is refused, not told "duplicate".
    const reuse = await s.api(
      'POST',
      '/api/brains/main/sync',
      { token: two },
      {
        since: 0,
        client: 'copy-b',
        ops: [{ ...nameOp, record: { ...nameOp.record, name: 'other' } }],
      },
    );
    expect(reuse.status).toBe(200);
    expect(reuse.body.results[0]).toMatchObject({ status: 'rejected', reason: 'invalid' });
    // Reusing an event's or a change record's id refuses the request.
    for (const bad of [
      { events: [{ id: 'ev-1', kind: 'read', item: id, time: t, client: 'copy-b' }] },
      { changes: [{ id: 'ch-1', time: t, client: 'copy-b' }] },
    ]) {
      const r = await s.api(
        'POST',
        '/api/brains/main/sync',
        { token: two },
        { since: 0, client: 'copy-b', ...bad },
      );
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe('id-taken');
    }

    // The model server agrees, with bindClients.
    const model = new ModelSyncServer({ roles: TEST_ROLES, now: s.now, bindClients: true });
    expect((await model.handle(request)).results[0]?.status).toBe('applied');
    expect((await model.handle(request)).results[0]?.status).toBe('duplicate');
    const modelReuse = await model.handle({
      since: 0,
      client: 'copy-b',
      ops: [{ ...nameOp, record: { ...nameOp.record, name: 'other' } }],
    });
    expect(modelReuse.results[0]).toMatchObject({ status: 'rejected', reason: 'invalid' });
    await expect(
      model.handle({
        since: 0,
        client: 'copy-b',
        events: [{ id: 'ev-1', kind: 'read', item: id, time: t, client: 'copy-b' }],
      }),
    ).rejects.toBeInstanceOf(ClientIdTakenError);
    // Without bindClients (a single-user server) the model keeps the old rule.
    const plain = new ModelSyncServer({ roles: TEST_ROLES, now: s.now });
    await plain.handle(request);
    expect(
      (await plain.handle({ since: 0, client: 'copy-b', ops: [nameOp] })).results[0]?.status,
    ).toBe('duplicate');

    // Every record is the authenticated client's; the commit is authored by it.
    const key = (
      await s.pool.query<{ brain_id: string }>(
        "SELECT brain_id FROM server_brains WHERE name = 'main'",
      )
    ).rows[0]?.brain_id as string;
    for (const table of ['events', 'changes']) {
      const rows = await s.pool.query<{ auth_client: string | null }>(
        `SELECT DISTINCT auth_client FROM ${table} WHERE brain_id = $1`,
        [key],
      );
      expect(rows.rows, table).toEqual([{ auth_client: oneId }]);
    }
    const put = await s.api(
      'PUT',
      '/api/brains/main/notes/memos/kettle.md',
      { token: two },
      {
        text: '# Kettle\n\nIt whistles.\n',
        baseHash: null,
      },
    );
    expect(put.status).toBe(200);
    const author = await runGit(join(s.dataDir, 'brains', key), ['log', '-1', '--format=%an']);
    const twoId = (await s.fetch('GET', '/api/auth/me', { as: { token: two } })).body.client
      .id as string;
    expect(author.trim()).toBe(twoId);
    const versions = await s.pool.query(
      'SELECT DISTINCT auth_client FROM note_versions WHERE brain_id = $1',
      [key],
    );
    expect(versions.rows).toEqual([{ auth_client: twoId }]);
  });
});

describePg('attribution', () => {
  it('names the client of every change and history entry, and filters by it', async () => {
    const s = await accountsServer();
    const ada = await s.signIn(ADA);
    const token = await s.deviceToken(ada, 'Hermes on the Mac mini');
    const me = (await s.fetch('GET', '/api/auth/me', { as: { session: ada } })).body.client;
    const hermes = (await s.fetch('GET', '/api/auth/me', { as: { token } })).body.client;
    const base = '/api/brains/main';
    const a = await s.api(
      'PUT',
      `${base}/notes/memos/tea.md`,
      { session: ada },
      { text: 'Green.\n', baseHash: null, message: 'tea' },
    );
    expect(a.status).toBe(200);
    s.now.tick(60);
    const b = await s.api(
      'PUT',
      `${base}/notes/memos/tea.md`,
      { token },
      { text: 'Green, then black.\n', baseHash: a.body.hash, message: 'more tea' },
    );
    expect(b.status).toBe(200);

    const log = await s.api('GET', `${base}/log`, { session: ada });
    expect(
      log.body.changes.map((c: { message: string; by: unknown }) => [c.message, c.by]),
    ).toEqual([
      ['more tea', { id: hermes.id, name: 'Hermes on the Mac mini' }],
      ['tea', { id: me.id, name: me.name }],
    ]);
    const only = await s.api('GET', `${base}/log?client=${hermes.id}`, { session: ada });
    expect(only.body.changes.map((c: { message: string }) => c.message)).toEqual(['more tea']);
    expect((await s.api('GET', `${base}/log?client=not-a-client`, { session: ada })).status).toBe(
      400,
    );

    // A rename shows the client's new name everywhere.
    await s.fetch('POST', `/api/clients/${hermes.id}/rename`, {
      as: { session: ada },
      body: { name: 'Hermes' },
    });
    const history = await s.api('GET', `${base}/notes/memos/tea.md/history`, { session: ada });
    expect(history.body.versions.map((v: { by: { name: string } }) => v.by.name)).toEqual([
      'Hermes',
      me.name,
    ]);
    expect(history.body.names[0].by).toEqual({ id: me.id, name: me.name });
    const filtered = await s.api('GET', `${base}/notes/memos/tea.md/history?client=${me.id}`, {
      session: ada,
    });
    expect(filtered.body.versions).toHaveLength(1);
    expect(filtered.body.names).toHaveLength(1);
  });
});

describePg('storage errors and limits', () => {
  it('answers a repository failure plainly and logs the detail', async () => {
    const errors: string[] = [];
    const s = await accountsServer({ log: { error: (m: string) => errors.push(m) } });
    const ada = await s.signIn(ADA);
    await s.api(
      'PUT',
      '/api/brains/main/notes/memos/a.md',
      { session: ada },
      { text: 'A.\n', baseHash: null },
    );
    // The database records a commit the repository does not have (a volume restored from an older backup).
    await s.pool.query("UPDATE server_brains SET git_head = repeat('a', 40) WHERE name = 'main'");
    const r = await s.api(
      'PUT',
      '/api/brains/main/notes/memos/b.md',
      { session: ada },
      { text: 'B.\n', baseHash: null },
    );
    expect(r.status).toBe(500);
    expect(r.body.error.code).toBe('repository');
    expect(r.text).not.toContain(s.dataDir);
    expect(r.text).not.toMatch(/\/brains\/|backup|commit/);
    expect(errors.join('\n')).toMatch(/older backup/);
  });

  it('holds the limits per account on notes, name records, bytes and requests', async () => {
    const s = await accountsServer({ limits: { notes: 3, nameRecords: 100, bytes: 1_000_000 } });
    const ada = await s.signIn(ADA);
    const grace = await s.signIn(GRACE);
    const put = (session: string, path: string, text = 'x\n') =>
      s.api('PUT', `/api/brains/main/notes/${path}`, { session }, { text, baseHash: null });
    for (const n of ['a', 'b', 'c']) expect((await put(ada, `memos/${n}.md`)).status).toBe(200);
    const fourth = await put(ada, 'memos/d.md');
    expect(fourth.status).toBe(403);
    expect(fourth.body.error.code).toBe('limit-exceeded');
    expect(
      (await s.api('GET', '/api/brains/main/titles', { session: ada })).body.notes,
    ).toHaveLength(3);
    // Across the account's brains, and not for other accounts.
    await s.api('POST', '/api/brains', { session: ada }, { id: 'second' });
    const other = await s.api(
      'PUT',
      '/api/brains/second/notes/memos/e.md',
      { session: ada },
      { text: 'e\n', baseHash: null },
    );
    expect(other.status).toBe(403);
    expect((await put(grace, 'memos/a.md')).status).toBe(200);
    // Changes that do not grow what is stored still work at the limit.
    const edit = await s.api('GET', '/api/brains/main/notes/memos/a.md?record=false', {
      session: ada,
    });
    expect(
      (
        await s.api(
          'PUT',
          '/api/brains/main/notes/memos/a.md',
          { session: ada },
          { text: 'y\n', baseHash: edit.body.hash },
        )
      ).status,
    ).toBe(200);

    const bytes = await accountsServer({ limits: { bytes: 1000 } });
    const b = await bytes.signIn(ADA);
    expect(
      (
        await bytes.api(
          'PUT',
          '/api/brains/main/notes/memos/big.md',
          { session: b },
          { text: 'x'.repeat(900), baseHash: null },
        )
      ).status,
    ).toBe(200);
    const big = await bytes.api(
      'PUT',
      '/api/brains/main/notes/memos/big2.md',
      { session: b },
      { text: 'x'.repeat(200), baseHash: null },
    );
    expect(big.body.error.code).toBe('limit-exceeded');

    const namesLimit = await accountsServer({ limits: { nameRecords: 2 } });
    const n = await namesLimit.signIn(ADA);
    // A new memo is two name records (its folder and itself).
    expect(
      (
        await namesLimit.api(
          'PUT',
          '/api/brains/main/notes/memos/one.md',
          { session: n },
          { text: 'x\n', baseHash: null },
        )
      ).status,
    ).toBe(200);
    const more = await namesLimit.api(
      'POST',
      '/api/brains/main/move',
      { session: n },
      { from: 'memos/one.md', to: 'memos/two.md' },
    );
    expect(more.body.error.code).toBe('limit-exceeded');

    const brains = await accountsServer({ limits: { brains: 2 } });
    const b2 = await brains.signIn(ADA); // main
    expect((await brains.api('POST', '/api/brains', { session: b2 }, { id: 'two' })).status).toBe(
      201,
    );
    const three = await brains.api('POST', '/api/brains', { session: b2 }, { id: 'three' });
    expect(three.status).toBe(403);
    expect(three.body.error.code).toBe('limit-exceeded');

    const rpm = await accountsServer({ limits: { requestsPerMinute: 3 } });
    const r = await rpm.signIn(ADA);
    const statuses = [];
    for (let i = 0; i < 5; i++)
      statuses.push((await rpm.api('GET', '/api/brains', { session: r })).status);
    expect(statuses).toEqual([200, 200, 200, 429, 429]);

    const auth = await accountsServer({ limits: { authRequestsPerMinute: 2 } });
    const starts = [];
    for (let i = 0; i < 3; i++)
      starts.push((await auth.fetch('POST', '/api/auth/device', { body: {} })).status);
    expect(starts).toEqual([200, 200, 429]);
    expect(
      (await auth.fetch('POST', '/api/auth/device', { body: {}, address: '192.0.2.1' })).status,
    ).toBe(200);
  });
});

describePg('single-user brains and accounts mode', () => {
  it('leaves ownerless brains unreachable, until the owner’s address adopts them', async () => {
    const { testServer } = await import('./test-env.testing.js');
    const single = await testServer();
    expect(
      (await single.request('POST', '/api/brains', { id: 'main', config: { roles: TEST_ROLES } }))
        .status,
    ).toBe(201);
    expect((await single.request('POST', '/api/brains', { id: 'garden' })).status).toBe(201);
    const saved = await single.request('PUT', '/api/brains/garden/notes/memos/frost.md', {
      text: '# Frost\n\nCover the beans.\n',
      baseHash: null,
    });
    expect(saved.status).toBe(200);
    // The same database and data directory, now in accounts mode.
    const s = await accountsServer({
      pool: single.pool,
      dataDir: single.dataDir,
      ownerEmail: 'ada@example.com',
    });
    const grace = await s.signIn(GRACE);
    expect((await s.api('GET', '/api/brains/garden', { session: grace })).status).toBe(404);
    expect(
      (await s.api('GET', '/api/brains', { session: grace })).body.brains.map(
        (b: { id: string }) => b.id,
      ),
    ).toEqual(['main']);
    const ada = await s.signIn(ADA);
    const list = (await s.api('GET', '/api/brains', { session: ada })).body.brains.map(
      (b: { id: string }) => b.id,
    );
    expect(list).toEqual(['garden', 'main']);
    const frost = await s.api('GET', '/api/brains/garden/notes/memos/frost.md?record=false', {
      session: ada,
    });
    expect(frost.body.text).toContain('Cover the beans.');
    // The adopted brains keep their keys and repositories.
    const keys = (
      await s.pool.query<{ brain_id: string; name: string }>(
        "SELECT brain_id, name FROM server_brains WHERE owner_id <> 'owner' ORDER BY name",
      )
    ).rows;
    expect(keys.filter((k) => k.name === 'garden')).toEqual([
      { brain_id: 'garden', name: 'garden' },
    ]);
    expect(readFileSync(join(s.dataDir, 'brains', 'garden', 'names.json'), 'utf8')).toContain(
      'frost',
    );
    // Back in single-user mode, only ownerless brains are reachable.
    expect((await single.request('GET', '/api/brains')).body.brains).toEqual([]);
  });
});
