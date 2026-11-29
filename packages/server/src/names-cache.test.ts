// The per-brain cache of the server's names (./names-cache.ts): it always
// agrees with a full replay of the log, when two server processes share one
// database and when a request rolls back after accepting names. All content
// is invented.

import { expect, it } from 'vitest';
import { FailureLimiter, OWNER_ID } from './auth.js';
import { createApp } from './http.js';
import { serverNames } from './server-names.js';
import {
  TOKEN,
  type TestServer,
  createBrain,
  describePg,
  serverConfig,
  testClient,
  testServer,
} from './test-env.testing.js';

/** What the names say, as a full replay of the log gives them, and as the cache does. */
async function bothViews(server: TestServer, brain: string) {
  return server.app.service!.withBrain(OWNER_ID, brain, {}, async (ctx) => {
    const cached = await ctx.names();
    const fresh = await serverNames(ctx.stores.events);
    const dump = (t: typeof fresh.table) =>
      t
        .entries()
        .map(({ seq: _seq, ...e }) => ({ ...e, path: t.path(e.id) }))
        .sort((a, b) => (a.id < b.id ? -1 : 1));
    return {
      cached: {
        table: dump(cached.table),
        ids: cached.entries.map((e) => e.id),
        revision: cached.table.revision,
      },
      fresh: {
        table: dump(fresh.table),
        ids: fresh.entries.map((e) => e.id),
        revision: fresh.table.revision,
      },
    };
  });
}

describePg('the server names cache', () => {
  it('agrees with a full replay when two server processes share the database', async () => {
    const a = await testServer();
    // A second process: its own app and service on the same database and data directory.
    const appB = createApp({
      config: serverConfig(a.dataDir),
      pool: a.pool,
      now: a.now,
      limiter: new FailureLimiter({ perAddress: 10_000, total: 100_000 }),
      log: { error: () => undefined, info: () => undefined, warn: () => undefined },
    });
    await appB.start();
    // TestServer.request closes over its app; B's requests go through B's handler.
    const request: TestServer['request'] = async (method, path, body) => {
      const headers: Record<string, string> = {
        authorization: `Bearer ${TOKEN}`,
        'x-somememos-protocol': '2',
      };
      if (body !== undefined) headers['content-type'] = 'application/json';
      const response = await appB.handle(
        new Request(`http://somememos.test${path}`, {
          method,
          headers,
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        }),
        { clientAddress: '127.0.0.1' },
      );
      const text = await response.text();
      return {
        status: response.status,
        body: text ? JSON.parse(text) : null,
        headers: response.headers,
      };
    };
    const b: TestServer = { ...a, app: appB, request };

    await createBrain(a, 'shared');
    const phone = testClient(a, 'shared', 'phone');
    const laptop = testClient(b, 'shared', 'laptop');
    await phone.engine.index();
    await laptop.engine.index();
    for (let i = 0; i < 5; i++) await phone.engine.saveNote(`memos/n${i}.md`, `# N${i}\n`);
    await phone.sync();
    // Both processes have the names cached now.
    expect((await a.request('GET', '/api/brains/shared/names?since=0')).status).toBe(200);
    expect((await b.request('GET', '/api/brains/shared/names?since=0')).status).toBe(200);
    // Changes through each process in turn: the other's cache must notice.
    for (let round = 0; round < 3; round++) {
      a.now.tick();
      await laptop.sync();
      await laptop.engine.move(`memos/n${round}.md`, `memos/moved-${round}.md`);
      await laptop.engine.saveNote(`memos/l${round}.md`, `# L${round}\n\nSee [[n4]].\n`);
      await laptop.sync();
      const viaA = await a.request('GET', '/api/brains/shared/names?since=0');
      const viaB = await b.request('GET', '/api/brains/shared/names?since=0');
      expect(viaA.body).toEqual(viaB.body);
      const views = await bothViews(a, 'shared');
      expect(views.cached).toEqual(views.fresh);
      await phone.sync();
      await phone.engine.move(`memos/l${round}.md`, `memos/phone-${round}.md`);
      await phone.sync();
      const viewsB = await bothViews(b, 'shared');
      expect(viewsB.cached).toEqual(viewsB.fresh);
    }
    // The first process brought its cache up to date by extending it.
    expect(a.app.service!.namesCache.stats.extended).toBeGreaterThan(0);
  });

  it('never keeps names a rolled back request accepted', async () => {
    let crash = false;
    const server = await testServer({
      beforeDatabaseCommit: () => {
        if (crash) throw new Error('simulated crash');
      },
    });
    await createBrain(server, 'fragile');
    const c = testClient(server, 'fragile', 'phone');
    await c.engine.index();
    await c.engine.saveNote('memos/one.md', '# One\n');
    await c.sync();
    const before = (await server.request('GET', '/api/brains/fragile/names?since=0')).body;
    crash = true;
    await c.engine.saveNote('memos/two.md', '# Two\n\n[[three]]\n');
    await expect(c.sync()).rejects.toThrow();
    crash = false;
    // Another client's change takes the same mutation numbers the rolled back one used.
    const d = testClient(server, 'fragile', 'tablet');
    await d.engine.index();
    await d.sync();
    await d.engine.saveNote('memos/other.md', '# Other\n');
    await d.sync();
    const views = await bothViews(server, 'fragile');
    expect(views.cached).toEqual(views.fresh);
    const after = (await server.request('GET', '/api/brains/fragile/names?since=0')).body;
    expect(after.names.length).toBeGreaterThan(before.names.length);
    // The retried request then applies, and the cache still agrees.
    await c.sync();
    const again = await bothViews(server, 'fragile');
    expect(again.cached).toEqual(again.fresh);
  });
});
