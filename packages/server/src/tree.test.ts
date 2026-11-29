// `GET /api/brains/{b}/tree`: the outline over HTTP (PLAN.md section 6,
// "Browse"). Excluded folders, their notes and links into them never appear
// or count, a request naming one is refused without naming it, and in
// accounts mode another account's brain answers as a brain nobody has.
// Every note here is invented.

import type { engine } from '@somememos/core';
import { expect, it } from 'vitest';
import { ADA, GRACE, accountsServer } from './accounts-env.testing.js';
import { TEST_ROLES, describePg, testServer } from './test-env.testing.js';

const HIDDEN = 'vault-tq';
const ROLES_BEFORE = { ...TEST_ROLES, memo: ['memos/', `${HIDDEN}/`] };
const ROLES_AFTER = { ...TEST_ROLES, excluded: [...TEST_ROLES.excluded, `${HIDDEN}/`] };

/** Every path in an outline, depth first. */
function paths(folder: engine.TreeFolder): string[] {
  const out = [folder.path];
  for (const e of folder.entries ?? []) {
    if (e.kind === 'folder') out.push(...paths(e));
    else out.push(e.path);
  }
  return out;
}

describePg('the outline over HTTP', () => {
  it('leaves an excluded folder out, refuses it as a start, and checks its query', async () => {
    const server = await testServer();
    const base = '/api/brains/outline';
    const created = await server.request('POST', '/api/brains', {
      id: 'outline',
      config: { roles: ROLES_BEFORE },
    });
    expect(created.status).toBe(201);
    const put = async (path: string, text: string) => {
      const r = await server.request('PUT', `${base}/notes/${path}`, { text, baseHash: null });
      expect(r.status, path).toBe(200);
      return r.body as { id: string };
    };
    await put(`${HIDDEN}/marmot-plan.md`, '# Marmot plan\n');
    await put(`${HIDDEN}/inner-tq/lynx-deep.md`, '# Lynx\n');
    const kettle = await put('memos/kitchen/kettle.md', '# Kettle\n');
    await put('memos/cup.md', '# Cup\n');
    await put('sources/almanac.md', '# Almanac\n');
    expect(
      (
        await server.request('POST', `${base}/links`, {
          note: `${HIDDEN}/marmot-plan.md`,
          path: 'memos/alias-tq.md',
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await server.request('POST', `${base}/links`, {
          note: 'memos/kitchen/kettle.md',
          path: 'memos/teapot.md',
        })
      ).status,
    ).toBe(200);
    const hiddenId = (
      (await server.request('GET', `${base}/folders`)).body.folders as engine.FolderView[]
    ).find((f) => f.path === HIDDEN)?.id as string;
    const config = await server.request('GET', `${base}/config`);
    const changed = await server.request('PUT', `${base}/config`, {
      baseRevision: config.body.revision,
      config: { ...config.body.config, roles: ROLES_AFTER },
    });
    expect(changed.status).toBe(200);

    const r = await server.request('GET', `${base}/tree`);
    expect(r.status).toBe(200);
    const mutation = Number(r.headers.get('x-somememos-mutation'));
    const tree = r.body as engine.TreeView;
    expect(tree.namesRevision).toBe(mutation);
    // `-tq`, not `tq`: a random id can contain the letters "tq", never a hyphen.
    expect(JSON.stringify(tree)).not.toMatch(/vault|-tq|marmot|lynx/i);
    expect(JSON.stringify(tree)).not.toContain(hiddenId);
    expect(paths(tree.root)).toEqual([
      '',
      'memos',
      'memos/kitchen',
      'memos/kitchen/kettle.md',
      'memos/cup.md',
      'memos/teapot.md',
      'sources',
      'sources/almanac.md',
    ]);
    expect(tree.root).toMatchObject({ id: 'f_root', notes: 0, total: 3, folders: 2 });
    const memos = tree.root.entries?.[0] as engine.TreeFolder;
    expect(memos).toMatchObject({ role: 'memo', notes: 1, total: 2, folders: 1 });
    expect(memos.entries?.[2]).toMatchObject({
      kind: 'link',
      path: 'memos/teapot.md',
      target: kettle.id,
      targetPath: 'memos/kitchen/kettle.md',
      broken: false,
      title: 'Kettle',
    });

    // A subtree and a depth limit.
    const sub = await server.request('GET', `${base}/tree?folder=memos&depth=1`);
    expect(sub.status).toBe(200);
    expect(paths(sub.body.root)).toEqual([
      'memos',
      'memos/kitchen',
      'memos/cup.md',
      'memos/teapot.md',
    ]);
    expect(sub.body.root.entries[0].entries).toBeNull();
    const byId = await server.request('GET', `${base}/tree?folder=${memos.id}`);
    expect(byId.body.root).toEqual(memos);

    // The excluded folder as a start, by path or by id: refused, named nowhere.
    for (const folder of [HIDDEN, `${HIDDEN}/inner-tq`, hiddenId]) {
      const refused = await server.request(
        'GET',
        `${base}/tree?folder=${encodeURIComponent(folder)}`,
      );
      expect(refused.status, folder).toBe(403);
      expect(refused.body.error.code).toBe('excluded');
      expect(JSON.stringify(refused.body)).not.toMatch(/marmot|lynx/i);
    }
    const missing = await server.request('GET', `${base}/tree?folder=memos/none`);
    expect(missing.status).toBe(404);
    for (const query of ['depth=-1', 'depth=x', 'depth=1.5']) {
      expect((await server.request('GET', `${base}/tree?${query}`)).status, query).toBe(400);
    }
    expect((await server.request('POST', `${base}/tree`, {})).status).toBe(405);
  });

  it('answers another account’s brain as a brain nobody has', async () => {
    const s = await accountsServer();
    const grace = await s.signIn(GRACE);
    const ada = await s.signIn(ADA);
    const g = { session: grace };
    const a = { session: ada };
    expect(
      (await s.api('POST', '/api/brains', g, { id: 'grace-only', config: { roles: TEST_ROLES } }))
        .status,
    ).toBe(201);
    for (const brain of ['grace-only', 'main']) {
      const put = await s.api('PUT', `/api/brains/${brain}/notes/memos/wombat-ledger.md`, g, {
        text: '# Wombat ledger\n',
        baseHash: null,
      });
      expect(put.status, brain).toBe(200);
    }
    const own = await s.api('GET', '/api/brains/grace-only/tree', g);
    expect(own.status).toBe(200);
    expect(JSON.stringify(own.body)).toContain('wombat');

    const theirs = await s.api('GET', '/api/brains/grace-only/tree', a);
    const nobody = await s.api('GET', '/api/brains/nowhere-zz/tree', a);
    expect(theirs.status).toBe(nobody.status);
    expect(theirs.status).toBeGreaterThanOrEqual(400);
    expect(theirs.text.replaceAll('grace-only', 'nowhere-zz')).toBe(nobody.text);
    // Ada's own `main` is hers alone: none of Grace's notes are in it.
    const mine = await s.api('GET', '/api/brains/main/tree', a);
    expect(mine.status).toBe(200);
    expect(JSON.stringify(mine.body)).not.toMatch(/wombat/i);
    // No credential at all: refused before anything is read.
    expect((await s.api('GET', '/api/brains/main/tree', null)).status).toBe(401);
  });
});
