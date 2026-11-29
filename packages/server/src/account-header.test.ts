// `X-Somememos-Account` (client security review, unconfirmed finding a): a
// client names the account its copy is pinned to on every brain request,
// and a request authenticated as another account is refused with 403
// `account-mismatch` before anything is read, so a copy whose id was never
// bound cannot reach an account someone else signed in as between the
// client's own check and its sync. Single-user mode ignores the header.
// Every person and note is invented.

import { names } from '@somememos/core';
import { expect, it } from 'vitest';
import { ADA, GRACE, accountsServer } from './accounts-env.testing.js';
import { describePg, testServer } from './test-env.testing.js';

describePg('the pinned account on brain requests', () => {
  it('refuses another account before anything is read or stored, and passes its own', async () => {
    const s = await accountsServer();
    const ada = await s.signIn(ADA);
    const grace = await s.signIn(GRACE);
    const adaId = (await s.fetch('GET', '/api/auth/me', { as: { session: ada } })).body.account.id;
    const graceToken = await s.deviceToken(grace, 'grace-box');
    const pinned = { 'x-somememos-account': adaId };
    const id = names.generateId('note');
    const sync = {
      since: 0,
      client: 'never-bound-copy',
      events: [
        { id: 'ev-pinned', kind: 'read', item: id, time: s.now() - 5, client: 'never-bound-copy' },
      ],
    };

    // Grace's session and Grace's token, on a copy pinned to Ada.
    for (const as of [{ session: grace }, { token: graceToken }]) {
      for (const [method, path, body] of [
        ['POST', '/api/brains/main/sync', sync],
        ['GET', '/api/brains/main/notes/memos/x.md', undefined],
        ['GET', '/api/brains/main/log', undefined],
        ['GET', '/api/brains', undefined],
      ] as const) {
        const r = await s.api(method, path, as, body, pinned);
        expect(r.status, `${method} ${path}`).toBe(403);
        expect(r.body.error.code).toBe('account-mismatch');
      }
    }
    const stored = await s.pool.query("SELECT id FROM events WHERE id = 'ev-pinned'");
    expect(stored.rows).toEqual([]);
    const bound = await s.pool.query(
      "SELECT copy_id FROM client_copies WHERE copy_id = 'never-bound-copy'",
    );
    expect(bound.rows).toEqual([]);

    // Ada's own session with the same header syncs as before.
    const own = await s.api('POST', '/api/brains/main/sync', { session: ada }, sync, pinned);
    expect(own.status).toBe(200);
    // No header: unchanged behaviour.
    const none = await s.api('GET', '/api/brains/main/log', { token: graceToken });
    expect(none.status).toBe(200);
  });

  it('is ignored by a single-user server', async () => {
    const s = await testServer();
    const r = await s.request('GET', '/api/brains', undefined, {
      headers: { 'x-somememos-account': 'acct-of-nobody' },
    });
    expect(r.status).toBe(200);
  });
});
