// One account reaching for another's second brain (PLAN.md section 8,
// "Before a second person can sign in"), as a property over every route,
// modelled on ./excluded.test.ts. Grace has a brain only she has
// (`grace-only`) and a `main`, as Ada does. For random requests on every
// brain route, by Ada's session or Ada's client token:
//
// - naming `grace-only` answers exactly as naming a brain nobody has
//   (same status, same body once the name is swapped, same headers that
//   matter), so "exists" is never answered across accounts;
// - no response to Ada contains anything of Grace's: her notes' text and
//   names, her commit ids and hashes, or her brains' keys;
// - Grace's brains are unchanged afterwards.
//
// Every person and note is invented.

import fc from 'fast-check';
import { expect, it } from 'vitest';
import { ADA, GRACE, type Credential, accountsServer } from './accounts-env.testing.js';
import { TEST_ROLES, describePg } from './test-env.testing.js';

const GRACE_ONLY = 'grace-only';
const NOWHERE = 'nowhere-zz';
const SECRET = '# Wombat ledger\n\nThe numbat-figures are private. See [[Pangolin list]].\n';
const OTHER = '# Pangolin list\n\nOne, two, three.\n';

describePg('one account reaching for another account’s brains', () => {
  it(
    'answers every route as for a brain that does not exist, and leaks nothing',
    { timeout: 300_000 },
    async () => {
      const s = await accountsServer();
      const grace = await s.signIn(GRACE);
      const ada = await s.signIn(ADA);
      const adaToken = await s.deviceToken(ada, 'ada-laptop');
      const g = { session: grace };

      // Grace's brains: grace-only and main, each with notes, a folder, a link, history.
      // What Ada must never see. (Ids and paths of Grace's are sent by Ada's own requests,
      // and may end up in Ada's own brain; that they never reach Grace's is checked by
      // comparing with a brain nobody has, and by Grace's brains being unchanged.)
      const secrets: string[] = [
        'numbat-figures',
        'Wombat ledger',
        'Pangolin list',
        'One, two, three',
      ];
      const made = await s.api('POST', '/api/brains', g, {
        id: GRACE_ONLY,
        config: { roles: TEST_ROLES },
      });
      expect(made.status).toBe(201);
      const fixture: Record<
        string,
        { note: string; other: string; folder: string; link: string; commit: string; hash: string }
      > = {};
      for (const brain of [GRACE_ONLY, 'main']) {
        const base = `/api/brains/${brain}`;
        const a = await s.api('PUT', `${base}/notes/memos/wombat-ledger.md`, g, {
          text: SECRET,
          baseHash: null,
        });
        expect(a.status, brain).toBe(200);
        const b = await s.api('PUT', `${base}/notes/memos/pangolin/pangolin-list.md`, g, {
          text: OTHER,
          baseHash: null,
        });
        expect(b.status).toBe(200);
        const link = await s.api('POST', `${base}/links`, g, {
          note: 'memos/wombat-ledger.md',
          path: 'memos/alias-wombat.md',
        });
        expect(link.status).toBe(200);
        const history = await s.api('GET', `${base}/notes/${a.body.id}/history`, g);
        const folders = await s.api('GET', `${base}/folders`, g);
        const folder = folders.body.folders.find(
          (f: { path: string }) => f.path === 'memos/pangolin',
        ).id;
        fixture[brain] = {
          note: a.body.id,
          other: b.body.id,
          folder,
          link: link.body.link.id,
          commit: history.body.versions[0].commit,
          hash: a.body.hash,
        };
        secrets.push(history.body.versions[0].commit, b.body.hash);
      }
      const keys = (
        await s.pool.query<{ brain_id: string }>('SELECT brain_id FROM server_brains')
      ).rows.map((r) => r.brain_id);
      secrets.push(...keys.filter((k) => k.startsWith('b_')));
      const before = await snapshot();

      async function snapshot() {
        const out: Record<string, unknown> = {};
        for (const brain of [GRACE_ONLY, 'main']) {
          const info = await s.api('GET', `/api/brains/${brain}`, g);
          const titles = await s.api('GET', `/api/brains/${brain}/titles`, g);
          const note = await s.api(
            'GET',
            `/api/brains/${brain}/notes/${fixture[brain]?.note}?record=false`,
            g,
          );
          out[brain] = { mutation: info.body.mutation, titles: titles.body, text: note.body.text };
        }
        return out;
      }

      const id = (brain: string) =>
        fixture[brain] ?? (fixture[GRACE_ONLY] as (typeof fixture)[string]);
      type Req = { method: string; path: string; body?: unknown; headers?: Record<string, string> };
      const routes = (
        brain: string,
        f: ReturnType<typeof id>,
        ref: string,
        text: string,
      ): Req[] => {
        const b = `/api/brains/${brain}`;
        const sync = {
          since: 0,
          client: 'ada-copy-1',
          ops: [
            { seq: 1, op: 'write', id: f.note, baseHash: f.hash, text },
            { seq: 2, op: 'delete', id: f.other, baseHash: f.hash },
            {
              seq: 3,
              op: 'name',
              id: 'e_ada_1',
              time: s.now() - 5,
              record: {
                op: 'rename',
                id: f.note,
                object: 'note',
                parent: f.folder,
                name: 'stolen',
              },
            },
          ],
          events: [
            { id: 'ev_ada_1', kind: 'read', item: f.note, time: s.now() - 5, client: 'ada-copy-1' },
          ],
          changes: [],
        };
        return [
          { method: 'GET', path: b },
          { method: 'GET', path: `${b}/config` },
          {
            method: 'PUT',
            path: `${b}/config`,
            body: { baseRevision: 1, config: { roles: TEST_ROLES } },
          },
          { method: 'POST', path: `${b}/sync`, body: sync },
          { method: 'GET', path: `${b}/names?since=0` },
          {
            method: 'POST',
            path: `${b}/changes`,
            body: { asOf: 0, ops: [{ op: 'write', id: f.note, text, baseHash: null }] },
          },
          { method: 'GET', path: `${b}/search?q=numbat` },
          { method: 'GET', path: `${b}/list?mode=all` },
          { method: 'GET', path: `${b}/notes/${ref}` },
          { method: 'GET', path: `${b}/notes/${ref}?record=false` },
          { method: 'PUT', path: `${b}/notes/${ref}`, body: { text, baseHash: f.hash } },
          {
            method: 'DELETE',
            path: `${b}/notes/${ref}`,
            headers: { 'content-type': 'application/json' },
          },
          { method: 'GET', path: `${b}/notes/${ref}/history` },
          { method: 'GET', path: `${b}/notes/${ref}/versions/${f.commit}` },
          { method: 'GET', path: `${b}/notes/${ref}/versions?hash=${f.hash}` },
          { method: 'POST', path: `${b}/notes/${ref}/restore`, body: { commit: f.commit } },
          { method: 'POST', path: `${b}/move`, body: { from: ref, to: 'memos/moved.md' } },
          { method: 'GET', path: `${b}/links` },
          { method: 'POST', path: `${b}/links`, body: { note: ref, path: 'memos/mine.md' } },
          { method: 'POST', path: `${b}/links/retarget`, body: { link: f.link, note: ref } },
          { method: 'POST', path: `${b}/links/delete`, body: { link: f.link } },
          { method: 'GET', path: `${b}/folders` },
          { method: 'POST', path: `${b}/folders/delete`, body: { folder: f.folder } },
          { method: 'GET', path: `${b}/log?all=true` },
          { method: 'GET', path: `${b}/log?note=${encodeURIComponent(ref)}` },
          { method: 'GET', path: `${b}/status` },
          { method: 'GET', path: `${b}/titles` },
          { method: 'GET', path: `${b}/dangling` },
          { method: 'GET', path: `${b}/diary?date=2026-11-29` },
          { method: 'POST', path: `${b}/diary`, body: { date: '2026-11-29' } },
          { method: 'GET', path: `${b}/blog` },
          {
            method: 'PUT',
            path: `${b}/blog`,
            body: { enabled: true, slug: 'adas-takeover', title: 'Mine now' },
          },
          { method: 'GET', path: `${b}/blog/slug?slug=adas-takeover` },
          { method: 'GET', path: `${b}/blog/address?path=blog/2026/2026-11-29-x.md` },
        ];
      };

      const send = (as: Credential, r: Req) =>
        s.api(r.method, r.path, as, r.body, {
          'x-somememos-client': 'ada-copy-1',
          ...(r.headers ?? {}),
        });
      const leaks = (text: string) => secrets.filter((x) => text.includes(x));

      await fc.assert(
        fc.asyncProperty(
          fc.constantFrom<Credential>({ session: ada }, { token: adaToken }),
          fc.constantFrom('note', 'other', 'path', 'link-path'),
          fc.string({ maxLength: 20 }),
          fc.subarray([...Array(34).keys()], { minLength: 1 }),
          async (as, refKind, extra, which) => {
            for (const target of [GRACE_ONLY, 'main']) {
              const f = id(target);
              const ref =
                refKind === 'note'
                  ? f.note
                  : refKind === 'other'
                    ? f.other
                    : refKind === 'path'
                      ? 'memos/wombat-ledger.md'
                      : 'memos/alias-wombat.md';
              const text = `# Ada was here\n\n${extra}\n`;
              const theirs = routes(target, f, ref, text);
              const nobody = routes(target === GRACE_ONLY ? NOWHERE : 'main', f, ref, text);
              for (const i of which) {
                const r = theirs[i] as Req;
                const got = await send(as, r);
                expect(leaks(got.text), `${r.method} ${r.path}`).toEqual([]);
                expect(leaks(JSON.stringify([...got.headers])), r.path).toEqual([]);
                if (target === GRACE_ONLY) {
                  const absent = await send(as, nobody[i] as Req);
                  expect(got.status, `${r.method} ${r.path}`).toBe(absent.status);
                  expect(got.text.replaceAll(GRACE_ONLY, NOWHERE), r.path).toBe(absent.text);
                  expect(got.headers.get('x-somememos-mutation')).toBe(
                    absent.headers.get('x-somememos-mutation'),
                  );
                }
              }
            }
          },
        ),
        { numRuns: Number(process.env.SOMEMEMOS_CROSS_ACCOUNT_RUNS ?? 12) },
      );

      // Ada sees only her own brains, and can make one with Grace's brain's name.
      const list = await s.api('GET', '/api/brains', { session: ada });
      expect(list.body.brains.map((b: { id: string }) => b.id)).toEqual(['main']);
      const mine = await s.api('POST', '/api/brains', { session: ada }, { id: GRACE_ONLY });
      expect(mine.status).toBe(201);
      expect(mine.body.id).toBe(GRACE_ONLY);
      expect(await snapshot()).toEqual(before);
      // Repository directories are the generated keys, never a name.
      const dirs = (
        await s.pool.query<{ brain_id: string; name: string }>(
          'SELECT brain_id, name FROM server_brains',
        )
      ).rows;
      expect(dirs.every((d) => d.brain_id.startsWith('b_') && d.brain_id !== d.name)).toBe(true);
    },
  );
});
