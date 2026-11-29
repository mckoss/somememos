// The HTTP API through its real handler: health, 503 without a database,
// access, brain isolation, input validation and the engine routes. The
// Postgres parts are skipped without SOMEMEMOS_TEST_DATABASE_URL.

import { join } from 'node:path';
import { VERSION } from '@somememos/core';
import { MIGRATIONS } from '@somememos/pg-store';
import { describe, expect, it } from 'vitest';
import { FailureLimiter, hashToken, parseTokens, type Authorizer } from './auth.js';
import { createApp } from './http.js';
import { runGit } from './git.js';
import {
  TEST_ROLES,
  TOKEN,
  createBrain,
  describePg,
  serverConfig,
  testClient,
  testServer,
  tempDir,
  testPool,
} from './test-env.testing.js';

const LATEST = MIGRATIONS.at(-1)?.version;
const quiet = { error: () => undefined, info: () => undefined, warn: () => undefined };

async function call(
  app: ReturnType<typeof createApp>,
  method: string,
  path: string,
  init: RequestInit = {},
) {
  const headers = { 'x-somememos-protocol': '2', ...(init.headers as Record<string, string>) };
  const r = await app.handle(
    new Request(`http://somememos.test${path}`, { method, ...init, headers }),
    { clientAddress: '10.0.0.1' },
  );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- JSON of any route
  const body: any = await r.json();
  return { status: r.status, body, headers: r.headers };
}

describe('without a database', () => {
  it('reports health with the version and answers the API with 503', async () => {
    const app = createApp({
      config: { ...serverConfig(tempDir()), databaseUrl: null, dataDir: null },
      log: quiet,
    });
    await app.start();
    const health = await call(app, 'GET', '/api/health');
    expect(health.status).toBe(200);
    expect(health.body).toEqual({
      version: VERSION,
      protocol: 2,
      status: 'ok',
      database: { configured: false },
    });
    const brains = await call(app, 'GET', '/api/brains', {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(brains.status).toBe(503);
    expect(brains.body.error.code).toBe('no-database');
    expect((await call(app, 'POST', '/api/brains/x/sync')).status).toBe(503);
    expect((await call(app, 'GET', '/api/nowhere')).status).toBe(404);
  });

  it('answers 503 with the problems when the configuration is invalid', async () => {
    const app = createApp({ config: { problems: ['SOMEMEMOS_TOKEN is not set'] }, log: quiet });
    const health = await call(app, 'GET', '/api/health');
    expect(health.status).toBe(503);
    expect(health.body).toMatchObject({
      status: 'misconfigured',
      problems: ['SOMEMEMOS_TOKEN is not set'],
    });
    const api = await call(app, 'GET', '/api/brains');
    expect(api.status).toBe(503);
    expect(api.body.error.code).toBe('server-misconfigured');
  });
});

describePg('the HTTP API', () => {
  it('reports database health and migration state', async () => {
    const server = await testServer();
    const r = await server.request('GET', '/api/health', undefined, { token: null });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      version: VERSION,
      status: 'ok',
      database: {
        configured: true,
        connected: true,
        migration: { current: LATEST, expected: LATEST },
      },
    });
  });

  it('requires a valid token on every route but health, and limits failed attempts', async () => {
    const server = await testServer();
    await createBrain(server, 'locked');
    await server.request('PUT', '/api/brains/locked/notes/memos/a.md', {
      text: '# Secret plans\n',
    });
    const routes: [string, string, unknown?][] = [
      ['GET', '/api/brains'],
      ['POST', '/api/brains', { id: 'other' }],
      ['GET', '/api/brains/locked'],
      ['POST', '/api/brains/locked/sync', { since: 0, events: [], changes: [], ops: [] }],
      ['GET', '/api/brains/locked/names?since=0'],
      ['POST', '/api/brains/locked/changes', { asOf: 0, ops: [] }],
      ['GET', '/api/brains/locked/links'],
      ['GET', '/api/brains/locked/folders'],
      ['GET', '/api/brains/locked/search?q=secret'],
      ['GET', '/api/brains/locked/list'],
      ['GET', '/api/brains/locked/notes/memos/a.md'],
      ['PUT', '/api/brains/locked/notes/memos/a.md', { text: 'x' }],
      ['DELETE', '/api/brains/locked/notes/memos/a.md'],
      ['POST', '/api/brains/locked/move', { from: 'memos/a.md', to: 'memos/b.md' }],
      ['GET', '/api/brains/locked/notes/memos/a.md/history'],
      ['GET', '/api/brains/locked/log'],
      ['GET', '/api/brains/locked/status'],
      ['GET', '/api/brains/locked/titles'],
      ['GET', '/api/brains/locked/dangling'],
      ['GET', '/api/brains/locked/diary'],
    ];
    for (const [method, path, body] of routes) {
      for (const token of [null, 'wrong-token-but-long-enough-1234567']) {
        const r = await server.request(method, path, body, { token });
        expect(r.status, `${method} ${path}`).toBe(401);
        expect(JSON.stringify(r.body)).not.toContain('Secret');
      }
    }
    // The note is still there and unchanged.
    const ok = await server.request('GET', '/api/brains/locked/notes/memos/a.md?record=false');
    expect(ok.body.text).toBe('# Secret plans\n');

    const limited = createApp({
      config: serverConfig(tempDir()),
      pool: server.pool,
      limiter: new FailureLimiter({ perAddress: 3, total: 5, windowMs: 60_000, spacingMs: 50 }),
      log: quiet,
    });
    const from = async (address: string, token: string) => {
      const r = await limited.handle(
        new Request('http://somememos.test/api/brains', {
          headers: { authorization: `Bearer ${token}`, 'x-somememos-protocol': '2' },
        }),
        { clientAddress: address },
      );
      return { status: r.status, retryAfter: r.headers.get('retry-after') };
    };
    for (let i = 0; i < 2; i++) expect((await from('10.0.0.1', 'nope')).status).toBe(401);
    // The third failure reaches the address's limit: from now on its failures answer 429…
    const third = await from('10.0.0.1', 'nope');
    expect(third.status).toBe(429);
    expect(Number(third.retryAfter)).toBeGreaterThan(0);
    // …and its requests are spaced out before the token is even compared…
    const started = Date.now();
    expect((await from('10.0.0.1', 'nope')).status).toBe(429);
    expect((await from('10.0.0.1', 'nope')).status).toBe(429);
    expect(Date.now() - started).toBeGreaterThanOrEqual(45);
    // …but the right token still gets in, from that address too.
    expect((await from('10.0.0.1', TOKEN)).status).toBe(200);
    // Others' failures reach the total limit: the owner on a clean address is untouched.
    expect((await from('10.0.0.9', 'nope')).status).toBe(429);
    const owner = Date.now();
    expect((await from('10.0.0.2', TOKEN)).status).toBe(200);
    expect(Date.now() - owner).toBeLessThan(45);
    // A fresh address gets one unthrottled guess past the total, then is throttled.
    expect((await from('10.0.0.3', 'nope')).status).toBe(429);
  });

  it('accepts hashed and listed tokens', async () => {
    const pool = await testPool();
    const other = 'another-token-abcdefghijklmnopqrstu';
    const app = createApp({
      config: {
        ...serverConfig(tempDir()),
        tokens: parseTokens(`${hashToken(TOKEN)}, ${other}`).tokens,
      },
      pool,
      log: quiet,
    });
    for (const t of [TOKEN, other]) {
      expect(
        (await call(app, 'GET', '/api/brains', { headers: { authorization: `Bearer ${t}` } }))
          .status,
      ).toBe(200);
    }
    expect(
      (
        await call(app, 'GET', '/api/brains', {
          headers: { authorization: `Bearer ${hashToken(TOKEN)}` },
        })
      ).status,
    ).toBe(401);
  });

  it('keeps brains apart, and each owner sees only their own', async () => {
    const server = await testServer();
    await createBrain(server, 'one');
    await createBrain(server, 'two');
    expect((await server.request('POST', '/api/brains', { id: 'one' })).status).toBe(409);
    await server.request('PUT', '/api/brains/one/notes/memos/orchid.md', {
      text: '# Orchid\n\nRepotting [[bark]].\n',
    });
    expect((await server.request('GET', '/api/brains/two/notes/memos/orchid.md')).status).toBe(404);
    expect(
      (await server.request('GET', '/api/brains/two/search?q=orchid&mode=all')).body.results,
    ).toEqual([]);
    expect((await server.request('GET', '/api/brains/two/titles')).body.notes).toEqual([]);
    expect((await server.request('GET', '/api/brains/two/dangling')).body.dangling).toEqual([]);
    const two = testClient(server, 'two', 'phone');
    await two.sync();
    expect(two.text.snapshot()).toEqual({});
    const list = await server.request('GET', '/api/brains');
    expect(list.body.brains.map((b: { id: string }) => b.id)).toEqual(['one', 'two']);

    // A second user (as real accounts would be) cannot see or reach the owner's brains.
    const byToken: Authorizer = {
      authorize: (req) =>
        req.headers.get('authorization') === 'Bearer someone-else-token-0123456789'
          ? { userId: 'someone-else' }
          : req.headers.get('authorization') === `Bearer ${TOKEN}`
            ? { userId: 'owner' }
            : null,
    };
    const multi = createApp({
      config: serverConfig(server.dataDir),
      pool: server.pool,
      authorizer: byToken,
      log: quiet,
    });
    const as = { headers: { authorization: 'Bearer someone-else-token-0123456789' } };
    expect((await call(multi, 'GET', '/api/brains', as)).body).toEqual({ brains: [] });
    expect((await call(multi, 'GET', '/api/brains/one', as)).status).toBe(404);
    expect((await call(multi, 'GET', '/api/brains/one/notes/memos/orchid.md', as)).status).toBe(
      404,
    );
    expect(
      (
        await call(multi, 'POST', '/api/brains/one/sync', {
          ...as,
          headers: { ...as.headers, 'content-type': 'application/json' },
          body: JSON.stringify({ since: 0, events: [], changes: [], ops: [] }),
        })
      ).status,
    ).toBe(404);
  });

  it('validates every input strictly; an invalid request changes nothing', async () => {
    const server = await testServer();
    await createBrain(server, 'strict');
    const a = testClient(server, 'strict', 'phone');
    await a.engine.index();
    await a.engine.saveNote('memos/ok.md', '# Ok\n');
    await a.sync();
    const before = (await server.request('GET', '/api/brains/strict')).body.mutation;
    const dir = join(server.dataDir, 'brains', 'strict');
    const commits = (await runGit(dir, ['rev-list', '--count', 'HEAD'])).trim();
    const hash = '0'.repeat(64);
    const ok = (await server.request('GET', '/api/brains/strict/notes/memos/ok.md?record=false'))
      .body;
    const nid = 'n_00000000000000b1';
    const name = (record: object) => ({
      seq: 1,
      op: 'name',
      id: 'entry-1',
      time: server.now(),
      record: { op: 'create', id: nid, object: 'note', parent: 'f_root', name: 'new', ...record },
    });
    const write = { seq: 2, op: 'write', id: nid, baseHash: null, text: '# New\n' };
    const req = (extra: object) => ({ since: 0, events: [], changes: [], ops: [], ...extra });
    const bad: [unknown, number, string][] = [
      [req({ ops: [{ ...write, id: '../escape.md' }] }), 400, 'invalid-request'],
      [req({ ops: [name({ name: 'a/b' })] }), 400, 'invalid-request'],
      [req({ ops: [name({ name: '' })] }), 400, 'invalid-request'],
      [req({ ops: [name({ parent: 'memos' })] }), 400, 'invalid-request'],
      [req({ ops: [name({ op: 'merge', into: ok.id })] }), 400, 'invalid-request'],
      [req({ ops: [write, write] }), 400, 'invalid-request'],
      [
        req({ ops: [{ ...write, op: 'delete', baseHash: null, text: undefined }] }),
        400,
        'invalid-request',
      ],
      [req({ ops: [{ ...write, baseHash: 'abc' }] }), 400, 'invalid-request'],
      [req({ ops: [{ ...write, text: 'x'.repeat(3 * 1024 * 1024) }] }), 413, 'too-large'],
      [req({ ops: [write], extra: 1 }), 400, 'invalid-request'],
      [req({ edits: [] }), 400, 'invalid-request'],
      [{ since: -1, events: [], changes: [], ops: [] }, 400, 'invalid-request'],
      [
        req({
          events: [
            { id: 'x', kind: 'read', item: ok.id, time: server.now() + 10_000, client: 'c' },
          ],
          ops: [write],
        }),
        422,
        'future-event',
      ],
      [
        req({
          events: [{ id: 'x', kind: 'gaze', item: ok.id, time: server.now(), client: 'c' }],
          ops: [write],
        }),
        400,
        'invalid-event',
      ],
      [
        req({
          events: [{ id: 'x', kind: 'read', item: 'memos/ok.md', time: server.now(), client: 'c' }],
        }),
        400,
        'invalid-event',
      ],
      [req({ since: 999_999, ops: [write] }), 409, 'since-ahead'],
      ['not an object', 400, 'invalid-request'],
    ];
    for (const [body, status, code] of bad) {
      const r = await server.request('POST', '/api/brains/strict/sync', body);
      expect([r.status, r.body.error?.code], JSON.stringify(body).slice(0, 120)).toEqual([
        status,
        code,
      ]);
      expect(JSON.stringify(r.body)).not.toContain('private/');
    }
    const raw = await server.app.handle(
      new Request('http://somememos.test/api/brains/strict/sync', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${TOKEN}`,
          'x-somememos-protocol': '2',
          'content-type': 'application/json',
        },
        body: '{"since": 0,',
      }),
    );
    expect(raw.status).toBe(400);
    // Results are per op: a rejected or stale op refuses nothing else, and stores nothing.
    const mixed = await server.request(
      'POST',
      '/api/brains/strict/sync',
      req({
        ops: [
          name({ parent: 'f_0000000000000077' }),
          write,
          { seq: 3, op: 'write', id: ok.id, baseHash: hash, text: 'x' },
          { seq: 4, op: 'delete', id: ok.id, baseHash: hash },
        ],
      }),
    );
    expect(mixed.status).toBe(200);
    expect(
      mixed.body.results.map((r: { status: string; reason?: string }) => [r.status, r.reason]),
    ).toEqual([
      ['rejected', 'invalid'],
      ['rejected', 'depends-on-rejected'],
      ['conflict', undefined],
      ['rejected', 'depends-on-rejected'],
    ]);
    expect(mixed.body.results[2]).toMatchObject({ currentHash: ok.hash, currentText: '# Ok\n' });
    const plain = await server.app.handle(
      new Request('http://somememos.test/api/brains/strict/sync', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${TOKEN}`,
          'x-somememos-protocol': '2',
          'content-type': 'text/plain',
        },
        body: '{}',
      }),
    );
    expect(plain.status).toBe(415);
    const crossOrigin = await server.request('GET', '/api/brains', undefined, {
      headers: { origin: 'https://evil.example' },
    });
    expect(crossOrigin.status).toBe(403);
    expect(
      (
        await server.request('GET', '/api/brains', undefined, {
          headers: { origin: 'http://somememos.test' },
        })
      ).status,
    ).toBe(200);
    expect((await server.request('POST', '/api/brains', { id: 'Bad_Id' })).status).toBe(400);
    expect(
      (await server.request('POST', '/api/brains', { id: 'ok-id', config: { clientId: 'x' } }))
        .status,
    ).toBe(400);
    expect(
      (await server.request('POST', '/api/brains', { id: 'ok-id', config: { roles: { memo: 5 } } }))
        .status,
    ).toBe(400);
    expect((await server.request('GET', '/api/brains/strict/notes/memos%2F..%2Fx.md')).status).toBe(
      400,
    );
    expect((await server.request('GET', '/api/brains/strict/frobnicate')).status).toBe(404);
    expect(
      (
        await server.request('GET', '/api/brains/strict/status', undefined, {
          headers: { 'x-somememos-client': 'bad id!' },
        })
      ).status,
    ).toBe(400);

    expect((await server.request('GET', '/api/brains/strict')).body.mutation).toBe(before);
    expect((await runGit(dir, ['rev-list', '--count', 'HEAD'])).trim()).toBe(commits);
    expect(
      (await server.request('GET', '/api/brains/strict/titles')).body.notes.map(
        (n: { path: string }) => n.path,
      ),
    ).toEqual(['memos/ok.md']);
  });

  it(
    'pins every route’s accepted and refused inputs; a refused request changes nothing',
    { timeout: 60_000 },
    async () => {
      const server = await testServer();
      await createBrain(server, 'pins');
      const a = testClient(server, 'pins', 'phone');
      await a.engine.index();
      await a.engine.saveNote('memos/ok.md', '# Ok\n');
      await a.sync();
      const b = '/api/brains/pins';
      const dir = join(server.dataDir, 'brains', 'pins');
      const before = (await server.request('GET', b)).body.mutation;
      const commits = (await runGit(dir, ['rev-list', '--count', 'HEAD'])).trim();
      const okHash = (await server.request('GET', `${b}/notes/memos/ok.md?record=false`)).body.hash;
      const hash = '0'.repeat(64);
      const now = server.now();
      const okId = (await server.request('GET', `${b}/notes/memos/ok.md?record=false`)).body.id;
      const names0 = (await server.request('GET', `${b}/names?since=0`)).body.names;
      const memosId = names0.find((n: { record: { name: string } }) => n.record.name === 'memos')
        .record.id as string;
      const nid = 'n_00000000000000a1';
      const write = { op: 'write', path: 'memos/new.md', text: '# New\n', baseHash: null };
      const batch = (ops: unknown[], extra: object = {}) => ({ asOf: 0, ops, ...extra });
      const record = { op: 'create', id: nid, object: 'note', parent: memosId, name: 'new' };
      const nameOp = { seq: 1, op: 'name', id: 'entry-1', time: now, record };
      const writeOp = { seq: 2, op: 'write', id: nid, baseHash: null, text: '# New\n' };
      const deleteOp = { seq: 3, op: 'delete', id: okId, baseHash: okHash };
      const event = { id: 'v1', kind: 'read', item: okId, time: now, client: 'c' };
      const change = { id: 'c1', time: now, client: 'c', message: null, op: null, notes: [] };
      const sync = (extra: object) => ({ since: 0, ...extra });
      const big = 'x'.repeat(2 * 1024 * 1024 + 1);
      const deep = (n: number) => `${'['.repeat(n)}${']'.repeat(n)}`;

      // [method, path, body (a string is sent as raw JSON text), status, code]
      type Case = [string, string, unknown, number, string];
      const raw = (text: string) => ({ raw: text });
      const cases: Case[] = [
        // POST /api/brains
        ['POST', '/api/brains', 'x', 400, 'invalid-request'],
        ['POST', '/api/brains', [], 400, 'invalid-request'],
        ['POST', '/api/brains', null, 400, 'invalid-request'],
        ['POST', '/api/brains', { id: 'fresh', extra: 1 }, 400, 'invalid-request'],
        ['POST', '/api/brains', raw('{"id":"fresh","__proto__":{"x":1}}'), 400, 'invalid-request'],
        ['POST', '/api/brains', raw('{"id":"fresh","constructor":{}}'), 400, 'invalid-request'],
        ['POST', '/api/brains', {}, 400, 'invalid-brain-id'],
        ['POST', '/api/brains', { id: 5 }, 400, 'invalid-brain-id'],
        ['POST', '/api/brains', { id: 'Bad_Id' }, 400, 'invalid-brain-id'],
        ['POST', '/api/brains', { id: 'a'.repeat(64) }, 400, 'invalid-brain-id'],
        ['POST', '/api/brains', { id: '-lead' }, 400, 'invalid-brain-id'],
        ['POST', '/api/brains', { id: 'pins' }, 409, 'brain-exists'],
        ['POST', '/api/brains', { id: 'fresh', config: { clientId: 'x' } }, 400, 'invalid-config'],
        [
          'POST',
          '/api/brains',
          { id: 'fresh', config: { roles: { memo: 5 } } },
          400,
          'invalid-config',
        ],
        ['POST', '/api/brains', { id: 'fresh', config: [] }, 400, 'invalid-config'],
        ['POST', '/api/brains', { id: 'fresh', config: 'x' }, 400, 'invalid-config'],
        ['POST', '/api/brains', { id: 'fresh', config: { frob: 1 } }, 400, 'invalid-config'],
        [
          'POST',
          '/api/brains',
          raw(`{"id":"fresh","config":{"roles":${deep(5000)}}}`),
          400,
          'invalid-config',
        ],

        // PUT …/config
        ['PUT', `${b}/config`, 'x', 400, 'invalid-request'],
        ['PUT', `${b}/config`, [], 400, 'invalid-request'],
        ['PUT', `${b}/config`, { baseRevision: 1, config: {}, x: 1 }, 400, 'invalid-request'],
        [
          'PUT',
          `${b}/config`,
          raw('{"baseRevision":1,"config":{},"__proto__":{}}'),
          400,
          'invalid-request',
        ],
        ['PUT', `${b}/config`, { baseRevision: -1, config: {} }, 400, 'invalid-argument'],
        ['PUT', `${b}/config`, { baseRevision: 1.5, config: {} }, 400, 'invalid-argument'],
        ['PUT', `${b}/config`, { baseRevision: '1', config: {} }, 400, 'invalid-argument'],
        ['PUT', `${b}/config`, { baseRevision: 2 ** 53, config: {} }, 400, 'invalid-argument'],
        ['PUT', `${b}/config`, raw('{"baseRevision":1e400,"config":{}}'), 400, 'invalid-argument'],
        ['PUT', `${b}/config`, { config: {} }, 400, 'invalid-argument'],
        ['PUT', `${b}/config`, { baseRevision: 1 }, 400, 'invalid-argument'],
        ['PUT', `${b}/config`, { baseRevision: 1, config: null }, 400, 'invalid-argument'],
        [
          'PUT',
          `${b}/config`,
          { baseRevision: 1, config: { clientId: 'x' } },
          400,
          'invalid-config',
        ],
        ['PUT', `${b}/config`, { baseRevision: 1, config: { roles: 'x' } }, 400, 'invalid-config'],
        ['PUT', `${b}/config`, { baseRevision: 1, config: [] }, 400, 'invalid-config'],

        // PUT …/blog
        ['PUT', `${b}/blog`, 'x', 400, 'invalid-request'],
        ['PUT', `${b}/blog`, [], 400, 'invalid-request'],
        ['PUT', `${b}/blog`, { enabled: false, x: 1 }, 400, 'invalid-request'],
        ['PUT', `${b}/blog`, raw('{"enabled":false,"constructor":1}'), 400, 'invalid-request'],
        ['PUT', `${b}/blog`, {}, 400, 'invalid-argument'],
        ['PUT', `${b}/blog`, { enabled: 'yes' }, 400, 'invalid-argument'],
        ['PUT', `${b}/blog`, { enabled: 1 }, 400, 'invalid-argument'],
        ['PUT', `${b}/blog`, { enabled: false, slug: 'A' }, 400, 'invalid-slug'],
        ['PUT', `${b}/blog`, { enabled: false, slug: 'api' }, 400, 'invalid-slug'],
        ['PUT', `${b}/blog`, { enabled: false, slug: 5 }, 400, 'invalid-slug'],
        ['PUT', `${b}/blog`, { enabled: false, slug: 'a--b' }, 400, 'invalid-slug'],
        ['PUT', `${b}/blog`, { enabled: false, slug: 'a'.repeat(41) }, 400, 'invalid-slug'],
        ['PUT', `${b}/blog`, { enabled: false, title: 5 }, 400, 'invalid-argument'],
        ['PUT', `${b}/blog`, { enabled: false, title: 'x'.repeat(121) }, 400, 'invalid-argument'],
        ['PUT', `${b}/blog`, { enabled: false, title: 'a\nb' }, 400, 'invalid-argument'],
        ['PUT', `${b}/blog`, { enabled: false, title: 'a b' }, 400, 'invalid-argument'],
        [
          'PUT',
          `${b}/blog`,
          { enabled: false, description: 'x'.repeat(301) },
          400,
          'invalid-argument',
        ],
        ['PUT', `${b}/blog`, { enabled: false, author: 'x'.repeat(101) }, 400, 'invalid-argument'],
        ['PUT', `${b}/blog`, { enabled: false, author: ['x'] }, 400, 'invalid-argument'],
        ['PUT', `${b}/blog`, { enabled: false, language: 'english' }, 400, 'invalid-argument'],
        ['PUT', `${b}/blog`, { enabled: false, language: 5 }, 400, 'invalid-argument'],
        ['PUT', `${b}/blog`, { enabled: true, slug: 'my-blog' }, 400, 'invalid-argument'],
        ['PUT', `${b}/blog`, { enabled: true, title: 'T' }, 400, 'invalid-argument'],
        [
          'PUT',
          `${b}/blog`,
          { enabled: true, slug: 'my-blog', title: '   ' },
          400,
          'invalid-argument',
        ],
        ['GET', `${b}/blog/address`, undefined, 400, 'invalid-path'],
        ['GET', `${b}/blog/address?path=..%2Fx.md`, undefined, 400, 'invalid-path'],

        // POST …/changes (visible text read back at asOf)
        ['POST', `${b}/changes`, 'x', 400, 'invalid-request'],
        ['POST', `${b}/changes`, {}, 400, 'invalid-request'],
        ['POST', `${b}/changes`, batch([]), 400, 'invalid-request'],
        ['POST', `${b}/changes`, { asOf: 0, ops: {} }, 400, 'invalid-request'],
        ['POST', `${b}/changes`, { ops: [write] }, 400, 'invalid-request'],
        ['POST', `${b}/changes`, batch([write], { asOf: -1 }), 400, 'invalid-request'],
        ['POST', `${b}/changes`, batch([write], { asOf: '0' }), 400, 'invalid-request'],
        ['POST', `${b}/changes`, batch([write], { asOf: 1_000_000 }), 400, 'invalid-argument'],
        ['POST', `${b}/changes`, batch([write], { x: 1 }), 400, 'invalid-request'],
        [
          'POST',
          `${b}/changes`,
          raw(`{"asOf":0,"ops":[${JSON.stringify(write)}],"__proto__":{}}`),
          400,
          'invalid-request',
        ],
        ['POST', `${b}/changes`, batch([write], { message: 5 }), 400, 'invalid-request'],
        [
          'POST',
          `${b}/changes`,
          batch([write], { message: 'x'.repeat(20_001) }),
          400,
          'invalid-request',
        ],
        ['POST', `${b}/changes`, batch(Array(1001).fill(0)), 413, 'too-large'],
        ['POST', `${b}/changes`, batch([5]), 400, 'invalid-request'],
        ['POST', `${b}/changes`, batch([[write]]), 400, 'invalid-request'],
        ['POST', `${b}/changes`, batch([{ ...write, op: 'frob' }]), 400, 'invalid-request'],
        ['POST', `${b}/changes`, batch([{ ...write, op: 'rename' }]), 400, 'invalid-request'],
        ['POST', `${b}/changes`, batch([{ ...write, text: undefined }]), 400, 'invalid-request'],
        ['POST', `${b}/changes`, batch([{ ...write, text: 5 }]), 400, 'invalid-request'],
        ['POST', `${b}/changes`, batch([{ ...write, text: big }]), 413, 'too-large'],
        ['POST', `${b}/changes`, batch([{ ...write, to: 'memos/b.md' }]), 400, 'invalid-request'],
        ['POST', `${b}/changes`, batch([{ ...write, baseHash: 'abc' }]), 400, 'invalid-request'],
        [
          'POST',
          `${b}/changes`,
          batch([{ ...write, baseHash: undefined }]),
          400,
          'invalid-request',
        ],
        ['POST', `${b}/changes`, batch([{ ...write, extra: 1 }]), 400, 'invalid-request'],
        ['POST', `${b}/changes`, batch([{ ...write, path: '../x.md' }]), 400, 'invalid-path'],
        ['POST', `${b}/changes`, batch([{ ...write, path: 5 }]), 400, 'invalid-path'],
        ['POST', `${b}/changes`, batch([{ ...write, path: undefined }]), 400, 'invalid-request'],
        ['POST', `${b}/changes`, batch([{ ...write, id: okId }]), 400, 'invalid-request'],
        [
          'POST',
          `${b}/changes`,
          batch([{ ...write, path: undefined, id: 'memos/ok.md' }]),
          400,
          'invalid-request',
        ],
        ['POST', `${b}/changes`, batch([write, write]), 400, 'invalid-request'],
        [
          'POST',
          `${b}/changes`,
          batch([{ op: 'delete', id: okId, baseHash: null }]),
          400,
          'invalid-request',
        ],
        [
          'POST',
          `${b}/changes`,
          batch([{ op: 'delete', path: 'memos/ok.md', baseHash: hash }]),
          400,
          'invalid-request',
        ],
        [
          'POST',
          `${b}/changes`,
          batch([{ op: 'delete', id: okId, baseHash: hash, text: '' }]),
          400,
          'invalid-request',
        ],
        ['POST', `${b}/changes`, batch([{ op: 'move', id: okId }]), 400, 'invalid-request'],
        [
          'POST',
          `${b}/changes`,
          batch([{ op: 'move', id: okId, to: '../x.md' }]),
          400,
          'invalid-path',
        ],
        [
          'POST',
          `${b}/changes`,
          batch([{ op: 'move', id: memosId, to: 'a/.b' }]),
          400,
          'invalid-path',
        ],
        [
          'POST',
          `${b}/changes`,
          batch([{ op: 'move', path: 'memos/ok.md', to: 'memos/b.md' }]),
          400,
          'invalid-request',
        ],
        [
          'POST',
          `${b}/changes`,
          batch([
            { op: 'delete', id: okId, baseHash: okHash },
            { op: 'move', id: okId, to: 'memos/b.md' },
          ]),
          400,
          'invalid-request',
        ],
        ['POST', `${b}/changes`, batch([{ ...write, path: 'private/x.md' }]), 403, 'excluded'],
        ['POST', `${b}/changes`, batch([{ ...write, path: 'elsewhere/x.md' }]), 404, 'not-found'],
        [
          'POST',
          `${b}/changes`,
          batch([{ op: 'move', id: okId, to: 'private/x.md' }], { asOf: before }),
          403,
          'excluded',
        ],
        [
          'POST',
          `${b}/changes`,
          batch([{ op: 'write', id: okId, text: 'x', baseHash: hash }]),
          409,
          'conflict',
        ],

        // POST …/sync (protocol 2: ops by id, stored form)
        ['POST', `${b}/sync`, 'x', 400, 'invalid-request'],
        ['POST', `${b}/sync`, [], 400, 'invalid-request'],
        ['POST', `${b}/sync`, {}, 400, 'invalid-request'],
        ['POST', `${b}/sync`, { since: '0' }, 400, 'invalid-request'],
        ['POST', `${b}/sync`, { since: 1.5 }, 400, 'invalid-request'],
        ['POST', `${b}/sync`, { since: 2 ** 53 }, 400, 'invalid-request'],
        ['POST', `${b}/sync`, raw('{"since":1e400}'), 400, 'invalid-request'],
        ['POST', `${b}/sync`, { since: null }, 400, 'invalid-request'],
        ['POST', `${b}/sync`, sync({ client: 'bad id!' }), 400, 'invalid-request'],
        ['POST', `${b}/sync`, sync({ client: 5 }), 400, 'invalid-request'],
        ['POST', `${b}/sync`, sync({ client: 'x'.repeat(101) }), 400, 'invalid-request'],
        ['POST', `${b}/sync`, sync({ configRevision: -1 }), 400, 'invalid-request'],
        ['POST', `${b}/sync`, sync({ configRevision: '1' }), 400, 'invalid-request'],
        ['POST', `${b}/sync`, sync({ config: { roles: {} } }), 400, 'invalid-request'],
        ['POST', `${b}/sync`, sync({ edits: [] }), 400, 'invalid-request'],
        ['POST', `${b}/sync`, sync({ events: {} }), 400, 'invalid-request'],
        ['POST', `${b}/sync`, sync({ ops: 'x' }), 400, 'invalid-request'],
        ['POST', `${b}/sync`, sync({ changes: null }), 400, 'invalid-request'],
        ['POST', `${b}/sync`, sync({ events: Array(20_001).fill(0) }), 400, 'too-large'],
        ['POST', `${b}/sync`, sync({ changes: Array(5001).fill(0) }), 400, 'too-large'],
        ['POST', `${b}/sync`, sync({ ops: Array(2001).fill(0) }), 400, 'too-large'],
        ['POST', `${b}/sync`, raw('{"since":0,"__proto__":{"ops":[]}}'), 400, 'invalid-request'],
        ['POST', `${b}/sync`, raw(`{"since":0,"ops":[${deep(10_000)}]}`), 400, 'invalid-request'],
        ['POST', `${b}/sync`, sync({ ops: [5] }), 400, 'invalid-request'],
        ['POST', `${b}/sync`, sync({ ops: [[]] }), 400, 'invalid-request'],
        ['POST', `${b}/sync`, sync({ events: [[]] }), 400, 'invalid-request'],
        ['POST', `${b}/sync`, sync({ changes: [[]] }), 400, 'invalid-request'],
        ['POST', `${b}/sync`, sync({ ops: [{ ...nameOp, seq: 0 }] }), 400, 'invalid-request'],
        ['POST', `${b}/sync`, sync({ ops: [{ ...nameOp, seq: 1.5 }] }), 400, 'invalid-request'],
        ['POST', `${b}/sync`, sync({ ops: [writeOp, nameOp] }), 400, 'invalid-request'],
        [
          'POST',
          `${b}/sync`,
          sync({ ops: [nameOp, { ...writeOp, seq: 1 }] }),
          400,
          'invalid-request',
        ],
        ['POST', `${b}/sync`, sync({ ops: [{ ...nameOp, op: 'frob' }] }), 400, 'invalid-request'],
        ['POST', `${b}/sync`, sync({ ops: [{ ...nameOp, extra: 1 }] }), 400, 'invalid-request'],
        ['POST', `${b}/sync`, sync({ ops: [{ ...nameOp, id: '' }] }), 400, 'invalid-request'],
        [
          'POST',
          `${b}/sync`,
          sync({ ops: [{ ...nameOp, id: 'x'.repeat(201) }] }),
          400,
          'invalid-request',
        ],
        ['POST', `${b}/sync`, sync({ ops: [{ ...nameOp, time: 1.5 }] }), 400, 'invalid-request'],
        [
          'POST',
          `${b}/sync`,
          sync({ ops: [{ ...nameOp, time: now + 10_000 }] }),
          422,
          'future-event',
        ],
        [
          'POST',
          `${b}/sync`,
          sync({ ops: [{ ...nameOp, record: { ...record, op: 'merge', into: okId } }] }),
          400,
          'invalid-request',
        ],
        [
          'POST',
          `${b}/sync`,
          sync({ ops: [{ ...nameOp, record: { ...record, id: 'memos/new.md' } }] }),
          400,
          'invalid-request',
        ],
        [
          'POST',
          `${b}/sync`,
          sync({ ops: [{ ...nameOp, record: { ...record, parent: okId } }] }),
          400,
          'invalid-request',
        ],
        [
          'POST',
          `${b}/sync`,
          sync({ ops: [{ ...nameOp, record: { ...record, name: 'a/b' } }] }),
          400,
          'invalid-request',
        ],
        [
          'POST',
          `${b}/sync`,
          sync({ ops: [{ ...nameOp, record: { ...record, extra: 1 } }] }),
          400,
          'invalid-request',
        ],
        [
          'POST',
          `${b}/sync`,
          sync({ ops: [{ ...writeOp, id: 'memos/new.md' }] }),
          400,
          'invalid-request',
        ],
        [
          'POST',
          `${b}/sync`,
          sync({ ops: [{ ...writeOp, baseHash: 'A'.repeat(64) }] }),
          400,
          'invalid-request',
        ],
        [
          'POST',
          `${b}/sync`,
          sync({ ops: [{ ...writeOp, baseHash: undefined }] }),
          400,
          'invalid-request',
        ],
        ['POST', `${b}/sync`, sync({ ops: [{ ...writeOp, text: 5 }] }), 400, 'invalid-request'],
        ['POST', `${b}/sync`, sync({ ops: [{ ...writeOp, text: big }] }), 413, 'too-large'],
        ['POST', `${b}/sync`, sync({ ops: [{ ...writeOp, path: 'x' }] }), 400, 'invalid-request'],
        [
          'POST',
          `${b}/sync`,
          sync({ ops: [{ ...deleteOp, baseHash: null }] }),
          400,
          'invalid-request',
        ],
        ['POST', `${b}/sync`, sync({ ops: [{ ...deleteOp, text: '' }] }), 400, 'invalid-request'],
        ['POST', `${b}/sync`, sync({ events: [5] }), 400, 'invalid-request'],
        ['POST', `${b}/sync`, sync({ events: [{ ...event, extra: 1 }] }), 400, 'invalid-request'],
        ['POST', `${b}/sync`, sync({ events: [{ ...event, to: okId }] }), 400, 'invalid-request'],
        [
          'POST',
          `${b}/sync`,
          sync({ events: [{ ...event, kind: undefined }] }),
          400,
          'invalid-event',
        ],
        [
          'POST',
          `${b}/sync`,
          sync({ events: [{ ...event, kind: 'toString' }] }),
          400,
          'invalid-event',
        ],
        [
          'POST',
          `${b}/sync`,
          sync({ events: [{ ...event, kind: 'rename' }] }),
          400,
          'invalid-event',
        ],
        ['POST', `${b}/sync`, sync({ events: [{ ...event, kind: 'name' }] }), 400, 'invalid-event'],
        ['POST', `${b}/sync`, sync({ events: [{ ...event, id: '' }] }), 400, 'invalid-event'],
        [
          'POST',
          `${b}/sync`,
          sync({ events: [{ ...event, id: 'x'.repeat(201) }] }),
          400,
          'invalid-event',
        ],
        [
          'POST',
          `${b}/sync`,
          sync({ events: [{ ...event, id: undefined }] }),
          400,
          'invalid-event',
        ],
        ['POST', `${b}/sync`, sync({ events: [{ ...event, time: 1.5 }] }), 400, 'invalid-event'],
        [
          'POST',
          `${b}/sync`,
          sync({ events: [{ ...event, time: String(now) }] }),
          400,
          'invalid-event',
        ],
        ['POST', `${b}/sync`, sync({ events: [{ ...event, item: '' }] }), 400, 'invalid-event'],
        [
          'POST',
          `${b}/sync`,
          sync({ events: [{ ...event, item: 'memos/ok.md' }] }),
          400,
          'invalid-event',
        ],
        ['POST', `${b}/sync`, sync({ events: [{ ...event, client: 5 }] }), 400, 'invalid-event'],
        [
          'POST',
          `${b}/sync`,
          sync({ events: [{ ...event, time: now + 10_000 }] }),
          422,
          'future-event',
        ],
        ['POST', `${b}/sync`, sync({ changes: [5] }), 400, 'invalid-request'],
        ['POST', `${b}/sync`, sync({ changes: [{ ...change, extra: 1 }] }), 400, 'invalid-request'],
        [
          'POST',
          `${b}/sync`,
          sync({ changes: [{ ...change, paths: [] }] }),
          400,
          'invalid-request',
        ],
        [
          'POST',
          `${b}/sync`,
          sync({ changes: [{ ...change, message: 'x'.repeat(20_001) }] }),
          400,
          'invalid-request',
        ],
        ['POST', `${b}/sync`, sync({ changes: [{ ...change, message: 5 }] }), 400, 'invalid-event'],
        ['POST', `${b}/sync`, sync({ changes: [{ ...change, op: '' }] }), 400, 'invalid-event'],
        ['POST', `${b}/sync`, sync({ changes: [{ ...change, op: 5 }] }), 400, 'invalid-event'],
        [
          'POST',
          `${b}/sync`,
          sync({ changes: [{ ...change, notes: okId }] }),
          400,
          'invalid-event',
        ],
        ['POST', `${b}/sync`, sync({ changes: [{ ...change, notes: [5] }] }), 400, 'invalid-event'],
        [
          'POST',
          `${b}/sync`,
          sync({ changes: [{ ...change, notes: ['memos/ok.md'] }] }),
          400,
          'invalid-event',
        ],
        [
          'POST',
          `${b}/sync`,
          sync({ changes: [{ ...change, conflictOf: 'memos/ok.md' }] }),
          400,
          'invalid-event',
        ],
        [
          'POST',
          `${b}/sync`,
          sync({ changes: [{ ...change, id: undefined }] }),
          400,
          'invalid-event',
        ],
        ['POST', `${b}/sync`, sync({ changes: [{ ...change, client: '' }] }), 400, 'invalid-event'],
        ['POST', `${b}/sync`, sync({ changes: [{ ...change, time: -0.5 }] }), 400, 'invalid-event'],
        [
          'POST',
          `${b}/sync`,
          sync({ changes: [{ ...change, time: now + 10_000 }] }),
          422,
          'future-event',
        ],
        ['POST', `${b}/sync`, sync({ configRevision: 99 }), 409, 'config-changed'],
        ['POST', `${b}/sync`, { since: 999_999 }, 409, 'since-ahead'],

        // GET …/names, links, folders
        ['GET', `${b}/names?since=x`, undefined, 400, 'invalid-argument'],
        ['GET', `${b}/names?since=-1`, undefined, 400, 'invalid-argument'],
        ['GET', `${b}/names?since=1.5`, undefined, 400, 'invalid-argument'],
        ['GET', `${b}/names?since=999999`, undefined, 409, 'since-ahead'],
        ['GET', `${b}/links?broken=maybe`, undefined, 400, 'invalid-argument'],
        ['POST', `${b}/links`, 'x', 400, 'invalid-request'],
        ['POST', `${b}/links`, {}, 400, 'invalid-argument'],
        ['POST', `${b}/links`, { note: okId, path: '../x.md' }, 400, 'invalid-path'],
        ['POST', `${b}/links`, { note: okId, path: 'memos/x.md', x: 1 }, 400, 'invalid-request'],
        ['POST', `${b}/links`, { note: 'memos/gone.md', path: 'memos/x.md' }, 404, 'not-found'],
        ['POST', `${b}/links`, { note: okId, path: 'private/x.md' }, 403, 'excluded'],
        ['POST', `${b}/links`, { note: okId, path: 'memos/ok.md' }, 409, 'exists'],
        ['POST', `${b}/links/retarget`, {}, 400, 'invalid-argument'],
        ['POST', `${b}/links/retarget`, { link: 'memos/none.md', note: okId }, 404, 'not-found'],
        ['POST', `${b}/links/delete`, { link: 5 }, 400, 'invalid-argument'],
        ['POST', `${b}/links/delete`, { link: 'memos/none.md' }, 404, 'not-found'],
        ['GET', `${b}/links/frob`, undefined, 404, 'not-found'],
        ['POST', `${b}/folders`, {}, 405, 'method-not-allowed'],
        ['POST', `${b}/folders/delete`, {}, 400, 'invalid-argument'],
        ['POST', `${b}/folders/delete`, { folder: 'memos' }, 409, 'not-empty'],
        ['POST', `${b}/folders/delete`, { folder: 'nowhere' }, 404, 'not-found'],

        // Notes: path parameters, query strings and bodies
        ['GET', `${b}/notes/memos%2F..%2Fx.md`, undefined, 400, 'invalid-path'],
        ['GET', `${b}/notes/memos/x.txt`, undefined, 400, 'invalid-path'],
        ['GET', `${b}/notes/memos/%ZZ.md`, undefined, 400, 'invalid-path'],
        ['GET', `${b}/notes/memos/a%00.md`, undefined, 400, 'invalid-path'],
        ['GET', `${b}/notes/.git/config.md`, undefined, 400, 'invalid-path'],
        ['GET', `${b}/notes/private/x.md?record=false`, undefined, 403, 'excluded'],
        ['GET', `${b}/notes/memos/ok.md?record=maybe`, undefined, 400, 'invalid-argument'],
        ['PUT', `${b}/notes/memos/ok.md`, 'x', 400, 'invalid-request'],
        ['PUT', `${b}/notes/memos/ok.md`, [], 400, 'invalid-request'],
        ['PUT', `${b}/notes/memos/ok.md`, {}, 400, 'invalid-argument'],
        ['PUT', `${b}/notes/memos/ok.md`, { text: 5 }, 400, 'invalid-argument'],
        ['PUT', `${b}/notes/memos/ok.md`, { text: 'x', baseHash: 'abc' }, 400, 'invalid-argument'],
        ['PUT', `${b}/notes/memos/ok.md`, { text: 'x', baseHash: 5 }, 400, 'invalid-argument'],
        ['PUT', `${b}/notes/memos/ok.md`, { text: 'x', message: 5 }, 400, 'invalid-argument'],
        [
          'PUT',
          `${b}/notes/memos/ok.md`,
          { text: 'x', message: 'x'.repeat(20_001) },
          400,
          'invalid-argument',
        ],
        ['PUT', `${b}/notes/memos/ok.md`, { text: big }, 413, 'too-large'],
        ['PUT', `${b}/notes/memos/ok.md`, { text: 'x', baseHash: hash }, 409, 'conflict'],
        ['PUT', `${b}/notes/memos/ok.md`, { text: 'x', asOf: -1 }, 400, 'invalid-argument'],
        ['PUT', `${b}/notes/memos/ok.md`, { text: 'x', asOf: 1_000_000 }, 400, 'invalid-argument'],
        ['GET', `${b}/notes/n_0000000000000009`, undefined, 404, 'not-found'],
        ['GET', `${b}/notes/n_0000000000000009/history`, undefined, 404, 'not-found'],
        ['GET', `${b}/notes/memos/gone.md/history`, undefined, 404, 'not-found'],
        ['PUT', `${b}/notes/private/x.md`, { text: 'x' }, 403, 'excluded'],
        ['PUT', `${b}/notes/sources/s.md`, 'x', 400, 'invalid-request'],
        ['DELETE', `${b}/notes/memos/gone.md`, undefined, 404, 'not-found'],
        ['GET', `${b}/notes/memos/ok.md/history?limit=0`, undefined, 400, 'invalid-argument'],
        ['GET', `${b}/notes/memos/ok.md/history?limit=1001`, undefined, 400, 'invalid-argument'],
        ['GET', `${b}/notes/memos/ok.md/history?limit=x`, undefined, 400, 'invalid-argument'],
        ['GET', `${b}/notes/memos/../history`, undefined, 400, 'invalid-path'],
        ['GET', `${b}/notes/memos/ok.md/versions?hash=abc`, undefined, 400, 'invalid-argument'],
        ['GET', `${b}/notes/memos/ok.md/versions`, undefined, 400, 'invalid-argument'],
        ['GET', `${b}/notes/memos/ok.md/versions?hash=${hash}`, undefined, 404, 'not-found'],
        ['GET', `${b}/notes/memos/ok.md/versions/zz`, undefined, 400, 'invalid-argument'],
        ['GET', `${b}/notes/memos/ok.md/versions/${'0'.repeat(40)}`, undefined, 404, 'not-found'],
        ['GET', `${b}/notes/private/x.md/history`, undefined, 403, 'excluded'],
        ['POST', `${b}/notes/memos/ok.md/restore`, 'x', 400, 'invalid-request'],
        ['POST', `${b}/notes/memos/ok.md/restore`, {}, 400, 'invalid-argument'],
        ['POST', `${b}/notes/memos/ok.md/restore`, { commit: 5 }, 400, 'invalid-argument'],
        ['POST', `${b}/notes/memos/ok.md/restore`, { commit: 'zz' }, 400, 'invalid-argument'],
        [
          'POST',
          `${b}/notes/memos/ok.md/restore`,
          { commit: '0'.repeat(40), baseHash: 'x' },
          400,
          'invalid-argument',
        ],
        [
          'POST',
          `${b}/notes/memos/ok.md/restore`,
          { commit: '0'.repeat(40), message: 5 },
          400,
          'invalid-argument',
        ],
        ['POST', `${b}/notes/memos/ok.md/restore`, { commit: '0'.repeat(40) }, 404, 'not-found'],

        // Move, search, list, log, diary
        ['POST', `${b}/move`, 'x', 400, 'invalid-request'],
        ['POST', `${b}/move`, {}, 400, 'invalid-argument'],
        ['POST', `${b}/move`, { from: '../x.md', to: 'memos/b.md' }, 400, 'invalid-path'],
        ['POST', `${b}/move`, { from: 'memos/ok.md' }, 400, 'invalid-argument'],
        ['POST', `${b}/move`, { from: 'memos/ok.md', to: 5 }, 400, 'invalid-argument'],
        [
          'POST',
          `${b}/move`,
          { from: 'memos/ok.md', to: 'memos/b.md', x: 1 },
          400,
          'invalid-request',
        ],
        [
          'POST',
          `${b}/move`,
          { from: 'memos/ok.md', to: 'memos/b.md', message: 5 },
          400,
          'invalid-argument',
        ],
        [
          'POST',
          `${b}/move`,
          { from: 'memos/ok.md', to: 'memos/b.md', asOf: -1 },
          400,
          'invalid-argument',
        ],
        [
          'POST',
          `${b}/move`,
          { from: 'memos/ok.md', to: 'memos/b.md', asOf: 1_000_000 },
          400,
          'invalid-argument',
        ],
        ['POST', `${b}/move`, { from: 'memos/ok.md', to: 'private/b.md' }, 403, 'excluded'],
        ['POST', `${b}/move`, { from: 'memos/gone.md', to: 'memos/b.md' }, 404, 'not-found'],
        ['POST', `${b}/move`, { from: 'memos', to: 'memos/inner' }, 409, 'cycle'],
        ['GET', `${b}/search?q=x&mode=frob`, undefined, 400, 'invalid-argument'],
        ['GET', `${b}/search?q=x&limit=abc`, undefined, 400, 'invalid-argument'],
        ['GET', `${b}/search?q=x&limit=1.5`, undefined, 400, 'invalid-argument'],
        ['GET', `${b}/search?q=x&limit=${2 ** 53}`, undefined, 400, 'invalid-argument'],
        ['GET', `${b}/list?mode=frob`, undefined, 400, 'invalid-argument'],
        ['GET', `${b}/list?limit=x`, undefined, 400, 'invalid-argument'],
        ['GET', `${b}/log?note=..%2Fx.md`, undefined, 400, 'invalid-path'],
        ['GET', `${b}/log?since=x`, undefined, 400, 'invalid-argument'],
        ['GET', `${b}/log?until=1.5`, undefined, 400, 'invalid-argument'],
        ['GET', `${b}/log?limit=x`, undefined, 400, 'invalid-argument'],
        ['GET', `${b}/log?all=maybe`, undefined, 400, 'invalid-argument'],
        ['POST', `${b}/diary`, 'x', 400, 'invalid-request'],
        ['POST', `${b}/diary`, [], 400, 'invalid-request'],
        ['POST', `${b}/diary`, { date: 5 }, 400, 'invalid-argument'],
        ['POST', `${b}/diary`, { date: 'x'.repeat(20_001) }, 400, 'invalid-argument'],
        ['POST', `${b}/diary`, { date: 'someday' }, 400, 'invalid-argument'],
        ['GET', `${b}/diary?date=someday`, undefined, 400, 'invalid-argument'],
        ['GET', `${b}/diary?date=`, undefined, 400, 'invalid-argument'],
        ['GET', `${b}/search?q=x&since=`, undefined, 400, 'invalid-argument'],
        ['GET', `${b}/frobnicate`, undefined, 404, 'not-found'],
        ['GET', `${b}/status/x`, undefined, 404, 'not-found'],
        ['PATCH', `${b}/notes/memos/ok.md`, undefined, 405, 'method-not-allowed'],
      ];
      const send = async (method: string, path: string, body: unknown) => {
        if (body !== null && typeof body === 'object' && 'raw' in body) {
          const r = await server.app.handle(
            new Request(`http://somememos.test${path}`, {
              method,
              headers: {
                authorization: `Bearer ${TOKEN}`,
                'x-somememos-protocol': '2',
                'content-type': 'application/json',
              },
              body: (body as { raw: string }).raw,
            }),
          );
          return { status: r.status, body: await r.json() };
        }
        return server.request(method, path, body);
      };
      const failures: string[] = [];
      for (const [method, path, body, status, code] of cases) {
        const r = await send(method, path, body);
        const got = [r.status, r.body?.error?.code ?? r.body?.status];
        if (got[0] !== status || got[1] !== code) {
          failures.push(
            `${method} ${path} ${JSON.stringify(body)?.slice(0, 100)}: got ${got.join(' ')}, want ${status} ${code}`,
          );
        }
        // Never an excluded path (the config a 409 carries names the folder only).
        const text = JSON.stringify(r.body);
        expect(text, `${method} ${path}`).not.toMatch(/private\/[a-z]/);
        expect(text, `${method} ${path}`).not.toContain(TOKEN);
      }
      expect(failures.join('\n')).toBe('');

      for (const [text, type, status, code] of [
        ['{"since":0,', 'application/json', 400, 'invalid-json'],
        ['', 'application/json', 400, 'invalid-json'],
        ['{"since":0}', 'text/plain', 415, 'unsupported-media-type'],
      ] as const) {
        const r = await server.app.handle(
          new Request(`http://somememos.test${b}/sync`, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${TOKEN}`,
              'x-somememos-protocol': '2',
              'content-type': type,
            },
            body: text,
          }),
        );
        const body = (await r.json()) as { error: { code: string } };
        expect([r.status, body.error.code]).toEqual([status, code]);
      }

      expect((await server.request('GET', b)).body.mutation).toBe(before);
      expect((await runGit(dir, ['rev-list', '--count', 'HEAD'])).trim()).toBe(commits);
      expect(
        (await server.request('GET', '/api/brains')).body.brains.map((x: { id: string }) => x.id),
      ).toEqual(['pins']);
      expect((await server.request('GET', `${b}/blog`)).body.enabled).toBe(false);
      expect((await server.request('GET', `${b}/config`)).body.revision).toBe(1);
      expect(
        (await server.request('GET', `${b}/titles`)).body.notes.map(
          (n: { path: string }) => n.path,
        ),
      ).toEqual(['memos/ok.md']);

      // Accepted inputs at the edges (these may change the brain).
      const accepted: [string, string, unknown, number][] = [
        ['GET', `${b}/search?q=&limit=&mode=`, undefined, 200],
        ['GET', `${b}/search?q=x&limit=5&mode=trending&unknown=1`, undefined, 200],
        ['GET', `${b}/list?mode=all&limit=1`, undefined, 200],
        [
          'GET',
          `${b}/log?note=memos%2Fok.md&since=0&until=${now}&limit=5&all=1&op=update&q=x`,
          undefined,
          200,
        ],
        ['GET', `${b}/log?all=false&since=-5`, undefined, 200],
        ['GET', `${b}/notes/memos/ok.md?record=0`, undefined, 200],
        ['GET', `${b}/notes/memos/ok.md?record=`, undefined, 200],
        ['GET', `${b}/notes/memos/ok.md/history?limit=1000`, undefined, 200],
        ['GET', `${b}/notes/memos/ok.md/history?limit=`, undefined, 200],
        ['GET', `${b}/notes/memos/ok.md/versions?hash=${okHash}`, undefined, 200],
        ['GET', `${b}/blog/slug?slug=A`, undefined, 200],
        ['GET', `${b}/blog/slug`, undefined, 200],
        ['GET', `${b}/blog/address?path=memos%2Fok.md`, undefined, 200],
        ['GET', `${b}/diary?date=2026-11-27`, undefined, 200],
        ['PUT', `${b}/blog`, { enabled: false }, 200],
        [
          'PUT',
          `${b}/blog`,
          { enabled: false, slug: '', title: '  ', language: '', author: null },
          200,
        ],
        [
          'PUT',
          `${b}/blog`,
          { enabled: true, slug: 'my-blog', title: ' T ', language: 'pt-BR' },
          200,
        ],
        ['POST', `${b}/sync`, { since: 0 }, 200],
        ['POST', `${b}/sync`, { since: -0, client: 'a.b:c-d_E9', configRevision: 1 }, 200],
        ['POST', `${b}/sync`, sync({ events: [], changes: [], ops: [] }), 200],
        ['POST', `${b}/sync`, sync({ changes: [{ id: 'c2', time: now, client: 'c' }] }), 200],
        [
          'POST',
          `${b}/sync`,
          sync({ changes: [{ ...change, id: 'c3', message: 'x'.repeat(20_000) }] }),
          200,
        ],
        ['POST', `${b}/sync`, sync({ events: [{ ...event, id: 'v2', time: now + 300 }] }), 200],
        ['POST', `${b}/sync`, sync({ events: [{ ...event, id: 'x'.repeat(200), time: -1 }] }), 200],
        [
          'POST',
          `${b}/sync`,
          sync({
            ops: [
              { ...nameOp, record: { ...record, name: 'café' } },
              { ...writeOp, text: '' },
            ],
          }),
          200,
        ],
        ['GET', `${b}/names?since=0`, undefined, 200],
        ['GET', `${b}/names`, undefined, 200],
        ['GET', `${b}/links`, undefined, 200],
        ['GET', `${b}/links?broken=true`, undefined, 200],
        ['GET', `${b}/folders`, undefined, 200],
        ['GET', `${b}/notes/${okId}?record=false`, undefined, 200],
        ['GET', `${b}/notes/${okId}/history`, undefined, 200],
        ['POST', `${b}/links`, { note: okId, path: 'memos/OK again.md', message: null }, 200],
        ['POST', `${b}/move`, { from: 'memos/OK again.md', to: 'memos/sub/again.md' }, 200],
        ['POST', `${b}/links/delete`, { link: 'memos/sub/again.md' }, 200],
        ['POST', `${b}/folders/delete`, { folder: 'memos/sub' }, 200],
        [
          'PUT',
          `${b}/notes/memos/edge.md`,
          { text: 'x'.repeat(2 * 1024 * 1024), message: null },
          200,
        ],
        ['PUT', `${b}/notes/memos/edge.md`, { text: 'y', baseHash: null }, 409],
        [
          'POST',
          `${b}/changes`,
          batch([{ ...write, path: 'memos/batch.md' }], { message: null }),
          200,
        ],
        ['POST', `${b}/diary`, {}, 200],
        ['POST', `${b}/diary`, { date: null }, 200],
        ['PUT', `${b}/config`, { baseRevision: 0, config: {} }, 409],
        ['POST', '/api/brains', { id: 'a'.repeat(63) }, 201],
        ['POST', '/api/brains', { id: 'with-config', config: null }, 201],
      ];
      const wrong: string[] = [];
      for (const [method, path, body, status] of accepted) {
        const r = await send(method, path, body);
        if (r.status !== status) {
          wrong.push(`${method} ${path}: got ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
        }
      }
      expect(wrong).toEqual([]);
    },
  );

  it(
    'refuses what it used to accept before its inputs had schemas',
    { timeout: 60_000 },
    async () => {
      // Each of these was accepted (or failed with a 500) before the request schemas.
      const server = await testServer();
      await createBrain(server, 'tight');
      const a = testClient(server, 'tight', 'phone');
      await a.engine.index();
      await a.engine.saveNote('memos/ok.md', '# Ok\n');
      await a.sync();
      const b = '/api/brains/tight';
      const dir = join(server.dataDir, 'brains', 'tight');
      const before = (await server.request('GET', b)).body.mutation;
      const commits = (await runGit(dir, ['rev-list', '--count', 'HEAD'])).trim();
      const okHash = (await server.request('GET', `${b}/notes/memos/ok.md?record=false`)).body.hash;
      const lone = 'memos/\ud800.md';
      const cases: [string, string, unknown, number, string][] = [
        [
          'PUT',
          `${b}/notes/memos/ok.md`,
          { text: 'x', baseHash: okHash, extra: 1 },
          400,
          'invalid-request',
        ],
        [
          'POST',
          `${b}/move`,
          { from: 'memos/ok.md', to: 'memos/b.md', extra: 1 },
          400,
          'invalid-request',
        ],
        [
          'POST',
          `${b}/notes/memos/ok.md/restore`,
          { commit: '0'.repeat(40), extra: 1 },
          400,
          'invalid-request',
        ],
        ['POST', `${b}/diary`, { extra: 1 }, 400, 'invalid-request'],
        [
          'DELETE',
          `${b}/notes/memos/ok.md?message=${'x'.repeat(20_001)}`,
          undefined,
          400,
          'invalid-argument',
        ],
        ['GET', `${b}/search?q=x&limit=0x10`, undefined, 400, 'invalid-argument'],
        ['GET', `${b}/list?limit=1e3`, undefined, 400, 'invalid-argument'],
        ['GET', `${b}/log?since=%205`, undefined, 400, 'invalid-argument'],
        ['GET', `${b}/notes/memos/ok.md/history?limit=0b11`, undefined, 400, 'invalid-argument'],
        ['POST', `${b}/move`, { from: 'memos/ok.md', to: lone }, 400, 'invalid-path'],
        [
          'POST',
          `${b}/changes`,
          { asOf: 0, ops: [{ op: 'write', path: lone, baseHash: null, text: '' }] },
          400,
          'invalid-path',
        ],
        [
          'POST',
          `${b}/sync`,
          {
            since: 0,
            events: [{ id: 'v', kind: 'read', item: 'memos/ok.md', time: 2 ** 53, client: 'c' }],
          },
          400,
          'invalid-event',
        ],
      ];
      const failures: string[] = [];
      for (const [method, path, body, status, code] of cases) {
        const r = await server.request(method, path, body);
        if (r.status !== status || r.body?.error?.code !== code) {
          failures.push(`${method} ${path.slice(0, 80)}: got ${r.status} ${r.body?.error?.code}`);
        }
      }
      expect(failures.join('\n')).toBe('');
      // A name no path can carry (a lone surrogate) is refused per op, never stored.
      const lonely = await server.request('POST', `${b}/sync`, {
        since: 0,
        ops: [
          {
            seq: 1,
            op: 'name',
            id: 'e',
            time: 0,
            record: {
              op: 'create',
              id: 'n_00000000000000c1',
              object: 'note',
              parent: 'f_root',
              name: '\ud800',
            },
          },
        ],
      });
      expect(lonely.body.results).toEqual([{ seq: 1, status: 'rejected', reason: 'invalid' }]);
      const notUtf8 = await server.app.handle(
        new Request(`http://somememos.test${b}/sync`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${TOKEN}`,
            'x-somememos-protocol': '2',
            'content-type': 'application/json',
          },
          body: new Uint8Array([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x30, 0x7d]),
        }),
      );
      const refused = (await notUtf8.json()) as { error: { code: string } };
      expect([notUtf8.status, refused.error.code]).toEqual([400, 'invalid-json']);
      expect((await server.request('GET', b)).body.mutation).toBe(before);
      expect((await runGit(dir, ['rev-list', '--count', 'HEAD'])).trim()).toBe(commits);
    },
  );

  it('maps the engine one-to-one over HTTP, in visible text with asOf', async () => {
    const server = await testServer();
    const r = await server.request('POST', '/api/brains', {
      id: 'routes',
      config: { roles: TEST_ROLES },
    });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ id: 'routes', mutation: 0 });
    const info = await server.request('GET', '/api/brains/routes');
    expect(info.body.config.roles).toEqual(TEST_ROLES);
    expect(info.body.config.clientId).toBeUndefined();
    const as = { headers: { 'x-somememos-client': 'agent-7' } };
    const b = '/api/brains/routes';
    const mutationOf = (x: { headers: Headers }) => Number(x.headers.get('x-somememos-mutation'));

    const v1 = await server.request(
      'PUT',
      `${b}/notes/memos/kiln.md`,
      { text: '# Kiln\n\nCone 6 [[glaze]].\n', baseHash: null, message: 'ingest kiln' },
      as,
    );
    expect(v1.status).toBe(200);
    expect(v1.body).toMatchObject({
      status: 'saved',
      created: true,
      path: 'memos/kiln.md',
      change: { op: 'ingest', client: 'agent-7' },
    });
    const kiln = v1.body.id as string;
    expect(kiln).toMatch(/^n_[0-9a-z]{16}$/);
    expect(v1.body.namesRevision).toBe(mutationOf(v1));
    server.now.tick();
    const stale = await server.request(
      'PUT',
      `${b}/notes/memos/kiln.md`,
      { text: 'x', baseHash: null },
      as,
    );
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({
      status: 'conflict',
      id: kiln,
      currentHash: v1.body.hash,
      currentText: '# Kiln\n\nCone 6 [[glaze]].\n',
      namesRevision: mutationOf(stale),
    });
    const v2 = await server.request(
      'PUT',
      `${b}/notes/${kiln}`,
      {
        text: '# Kiln\n\nCone 10 [[glaze]] [[shelf]].\n',
        baseHash: v1.body.hash,
        asOf: v1.body.namesRevision,
        message: 'update firing',
      },
      as,
    );
    expect(v2.body.status).toBe('saved');
    const note = await server.request('GET', `${b}/notes/memos/kiln.md`, undefined, as);
    expect(note.body).toMatchObject({
      id: kiln,
      path: 'memos/kiln.md',
      notePath: 'memos/kiln.md',
      hash: v2.body.hash,
      recorded: true,
      role: 'memo',
      text: '# Kiln\n\nCone 10 [[glaze]] [[shelf]].\n',
    });
    expect(note.body.namesRevision).toBe(mutationOf(note));
    // Dangling targets have no path, so they are in id order (random ids): sort by name.
    expect(
      note.body.links.map((l: { name: string; dangling: boolean }) => [l.name, l.dangling]).sort(),
    ).toEqual([
      ['glaze', true],
      ['shelf', true],
    ]);
    const quiet2 = await server.request('GET', `${b}/notes/${kiln}?record=false`);
    expect(quiet2.body.recorded).toBe(false);

    expect(
      (await server.request('GET', `${b}/search?q=cone&mode=all`)).body.results.map(
        (x: { path: string }) => x.path,
      ),
    ).toEqual(['memos/kiln.md']);
    expect((await server.request('GET', `${b}/search?q=cone&mode=warm`)).status).toBe(400);
    expect(
      (await server.request('GET', `${b}/list?mode=hot&limit=5`)).body.results.map(
        (x: { item: string }) => x.item,
      ),
    ).toContain(kiln);
    const dangling = (await server.request('GET', `${b}/dangling`)).body.dangling as {
      id: string;
      name: string;
      count: number;
    }[];
    expect(dangling.map((d) => [d.name, d.count]).sort()).toEqual([
      ['glaze', 1],
      ['shelf', 1],
    ]);
    expect((await server.request('GET', `${b}/titles`)).body.notes).toEqual([
      { id: kiln, path: 'memos/kiln.md', title: 'Kiln', role: 'memo', date: null, published: null },
    ]);
    const status = await server.request('GET', `${b}/status`, undefined, as);
    expect(status.body).toMatchObject({
      clientId: 'agent-7',
      notes: { total: 1 },
      events: { read: 1, edit: 2 },
      names: { revision: mutationOf(status), pending: 0 },
    });
    expect(
      (await server.request('GET', `${b}/log`)).body.changes.map(
        (c: { message: string }) => c.message,
      ),
    ).toEqual(['update firing', 'ingest kiln']);
    expect((await server.request('GET', `${b}/log?op=ingest&limit=1`)).body.changes).toHaveLength(
      1,
    );
    expect(
      (await server.request('GET', `${b}/log?note=${kiln}`)).body.changes.map(
        (c: { paths: string[] }) => c.paths,
      ),
    ).toEqual([['memos/kiln.md'], ['memos/kiln.md']]);

    const day = await server.request('GET', `${b}/diary?date=2027-01-15`);
    expect(day.body).toEqual({ path: 'diary/2027/01/2027-01-15.md', date: '2027-01-15', id: null });
    expect((await server.request('POST', `${b}/diary`, { date: '2027-01-15' })).body.created).toBe(
      true,
    );
    expect((await server.request('POST', `${b}/diary`, { date: '2027-01-15' })).body.created).toBe(
      false,
    );
    expect((await server.request('GET', `${b}/status`)).body.uncommitted).toEqual([]);
    const diaryLog = await server.request('GET', `${b}/log?all=true&limit=1`);
    expect(diaryLog.body.changes[0].paths).toEqual(['diary/2027/01/2027-01-15.md']);
    expect((await server.request('GET', `${b}/diary?date=2027-02-30`)).status).toBe(400);

    // A move is a name change: no new version of any text; the names say so.
    server.now.tick();
    const beforeMove = mutationOf(await server.request('GET', `${b}/status`));
    const moved = await server.request(
      'POST',
      `${b}/move`,
      { from: 'memos/kiln.md', to: 'memos/kilns/electric.md', message: 'update move' },
      as,
    );
    expect(moved.body).toMatchObject({
      status: 'moved',
      id: kiln,
      object: 'note',
      from: 'memos/kiln.md',
      to: 'memos/kilns/electric.md',
      namesRevision: mutationOf(moved),
    });
    const names = await server.request('GET', `${b}/names?since=${beforeMove}`);
    expect(names.body.mutation).toBe(mutationOf(names));
    expect(
      names.body.names.map((n: { record: { op: string; object: string; name: string } }) => [
        n.record.op,
        n.record.object,
        n.record.name,
      ]),
    ).toEqual([
      ['create', 'folder', 'kilns'],
      ['move', 'note', 'electric'],
    ]);
    expect(
      (await server.request('GET', `${b}/folders`)).body.folders.map(
        (f: { path: string }) => f.path,
      ),
    ).toEqual(['diary', 'diary/2027', 'diary/2027/01', 'memos', 'memos/kilns']);
    // Text typed against the names before the move still finds the note.
    const shelf = await server.request('PUT', `${b}/notes/memos/shelf.md`, {
      text: '# Shelf\n\nNext to [[kiln]].\n',
      baseHash: null,
      asOf: beforeMove,
    });
    expect(shelf.body.status).toBe('saved');
    const shelfNote = await server.request('GET', `${b}/notes/memos/shelf.md?record=false`);
    expect(shelfNote.body.text).toBe('# Shelf\n\nNext to [[electric]].\n');
    expect(shelfNote.body.links.map((l: { id: string }) => l.id)).toEqual([kiln]);
    // The note's dangling link [[shelf]] now finds the new note: the same id.
    expect((await server.request('GET', `${b}/notes/${kiln}?record=false`)).body.text).toBe(
      '# Kiln\n\nCone 10 [[glaze]] [[shelf]].\n',
    );
    expect(dangling.find((d) => d.name === 'shelf')?.id).toBe(shelf.body.id);

    // Links: a second name for a note.
    const link = await server.request('POST', `${b}/links`, {
      note: kiln,
      path: 'memos/KILN.md',
      message: 'update another name',
    });
    expect(link.body).toMatchObject({
      status: 'linked',
      link: {
        path: 'memos/KILN.md',
        target: kiln,
        targetPath: 'memos/kilns/electric.md',
        broken: false,
      },
    });
    expect(
      (await server.request('GET', `${b}/notes/memos/KILN.md?record=false`)).body,
    ).toMatchObject({
      id: kiln,
      path: 'memos/KILN.md',
      notePath: 'memos/kilns/electric.md',
    });
    expect((await server.request('GET', `${b}/links`)).body.links).toHaveLength(1);
    const retarget = await server.request('POST', `${b}/links/retarget`, {
      link: 'memos/KILN.md',
      note: 'memos/shelf.md',
    });
    expect(retarget.body).toMatchObject({ status: 'retargeted', link: { target: shelf.body.id } });
    expect((await server.request('GET', `${b}/links?broken=true`)).body.links).toEqual([]);
    const unlink = await server.request('POST', `${b}/links/delete`, { link: 'memos/KILN.md' });
    expect(unlink.body).toMatchObject({ status: 'unlinked' });
    expect((await server.request('GET', `${b}/links`)).body.links).toEqual([]);

    // History by id: every version with its path then, and the name changes.
    const history = await server.request('GET', `${b}/notes/memos/kilns/electric.md/history`);
    expect(history.status).toBe(200);
    expect(history.body).toMatchObject({ id: kiln, path: 'memos/kilns/electric.md' });
    const versions = history.body.versions as {
      path: string;
      hash: string | null;
      commit: string;
      message: string;
      client: string;
      format: number;
    }[];
    expect(versions.map((v) => [v.path, v.message, v.client, v.format])).toEqual([
      ['memos/kiln.md', 'update firing', 'agent-7', 2],
      ['memos/kiln.md', 'ingest kiln', 'agent-7', 2],
    ]);
    expect(
      (history.body.names as { op: string; path: string }[]).map((n) => [n.op, n.path]),
    ).toEqual([
      ['move', 'memos/kilns/electric.md'],
      ['create', 'memos/kiln.md'],
    ]);
    expect((await server.request('GET', `${b}/notes/${kiln}/history`)).body).toEqual(history.body);
    const first = versions[1] as (typeof versions)[number];
    expect(first.hash).toBe(v1.body.hash);
    const past = await server.request('GET', `${b}/notes/${kiln}/versions/${first.commit}`);
    expect(past.body).toMatchObject({
      id: kiln,
      commit: first.commit,
      hash: v1.body.hash,
      format: 2,
      text: '# Kiln\n\nCone 6 [[glaze]].\n',
      textAtCommit: '# Kiln\n\nCone 6 [[glaze]].\n',
      path: 'memos/kiln.md',
    });
    expect(past.body.stored).toMatch(/^# Kiln\n\nCone 6 \[\[id:n_[0-9a-z]{16}\]\]\.\n$/);
    expect(past.body.namesRevision).toBeUndefined();
    const byHash = await server.request('GET', `${b}/notes/${kiln}/versions?hash=${v1.body.hash}`);
    expect(byHash.body.commit).toBe(first.commit);
    expect(
      (await server.request('GET', `${b}/notes/memos/shelf.md/versions/${first.commit}`)).status,
    ).toBe(404);
    const restored = await server.request(
      'POST',
      `${b}/notes/${kiln}/restore`,
      { commit: versions[0]?.commit },
      as,
    );
    expect(restored.body.status).toBe('unchanged');
    const dir = join(server.dataDir, 'brains', 'routes');
    const count = Number((await runGit(dir, ['rev-list', '--count', 'HEAD'])).trim());
    const restore = await server.request(
      'POST',
      `${b}/notes/memos/kilns/electric.md/restore`,
      { commit: first.commit, baseHash: v2.body.hash },
      as,
    );
    expect(restore.body).toMatchObject({ status: 'saved', created: false, id: kiln });
    expect(Number((await runGit(dir, ['rev-list', '--count', 'HEAD'])).trim())).toBe(count + 1);
    expect((await runGit(dir, ['log', '-1', '--format=%s'])).trim()).toMatch(
      /^restore to the version of /,
    );
    expect((await server.request('GET', `${b}/notes/${kiln}?record=false`)).body.text).toBe(
      '# Kiln\n\nCone 6 [[glaze]].\n',
    );

    // Errors: codes and statuses, never naming an excluded path.
    const excluded = await server.request('GET', `${b}/notes/private/plans.md`);
    expect(excluded.status).toBe(403);
    expect(excluded.body.error.code).toBe('excluded');
    expect(JSON.stringify(excluded.body)).not.toContain('plans');
    expect((await server.request('GET', `${b}/notes/private/plans.md/history`)).status).toBe(403);
    expect((await server.request('PUT', `${b}/notes/private/plans.md`, { text: 'x' })).status).toBe(
      403,
    );
    expect((await server.request('GET', `${b}/notes/memos/none.md`)).body.error).toMatchObject({
      code: 'not-found',
      path: 'memos/none.md',
    });
    expect(
      (
        await server.request('POST', `${b}/move`, {
          from: 'memos/shelf.md',
          to: 'memos/kilns/electric.md',
        })
      ).status,
    ).toBe(409);
    await server.request('PUT', `${b}/notes/sources/paper.md`, { text: '# Paper\n' });
    const immutable = await server.request('PUT', `${b}/notes/sources/paper.md`, {
      text: '# Paper\n\nedited\n',
    });
    expect([immutable.status, immutable.body.error.code]).toEqual([409, 'source-immutable']);
    const del = await server.request(
      'DELETE',
      `${b}/notes/memos/kilns/electric.md?message=lint%20drop`,
    );
    expect(del.body).toMatchObject({ status: 'deleted', id: kiln, change: { op: 'lint' } });
    // A deleted note keeps its id and its history.
    expect((await server.request('GET', `${b}/notes/${kiln}/history`)).body.versions).toHaveLength(
      4,
    );
    expect((await server.request('GET', `${b}/notes/${kiln}`)).status).toBe(404);
    expect((await server.request('PATCH', `${b}/notes/memos/shelf.md`, { text: 'x' })).status).toBe(
      405,
    );
  });

  it('serves pure reads without the brain lock, from the recorded commit', async () => {
    const server = await testServer();
    await createBrain(server, 'reads');
    const b = '/api/brains/reads';
    // Before the first commit a read falls back to the locked path, and still works.
    expect((await server.request('GET', `${b}/list`)).status).toBe(200);
    const saved = await server.request('PUT', `${b}/notes/memos/kiln.md`, {
      text: '# Kiln\n\nGlaze firing [[Cone Six]].\n',
      message: 'ingest kiln notes',
    });
    const kiln = saved.body.id as string;
    // Another process holds the brain's lock (as a long write would).
    const holder = await server.pool.connect();
    await holder.query('BEGIN');
    await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
      'somememos-brain:reads',
    ]);
    // A stray edit in the working tree that no request committed: reads never see it.
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(server.dataDir, 'brains', 'reads', `${kiln}.md`), '# Torn\n');
    try {
      const reads = await Promise.all([
        server.request('GET', `${b}/search?q=glaze`),
        server.request('GET', `${b}/list`),
        server.request('GET', `${b}/status`),
        server.request('GET', `${b}/titles`),
        server.request('GET', `${b}/dangling`),
        server.request('GET', `${b}/log?q=kiln`),
        server.request('GET', `${b}/notes/memos/kiln.md/history`),
        server.request('GET', `${b}/notes/memos/kiln.md?record=false`),
        server.request('GET', `${b}/names?since=0`),
        server.request('GET', `${b}/folders`),
        server.request('GET', `${b}/links`),
      ]);
      expect(reads.map((r) => r.status)).toEqual(Array(11).fill(200));
      expect(reads[0]?.body.results.map((r: { item: string }) => r.item)).toEqual([kiln]);
      expect(reads[4]?.body.dangling).toEqual([
        { id: expect.stringMatching(/^n_/), name: 'Cone Six', count: 1 },
      ]);
      expect(reads[5]?.body.changes.map((c: { message: string }) => c.message)).toEqual([
        'ingest kiln notes',
      ]);
      expect(reads[7]?.body).toMatchObject({ text: '# Kiln\n\nGlaze firing [[Cone Six]].\n' });
      expect(reads[8]?.body.names).toHaveLength(3); // the folder, the note, the dangling target
      // A read that logs an event waits for the lock.
      let done = false;
      const recorded = server.request('GET', `${b}/notes/memos/kiln.md`).then((r) => {
        done = true;
        return r;
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(done).toBe(false);
      await holder.query('ROLLBACK');
      // The locked request first puts the working tree back to the recorded commit.
      expect((await recorded).body).toMatchObject({
        recorded: true,
        text: '# Kiln\n\nGlaze firing [[Cone Six]].\n',
      });
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
  });
});
