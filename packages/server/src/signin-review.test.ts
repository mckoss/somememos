// Regression tests from the security review of sign-in and accounts
// (docs/security-review-2026-11-29-sign-in.md). Every person is invented.

import { expect, it } from 'vitest';
import { ADA, GRACE, accountsServer, setCookie } from './accounts-env.testing.js';
import { loadServerConfig } from './config.js';
import { describePg } from './test-env.testing.js';

const DAY = 86400;

describePg('the allowed list and session lifetime (finding 2)', () => {
  it('cuts off an account taken off the allowed list at once, sessions and tokens alike', async () => {
    const both = ['ada@example.com', 'grace@example.com'];
    const first = await accountsServer({ allowedEmails: both });
    const ada = await first.signIn(ADA);
    const token = await first.deviceToken(ada, 'ada-box');
    const grace = await first.signIn(GRACE);
    // The operator restarts the server with Ada taken off the list.
    const shared = { pool: first.pool, dataDir: first.dataDir, now: first.now };
    const without = await accountsServer({ ...shared, allowedEmails: ['grace@example.com'] });
    expect((await without.api('GET', '/api/brains', { session: ada })).status).toBe(401);
    expect((await without.api('GET', '/api/brains', { token })).status).toBe(401);
    expect(
      (await without.api('POST', '/api/clients', { session: ada }, { name: 'another' })).status,
    ).toBe(401);
    expect((await without.fetch('GET', '/api/auth/me', { as: { session: ada } })).body).toEqual({
      mode: 'accounts',
      signedIn: false,
    });
    // The approval page sends her to sign in, which refuses her.
    const page = await without.fetch('GET', '/auth/device?code=BCDF-GHJK', {
      as: { session: ada },
    });
    expect(page.status).toBe(303);
    // Grace is not affected.
    expect((await without.api('GET', '/api/brains', { session: grace })).status).toBe(200);
    // Her data stays; putting the address back restores her access.
    const back = await accountsServer({ ...shared, allowedEmails: both });
    expect((await back.api('GET', '/api/brains', { session: ada })).status).toBe(200);
    expect((await back.api('GET', '/api/brains', { token })).body.brains).toHaveLength(1);
  });

  it('ends a session 180 days after sign-in, however much it is used', async () => {
    const s = await accountsServer();
    s.issuer.user = ADA;
    const { location, signInCookie } = await s.startSignIn();
    const callback = new URL(await s.authorize(location));
    const r = await s.fetch('GET', `${callback.pathname}${callback.search}`, {
      headers: { cookie: `somememos_signin=${signInCookie}` },
    });
    const session = setCookie(r.headers, 'somememos_session') as string;
    expect(r.headers.getSetCookie().find((l) => l.startsWith('somememos_session='))).toMatch(
      /Max-Age=15552000/,
    );
    for (let i = 0; i < 6; i++) {
      s.now.tick(29 * DAY);
      expect((await s.api('GET', '/api/brains', { session })).status).toBe(200);
    }
    s.now.tick(6 * DAY); // 180 days since sign-in
    expect((await s.api('GET', '/api/brains', { session })).status).toBe(401);
    const clients = await s.api('GET', '/api/clients', { session: await s.signIn(ADA) });
    expect(clients.body.clients.map((c: { status: string }) => c.status)).toEqual([
      'active',
      'signed-out',
    ]);

    const shorter = await accountsServer({ config: { sessionMaxDays: 7 } });
    const week = await shorter.signIn(ADA);
    shorter.now.tick(7 * DAY);
    expect((await shorter.api('GET', '/api/brains', { session: week })).status).toBe(401);
  });

  it('reads the session lifetime from the environment', () => {
    const env = { GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 's' };
    const set = loadServerConfig({ ...env, SOMEMEMOS_SESSION_MAX_DAYS: '90' });
    expect(set.ok && set.config.sessionMaxDays).toBe(90);
    const unset = loadServerConfig(env);
    expect(unset.ok && unset.config.sessionMaxDays).toBe(180);
    expect(loadServerConfig({ ...env, SOMEMEMOS_SESSION_MAX_DAYS: '0' }).ok).toBe(false);
  });
});
