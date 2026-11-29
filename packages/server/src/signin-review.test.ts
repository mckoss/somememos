// Regression tests from the security review of sign-in and accounts
// (docs/security-review-2026-11-29-sign-in.md). Every person is invented.

import { names } from '@somememos/core';
import { describe, expect, it } from 'vitest';
import { ADA, GRACE, accountsServer, setCookie } from './accounts-env.testing.js';
import { cleanClientName } from './accounts.js';
import { safeReturn, sameOrigin } from './auth-routes.js';
import { loadServerConfig } from './config.js';
import { describePg } from './test-env.testing.js';

const DAY = 86400;
const NOTE = names.generateId('note');

describePg('the same-origin checks compare whole origins (finding 10)', () => {
  it('refuses another scheme or port on the same host', async () => {
    const s = await accountsServer();
    const ada = await s.signIn(ADA);
    const post = (url: string, origin: string, path = '/api/clients') =>
      s.app.handle(
        new Request(`${url}${path}`, {
          method: 'POST',
          headers: {
            cookie: `somememos_session=${ada}`,
            origin,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ name: 'made elsewhere' }),
        }),
        { clientAddress: '127.0.0.1' },
      );
    // The handler's own check, for every API request.
    expect((await post('https://localhost:4173', 'http://localhost:4173')).status).toBe(403);
    expect((await post('http://localhost:4173', 'http://localhost:4174')).status).toBe(403);
    expect((await post('http://localhost:4173', 'null')).status).toBe(403);
    expect((await post('http://localhost:4173', 'http://localhost:4173')).status).toBe(201);
    // The sign-in pages' check (sign-out from a page with no script).
    const out = await s.app.handle(
      new Request('http://localhost:4173/auth/sign-out', {
        method: 'POST',
        headers: { cookie: `somememos_session=${ada}`, origin: 'https://localhost:4173' },
      }),
      { clientAddress: '127.0.0.1' },
    );
    expect(out.status).toBe(403);
    expect((await s.api('GET', '/api/brains', { session: ada })).status).toBe(200);
    expect(
      sameOrigin('https://memos.example.test:443', new URL('https://memos.example.test/x')),
    ).toBe(true);
  });
});

describe('client and machine names (finding 9)', () => {
  it('drops format characters, C1 controls and other invisible characters', () => {
    expect(cleanClientName('ada-laptop\u200b \u202eevil-box\u202c')).toBe('ada-laptop evil-box');
    expect(cleanClientName('a\u0085b\u009fc')).toBe('a b c');
    expect(cleanClientName('\u2066x\u2069\ufeff\u00ad\u2028y\u3164')).toBe('xy');
    expect(cleanClientName('Hermes on the Mac mini 🦉')).toBe('Hermes on the Mac mini 🦉');
    expect(cleanClientName('Zoë’s phone')).toBe('Zoë’s phone');
    expect([...cleanClientName('🦉'.repeat(150))]).toHaveLength(100);
  });
});

describePg('names that enter through every route (finding 9)', () => {
  it('cleans the machine name, the approved name, a rename and a copied token’s name', async () => {
    const s = await accountsServer();
    const ada = await s.signIn(ADA);
    const sneaky = 'ada-laptop\u200b \u202eevil-box\u202c';
    const start = await s.fetch('POST', '/api/auth/device', { body: { machine: sneaky } });
    const page = await s.fetch('GET', `/auth/device?code=${start.body.userCode}`, {
      as: { session: ada },
    });
    expect(page.status).toBe(200);
    expect(page.text).not.toMatch(/[\u200b\u202e\u202c]/);
    expect(page.text).toContain('ada-laptop evil-box');
    // An approved name that is nothing but invisible characters falls back to the machine's.
    const approved = await s.fetch('POST', '/auth/device', {
      as: { session: ada },
      form: { code: start.body.userCode, decision: 'approve', name: '\u200b\u2066', days: '90' },
    });
    expect(approved.status).toBe(200);
    expect(approved.text).not.toMatch(/[\u200b\u2066\u202e]/);
    const made = await s.api('POST', '/api/clients', { session: ada }, { name: `copy\u202e1` });
    expect(made.body.client.name).toBe('copy1');
    const renamed = await s.api(
      'POST',
      `/api/clients/${made.body.client.id}/rename`,
      { session: ada },
      { name: 'new\u200dname\u0085' },
    );
    expect(renamed.body.name).toBe('newname');
    const poll = await s.fetch('POST', '/api/auth/device/token', {
      body: { deviceCode: start.body.deviceCode },
    });
    expect(poll.body.client.name).toBe('ada-laptop evil-box');
  });
});

describe('the return path (finding 8)', () => {
  it('percent-encodes what is outside printable ASCII, and refuses what cannot be encoded', () => {
    expect(safeReturn('/notes/café-✓')).toBe('/notes/caf%C3%A9-%E2%9C%93');
    expect(safeReturn('/a b?x=1#y')).toBe('/a%20b?x=1#y');
    expect(safeReturn('/plain/path?q=1')).toBe('/plain/path?q=1');
    expect(safeReturn('/bad\ud800')).toBe('/');
    expect(safeReturn('/c1\u0085')).toBe('/');
    expect(safeReturn('//elsewhere.example')).toBe('/');
  });
});

describePg('signing in with a return path outside ASCII (finding 8)', () => {
  it('signs in and returns there, with one session and nothing left over', async () => {
    const s = await accountsServer();
    const session = await s.signIn(ADA, { returnTo: '/notes/café-✓' });
    expect(session).toBeTruthy();
    const { rows } = await s.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM sessions');
    expect(rows[0]!.n).toBe(1);
    // The redirect itself:
    s.issuer.user = ADA;
    const { location, signInCookie } = await s.startSignIn('/notes/café-✓');
    const callback = new URL(await s.authorize(location));
    const r = await s.fetch('GET', `${callback.pathname}${callback.search}`, {
      headers: { cookie: `somememos_signin=${signInCookie}` },
    });
    expect(r.status).toBe(303);
    expect(r.headers.get('location')).toBe('/notes/caf%C3%A9-%E2%9C%93');
    // A stored return path is checked again at the callback, before any session is opened.
    const before = (await s.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM sessions'))
      .rows[0]!.n;
    const next = await s.startSignIn('/');
    await s.pool.query("UPDATE sign_ins SET return_to = '/x✓'");
    const cb = new URL(await s.authorize(next.location));
    const bad = await s.fetch('GET', `${cb.pathname}${cb.search}`, {
      headers: { cookie: `somememos_signin=${next.signInCookie}` },
    });
    expect(bad.status).toBe(303);
    expect(bad.headers.get('location')).toBe('/x%E2%9C%93');
    const after = (await s.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM sessions'))
      .rows[0]!.n;
    expect(after).toBe(before + 1);
  });
});

describePg('a copy id belongs to one account (finding 7)', () => {
  it('refuses a copy id of another account, as it refuses another client’s', async () => {
    const s = await accountsServer();
    const ada = await s.signIn(ADA);
    const grace = await s.signIn(GRACE);
    const t = s.now() - 5;
    const sync = (session: string, copy: string, id: string) =>
      s.api(
        'POST',
        '/api/brains/main/sync',
        { session },
        {
          since: 0,
          client: copy,
          events: [{ id, kind: 'read', item: NOTE, time: t, client: copy }],
        },
      );
    expect((await sync(ada, 'web-copy-1', 'ev-a1')).status).toBe(200);
    const other = await sync(grace, 'web-copy-1', 'ev-g1');
    expect(other.status).toBe(403);
    expect(other.body.error.code).toBe('client-mismatch');
    // The same answer as a copy id of another client of one's own account.
    const second = await s.signIn(ADA);
    const own = await sync(second, 'web-copy-1', 'ev-a2');
    expect(own.status).toBe(403);
    expect(own.body).toEqual(other.body);
    // Even once Ada signs out (her copy could pass on within her account), Grace cannot take it.
    await s.fetch('POST', '/api/auth/sign-out', { as: { session: ada } });
    expect((await sync(grace, 'web-copy-1', 'ev-g2')).status).toBe(403);
    // Within Ada's account it still passes on.
    expect((await sync(second, 'web-copy-1', 'ev-a3')).status).toBe(200);
    // The header names a copy too.
    const header = await s.api('GET', '/api/brains/main/titles', { session: grace }, undefined, {
      'x-somememos-client': 'web-copy-1',
    });
    expect(header.status).toBe(403);
  });
});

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

describePg('the client address behind a proxy (finding 4)', () => {
  it('warns at start-up in accounts mode when the client address is not configured', () => {
    const env = { GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 's' };
    const bare = loadServerConfig(env);
    expect(bare.ok && bare.config.warnings?.join('\n')).toMatch(/without ADDRESS_HEADER/);
    const set = loadServerConfig({ ...env, ADDRESS_HEADER: 'X-Forwarded-For', XFF_DEPTH: '1' });
    expect(set.ok && set.config.warnings?.join('\n')).not.toMatch(/ADDRESS_HEADER/);
    const single = loadServerConfig({});
    expect(single.ok && single.config.warnings).toEqual([]);
  });

  it('counts sign-in callbacks apart from sign-in and device starts', async () => {
    const s = await accountsServer({ limits: { authRequestsPerMinute: 3 } });
    s.issuer.user = ADA;
    const { location, signInCookie } = await s.startSignIn('/');
    // Others behind the same proxy use up the starts' budget.
    expect((await s.fetch('POST', '/api/auth/device', { body: {} })).status).toBe(200);
    expect((await s.fetch('POST', '/api/auth/device', { body: {} })).status).toBe(200);
    expect((await s.fetch('POST', '/api/auth/device', { body: {} })).status).toBe(429);
    const callback = new URL(await s.authorize(location));
    const done = await s.fetch('GET', `${callback.pathname}${callback.search}`, {
      headers: { cookie: `somememos_signin=${signInCookie}` },
    });
    expect(done.status).toBe(303);
    const session = setCookie(done.headers, 'somememos_session') as string;
    // The owner's approval page has its own budget too.
    expect((await s.fetch('GET', '/auth/device', { as: { session } })).status).toBe(200);
  });
});

describePg('cookies over https (finding 6)', () => {
  const SITE = 'https://memos.example.test';

  it('uses __Host- names over https, sends HSTS, and refuses a doubled session cookie', async () => {
    const s = await accountsServer();
    s.issuer.user = ADA;
    const send = (path: string, headers: Record<string, string> = {}, init: RequestInit = {}) =>
      s.app.handle(new Request(`${SITE}${path}`, { ...init, headers }), {
        clientAddress: '127.0.0.1',
      });
    const start = await send('/auth/google?return=/');
    expect(start.status).toBe(302);
    const signInLine = start.headers.getSetCookie()[0] as string;
    expect(signInLine).toMatch(/^__Host-somememos_signin=[^;]+; Path=\/; .*Secure/);
    expect(start.headers.get('strict-transport-security')).toBe('max-age=31536000');
    const state = setCookie(start.headers, '__Host-somememos_signin') as string;
    const callback = new URL(await s.authorize(start.headers.get('location') as string));
    // The plain name is not read over https.
    const plain = await send(`${callback.pathname}${callback.search}`, {
      cookie: `somememos_signin=${state}`,
    });
    expect(plain.status).toBe(400);
    const done = await send(`${callback.pathname}${callback.search}`, {
      cookie: `__Host-somememos_signin=${state}`,
    });
    expect(done.status).toBe(303);
    const line = done.headers.getSetCookie().find((l) => l.includes('session')) as string;
    expect(line).toMatch(
      /^__Host-somememos_session=[^;]+; Path=\/; .*HttpOnly; SameSite=Lax; Secure/,
    );
    expect(line).not.toMatch(/Domain=/i);
    const session = setCookie(done.headers, '__Host-somememos_session') as string;

    const brains = (cookie: string) => send('/api/brains', { cookie, 'x-somememos-protocol': '2' });
    expect((await brains(`__Host-somememos_session=${session}`)).status).toBe(200);
    expect((await brains(`somememos_session=${session}`)).status).toBe(401);
    const doubled = await brains(
      `__Host-somememos_session=${session}; __Host-somememos_session=planted`,
    );
    expect(doubled.status).toBe(400);
    expect(((await doubled.json()) as { error: { code: string } }).error.code).toBe(
      'duplicate-cookie',
    );
    expect(doubled.headers.get('strict-transport-security')).toBe('max-age=31536000');

    // Plain-http localhost (tests) keeps the plain names and sends no HSTS.
    const local = await s.fetch('GET', '/api/auth/me');
    expect(local.headers.get('strict-transport-security')).toBeNull();
  });
});

describePg('copy ids on the Clients page (finding 3)', () => {
  it("lists each client's copy ids, so the owner can see which client holds which copy", async () => {
    const s = await accountsServer();
    const ada = await s.signIn(ADA);
    const laptop = await s.deviceToken(ada, 'laptop');
    const sync = (token: string, client: string) =>
      s.api('POST', '/api/brains/main/sync', { token }, { since: 0, client });
    expect((await sync(laptop, 'laptop-copy')).status).toBe(200);
    expect((await sync(laptop, 'laptop-clone')).status).toBe(200);
    const list = await s.api('GET', '/api/clients', { session: ada });
    const byName = Object.fromEntries(
      list.body.clients.map((c: { name: string; copies: string[] }) => [c.name, c.copies]),
    );
    expect(byName).toEqual({ laptop: ['laptop-clone', 'laptop-copy'], Browser: [] });
    // Revoking the client is the remedy for a copy id held by the wrong client: the copy passes on.
    const agent = await s.deviceToken(ada, 'agent');
    expect((await sync(agent, 'laptop-copy')).status).toBe(403);
    const id = list.body.clients.find((c: { name: string }) => c.name === 'laptop').id;
    await s.api('POST', `/api/clients/${id}/revoke`, { session: ada });
    expect((await sync(agent, 'laptop-copy')).status).toBe(200);
    const after = await s.api('GET', '/api/clients', { session: ada });
    expect(after.body.clients.find((c: { name: string }) => c.name === 'agent').copies).toEqual([
      'laptop-copy',
    ]);
  });
});
