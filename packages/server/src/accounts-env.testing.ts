// Test helpers for accounts mode (test-only): an app in accounts mode on a
// fresh schema, signed in through the stub issuer (./oidc-stub.testing.ts),
// and requests carrying a session cookie or a client token. Every person is
// invented.

import { afterAll } from 'vitest';
import { FailureLimiter } from './auth.js';
import { DEFAULT_LIMITS, type Limits, type ServerConfig } from './config.js';
import { createApp, type App } from './http.js';
import { type StubIssuer, type StubUser, startStubIssuer } from './oidc-stub.testing.js';
import {
  type Clock,
  TEST_ROLES,
  clock,
  serverConfig,
  tempDir,
  testPool,
} from './test-env.testing.js';

/** The origin test requests use: plain-http localhost, so cookies carry no `Secure`. */
export const ORIGIN = 'http://localhost:4173';

export const ADA: StubUser = {
  sub: '110000000000000000001',
  email: 'ada@example.com',
  name: 'Ada Example',
};
export const GRACE: StubUser = {
  sub: '110000000000000000002',
  email: 'grace@example.com',
  name: 'Grace Example',
};

const issuers: StubIssuer[] = [];
afterAll(async () => {
  for (const i of issuers.splice(0)) await i.close();
});

export interface Reply {
  readonly status: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- JSON of any route, checked by each test
  readonly body: any;
  readonly text: string;
  readonly headers: Headers;
}

/** How a request authenticates: a session cookie, a client token, or nothing. */
export type Credential = { session: string } | { token: string } | null;

export interface AccountsServer {
  readonly app: App;
  readonly issuer: StubIssuer;
  readonly now: Clock;
  readonly dataDir: string;
  readonly pool: Awaited<ReturnType<typeof testPool>>;
  /** Any request through the app (`path` from the site root). */
  fetch(
    method: string,
    path: string,
    options?: {
      as?: Credential;
      body?: unknown;
      form?: Record<string, string>;
      headers?: Record<string, string>;
      address?: string;
    },
  ): Promise<Reply>;
  /** A JSON API request (protocol header added for /api/brains). */
  api(
    method: string,
    path: string,
    as: Credential,
    body?: unknown,
    headers?: Record<string, string>,
  ): Promise<Reply>;
  /** Signs `user` in through the stub issuer; the session cookie's value. */
  signIn(user?: StubUser, options?: { userAgent?: string; returnTo?: string }): Promise<string>;
  /** The whole sign-in, step by step, for tests that tamper with it. */
  startSignIn(returnTo?: string): Promise<{ location: string; signInCookie: string }>;
  /** Follows the issuer's redirect to the callback address it gives. */
  authorize(location: string): Promise<string>;
  /** Approves a device for `session` and returns the token the CLI receives. */
  deviceToken(session: string, machine?: string, days?: number): Promise<string>;
}

/** The value of cookie `name` in a response's `Set-Cookie` headers, or null. */
export function setCookie(headers: Headers, name: string): string | null {
  for (const line of headers.getSetCookie()) {
    const [pair] = line.split(';');
    const i = (pair as string).indexOf('=');
    if ((pair as string).slice(0, i) === name) return (pair as string).slice(i + 1);
  }
  return null;
}

export async function accountsServer(
  options: {
    now?: Clock;
    allowedEmails?: readonly string[] | null;
    ownerEmail?: string | null;
    limits?: Partial<Limits>;
    config?: Partial<ServerConfig>;
    pool?: Awaited<ReturnType<typeof testPool>>;
    dataDir?: string;
    log?: Partial<Pick<Console, 'error' | 'info' | 'warn'>>;
  } = {},
): Promise<AccountsServer> {
  const issuer = await startStubIssuer();
  issuers.push(issuer);
  const pool = options.pool ?? (await testPool());
  const dataDir = options.dataDir ?? tempDir();
  const now = options.now ?? clock(Math.floor(Date.now() / 1000));
  const app = createApp({
    config: {
      ...serverConfig(dataDir),
      mode: 'accounts',
      oidc: { issuer: issuer.url, clientId: issuer.clientId, clientSecret: issuer.clientSecret },
      allowedEmails: options.allowedEmails ?? null,
      ownerEmail: options.ownerEmail ?? null,
      limits: {
        ...DEFAULT_LIMITS,
        requestsPerMinute: 100_000,
        authRequestsPerMinute: 100_000,
        ...options.limits,
      },
      ...options.config,
    },
    pool,
    now,
    limiter: new FailureLimiter({ perAddress: 10_000, total: 100_000 }),
    log: { error: () => undefined, info: () => undefined, warn: () => undefined, ...options.log },
  });
  await app.start();

  const fetchApp: AccountsServer['fetch'] = async (method, path, o = {}) => {
    const headers: Record<string, string> = { ...(o.headers ?? {}) };
    const as = o.as ?? null;
    if (as && 'token' in as) headers.authorization = `Bearer ${as.token}`;
    if (as && 'session' in as) {
      headers.cookie = [headers.cookie, `somememos_session=${as.session}`]
        .filter(Boolean)
        .join('; ');
      if (method !== 'GET' && method !== 'HEAD' && !('origin' in headers)) headers.origin = ORIGIN;
    }
    let body: string | undefined;
    if (o.body !== undefined) {
      headers['content-type'] ??= 'application/json';
      body = JSON.stringify(o.body);
    } else if (o.form !== undefined) {
      headers['content-type'] = 'application/x-www-form-urlencoded';
      body = new URLSearchParams(o.form).toString();
    }
    const response = await app.handle(
      new Request(`${ORIGIN}${path}`, { method, headers, ...(body !== undefined ? { body } : {}) }),
      { clientAddress: o.address ?? '127.0.0.1' },
    );
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null; // an HTML page
    }
    return { status: response.status, body: parsed, text, headers: response.headers };
  };

  const startSignIn = async (returnTo?: string) => {
    const r = await fetchApp(
      'GET',
      `/auth/google${returnTo ? `?return=${encodeURIComponent(returnTo)}` : ''}`,
    );
    if (r.status !== 302) throw new Error(`sign-in start: ${r.status} ${r.text}`);
    return {
      location: r.headers.get('location') as string,
      signInCookie: setCookie(r.headers, 'somememos_signin') as string,
    };
  };
  const authorize = async (location: string) => {
    const r = await fetch(location, { redirect: 'manual' });
    if (r.status !== 302) throw new Error(`stub authorize: ${r.status} ${await r.text()}`);
    return r.headers.get('location') as string;
  };
  const server: AccountsServer = {
    app,
    issuer,
    now,
    dataDir,
    pool,
    fetch: fetchApp,
    api: (method, path, as, body, headers = {}) =>
      fetchApp(method, path, {
        as,
        ...(body !== undefined ? { body } : {}),
        headers: {
          ...(path.startsWith('/api/brains') ? { 'x-somememos-protocol': '2' } : {}),
          ...headers,
        },
      }),
    startSignIn,
    authorize,
    async signIn(user = ADA, o = {}) {
      issuer.user = user;
      const { location, signInCookie } = await startSignIn(o.returnTo);
      const callback = new URL(await authorize(location));
      const r = await fetchApp('GET', `${callback.pathname}${callback.search}`, {
        headers: {
          cookie: `somememos_signin=${signInCookie}`,
          ...(o.userAgent ? { 'user-agent': o.userAgent } : {}),
        },
      });
      const session = setCookie(r.headers, 'somememos_session');
      if (r.status !== 303 || !session) throw new Error(`sign-in callback: ${r.status} ${r.text}`);
      return session;
    },
    async deviceToken(session, machine = 'build-box', days = 90) {
      const start = await fetchApp('POST', '/api/auth/device', { body: { machine } });
      if (start.status !== 200) throw new Error(`device start: ${start.status} ${start.text}`);
      const page = await fetchApp('GET', `/auth/device?code=${start.body.userCode}`, {
        as: { session },
      });
      if (page.status !== 200) throw new Error(`device page: ${page.status}`);
      const decided = await fetchApp('POST', '/auth/device', {
        as: { session },
        form: { code: start.body.userCode, decision: 'approve', name: machine, days: String(days) },
      });
      if (decided.status !== 200)
        throw new Error(`device approve: ${decided.status} ${decided.text}`);
      const poll = await fetchApp('POST', '/api/auth/device/token', {
        body: { deviceCode: start.body.deviceCode },
      });
      if (poll.status !== 200) throw new Error(`device token: ${poll.status} ${poll.text}`);
      return poll.body.token as string;
    },
  };
  return server;
}

/** The test roles, for brains created in accounts mode. */
export const ACCOUNT_ROLES = TEST_ROLES;
