// The excluded-folder boundary and the public blog, after the security
// review of 2026-11-29 (docs/security-review-2026-11-29.md): one regression
// test per finding, then a property over every route. An excluded note's
// text, hash, name and path, and the names inside an excluded folder, never
// leave the server, whatever a request names (its path, its id, a link to
// it, an alias of it), and no request moves it out. All content is invented.

import { names, sync } from '@somememos/core';
import fc from 'fast-check';
import { expect, it } from 'vitest';
import type { PublicBlogs } from './blog.js';
import { BLOG_ROLES, plant, save } from './blog.testing.js';
import { type TestServer, TEST_ROLES, describePg, testServer } from './test-env.testing.js';

// --- The fixture: an excluded folder with notes, links into it, a second name.

/** Words that occur only in the excluded folder: its notes' names, its folders' names, its text. */
const EXCLUDED_FOLDER = 'vault-xq';
const SECRET_TEXT = '# Zebra plan\n\nThe quokka-text lives here.\n';
const DEEP_TEXT = 'The okapi-words are deeper.\n';

const ROLES_BEFORE = { ...TEST_ROLES, memo: ['memos/', `${EXCLUDED_FOLDER}/`] };
const ROLES_AFTER = { ...TEST_ROLES, excluded: [...TEST_ROLES.excluded, `${EXCLUDED_FOLDER}/`] };

interface Fixture {
  readonly brain: string;
  readonly base: string;
  /** The excluded notes and folders. */
  readonly secret: string;
  readonly deep: string;
  readonly vault: string;
  readonly inner: string;
  /** Public objects. */
  readonly memos: string;
  readonly pub: string;
  /** A link in memos/ whose note is excluded (a second name made before the exclusion). */
  readonly alias: string;
  /** Everything that must not appear in a response unless the request itself contained it. */
  readonly tokens: readonly string[];
  readonly mutation: number;
}

async function excludedBrain(server: TestServer, brain: string): Promise<Fixture> {
  const base = `/api/brains/${brain}`;
  const created = await server.request('POST', '/api/brains', {
    id: brain,
    config: { roles: ROLES_BEFORE },
  });
  expect(created.status).toBe(201);
  const put = async (path: string, text: string) => {
    const r = await server.request('PUT', `${base}/notes/${path}`, { text, baseHash: null });
    expect(r.status, path).toBe(200);
    return r.body as { id: string; hash: string };
  };
  const secret = await put(`${EXCLUDED_FOLDER}/zebra-secret.md`, SECRET_TEXT);
  const deep = await put(`${EXCLUDED_FOLDER}/inner-yq/okapi-deep.md`, DEEP_TEXT);
  const pub = await put('memos/pub.md', '# Pub\n\nNothing private here.\n');
  const link = await server.request('POST', `${base}/links`, {
    note: `${EXCLUDED_FOLDER}/zebra-secret.md`,
    path: 'memos/alias.md',
  });
  expect(link.status).toBe(200);
  const folders = (await server.request('GET', `${base}/folders`)).body.folders as {
    id: string;
    path: string;
  }[];
  const folder = (p: string) => (folders.find((f) => f.path === p) as { id: string }).id;
  const config = await server.request('GET', `${base}/config`);
  const changed = await server.request('PUT', `${base}/config`, {
    baseRevision: config.body.revision,
    config: { ...config.body.config, roles: ROLES_AFTER },
  });
  expect(changed.status).toBe(200);
  const mutation = (await server.request('GET', base)).body.mutation as number;
  return {
    brain,
    base,
    secret: secret.id,
    deep: deep.id,
    vault: folder(EXCLUDED_FOLDER),
    inner: folder(`${EXCLUDED_FOLDER}/inner-yq`),
    memos: folder('memos'),
    pub: pub.id,
    alias: link.body.link.id,
    tokens: [
      EXCLUDED_FOLDER,
      'zebra',
      'quokka',
      'okapi',
      'inner-yq',
      secret.hash,
      deep.hash,
      secret.id,
      deep.id,
      folder(EXCLUDED_FOLDER),
      folder(`${EXCLUDED_FOLDER}/inner-yq`),
    ],
    mutation,
  };
}

/** The response with its config fields left out (the brain's own role patterns name the folder). */
function withoutConfig(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutConfig);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([k]) => k !== 'config' && k !== 'rolePatterns')
      .map(([k, v]) => [k, withoutConfig(v)]),
  );
}

/** The tokens a response reveals that its request did not contain. */
function leaks(
  fx: Fixture,
  request: unknown,
  response: { body: unknown; headers: Headers },
): string[] {
  const asked = JSON.stringify(request);
  const told = JSON.stringify(withoutConfig(response.body)) + JSON.stringify([...response.headers]);
  return fx.tokens.filter((t) => told.includes(t) && !asked.includes(t));
}

async function expectNoLeak(
  server: TestServer,
  fx: Fixture,
  method: string,
  path: string,
  body?: unknown,
) {
  const r = await server.request(method, path, body);
  expect(leaks(fx, { method, path, body }, r), `${method} ${path} ${JSON.stringify(body)}`).toEqual(
    [],
  );
  return r;
}

/** The excluded notes are still where they were, with their text. */
async function expectStillExcluded(server: TestServer, fx: Fixture) {
  const names = (await server.request('GET', `${fx.base}/names?since=0`)).body.names as {
    record: { id: string };
  }[];
  expect(names.some((n) => n.record.id === fx.secret || n.record.id === fx.deep)).toBe(false);
  for (const id of [fx.secret, fx.deep]) {
    const r = await server.request('GET', `${fx.base}/notes/${id}?record=false`);
    expect(r.status).toBe(403);
  }
}

const nameOp = (seq: number, record: Record<string, unknown>) => ({
  seq,
  op: 'name',
  id: `e_attack_${seq}_${Math.random().toString(36).slice(2, 10)}`,
  time: 1_799_999_000,
  record,
});

describePg('the excluded boundary (security review 2026-11-29)', () => {
  it('1: a change set naming an excluded note is refused with nothing about it', async () => {
    const server = await testServer();
    const fx = await excludedBrain(server, 'f1');
    for (const ops of [
      [{ op: 'write', path: `${EXCLUDED_FOLDER}/zebra-secret.md`, text: 'x', baseHash: null }],
      [{ op: 'write', path: 'memos/alias.md', text: 'x', baseHash: null }],
      [{ op: 'write', id: fx.secret, text: 'x', baseHash: null }],
      [{ op: 'delete', id: fx.secret, baseHash: 'a'.repeat(64) }],
      [{ op: 'move', id: fx.secret, to: 'memos/stolen.md' }],
      [{ op: 'move', id: fx.vault, to: 'memos/stolen' }],
    ]) {
      const body = { asOf: fx.mutation, ops };
      const r = await server.request('POST', `${fx.base}/changes`, body);
      expect(r.status, JSON.stringify(ops)).toBe(403);
      expect(r.body.error.code).toBe('excluded');
      expect(JSON.stringify(r.body)).not.toMatch(/quokka|zebra|[0-9a-f]{64}/);
    }
    await expectStillExcluded(server, fx);
  });

  it('2: a sync op on an excluded note, or an alias or link of it, carries no text or hash', async () => {
    const server = await testServer();
    const fx = await excludedBrain(server, 'f2');
    const r = await server.request('POST', `${fx.base}/sync`, {
      since: fx.mutation,
      client: 'attacker',
      ops: [
        // A failed name op first, so the write would be depends-on-rejected.
        nameOp(1, { op: 'rename', id: fx.secret, object: 'note', parent: fx.vault, name: 'x' }),
        { seq: 2, op: 'write', id: fx.secret, baseHash: null, text: 'x' },
        { seq: 3, op: 'delete', id: fx.deep, baseHash: 'a'.repeat(64) },
      ],
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const results = r.body.results as sync.SyncOpResult[];
    expect(results.map((x) => [x.status, x.reason])).toEqual([
      ['rejected', 'excluded'],
      ['rejected', 'excluded'],
      ['rejected', 'excluded'],
    ]);
    for (const x of results) {
      expect(x.currentText).toBeUndefined();
      expect(x.currentHash).toBeUndefined();
    }
    expect(leaks(fx, {}, r)).toEqual([]);
  });

  it('3: a sync name op cannot move, rename, retarget to or empty out excluded territory', async () => {
    const server = await testServer();
    const fx = await excludedBrain(server, 'f3');
    const ops = [
      nameOp(1, { op: 'move', id: fx.secret, object: 'note', parent: fx.memos, name: 'stolen' }),
      nameOp(2, { op: 'move', id: fx.inner, object: 'folder', parent: fx.memos, name: 'stolen' }),
      nameOp(5, { op: 'delete', id: fx.deep, object: 'note', parent: null, name: 'okapi-deep' }),
      nameOp(4, {
        op: 'retarget',
        id: fx.alias,
        object: 'link',
        parent: fx.memos,
        name: 'alias',
        target: fx.pub,
      }),
      nameOp(3, {
        op: 'create',
        id: 'l_0000000000000009',
        object: 'link',
        parent: fx.memos,
        name: 'second',
        target: fx.deep,
      }),
      nameOp(6, {
        op: 'retarget',
        id: 'l_0000000000000009',
        object: 'link',
        parent: fx.memos,
        name: 'second',
        target: fx.secret,
      }),
    ];
    ops.sort((a, b) => a.seq - b.seq);
    const r = await server.request('POST', `${fx.base}/sync`, {
      since: 0,
      client: 'attacker',
      ops,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    // The link to the excluded note is that note's second name: retargeting it away is refused too.
    expect(
      (r.body.results as sync.SyncOpResult[]).map((x) => x.reason),
      JSON.stringify(r.body.results),
    ).toEqual(['excluded', 'excluded', 'excluded', 'excluded', 'excluded', 'depends-on-rejected']);
    expect(leaks(fx, {}, r)).toEqual([]);
    await expectStillExcluded(server, fx);

    // A folder that holds excluded territory (a pattern inside it) cannot be
    // moved or renamed without the config that moves the pattern with it.
    const nested = await testServer();
    const created = await nested.request('POST', '/api/brains', {
      id: 'f3b',
      config: { roles: { ...TEST_ROLES, excluded: ['memos/hidden/'] } },
    });
    expect(created.status).toBe(201);
    await save(nested, 'f3b', 'memos/top.md', '# Top\n');
    // No client can put a note there; plant one, as if it had got there before the exclusion.
    await plant(nested, 'f3b', 'memos/hidden/inside.md', 'The okapi-words.\n');
    const folders = (await nested.request('GET', '/api/brains/f3b/folders')).body.folders as {
      id: string;
      path: string;
    }[];
    const memos = (folders.find((f) => f.path === 'memos') as { id: string }).id;
    const moved = await nested.request('POST', '/api/brains/f3b/sync', {
      since: 0,
      client: 'attacker',
      ops: [
        nameOp(1, {
          op: 'rename',
          id: memos,
          object: 'folder',
          parent: names.ROOT_FOLDER_ID,
          name: 'open',
        }),
      ],
    });
    expect((moved.body.results as sync.SyncOpResult[])[0]).toMatchObject({
      status: 'rejected',
      reason: 'excluded',
    });
  });

  it('4: history, versions and restore do not follow a second name into an excluded note', async () => {
    const server = await testServer();
    const fx = await excludedBrain(server, 'f4');
    const history = await server.request('GET', `${fx.base}/notes/memos/alias.md/history`);
    expect(history.status).toBe(403);
    expect(leaks(fx, {}, history)).toEqual([]);
    for (const path of [
      `${fx.base}/notes/memos/alias.md/versions?hash=${'a'.repeat(64)}`,
      `${fx.base}/notes/memos/alias.md/versions/${'a'.repeat(40)}`,
    ]) {
      const r = await server.request('GET', path);
      expect(r.status, path).toBe(403);
    }
    const restore = await server.request('POST', `${fx.base}/notes/memos/alias.md/restore`, {
      commit: 'a'.repeat(40),
    });
    expect(restore.status).toBe(403);
    // And no new link can be made to an excluded note by its id.
    const linked = await server.request('POST', `${fx.base}/links`, {
      note: fx.secret,
      path: 'memos/again.md',
    });
    expect(linked.status).toBe(403);
    expect(leaks(fx, {}, linked)).toEqual([]);
  });

  it('5: links and folders leave excluded objects out', async () => {
    const server = await testServer();
    const fx = await excludedBrain(server, 'f5');
    for (const path of ['links', 'links?broken=true', 'folders', 'tree', 'guide']) {
      const r = await server.request('GET', `${fx.base}/${path}`);
      expect(r.status).toBe(200);
      expect(leaks(fx, {}, r), path).toEqual([]);
    }
    const links = (await server.request('GET', `${fx.base}/links`)).body.links;
    expect(links).toEqual([]);
  });

  it('7 and 8: a dangling name is at most 255 bytes, with no lone surrogate', async () => {
    const server = await testServer();
    const fx = await excludedBrain(server, 'f7');
    const create = async (id: string, name: string) =>
      server.request('POST', `${fx.base}/sync`, {
        since: fx.mutation,
        client: 'c',
        ops: [nameOp(1, { op: 'create', id, object: 'note', parent: null, name })],
      });
    for (const name of ['x'.repeat(5_000_000), 'é'.repeat(128), `lone ${'\ud800'} surrogate`]) {
      // Refused per op (an old copy's pending record must not stop its sync), never stored.
      const r = await create('n_0000000000000001', name);
      expect(r.status).toBe(200);
      expect(r.body.results[0]).toMatchObject({ status: 'rejected', reason: 'invalid' });
    }
    const ok = await create('n_0000000000000002', 'é'.repeat(127));
    expect(ok.body.results[0]).toMatchObject({ status: 'applied' });
  }, 60_000);

  it('9: a folder move cannot give anything inside it a path no client can hold', async () => {
    const server = await testServer();
    const fx = await excludedBrain(server, 'f9');
    const segment = 'd'.repeat(200);
    const deep = `memos/${Array.from({ length: 4 }, () => segment).join('/')}`;
    await save(server, fx.brain, `${deep}/leaf.md`, '# Leaf\n');
    const f240 = 'f'.repeat(240);
    await save(server, fx.brain, `memos/other/${f240}/${f240}/x.md`, '# X\n');
    const folders = (await server.request('GET', `${fx.base}/folders`)).body.folders as {
      id: string;
      path: string;
    }[];
    const top = (folders.find((f) => f.path === `memos/${segment}`) as { id: string }).id;
    const other = (folders.find((f) => f.path === `memos/other/${f240}/${f240}`) as { id: string })
      .id;
    // memos/other/dddd…/dddd…/… would pass 1,024 bytes for leaf.md.
    const viaRoute = await server.request('POST', `${fx.base}/move`, {
      from: top,
      to: `memos/other/${'e'.repeat(240)}/${segment}`,
    });
    expect(viaRoute.status).toBe(400);
    const viaSync = await server.request('POST', `${fx.base}/sync`, {
      since: 0,
      client: 'c',
      ops: [
        nameOp(1, { op: 'move', id: top, object: 'folder', parent: other, name: 'e'.repeat(250) }),
      ],
    });
    expect(viaSync.body.results[0]).toMatchObject({ status: 'rejected', reason: 'invalid' });
    for (const f of (await server.request('GET', `${fx.base}/folders`)).body.folders as {
      path: string;
    }[]) {
      expect(sync.folderPathProblem(f.path)).toBeNull();
    }
  });

  it('a rename the server refuses as taken names only the op’s own object', async () => {
    // Could not confirm in the review: whether `name-taken` can return an
    // excluded object's name. It cannot: the name returned is the op's own
    // object's, and an op on an excluded object is refused before this.
    const server = await testServer();
    const fx = await excludedBrain(server, 'fn');
    await save(server, fx.brain, 'memos/taken.md', '# Taken\n');
    const r = await server.request('POST', `${fx.base}/sync`, {
      since: 0,
      client: 'c',
      ops: [
        nameOp(1, { op: 'rename', id: fx.pub, object: 'note', parent: fx.memos, name: 'taken' }),
      ],
    });
    expect(r.body.results[0]).toEqual({
      seq: 1,
      status: 'rejected',
      reason: 'name-taken',
      name: 'pub',
    });
  });

  it(
    'property: no route reveals excluded text, names, paths or hashes, whatever a request names',
    { timeout: 600_000 },
    async () => {
      const server = await testServer();
      let n = 0;
      const refs = (fx: Fixture) => [
        fx.secret,
        fx.deep,
        fx.vault,
        fx.inner,
        fx.alias,
        `${EXCLUDED_FOLDER}/zebra-secret.md`,
        `${EXCLUDED_FOLDER}/inner-yq/okapi-deep.md`,
        `${EXCLUDED_FOLDER}/inner-yq`,
        EXCLUDED_FOLDER,
        'memos/alias.md',
        'memos/pub.md',
        fx.pub,
        fx.memos,
      ];
      const pick = (fx: Fixture, i: number) => refs(fx)[i % refs(fx).length] as string;
      const recordArb = fc.record({
        op: fc.constantFrom('create', 'rename', 'move', 'delete', 'retarget', 'merge'),
        id: fc.nat(),
        object: fc.constantFrom('note', 'folder', 'link'),
        parent: fc.nat(),
        name: fc.constantFrom('stolen', 'zebra-secret', 'x', null),
        target: fc.option(fc.nat(), { nil: undefined }),
      });
      const requestArb = fc.oneof(
        fc.record({
          kind: fc.constant('sync' as const),
          ops: fc.array(
            fc.oneof(
              fc.record({ t: fc.constant('name' as const), r: recordArb }),
              fc.record({
                t: fc.constantFrom('write' as const, 'delete' as const),
                id: fc.nat(),
                stale: fc.boolean(),
              }),
            ),
            { minLength: 1, maxLength: 5 },
          ),
        }),
        fc.record({
          kind: fc.constant('batch' as const),
          op: fc.constantFrom('write', 'delete', 'move'),
          ref: fc.nat(),
          to: fc.nat(),
        }),
        fc.record({
          kind: fc.constant('route' as const),
          route: fc.constantFrom(
            'read',
            'save',
            'delete',
            'move',
            'history',
            'versions',
            'restore',
            'link',
            'retarget',
            'unlink',
            'folder-delete',
            'log',
          ),
          ref: fc.nat(),
          to: fc.nat(),
        }),
      );
      await fc.assert(
        fc.asyncProperty(fc.array(requestArb, { minLength: 1, maxLength: 6 }), async (requests) => {
          const fx = await excludedBrain(server, `p${n++}`);
          for (const req of requests) {
            if (req.kind === 'sync') {
              const ops = req.ops.map((o, i) => {
                if (o.t === 'name') {
                  const record: Record<string, unknown> = {
                    op: o.r.op,
                    id: pick(fx, o.r.id),
                    object: o.r.object,
                    parent: o.r.name === null ? null : pick(fx, o.r.parent),
                    name: o.r.name,
                  };
                  if (o.r.object === 'link') record.target = pick(fx, o.r.target ?? 0);
                  if (o.r.op === 'merge') record.into = pick(fx, o.r.parent);
                  return nameOp(i + 1, record);
                }
                const id = pick(fx, o.id);
                return o.t === 'write'
                  ? {
                      seq: i + 1,
                      op: 'write',
                      id,
                      baseHash: o.stale ? 'b'.repeat(64) : null,
                      text: 'x',
                    }
                  : { seq: i + 1, op: 'delete', id, baseHash: 'b'.repeat(64) };
              });
              const body = { since: 0, client: 'attacker', ops };
              // An op the schema refuses (an id that is a path, say) is a 400: still checked.
              await expectNoLeak(server, fx, 'POST', `${fx.base}/sync`, body);
            } else if (req.kind === 'batch') {
              const ref = pick(fx, req.ref);
              const op =
                req.op === 'write'
                  ? ref.includes('/') || ref.endsWith('.md')
                    ? {
                        op: 'write',
                        path: ref.endsWith('.md') ? ref : `${ref}/n.md`,
                        text: 'x',
                        baseHash: null,
                      }
                    : { op: 'write', id: ref, text: 'x', baseHash: null }
                  : req.op === 'delete'
                    ? { op: 'delete', id: ref, baseHash: 'b'.repeat(64) }
                    : { op: 'move', id: ref, to: 'memos/stolen.md' };
              await expectNoLeak(server, fx, 'POST', `${fx.base}/changes`, {
                asOf: fx.mutation,
                ops: [op],
              });
            } else {
              const ref = pick(fx, req.ref);
              const to = pick(fx, req.to);
              const enc = ref.split('/').map(encodeURIComponent).join('/');
              const b = fx.base;
              switch (req.route) {
                case 'read':
                  await expectNoLeak(server, fx, 'GET', `${b}/notes/${enc}?record=false`);
                  break;
                case 'save':
                  await expectNoLeak(server, fx, 'PUT', `${b}/notes/${enc}`, {
                    text: 'x',
                    baseHash: 'b'.repeat(64),
                  });
                  break;
                case 'delete':
                  await expectNoLeak(server, fx, 'DELETE', `${b}/notes/${enc}`);
                  break;
                case 'move':
                  await expectNoLeak(server, fx, 'POST', `${b}/move`, {
                    from: ref,
                    to: 'memos/stolen.md',
                  });
                  await expectNoLeak(server, fx, 'POST', `${b}/move`, {
                    from: to,
                    to: 'memos/stolen',
                  });
                  break;
                case 'history':
                  await expectNoLeak(server, fx, 'GET', `${b}/notes/${enc}/history`);
                  break;
                case 'versions':
                  await expectNoLeak(
                    server,
                    fx,
                    'GET',
                    `${b}/notes/${enc}/versions?hash=${'b'.repeat(64)}`,
                  );
                  break;
                case 'restore':
                  await expectNoLeak(server, fx, 'POST', `${b}/notes/${enc}/restore`, {
                    commit: 'a'.repeat(40),
                  });
                  break;
                case 'link':
                  await expectNoLeak(server, fx, 'POST', `${b}/links`, {
                    note: ref,
                    path: 'memos/made.md',
                  });
                  break;
                case 'retarget':
                  await expectNoLeak(server, fx, 'POST', `${b}/links/retarget`, {
                    link: 'memos/alias.md',
                    note: ref,
                  });
                  break;
                case 'unlink':
                  await expectNoLeak(server, fx, 'POST', `${b}/links/delete`, { link: ref });
                  break;
                case 'folder-delete':
                  await expectNoLeak(server, fx, 'POST', `${b}/folders/delete`, { folder: ref });
                  break;
                case 'log':
                  await expectNoLeak(
                    server,
                    fx,
                    'GET',
                    `${b}/log?note=${encodeURIComponent(ref)}&all=true`,
                  );
                  break;
              }
            }
          }
          // Afterwards every read route is clean, and nothing left excluded territory.
          for (const path of [
            'links',
            'links?broken=true',
            'folders',
            'tree',
            'guide',
            'guide?record=false',
            'titles',
            'dangling',
            'log?all=true',
            'search?q=quokka&mode=all',
            'search?q=zebra&mode=all',
            'list?mode=all',
            'status',
            'names?since=0',
            'config',
            '',
          ]) {
            await expectNoLeak(server, fx, 'GET', path === '' ? fx.base : `${fx.base}/${path}`);
          }
          await expectNoLeak(server, fx, 'POST', `${fx.base}/sync`, {
            since: 0,
            client: 'fresh',
            ops: [],
          });
          await expectStillExcluded(server, fx);
        }),
        { numRuns: Number(process.env.SOMEMEMOS_EXCLUDED_RUNS ?? 20) },
      );
    },
  );
});

describePg('the public blog (security review 2026-11-29)', () => {
  it('6: a post shows a private note by its label, or its name as the post last saw it', async () => {
    const server = await testServer();
    const blogs = server.app.blogs as PublicBlogs;
    const created = await server.request('POST', '/api/brains', {
      id: 'blog6',
      config: { roles: BLOG_ROLES },
    });
    expect(created.status).toBe(201);
    await save(server, 'blog6', 'memos/Plans.md', '# Plans\n\nPrivate.\n');
    await save(server, 'blog6', 'memos/Other.md', '# Other\n');
    await save(
      server,
      'blog6',
      'blog/2026/2026-03-01-walk.md',
      '---\npublished: true\n---\n# A walk\n\nSee [[Plans]] and [[Other|something else]].\n',
    );
    const on = await server.request('PUT', '/api/brains/blog6/blog', {
      enabled: true,
      slug: 'walks',
      title: 'Walks',
    });
    expect(on.status).toBe(200);
    const body = async () => (await blogs.open('walks'))!.snapshot.byKey('2026/03/01/walk')!.body;
    expect(await body()).toContain('[[Plans]]');
    // The private notes are renamed later; the post was not saved again.
    for (const [from, to] of [
      ['memos/Plans.md', 'memos/Acquisition of Acme.md'],
      ['memos/Other.md', 'memos/Merger codename.md'],
    ]) {
      const moved = await server.request('POST', '/api/brains/blog6/move', { from, to });
      expect(moved.status).toBe(200);
    }
    const after = await body();
    expect(after).toContain('[[Plans]]');
    expect(after).toContain('[[something else|something else]]');
    expect(after).not.toMatch(/Acme|Merger/);
    // Excluding the folder later changes nothing either.
    const config = await server.request('GET', '/api/brains/blog6/config');
    await server.request('PUT', '/api/brains/blog6/config', {
      baseRevision: config.body.revision,
      config: {
        ...config.body.config,
        roles: { ...BLOG_ROLES, excluded: [...BLOG_ROLES.excluded, 'memos/'] },
      },
    });
    expect(await body()).not.toMatch(/Acme|Merger/);
    // And no public page carries an id.
    const blog = (await blogs.open('walks'))!;
    expect(JSON.stringify(blog)).not.toMatch(/id:|[nfl]_[0-9a-z]{16}/);
  });
});
