// Accounts mode: sign-in with the stub issuer, sessions, client tokens,
// device approval and the clients API (PLAN.md section 8, "Sign-in and
// client tokens"; docs/server.md, "Accounts mode"). Every person and note
// is invented.

import { expect, it } from 'vitest';
import { ADA, GRACE, ORIGIN, accountsServer, setCookie } from './accounts-env.testing.js';
import { loadServerConfig } from './config.js';
import { TOKEN, describePg } from './test-env.testing.js';

const DAY = 86400;

describePg('accounts mode: configuration and health', () => {
  it('turns on with both Google variables, ignores the environment token and says so', () => {
    const r = loadServerConfig({
      DATABASE_URL: 'postgres://db/x',
      SOMEMEMOS_DATA_DIR: '/data',
      GOOGLE_CLIENT_ID: 'id.apps.example.test',
      GOOGLE_CLIENT_SECRET: 'not-a-real-secret',
      SOMEMEMOS_TOKEN: TOKEN,
      SOMEMEMOS_ALLOWED_EMAILS: 'Ada@Example.com, grace@example.com',
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.config.mode).toBe('accounts');
    expect(r.config.tokens.digests).toHaveLength(0);
    expect(r.config.allowedEmails).toEqual(['ada@example.com', 'grace@example.com']);
    expect(r.config.warnings?.join('\n')).toMatch(/SOMEMEMOS_TOKEN is set but ignored/);
    expect(JSON.stringify(r.config.warnings)).not.toContain(TOKEN);
    const half = loadServerConfig({ GOOGLE_CLIENT_ID: 'id' });
    expect(half.ok).toBe(false);
    const issuer = loadServerConfig({
      GOOGLE_CLIENT_ID: 'id',
      GOOGLE_CLIENT_SECRET: 's',
      SOMEMEMOS_OIDC_ISSUER: 'http://issuer.example.test',
    });
    expect(issuer.ok).toBe(false); // http only for localhost
    const limit = loadServerConfig({ SOMEMEMOS_LIMIT_NOTES: '-3' });
    expect(limit.ok).toBe(false);
  });

  it('reports the mode in health and in /api/auth/me, and refuses the environment token', async () => {
    const s = await accountsServer();
    const health = await s.fetch('GET', '/api/health');
    expect(health.status).toBe(200);
    expect(health.body.auth).toEqual({ mode: 'accounts' });
    expect(health.text).not.toContain(s.issuer.clientSecret);
    const me = await s.fetch('GET', '/api/auth/me');
    expect(me.body).toEqual({ mode: 'accounts', signedIn: false });
    const env = await s.api('GET', '/api/brains', { token: TOKEN });
    expect(env.status).toBe(401);
    const none = await s.api('GET', '/api/brains', null);
    expect(none.status).toBe(401);
  });
});

describePg('signing in with the stub issuer', () => {
  it('creates the account, its first second brain and a browser client, and sets the cookie', async () => {
    const s = await accountsServer();
    s.issuer.user = ADA;
    const { location, signInCookie } = await s.startSignIn('/notes?x=1');
    expect(new URL(location).origin).toBe(s.issuer.url);
    const q = new URL(location).searchParams;
    expect(q.get('code_challenge_method')).toBe('S256');
    expect(q.get('state')).toBe(signInCookie);
    expect(q.get('nonce')?.length).toBeGreaterThan(20);
    expect(q.get('redirect_uri')).toBe(`${ORIGIN}/auth/google/callback`);
    const callback = new URL(await s.authorize(location));
    const r = await s.fetch('GET', `${callback.pathname}${callback.search}`, {
      headers: {
        cookie: `somememos_signin=${signInCookie}`,
        'user-agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15',
      },
    });
    expect(r.status).toBe(303);
    expect(r.headers.get('location')).toBe('/notes?x=1');
    const line = r.headers.getSetCookie().find((c) => c.startsWith('somememos_session=')) as string;
    expect(line).toMatch(/HttpOnly/);
    expect(line).toMatch(/SameSite=Lax/);
    expect(line).not.toMatch(/Secure/); // plain-http localhost only
    const session = setCookie(r.headers, 'somememos_session') as string;
    expect(Buffer.from(session, 'base64url').length).toBe(32);

    const me = await s.fetch('GET', '/api/auth/me', { as: { session } });
    expect(me.body).toMatchObject({
      mode: 'accounts',
      signedIn: true,
      via: 'session',
      account: { email: 'ada@example.com', name: 'Ada Example' },
      client: { kind: 'browser', name: 'Safari on Mac', expiresAt: null },
    });
    const brains = await s.api('GET', '/api/brains', { session });
    expect(brains.body.brains.map((b: { id: string }) => b.id)).toEqual(['main']);

    // Nothing from the issuer but the subject, address and name is kept; the session is stored hashed.
    const stored = await s.pool.query('SELECT * FROM accounts');
    expect(Object.keys(stored.rows[0]).sort()).toEqual(
      ['account_id', 'created_at', 'display_name', 'email', 'google_sub', 'signed_in_at'].sort(),
    );
    const sessions = await s.pool.query<{ session_hash: Buffer }>(
      'SELECT session_hash FROM sessions',
    );
    expect(sessions.rows[0]?.session_hash.toString('base64url')).not.toBe(session);

    // A second sign-in finds the same account (by subject) and makes no second brain.
    const again = await s.signIn({ ...ADA, email: 'ada.new@example.com' });
    const me2 = await s.fetch('GET', '/api/auth/me', { as: { session: again } });
    expect(me2.body.account.id).toBe(me.body.account.id);
    expect(me2.body.account.email).toBe('ada.new@example.com');
    expect((await s.api('GET', '/api/brains', { session: again })).body.brains).toHaveLength(1);
  });

  it('sets Secure on the cookies of an https site', async () => {
    const s = await accountsServer();
    const r = await s.app.handle(new Request('https://memos.example.test/auth/google'), {
      clientAddress: '127.0.0.1',
    });
    expect(r.status).toBe(302);
    expect(r.headers.getSetCookie()[0]).toMatch(/; Secure/);
  });

  it('refuses a forged state', async () => {
    const s = await accountsServer();
    const { location, signInCookie } = await s.startSignIn();
    const callback = new URL(await s.authorize(location));
    const forged = new URL(callback);
    forged.searchParams.set('state', 'forged-state-value');
    const r1 = await s.fetch('GET', `${forged.pathname}${forged.search}`, {
      headers: { cookie: `somememos_signin=${signInCookie}` },
    });
    expect(r1.status).toBe(400);
    expect(setCookie(r1.headers, 'somememos_session')).toBeNull();
    // The right state without the browser's cookie (a login started elsewhere) is refused too.
    const r2 = await s.fetch('GET', `${callback.pathname}${callback.search}`);
    expect(r2.status).toBe(400);
    const r3 = await s.fetch('GET', `${callback.pathname}${callback.search}`, {
      headers: { cookie: 'somememos_signin=another-browsers-state' },
    });
    expect(r3.status).toBe(400);
    expect((await s.pool.query('SELECT 1 FROM accounts')).rowCount).toBe(0);
  });

  it('refuses a replayed code', async () => {
    const s = await accountsServer();
    const { location, signInCookie } = await s.startSignIn();
    const callback = new URL(await s.authorize(location));
    const path = `${callback.pathname}${callback.search}`;
    const headers = { cookie: `somememos_signin=${signInCookie}` };
    expect((await s.fetch('GET', path, { headers })).status).toBe(303);
    const replay = await s.fetch('GET', path, { headers });
    expect(replay.status).toBe(400);
    expect(setCookie(replay.headers, 'somememos_session')).toBeNull();
    expect((await s.pool.query('SELECT 1 FROM sessions')).rowCount).toBe(1);
  });

  it('refuses an ID token for another audience, or with another nonce', async () => {
    const s = await accountsServer();
    for (const tamper of [
      { audience: 'someone-else.apps.example.test' },
      { nonce: 'not-the-nonce' },
    ]) {
      const { location, signInCookie } = await s.startSignIn();
      const callback = new URL(await s.authorize(location));
      s.issuer.tamper = tamper;
      const r = await s.fetch('GET', `${callback.pathname}${callback.search}`, {
        headers: { cookie: `somememos_signin=${signInCookie}` },
      });
      expect(r.status, JSON.stringify(tamper)).toBe(400);
      expect(setCookie(r.headers, 'somememos_session')).toBeNull();
    }
    expect((await s.pool.query('SELECT 1 FROM accounts')).rowCount).toBe(0);
  });

  it('refuses an unverified address', async () => {
    const s = await accountsServer();
    s.issuer.user = { ...ADA, emailVerified: false };
    const { location, signInCookie } = await s.startSignIn();
    const callback = new URL(await s.authorize(location));
    const r = await s.fetch('GET', `${callback.pathname}${callback.search}`, {
      headers: { cookie: `somememos_signin=${signInCookie}` },
    });
    expect(r.status).toBe(403);
    expect(r.text).toMatch(/not verified/);
    expect((await s.pool.query('SELECT 1 FROM accounts')).rowCount).toBe(0);
  });

  it('lets only allowed addresses in when the list is set', async () => {
    const s = await accountsServer({ allowedEmails: ['ada@example.com'] });
    await s.signIn(ADA);
    s.issuer.user = GRACE;
    const { location, signInCookie } = await s.startSignIn();
    const callback = new URL(await s.authorize(location));
    const r = await s.fetch('GET', `${callback.pathname}${callback.search}`, {
      headers: { cookie: `somememos_signin=${signInCookie}` },
    });
    expect(r.status).toBe(403);
    expect(r.text).toMatch(/This server is private/);
    expect(r.text).not.toContain('grace@example.com');
    expect((await s.pool.query('SELECT email FROM accounts')).rows).toEqual([
      { email: 'ada@example.com' },
    ]);
  });

  it('ends a session after 30 days without use, and at sign-out', async () => {
    const s = await accountsServer();
    const session = await s.signIn();
    s.now.tick(29 * DAY);
    expect((await s.api('GET', '/api/brains', { session })).status).toBe(200); // used: kept
    s.now.tick(29 * DAY);
    expect((await s.api('GET', '/api/brains', { session })).status).toBe(200);
    s.now.tick(30 * DAY + 1);
    expect((await s.api('GET', '/api/brains', { session })).status).toBe(401);
    expect((await s.fetch('GET', '/api/auth/me', { as: { session } })).body.signedIn).toBe(false);

    const other = await s.signIn();
    const out = await s.fetch('POST', '/api/auth/sign-out', { as: { session: other } });
    expect(out.status).toBe(200);
    expect(out.body).toEqual({ signedOut: true });
    expect(out.headers.getSetCookie()[0]).toMatch(/^somememos_session=; .*Max-Age=0/);
    expect((await s.api('GET', '/api/brains', { session: other })).status).toBe(401);
  });

  it('refuses a cookie request that changes state from another site, or without an origin', async () => {
    const s = await accountsServer();
    const session = await s.signIn();
    const evil = await s.api(
      'POST',
      '/api/brains',
      { session },
      { id: 'evil' },
      { origin: 'https://evil.example' },
    );
    expect(evil.status).toBe(403);
    const bare = await s.fetch('POST', '/api/brains', {
      body: { id: 'bare' },
      headers: { cookie: `somememos_session=${session}`, origin: '', 'x-somememos-protocol': '2' },
    });
    expect(bare.status).toBe(403);
    const same = await s.api('POST', '/api/brains', { session }, { id: 'second' });
    expect(same.status).toBe(201);
    const fetchMeta = await s.fetch('POST', '/api/brains', {
      body: { id: 'third' },
      headers: {
        cookie: `somememos_session=${session}`,
        'sec-fetch-site': 'same-origin',
        'x-somememos-protocol': '2',
      },
    });
    expect(fetchMeta.status).toBe(201);
  });
});

describePg('client tokens and device approval', () => {
  it('runs the device flow: pending, approval by the signed-in owner, the token once', async () => {
    const s = await accountsServer();
    const session = await s.signIn();
    const start = await s.fetch('POST', '/api/auth/device', {
      body: { machine: 'Hermes <b>mini</b>' },
      address: '203.0.113.9',
    });
    expect(start.status).toBe(200);
    expect(start.body).toMatchObject({
      userCode: expect.stringMatching(/^[B-Z]{4}-[B-Z]{4}$/),
      verificationUri: `${ORIGIN}/auth/device`,
      expiresIn: 600,
      interval: 5,
    });
    expect(start.body.verificationUriComplete).toBe(
      `${ORIGIN}/auth/device?code=${start.body.userCode}`,
    );
    const deviceCode = start.body.deviceCode as string;
    const poll = () => s.fetch('POST', '/api/auth/device/token', { body: { deviceCode } });
    expect((await poll()).body.error.code).toBe('authorization-pending');
    const fast = await poll();
    expect(fast.body.error).toMatchObject({ code: 'slow-down', interval: 10 });

    // Signed out, the page sends the owner to sign in first and back.
    const out = await s.fetch('GET', `/auth/device?code=${start.body.userCode}`);
    expect(out.status).toBe(303);
    expect(out.headers.get('location')).toBe(
      `/auth/google?return=${encodeURIComponent(`/auth/device?code=${start.body.userCode}`)}`,
    );
    const page = await s.fetch(
      'GET',
      `/auth/device?code=${start.body.userCode.toLowerCase().replace('-', ' ')}`,
      {
        as: { session },
      },
    );
    expect(page.status).toBe(200);
    expect(page.text).toContain('Hermes &lt;b&gt;mini&lt;/b&gt;');
    expect(page.text).toMatch(/unverified/);
    expect(page.text).toContain('203.0.113.9');
    expect(page.headers.get('content-security-policy')).toMatch(/default-src 'none'/);
    // Approved from another address than it was asked from: a plain warning
    // (client security review, finding 3); from the same address, none.
    expect(page.text).toContain('data-testid="asked-from"');
    expect(page.text).toContain('data-testid="asked-elsewhere"');
    expect(page.text).toContain('than the one you are using now (127.0.0.1)');
    const same = await s.fetch('GET', `/auth/device?code=${start.body.userCode}`, {
      as: { session },
      address: '203.0.113.9',
    });
    expect(same.status).toBe(200);
    expect(same.text).not.toContain('asked-elsewhere');

    // A decision from another site is refused.
    const csrf = await s.fetch('POST', '/auth/device', {
      as: { session },
      headers: { origin: 'https://evil.example' },
      form: { code: start.body.userCode, decision: 'approve', name: 'x', days: '365' },
    });
    expect(csrf.status).toBe(403);
    const ok = await s.fetch('POST', '/auth/device', {
      as: { session },
      form: {
        code: start.body.userCode,
        decision: 'approve',
        name: 'Hermes on the Mac mini',
        days: '30',
      },
    });
    expect(ok.status).toBe(200);
    s.now.tick(10);
    const got = await poll();
    expect(got.status).toBe(200);
    expect(got.body.token).toMatch(/^smm_[A-Za-z0-9_-]{43}$/);
    expect(got.body.client).toMatchObject({ name: 'Hermes on the Mac mini', kind: 'token' });
    expect(got.body.client.expiresAt).toBe(s.now() + 30 * DAY); // from when it was handed out
    // The code is used up: the token is never handed out twice.
    s.now.tick(10);
    const again = await poll();
    expect(again.status).toBe(400);
    expect(again.body.error.code).toBe('invalid-grant');
    expect(again.text).not.toContain(got.body.token);

    const token = got.body.token as string;
    const me = await s.fetch('GET', '/api/auth/me', { as: { token } });
    expect(me.body).toMatchObject({
      signedIn: true,
      via: 'token',
      client: { name: 'Hermes on the Mac mini' },
    });
    expect((await s.api('GET', '/api/brains', { token })).body.brains).toHaveLength(1);
    const stored = await s.pool.query<{ token_hash: Buffer }>(
      "SELECT token_hash FROM clients WHERE kind = 'token'",
    );
    expect(stored.rows[0]?.token_hash.toString('hex')).not.toContain(
      Buffer.from(token).toString('hex'),
    );
  });

  it('refuses a reused, expired, refused or guessed device code', async () => {
    const s = await accountsServer();
    const session = await s.signIn();
    // Expired.
    const late = await s.fetch('POST', '/api/auth/device', { body: { machine: 'late-box' } });
    s.now.tick(601);
    const lateTry = await s.fetch('GET', `/auth/device?code=${late.body.userCode}`, {
      as: { session },
    });
    expect(lateTry.status).toBe(404);
    const latePoll = await s.fetch('POST', '/api/auth/device/token', {
      body: { deviceCode: late.body.deviceCode },
    });
    expect(latePoll.body.error.code).toBe('expired-token');
    // Refused.
    const no = await s.fetch('POST', '/api/auth/device', { body: { machine: 'odd-box' } });
    const refused = await s.fetch('POST', '/auth/device', {
      as: { session },
      form: { code: no.body.userCode, decision: 'refuse' },
    });
    expect(refused.status).toBe(200);
    const noPoll = await s.fetch('POST', '/api/auth/device/token', {
      body: { deviceCode: no.body.deviceCode },
    });
    expect(noPoll.body.error.code).toBe('access-denied');
    // A decided code cannot be decided again.
    const twice = await s.fetch('POST', '/auth/device', {
      as: { session },
      form: { code: no.body.userCode, decision: 'approve', name: 'x', days: '90' },
    });
    expect(twice.status).toBe(404);
    // Reused: after delivery.
    const token = await s.deviceToken(session, 'one-box');
    expect(token).toMatch(/^smm_/);
    // Guessing is limited per account and address.
    let last = 0;
    for (let i = 0; i < 12; i++) {
      last = (await s.fetch('GET', '/auth/device?code=BBBB-BBBB', { as: { session } })).status;
    }
    expect(last).toBe(429);
    const unknown = await s.fetch('POST', '/api/auth/device/token', {
      body: { deviceCode: 'made-up' },
    });
    expect(unknown.body.error.code).toBe('invalid-grant');
  });

  it('copies a token from a session, expires it, and revokes it', async () => {
    const s = await accountsServer();
    const session = await s.signIn();
    const made = await s.fetch('POST', '/api/clients', {
      as: { session },
      body: { name: 'cron on nas' },
    });
    expect(made.status).toBe(201);
    const token = made.body.token as string;
    expect(made.body.client).toMatchObject({
      name: 'cron on nas',
      kind: 'token',
      expiresAt: s.now() + 90 * DAY,
    });
    expect((await s.api('GET', '/api/brains', { token })).status).toBe(200);
    // A token cannot make tokens or manage clients.
    const byToken = await s.fetch('POST', '/api/clients', {
      as: { token },
      body: { name: 'sneaky' },
    });
    expect(byToken.status).toBe(403);
    // Expired.
    s.now.tick(90 * DAY);
    expect((await s.api('GET', '/api/brains', { token })).status).toBe(401);
    // Renewed by the owner: works again (from now).
    const session2 = await s.signIn();
    const renewed = await s.fetch('POST', `/api/clients/${made.body.client.id}/renew`, {
      as: { session: session2 },
      body: { expiresInDays: 365 },
    });
    expect(renewed.status).toBe(200);
    expect(renewed.body).toMatchObject({ status: 'active', expiresAt: s.now() + 365 * DAY });
    expect((await s.api('GET', '/api/brains', { token })).status).toBe(200);
    // Revoked.
    const revoked = await s.fetch('POST', `/api/clients/${made.body.client.id}/revoke`, {
      as: { session: session2 },
    });
    expect(revoked.body.status).toBe('revoked');
    expect((await s.api('GET', '/api/brains', { token })).status).toBe(401);
    const renewRevoked = await s.fetch('POST', `/api/clients/${made.body.client.id}/renew`, {
      as: { session: session2 },
      body: {},
    });
    expect(renewRevoked.status).toBe(409);
  });

  it('never lets a client extend itself', async () => {
    const s = await accountsServer();
    const session = await s.signIn();
    const token = await s.deviceToken(session, 'self-box');
    const me = (await s.fetch('GET', '/api/auth/me', { as: { token } })).body.client.id as string;
    const self = await s.fetch('POST', `/api/clients/${me}/renew`, {
      as: { token },
      body: { expiresInDays: 365 },
    });
    expect(self.status).toBe(403);
    expect(self.body.error.code).toBe('session-required');
    const list = await s.fetch('GET', '/api/clients', { as: { token } });
    expect(list.status).toBe(403);
    // A browser has no expiry to renew, and its session cannot renew its own client.
    const browser = (await s.fetch('GET', '/api/auth/me', { as: { session } })).body.client
      .id as string;
    const own = await s.fetch('POST', `/api/clients/${browser}/renew`, {
      as: { session },
      body: {},
    });
    expect(own.status).toBe(403);
    expect(own.body.error.code).toBe('self-renewal');
  });

  it('lists clients with last use and last change, renames them, and keeps other accounts out', async () => {
    const s = await accountsServer();
    const ada = await s.signIn(ADA, {
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0',
    });
    const token = await s.deviceToken(ada, 'lab-box');
    s.now.tick(120);
    const put = await s.fetch('PUT', '/api/brains/main/notes/memos/idea.md', {
      as: { token },
      body: { text: '# Idea\n\nA kettle that whistles in tune.\n', baseHash: null },
      headers: { 'x-somememos-protocol': '2' },
      address: '198.51.100.7',
    });
    expect(put.status).toBe(200);
    const list = await s.fetch('GET', '/api/clients', { as: { session: ada } });
    expect(list.status).toBe(200);
    const clients = list.body.clients as {
      id: string;
      kind: string;
      name: string;
      current: boolean;
    }[];
    expect(clients.map((c) => c.kind).sort()).toEqual(['browser', 'token']);
    const lab = list.body.clients.find((c: { kind: string }) => c.kind === 'token');
    expect(lab).toMatchObject({
      name: 'lab-box',
      status: 'active',
      lastUsedFrom: '198.51.100.7',
      lastChange: { at: s.now(), brain: 'main' },
    });
    expect(list.body.clients.find((c: { kind: string }) => c.kind === 'browser')).toMatchObject({
      name: 'Firefox on Linux',
      current: true,
      status: 'active',
    });
    const renamed = await s.fetch('POST', `/api/clients/${lab.id}/rename`, {
      as: { session: ada },
      body: { name: 'Lab box' },
    });
    expect(renamed.body.name).toBe('Lab box');

    const grace = await s.signIn(GRACE);
    const theirs = await s.fetch('GET', '/api/clients', { as: { session: grace } });
    expect(theirs.body.clients.some((c: { id: string }) => c.id === lab.id)).toBe(false);
    for (const action of ['rename', 'renew', 'revoke']) {
      const r = await s.fetch('POST', `/api/clients/${lab.id}/${action}`, {
        as: { session: grace },
        body: action === 'rename' ? { name: 'mine now' } : {},
      });
      expect(r.status, action).toBe(404);
      expect(r.body.error.code).toBe('client-not-found');
    }
    expect((await s.api('GET', '/api/brains', { token })).status).toBe(200);
  });
});
