// Sync protocol 2 between simulated offline copies (core's engine on
// in-memory stores, the same client code the web app runs) and the server,
// through the real HTTP handler, against Postgres and a git repository; and
// the real server against core's reference model (`ModelSyncServer`) on
// generated request sequences from two copies. All content is invented.

import { join } from 'node:path';
import { engine as coreEngine, names, type storage, type sync } from '@somememos/core';
import { ModelSyncServer, createRng, type Rng } from '@somememos/core/testing/brain';
import { expectScoresClose } from '@somememos/core/testing/storage';
import { createPgStores } from '@somememos/pg-store';
import { expect, it } from 'vitest';
import { createGitTextStore } from './git-text.js';
import { runGit } from './git.js';
import { NAMES_FILE, parseNamesFile, tableOfNamesFile } from './names-file.js';
import { serverNames } from './server-names.js';
import {
  type Clock,
  type TestClient,
  type TestServer,
  T0,
  TEST_ROLES,
  clientText,
  clock,
  createBrain,
  describePg,
  testClient,
  testServer,
} from './test-env.testing.js';

const TIMEOUT = 180_000;
/** Seeds for the generated properties; `SOMEMEMOS_SYNC_SEEDS=1-40` runs more. */
const SEEDS = ((spec) => {
  const m = /^(\d+)-(\d+)$/.exec(spec ?? '');
  if (!m) return [1, 2, 3, 4];
  const out: number[] = [];
  for (let i = Number(m[1]); i <= Number(m[2]); i++) out.push(i);
  return out;
})(process.env.SOMEMEMOS_SYNC_SEEDS);

const byKey = <T>(o: Record<string, T>) =>
  Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1)));

async function serverState(server: TestServer, brainId: string) {
  const text = createGitTextStore(join(server.dataDir, 'brains', brainId));
  const texts: Record<string, string> = {};
  for (const e of await text.list()) texts[e.id] = (await text.read(e.id)) as string;
  const stores = await createPgStores({ pool: server.pool, brainId, now: server.now });
  const { table } = await serverNames(stores.events);
  const log = await stores.events.readAfter(0);
  const events = log
    .filter((e) => e.kind !== 'name')
    .map((e) => e.id)
    .sort();
  const changes = (await stores.events.changes()).map((c) => c.id).sort();
  const titles = (await server.request('GET', `/api/brains/${brainId}/titles`)).body.notes as {
    id: string;
    path: string;
  }[];
  return {
    texts: byKey(texts),
    paths: Object.fromEntries(titles.map((t) => [t.id, t.path])),
    table,
    events,
    changes,
    scores: await stores.scores.getAll(),
  };
}

async function clientState(c: TestClient) {
  const log = await c.stores.events.readAfter(0);
  const titles = await c.engine.noteTitles();
  return {
    texts: c.text.snapshot(),
    paths: Object.fromEntries(titles.map((t) => [t.id, t.path])),
    events: log
      .filter((e) => e.kind !== 'name')
      .map((e) => e.id)
      .sort(),
    changes: (await c.stores.events.changes()).map((x) => x.id).sort(),
    scores: await c.stores.scores.getAll(),
  };
}

async function expectConverged(server: TestServer, brainId: string, clients: TestClient[]) {
  const s = await serverState(server, brainId);
  for (const c of clients) {
    const mine = await clientState(c);
    expect(mine.texts, `${c.id}: texts`).toEqual(s.texts);
    expect(mine.paths, `${c.id}: names`).toEqual(s.paths);
    expect(mine.events, `${c.id}: event ids`).toEqual(s.events);
    expect(mine.changes, `${c.id}: change ids`).toEqual(s.changes);
    expectScoresClose(mine.scores, s.scores);
  }
  return s;
}

const repoDir = (server: TestServer, brainId: string) => join(server.dataDir, 'brains', brainId);

/** A raw sync request, with the empty lists filled in. */
const request = (r: Partial<sync.SyncRequest> & { since: number }): sync.SyncRequest => ({
  ops: [],
  events: [],
  changes: [],
  ...r,
});

describePg('sync, protocol 2', () => {
  it(
    'uploads a brain that started on a client, then a first sync downloads it',
    { timeout: TIMEOUT },
    async () => {
      const server = await testServer();
      await createBrain(server, 'garden');
      const a = testClient(server, 'garden', 'phone');
      await a.engine.index();
      server.now.tick();
      await a.engine.saveNote('memos/kiln.md', '# Kiln\n\nSee [[glaze]] and [[firing log]].\n', {
        message: 'ingest kiln',
      });
      await a.engine.saveNote('memos/glaze.md', '# Glaze\n\nCeladon.\n');
      await a.engine.saveNote('memos/studio/wheel.md', '# Wheel\n\n[[kiln]]\n');
      await a.engine.saveNote('memos/scrap.md', '# Scrap\n');
      server.now.tick();
      await a.engine.readNote('memos/kiln.md');
      await a.engine.move('memos/glaze.md', 'memos/studio/glazes.md', { message: 'update move' });
      await a.engine.move('memos/studio', 'memos/workshop', { message: 'update folder' });
      await a.engine.deleteNote('memos/scrap.md', { message: 'lint drop' });
      const before = await clientState(a);
      expect(before.events.length).toBeGreaterThan(4);

      server.now.tick();
      const up = await a.sync();
      expect(up.conflicts).toEqual([]);
      // The server logged nothing of its own: exactly the phone's entries.
      const s = await expectConverged(server, 'garden', [a]);
      expect(s.events).toEqual(before.events);
      expect(Object.values(s.paths).sort()).toEqual([
        'memos/kiln.md',
        'memos/workshop/glazes.md',
        'memos/workshop/wheel.md',
      ]);
      expect((await a.engine.syncStatus()).pending).toEqual({
        names: 0,
        notes: 0,
        events: 0,
        changes: 0,
      });

      // Stored by id, links by id, names in names.json: one commit, by the phone.
      const kiln = Object.entries(s.paths).find(([, p]) => p === 'memos/kiln.md')?.[0] as string;
      const glazes = Object.entries(s.paths).find(([, p]) => p.endsWith('glazes.md'))?.[0];
      expect(s.texts[kiln]).toContain(`[[id:${glazes}]]`);
      const dir = repoDir(server, 'garden');
      const head = (await runGit(dir, ['rev-parse', 'HEAD'])).trim();
      const file = await runGit(dir, ['show', `${head}:${NAMES_FILE}`]);
      expect(tableOfNamesFile(parseNamesFile(file)).path(kiln)).toBe('memos/kiln.md');
      const authors = (await runGit(dir, ['log', '--format=%an'])).trim().split('\n');
      expect(new Set(authors)).toEqual(new Set(['phone']));

      // A new, empty copy downloads everything, and renders it the same.
      const b = testClient(server, 'garden', 'laptop');
      const down = await b.sync();
      expect(down.conflicts).toEqual([]);
      await expectConverged(server, 'garden', [a, b]);
      expect(await clientText(b, 'memos/kiln.md')).toBe(await clientText(a, 'memos/kiln.md'));
      expect(await clientText(b, 'memos/kiln.md')).toContain('[[glazes]]');
      // Nothing to push afterwards: what arrived is not a local change.
      const next = await b.engine.prepareSync();
      expect(next.request.ops).toEqual([]);
      expect(next.request.events).toEqual([]);
      expect(next.request.changes).toEqual([]);
      expect((await b.engine.status()).uncommitted).toEqual([]);

      // A rename on the laptop reaches the phone as a name, never a new version.
      server.now.tick();
      const versionsBefore = (await server.pool.query(`SELECT count(*) AS n FROM note_versions`))
        .rows[0].n;
      await b.engine.move('memos/kiln.md', 'memos/Kiln notes.md', { message: 'update rename' });
      await b.sync();
      await a.sync();
      await expectConverged(server, 'garden', [a, b]);
      expect((await server.pool.query(`SELECT count(*) AS n FROM note_versions`)).rows[0].n).toBe(
        versionsBefore,
      );
      expect(await clientText(a, 'memos/workshop/wheel.md')).toContain('[[Kiln notes]]');
      const last = (await runGit(dir, ['show', '--name-only', '--format=%s', 'HEAD'])).trim();
      expect(last.split('\n')).toEqual(['update rename', '', NAMES_FILE]);
    },
  );

  it('counts nothing twice when a request is repeated', { timeout: TIMEOUT }, async () => {
    const server = await testServer();
    await createBrain(server, 'retry');
    const a = testClient(server, 'retry', 'phone');
    await a.engine.index();
    server.now.tick();
    await a.engine.saveNote('memos/lamp.md', '# Lamp\n\nSee [[wick]].\n', {
      message: 'ingest lamp',
    });
    await a.engine.readNote('memos/lamp.md');
    const prepared = await a.engine.prepareSync();
    const first = await a.send(prepared.request);
    expect(first.results.map((r) => r.status)).toEqual([
      'applied',
      'applied',
      'applied',
      'applied',
    ]);
    expect(first.results.map((r) => r.seq)).toEqual(prepared.request.ops.map((o) => o.seq));
    const afterFirst = await serverState(server, 'retry');
    const counter = (await server.request('GET', '/api/brains/retry')).body.mutation;
    // The response was lost; the same request again.
    const second = await a.send(prepared.request);
    expect(second.results.map((r) => r.status)).toEqual([
      'duplicate',
      'duplicate',
      'duplicate',
      'duplicate',
    ]);
    expect(second.results.at(-1)?.hash).toBe(first.results.at(-1)?.hash);
    expect(second.results[0]?.mutation).toBe(first.results[0]?.mutation);
    expect((await server.request('GET', '/api/brains/retry')).body.mutation).toBe(counter);
    const afterSecond = await serverState(server, 'retry');
    expect(afterSecond.events).toEqual(afterFirst.events);
    expect(afterSecond.changes).toEqual(afterFirst.changes);
    expectScoresClose(afterSecond.scores, afterFirst.scores);
    await a.engine.applySync(prepared, second);
    await a.engine.applySync(prepared, second);
    await expectConverged(server, 'retry', [a]);
    const dir = repoDir(server, 'retry');
    expect((await runGit(dir, ['rev-list', '--count', 'HEAD'])).trim()).toBe('1');
  });

  it(
    'keeps a stale edit as a conflict copy; nothing is lost and all copies converge',
    { timeout: TIMEOUT },
    async () => {
      const server = await testServer();
      await createBrain(server, 'clash');
      const a = testClient(server, 'clash', 'phone');
      const b = testClient(server, 'clash', 'laptop');
      await a.engine.index();
      await a.engine.saveNote('memos/plan.md', '# Plan\n\nv1\n');
      await a.sync();
      await b.sync();
      server.now.tick();
      await a.engine.saveNote('memos/plan.md', '# Plan\n\nphone version\n', {
        message: 'update from phone',
      });
      await b.engine.saveNote('memos/plan.md', '# Plan\n\nlaptop version\n', {
        message: 'update from laptop',
      });
      expect((await a.sync()).conflicts).toEqual([]);
      const stale = await b.engine.prepareSync();
      const response = await b.send(stale.request);
      expect(response.results.find((r) => r.status !== 'applied')).toMatchObject({
        status: 'conflict',
        currentText: '# Plan\n\nphone version\n',
      });
      const outcome = await b.engine.applySync(stale, response);
      expect(outcome.conflicts).toHaveLength(1);
      const kept = outcome.conflicts[0]?.conflictPath as string;
      expect(kept).toMatch(/^memos\/plan\.conflict-laptop-\d{4}-\d{2}-\d{2}\.md$/);
      expect(await clientText(b, kept)).toBe('# Plan\n\nlaptop version\n');
      expect(await clientText(b, 'memos/plan.md')).toBe('# Plan\n\nphone version\n');
      await b.sync();
      await a.sync();
      await expectConverged(server, 'clash', [a, b]);
      expect(await clientText(a, kept)).toBe('# Plan\n\nlaptop version\n');
      // The conflict copy's change record names its original.
      const id = (await a.engine.readNote('memos/plan.md', { record: false })).id;
      const copy = (await a.engine.readNote(kept, { record: false })).id;
      expect(await a.engine.conflictOriginals([copy])).toEqual({ [copy]: id });
      // Both edits' events are kept: each copy logged its own.
      const edits = (await a.stores.events.readAfter(0)).filter(
        (e) => e.kind === 'edit' && e.item === id,
      );
      expect(new Set(edits.map((e) => e.client))).toEqual(new Set(['phone', 'laptop']));
    },
  );

  it(
    'takes an edit to a note deleted by name only (after a reset) as stale',
    { timeout: TIMEOUT },
    async () => {
      // Both copies move to a new, empty brain. The phone's delete goes by name
      // only, so the server holds no text to check the laptop's edit against;
      // the edit is still a conflict, kept by the laptop as a conflict copy.
      const server = await testServer();
      await createBrain(server, 'first');
      await createBrain(server, 'second');
      const a = testClient(server, 'first', 'phone');
      const b = testClient(server, 'first', 'laptop');
      await a.engine.index();
      await a.engine.saveNote('memos/basil.md', '# Basil\n\nsow in spring\n');
      await a.sync();
      await b.sync();
      const toSecond = async (r: sync.SyncRequest) =>
        (await server.request('POST', '/api/brains/second/sync', r)).body as sync.SyncResponse;
      for (const c of [a, b]) await c.engine.resetSync();
      server.now.tick();
      await b.engine.saveNote('memos/basil.md', '# Basil\n\nsow in spring, water daily\n');
      await a.engine.deleteNote('memos/basil.md');
      expect((await coreEngine.runSync(a.engine, toSecond)).conflicts).toEqual([]);
      const prepared = await b.engine.prepareSync();
      const response = await toSecond(prepared.request);
      expect(response.results.find((r) => r.status !== 'duplicate')).toMatchObject({
        status: 'conflict',
        currentHash: null,
      });
      const outcome = await b.engine.applySync(prepared, response);
      const kept = outcome.conflicts[0]?.conflictPath as string;
      expect(kept).toMatch(/^memos\/basil\.conflict-laptop-/);
      for (let i = 0; i < 2; i++) {
        for (const c of [b, a]) await coreEngine.runSync(c.engine, toSecond);
      }
      for (const c of [a, b]) {
        expect((await c.engine.noteTitles()).map((t) => t.path)).toEqual([kept]);
        expect(await clientText(c, kept)).toBe('# Basil\n\nsow in spring, water daily\n');
      }
    },
  );

  it(
    'applies the conflict table: clashing names, merged folders, cycles, dependants',
    { timeout: TIMEOUT },
    async () => {
      const server = await testServer();
      await createBrain(server, 'table');
      const a = testClient(server, 'table', 'phone');
      const b = testClient(server, 'table', 'laptop');
      for (const c of [a, b]) await c.engine.index();
      await a.engine.saveNote('memos/x/one.md', '# One\n');
      await a.engine.saveNote('memos/y/two.md', '# Two\n');
      await a.sync();
      await b.sync();
      server.now.tick();
      // Both make memos/new/ (two folder ids) and memos/new/idea.md (two notes).
      await a.engine.saveNote('memos/new/idea.md', '# Idea from phone\n');
      await b.engine.saveNote('memos/new/idea.md', '# Idea from laptop\n');
      // Both rename the same note; the later arrival wins.
      await a.engine.move('memos/x/one.md', 'memos/x/uno.md');
      await b.engine.move('memos/x/one.md', 'memos/x/eins.md');
      // The laptop moves y into x while the phone moves x into y: a cycle for the second.
      await a.engine.move('memos/x', 'memos/y/x');
      await b.engine.move('memos/y', 'memos/x/y');
      await a.sync();
      const prepared = await b.engine.prepareSync();
      const response = await b.send(prepared.request);
      const outcome = await b.engine.applySync(prepared, response);
      const statuses = response.results.map((r) => [r.status, r.reason ?? r.mergedInto ?? r.name]);
      expect(statuses.some(([s, why]) => s === 'rejected' && why === 'cycle')).toBe(true);
      expect(response.results.some((r) => r.mergedInto !== undefined)).toBe(true);
      expect(response.results.some((r) => r.name?.startsWith('idea.conflict-laptop-'))).toBe(true);
      expect(outcome.conflicts.some((c) => c.reason === 'cycle')).toBe(true);
      await a.sync();
      await b.sync();
      const s = await expectConverged(server, 'table', [a, b]);
      const paths = Object.values(s.paths).sort();
      expect(paths).toContain('memos/new/idea.md');
      expect(paths.some((p) => /^memos\/new\/idea\.conflict-laptop-.*\.md$/.test(p))).toBe(true);
      expect(paths.some((p) => p.endsWith('/eins.md'))).toBe(true);
      expect(paths.some((p) => p.endsWith('/uno.md'))).toBe(false);
      // One folder memos/new, the laptop's id an alias of the phone's.
      expect(s.table.folders().filter((f) => s.table.path(f.id) === 'memos/new')).toHaveLength(1);
      expect(s.table.aliases()).toHaveLength(1);
    },
  );

  it(
    'refuses a protocol 1 client before reading its body, and leaves excluded objects out of names',
    { timeout: TIMEOUT },
    async () => {
      const server = await testServer();
      await createBrain(server, 'proto');
      for (const protocol of [null, '1', '3']) {
        const r = await server.request(
          'POST',
          '/api/brains/proto/sync',
          { since: 0, edits: [] },
          { protocol },
        );
        expect(r.status).toBe(426);
        expect(r.body.error.code).toBe('protocol-mismatch');
        expect(r.body.error.message).toMatch(/update somememos/);
      }
      // A body that would be refused anyway is not even read.
      const garbage = await server.app.handle(
        new Request('http://somememos.test/api/brains/proto/sync', {
          method: 'POST',
          headers: { 'content-type': 'text/plain' },
          body: 'not json',
        }),
      );
      expect(garbage.status).toBe(426);

      // Excluded objects (made through the server's engine) never leave in names.
      const save = await server.request('PUT', '/api/brains/proto/notes/memos/open.md', {
        text: '# Open\n',
      });
      expect(save.status).toBe(200);
      const hidden = await server.request('PUT', '/api/brains/proto/notes/private/diary.md', {
        text: '# Secret\n',
      });
      expect(hidden.status).toBe(403);
      await server.request('PUT', '/api/brains/proto/notes/memos/secret/plans.md', {
        text: '# Plans\n',
      });
      const config = (await server.request('GET', '/api/brains/proto/config')).body;
      const put = await server.request('PUT', '/api/brains/proto/config', {
        baseRevision: config.revision,
        config: {
          ...config.config,
          roles: { ...config.config.roles, excluded: ['private/', 'memos/secret/'] },
        },
      });
      expect(put.status).toBe(200);
      const a = testClient(server, 'proto', 'phone');
      const r = await a.send(request({ since: 0, client: 'phone' }));
      const placed = r.names.map((n) => n.record.name);
      expect(placed).toContain('open');
      expect(placed).toContain('memos');
      expect(placed).not.toContain('secret');
      expect(placed).not.toContain('plans');
      expect(r.notes).toHaveLength(1);
      const listed = await server.request('GET', '/api/brains/proto/names?since=0');
      expect(listed.body.names.map((n: sync.SyncName) => n.record.name).sort()).toEqual([
        'memos',
        'open',
      ]);
      // A name op into excluded territory is rejected, not stored.
      const prepared = await a.send(
        request({
          since: r.mutation,
          client: 'phone',
          ops: [
            {
              seq: 1,
              op: 'name',
              id: 'entry-private-1',
              time: server.now(),
              record: names.createFolderRecord(
                'f_0000000000000099',
                names.ROOT_FOLDER_ID,
                'private',
              ),
            },
          ],
        }),
      );
      expect(prepared.results).toEqual([{ seq: 1, status: 'rejected', reason: 'excluded' }]);
      expect(prepared.names).toEqual([]);
    },
  );

  it(
    'pages a large download without ever giving a note before its names',
    { timeout: TIMEOUT },
    async () => {
      const server = await testServer({ pageSize: 7 });
      await createBrain(server, 'big');
      const a = testClient(server, 'big', 'phone');
      await a.engine.index();
      for (let i = 0; i < 24; i++) {
        server.now.tick();
        await a.engine.saveNote(
          `memos/f${i % 4}/n${i}.md`,
          `# N${i}\n\n[[n${i + 1}]] quartz ${i}\n`,
        );
        if (i % 5 === 4) await a.engine.move(`memos/f${i % 4}/n${i}.md`, `memos/moved/n${i}.md`);
      }
      const up = await a.sync({ maxOps: 9, maxEvents: 13, maxChanges: 5 });
      expect(up.rounds).toBeGreaterThan(3);

      // Page by page by hand: every note of a page is placed by the names so far.
      const known = new names.NameTable();
      let since = 0;
      let pages = 0;
      for (;;) {
        const r = await a.send(request({ since, client: 'reader' }));
        pages++;
        for (const n of r.names) expect(known.apply(n.record, n.mutation).ok).toBe(true);
        for (const note of r.notes) {
          if ('text' in note) expect(known.path(note.id), note.id).not.toBeNull();
        }
        for (const n of [...r.names, ...r.events, ...r.changes]) expect(n).toBeTruthy();
        expect(r.mutation).toBeGreaterThanOrEqual(since);
        since = r.mutation;
        if (!r.more) break;
      }
      expect(pages).toBeGreaterThan(5);

      const b = testClient(server, 'big', 'laptop');
      const down = await b.sync();
      expect(down.rounds).toBeGreaterThan(5);
      expect(down.outcomes.slice(0, -1).every((o) => o.more)).toBe(true);
      await expectConverged(server, 'big', [a, b]);
    },
  );

  it(
    'logs events for saves through the engine routes, which then sync as names and texts',
    { timeout: TIMEOUT },
    async () => {
      const server = await testServer();
      await createBrain(server, 'agent');
      const a = testClient(server, 'agent', 'phone');
      await a.engine.index();
      await a.engine.saveNote('memos/topic.md', '# Topic\n');
      await a.sync();
      server.now.tick();
      const client = { headers: { 'x-somememos-client': 'agent-cli' } };
      const saved = await server.request(
        'PUT',
        '/api/brains/agent/notes/memos/agent-notes.md',
        {
          text: '# Agent notes\n\nAbout [[topic]] and [[unwritten idea]].\n',
          baseHash: null,
          message: 'session notes',
        },
        client,
      );
      expect(saved.status).toBe(200);
      expect(saved.body).toMatchObject({ status: 'saved', created: true });
      expect(saved.body.namesRevision).toBe(Number(saved.headers.get('x-somememos-mutation')));
      const read = await server.request(
        'GET',
        '/api/brains/agent/notes/memos/topic.md',
        undefined,
        client,
      );
      expect(read.body).toMatchObject({
        recorded: true,
        backlinks: [{ id: saved.body.id, path: 'memos/agent-notes.md' }],
      });
      const stores = await createPgStores({ pool: server.pool, brainId: 'agent', now: server.now });
      const logged = (await stores.events.readAfter(0)).filter(
        (e): e is storage.StoredEvent => e.client === 'agent-cli' && e.kind !== 'name',
      );
      const topic = read.body.id as string;
      const which = (item: string) =>
        item === topic ? 'topic' : item === saved.body.id ? 'notes' : 'other';
      const kinds = logged.map((e) => `${e.kind} ${which(e.item)}`);
      expect(kinds.sort()).toEqual(['edit notes', 'mention other', 'mention topic', 'read topic']);
      const dir = repoDir(server, 'agent');
      expect((await runGit(dir, ['log', '-1', '--format=%an|%s'])).trim()).toBe(
        'agent-cli|session notes',
      );
      await a.sync();
      const s = await expectConverged(server, 'agent', [a]);
      expect(await clientText(a, 'memos/agent-notes.md')).toBe(
        '# Agent notes\n\nAbout [[topic]] and [[unwritten idea]].\n',
      );
      expect(s.events.length).toBe(
        (await a.stores.events.readAfter(0)).filter((e) => e.kind !== 'name').length,
      );
      expect(
        (await a.stores.events.readAfter(0)).filter(
          (e) => e.client === 'phone' && e.kind !== 'name',
        ),
      ).toHaveLength(1);
    },
  );

  it.each(SEEDS)(
    'gives the same results as the reference model on generated requests from two copies (seed %i)',
    { timeout: TIMEOUT },
    async (seed) => {
      await compareWithModel(seed, 45);
    },
  );

  it.each(SEEDS)(
    'converges with three copies and small pages (seed %i)',
    { timeout: TIMEOUT },
    async (seed) => {
      await compareWithModel(seed + 100, 50, { pageSize: 4, copies: 3 });
    },
  );

  it.each(SEEDS)(
    'gives the same results as the model with three copies (seed %i)',
    { timeout: TIMEOUT },
    async (seed) => {
      await compareWithModel(seed + 200, 45, { copies: 3 });
    },
  );
});

// ---------------------------------------------------------------------------
// The real server against core's model, request by request.

interface World {
  readonly clients: TestClient[];
  readonly sync: (c: TestClient) => Promise<void>;
  /** Every request's results, in order, without mutation numbers (they differ by design). */
  readonly results: unknown[][];
}

const strip = (results: readonly sync.SyncOpResult[]) =>
  results.map(({ mutation: _m, ...rest }) => rest);

const WORDS = ['amber', 'basalt', 'cedar', 'delta', 'ember', 'fjord'];
const FOLDERS = ['', 'a', 'b', 'a/c'];
const NAMES = ['x', 'y', 'z', 'Y'];

/** One random action on a copy, the same in both worlds (the rng and the copy's state decide it). */
async function act(c: TestClient, rng: Rng): Promise<string> {
  const notes = (await c.engine.noteTitles()).filter((t) => t.path.startsWith('memos/'));
  const folders = (await c.engine.folders()).filter((f) => f.path.startsWith('memos/'));
  const roll = rng.next();
  const path = () => {
    const folder = rng.pick(FOLDERS);
    return `memos/${folder === '' ? '' : `${folder}/`}${rng.pick(NAMES)}.md`;
  };
  const ignore = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      return 'ok';
    } catch (error) {
      if (coreEngine.isEngineError(error)) return `refused ${error.code}`;
      throw error;
    }
  };
  if (roll < 0.3 || notes.length === 0) {
    const p = path();
    const link = rng.chance(0.5) ? ` [[${rng.pick(NAMES)}]] [[${rng.pick(WORDS)}]]` : '';
    return `write ${p} ${await ignore(() => c.engine.saveNote(p, `# ${rng.pick(WORDS)}\n${link}\n`))}`;
  }
  if (roll < 0.5) {
    const n = rng.pick(notes);
    const text = (await c.engine.readNote(n.id, { record: false })).text;
    return `edit ${await ignore(() => c.engine.saveNote(n.id, `${text}${rng.pick(WORDS)}\n`))}`;
  }
  if (roll < 0.65) {
    const n = rng.pick(notes);
    return `move ${await ignore(() => c.engine.move(n.id, path()))}`;
  }
  if (roll < 0.72 && folders.length > 0) {
    const f = rng.pick(folders);
    const to = `memos/${rng.pick(['a', 'b', 'd', 'a/e', 'b/a'])}`;
    return `folder ${await ignore(() => c.engine.move(f.id, to))}`;
  }
  if (roll < 0.8) {
    return `delete ${await ignore(() => c.engine.deleteNote(rng.pick(notes).id))}`;
  }
  return 'sync';
}

/**
 * Runs the same generated actions in two worlds, copies syncing with the
 * real server and with the model. Without `pageSize`, every request's
 * results must be equal; with it, the real server pages its answers (the
 * model never does), so the requests differ and only the end state is
 * compared.
 */
async function compareWithModel(
  seed: number,
  steps: number,
  options: { readonly pageSize?: number; readonly copies?: number } = {},
): Promise<void> {
  const nowReal: Clock = clock(T0);
  const nowModel: Clock = clock(T0);
  const paged = options.pageSize !== undefined;
  const server = await testServer({
    now: nowReal,
    ...(paged ? { pageSize: options.pageSize as number } : {}),
  });
  const brainId = `model-${seed}`;
  await createBrain(server, brainId);
  const model = new ModelSyncServer({ roles: TEST_ROLES, now: nowModel });

  const makeClients = (target: TestServer, now: Clock) =>
    ['phone', 'laptop', 'tablet'].slice(0, options.copies ?? 2).map((id, i) =>
      testClient(target, brainId, id, now, {
        newId: names.idGenerator(names.seededRandom(seed * 1000 + i)),
      }),
    );
  const realResults: unknown[][] = [];
  const modelResults: unknown[][] = [];
  const real: World = {
    clients: makeClients(server, nowReal),
    results: realResults,
    sync: async (c) => {
      await coreEngine.runSync(c.engine, async (request) => {
        const response = await c.send(request);
        realResults.push(strip(response.results));
        return response;
      });
    },
  };
  const modelWorld: World = {
    clients: makeClients(server, nowModel),
    results: modelResults,
    sync: async (c) => {
      await coreEngine.runSync(c.engine, async (request) => {
        const response = await model.handle(request);
        modelResults.push(strip(response.results));
        return response;
      });
    },
  };
  for (const w of [real, modelWorld]) for (const c of w.clients) await c.engine.index();

  const rngReal = createRng(seed);
  const rngModel = createRng(seed);
  for (let step = 0; step < steps; step++) {
    const dt = rngReal.int(30, 4000);
    rngModel.int(30, 4000);
    nowReal.tick(dt);
    nowModel.tick(dt);
    const copies = real.clients.length - 1;
    const i = rngReal.int(0, copies);
    rngModel.int(0, copies);
    const [r, m] = [real.clients[i] as TestClient, modelWorld.clients[i] as TestClient];
    const done = await act(r, rngReal);
    // Paged, the copies see the names at other times than the model's: no twin.
    if (!paged) expect(done, `step ${step}`).toBe(await act(m, rngModel));
    if (done === 'sync') {
      await real.sync(r);
      if (!paged) {
        await modelWorld.sync(m);
        expect(realResults, `step ${step}`).toEqual(modelResults);
      }
    }
  }
  for (let round = 0; round < 2; round++) {
    for (const w of paged ? [real] : [real, modelWorld]) {
      for (const c of w.clients) await w.sync(c);
    }
  }
  if (!paged) expect(realResults).toEqual(modelResults);
  const statuses = realResults.flat() as { status: string; reason?: string }[];
  expect(statuses.length).toBeGreaterThan(10);
  if (process.env.SOMEMEMOS_SYNC_STATS) {
    const counts: Record<string, number> = {};
    for (const r of statuses) {
      const k = `${r.status}${r.reason ? `:${r.reason}` : ''}`;
      counts[k] = (counts[k] ?? 0) + 1;
    }
    console.log(`seed ${seed}`, JSON.stringify(counts));
  }
  const s = await expectConverged(server, brainId, real.clients);
  // Paged answers change when each copy learns what (a copy may keep a
  // conflict copy beside a note another copy has moved meanwhile), so only
  // convergence is compared then; nothing pending is left behind.
  for (const c of real.clients) {
    expect((await c.engine.syncStatus()).pending).toEqual({
      names: 0,
      notes: 0,
      events: 0,
      changes: 0,
    });
  }
  if (paged) return;
  // Same names and texts everywhere.
  for (const [i, c] of real.clients.entries()) {
    const twin = modelWorld.clients[i] as TestClient;
    expect((await clientState(c)).paths).toEqual((await clientState(twin)).paths);
    expect(c.text.snapshot()).toEqual(twin.text.snapshot());
  }
  const modelTexts = Object.fromEntries([...model.texts].map(([id, t]) => [id, t.text]));
  expect(s.texts).toEqual(byKey(modelTexts));
  for (const n of model.table.notes()) expect(s.table.path(n.id)).toBe(model.table.path(n.id));
}
