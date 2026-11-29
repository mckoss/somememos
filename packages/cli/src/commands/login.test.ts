// `somememos login` and `logout`, the stored credential, the expiry warning
// and the messages for refused tokens, against a stand-in for the server's
// accounts routes behind `setFetchForTests` (no Postgres: these run on Node
// 22 in CI too). The real accounts-mode server is in
// ../remote/accounts-server.test.ts. Every person and machine is invented.

import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fakeContext, tempDir } from '../brain/testing.js';
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE, run } from '../index.js';
import { setFetchForTests } from '../remote/client.js';
import { credentialsPath, saveLogin, storedLogin } from '../remote/credentials.js';
import { EXIT_INTERRUPTED } from './login.js';

const SERVER = 'https://brain.example.com';
const TOKEN = 'smm_SECRETtokenAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const DEVICE_CODE = 'device-SECRET-code-0123456789';
const NOW = 1_800_000_000;
const DAY = 86_400;

type Poll =
  'pending' | 'slow-down' | 'approved' | 'access-denied' | 'expired-token' | 'invalid-grant';

interface Fake {
  mode: 'single' | 'accounts';
  polls: Poll[];
  /** What GET /api/auth/me says about TOKEN. */
  expiresAt: number | null;
  tokenValid: boolean;
  /** Answer for brain routes. */
  brainStatus: 401 | 403 | 200;
  requests: { method: string; path: string; auth: string | null; body: string | null }[];
}

let fake: Fake;
let tmp: ReturnType<typeof tempDir>;
const outputs: string[] = [];

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const fail = (status: number, code: string, message: string, extra: object = {}) =>
  json(status, { error: { code, message, ...extra } });

const fakeFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  const method = init?.method ?? 'GET';
  const headers = new Headers(init?.headers);
  const body = typeof init?.body === 'string' ? init.body : null;
  fake.requests.push({ method, path: url.pathname, auth: headers.get('authorization'), body });
  if (url.pathname === '/api/auth/device' && method === 'POST') {
    if (fake.mode === 'single') {
      return fail(404, 'single-user', 'this server runs for a single user');
    }
    return json(200, {
      deviceCode: DEVICE_CODE,
      userCode: 'BCDF-GHJK',
      verificationUri: `${SERVER}/auth/device`,
      verificationUriComplete: `${SERVER}/auth/device?code=BCDF-GHJK`,
      expiresIn: 600,
      interval: 5,
    });
  }
  if (url.pathname === '/api/auth/device/token' && method === 'POST') {
    const next = fake.polls.shift() ?? 'pending';
    if (next === 'approved') {
      return json(200, {
        token: TOKEN,
        client: {
          id: 'c_aaaaaaaaaaaaaaaaaaaaaaaaaa',
          name: 'Hermes on the Mac mini',
          kind: 'token',
          expiresAt: NOW + 90 * DAY,
        },
        account: { id: 'acct-1', email: 'ada@example.com', name: 'Ada Example' },
      });
    }
    if (next === 'pending') return fail(400, 'authorization-pending', 'waiting');
    if (next === 'slow-down') return fail(400, 'slow-down', 'slow down', { interval: 10 });
    return fail(400, next, next);
  }
  if (url.pathname === '/api/auth/me') {
    const signedIn = headers.get('authorization') === `Bearer ${TOKEN}` && fake.tokenValid;
    if (fake.mode === 'single') return json(200, { mode: 'single', signedIn: false });
    return json(200, {
      mode: 'accounts',
      signedIn,
      ...(signedIn
        ? {
            via: 'token',
            account: { id: 'acct-1', email: 'ada@example.com', name: 'Ada Example' },
            client: {
              id: 'c_aaaaaaaaaaaaaaaaaaaaaaaaaa',
              name: 'Hermes on the Mac mini',
              kind: 'token',
              expiresAt: fake.expiresAt,
            },
          }
        : {}),
    });
  }
  if (url.pathname.startsWith('/api/brains/main')) {
    if (fake.brainStatus === 401) {
      return fail(401, 'unauthorized', 'sign in, or send a valid client token as a bearer token');
    }
    if (fake.brainStatus === 403) {
      return fail(403, 'client-mismatch', 'that client id belongs to another client');
    }
    if (url.pathname === '/api/brains/main/log') return json(200, { changes: [] });
    return fail(404, 'not-found', 'no such route');
  }
  return fail(404, 'not-found', 'no such route');
};

beforeEach(() => {
  tmp = tempDir('somememos-login-');
  fake = {
    mode: 'accounts',
    polls: ['pending', 'approved'],
    expiresAt: NOW + 90 * DAY,
    tokenValid: true,
    brainStatus: 200,
    requests: [],
  };
  setFetchForTests(fakeFetch);
});
afterEach(() => {
  setFetchForTests(null);
  tmp.remove();
});

const env = (extra: Record<string, string | undefined> = {}) => ({
  HOME: tmp.dir,
  SOMEMEMOS_CONFIG_DIR: join(tmp.dir, 'config'),
  ...extra,
});

async function cli(
  args: string[],
  options: { env?: Record<string, string | undefined>; now?: number; signal?: AbortSignal } = {},
) {
  const slept: number[] = [];
  const io = fakeContext({ cwd: tmp.dir, env: env(options.env), now: options.now ?? NOW });
  const ctx = {
    ...io.ctx,
    sleep: async (ms: number, signal?: AbortSignal) => {
      slept.push(ms);
      if (signal?.aborted) throw signal.reason;
    },
    ...(options.signal ? { signal: options.signal } : {}),
  };
  const code = await run(args, ctx);
  const r = { code, stdout: io.stdout(), stderr: io.stderr(), slept };
  outputs.push(r.stdout, r.stderr);
  for (const t of [r.stdout, r.stderr]) {
    expect(t).not.toContain(TOKEN);
    expect(t).not.toContain(DEVICE_CODE);
  }
  return r;
}

describe('somememos login', () => {
  it('shows the code and address, waits, and stores the token owner-only', async () => {
    const r = await cli(['login', SERVER]);
    expect(r.code, r.stderr).toBe(EXIT_OK);
    expect(r.stdout).toContain(`${SERVER}/auth/device?code=BCDF-GHJK`);
    expect(r.stdout).toContain('type the code BCDF-GHJK');
    expect(r.stdout).toContain(
      'approved: this machine is the client "Hermes on the Mac mini" of ada@example.com',
    );
    expect(r.slept).toEqual([5000, 5000]);
    const start = fake.requests.find((q) => q.path === '/api/auth/device');
    expect(JSON.parse(start?.body ?? '{}')).toHaveProperty('machine');
    expect(start?.auth).toBeNull();
    const path = credentialsPath(env());
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(tmp.dir, 'config')).mode & 0o777).toBe(0o700);
    const login = storedLogin(env(), SERVER);
    expect(login).toMatchObject({
      token: TOKEN,
      clientName: 'Hermes on the Mac mini',
      account: { email: 'ada@example.com' },
      expiresAt: NOW + 90 * DAY,
    });
  });

  it('honours slow-down, and prints JSON progress without the token', async () => {
    fake.polls = ['pending', 'slow-down', 'pending', 'approved'];
    const r = await cli(['login', SERVER, '--json']);
    expect(r.code, r.stderr).toBe(EXIT_OK);
    expect(r.slept).toEqual([5000, 5000, 10000, 10000]);
    const lines = r.stdout
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines.map((l) => l.status)).toEqual(['waiting', 'approved']);
    expect(lines[0]).toMatchObject({ userCode: 'BCDF-GHJK', expiresIn: 600 });
    expect(lines[0]).not.toHaveProperty('deviceCode');
    expect(lines[1]).toMatchObject({
      server: SERVER,
      account: { email: 'ada@example.com' },
      client: { name: 'Hermes on the Mac mini', expiresAt: NOW + 90 * DAY },
    });
  });

  it('reports a refusal, an expired code and an unknown code, storing nothing', async () => {
    for (const [poll, words, status] of [
      ['access-denied', 'the owner refused this machine', 'refused'],
      ['expired-token', 'expired before it was approved', 'expired'],
      ['invalid-grant', 'no longer knows this login', 'invalid'],
    ] as const) {
      fake.polls = ['pending', poll];
      const r = await cli(['login', SERVER, '--json']);
      expect(r.code).toBe(EXIT_FAILURE);
      expect(r.stderr).toContain(words);
      expect(JSON.parse(r.stdout.trim().split('\n').at(-1) as string)).toEqual({
        status,
        server: SERVER,
      });
      expect(storedLogin(env(), SERVER)).toBeNull();
    }
  });

  it('says how to use a single-user server', async () => {
    fake.mode = 'single';
    const r = await cli(['login', SERVER]);
    expect(r.code).toBe(EXIT_FAILURE);
    expect(r.stderr).toContain('runs in single-user mode');
    expect(r.stderr).toContain('set SOMEMEMOS_TOKEN');
  });

  it('refuses plain http to another host, and says when the server is unreachable', async () => {
    const http = await cli(['login', 'http://brain.example.com']);
    expect(http.code).toBe(EXIT_FAILURE);
    expect(http.stderr).toContain('refusing to send the token');
    expect(fake.requests).toHaveLength(0);
    setFetchForTests(async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    });
    const down = await cli(['login', SERVER]);
    expect(down.code).toBe(EXIT_FAILURE);
    expect(down.stderr).toContain('cannot reach the server at brain.example.com (ECONNREFUSED)');
  });

  it('stops cleanly on Ctrl-C', async () => {
    fake.polls = [];
    const controller = new AbortController();
    setFetchForTests(async (input, init) => {
      const response = await fakeFetch(input, init);
      if (String(input).endsWith('/device/token')) controller.abort(new Error('interrupted'));
      return response;
    });
    const r = await cli(['login', SERVER, '--json'], { signal: controller.signal });
    expect(r.code).toBe(EXIT_INTERRUPTED);
    expect(r.stderr).toContain('stopped waiting; nothing was stored');
    expect(JSON.parse(r.stdout.trim().split('\n').at(-1) as string)).toEqual({
      status: 'cancelled',
      server: SERVER,
    });
    expect(storedLogin(env(), SERVER)).toBeNull();
  });

  it('takes the server from SOMEMEMOS_SERVER, and needs one', async () => {
    const r = await cli(['login'], { env: { SOMEMEMOS_SERVER: SERVER } });
    expect(r.code, r.stderr).toBe(EXIT_OK);
    expect(storedLogin(env(), SERVER)).not.toBeNull();
    expect((await cli(['login'])).code).toBe(EXIT_USAGE);
  });

  it('warns that SOMEMEMOS_TOKEN takes precedence', async () => {
    const r = await cli(['login', SERVER], {
      env: { SOMEMEMOS_TOKEN: 'tok-other-0123456789abcdef' },
    });
    expect(r.code).toBe(EXIT_OK);
    expect(r.stderr).toContain('SOMEMEMOS_TOKEN is set here');
  });
});

describe('somememos logout', () => {
  it('removes the stored token and says who can revoke it', async () => {
    await cli(['login', SERVER]);
    const r = await cli(['logout', SERVER]);
    expect(r.code).toBe(EXIT_OK);
    expect(r.stdout).toContain("removed this machine's token for brain.example.com");
    expect(r.stdout).toContain('revokes the client "Hermes on the Mac mini" on the Clients page');
    expect(storedLogin(env(), SERVER)).toBeNull();
    expect(readFileSync(credentialsPath(env()), 'utf8')).not.toContain(TOKEN);
    expect((await cli(['logout', SERVER])).stdout).toContain('nothing changed');
  });
});

describe('using a stored token', () => {
  const remoteEnv = { SOMEMEMOS_SERVER: SERVER, SOMEMEMOS_BRAIN_ID: 'main' };
  const store = (expiresAt: number, checkedAt = NOW) =>
    saveLogin(env(), SERVER, {
      token: TOKEN,
      clientId: 'c_aaaaaaaaaaaaaaaaaaaaaaaaaa',
      clientName: 'Hermes on the Mac mini',
      account: { id: 'acct-1', email: 'ada@example.com', name: 'Ada Example' },
      expiresAt,
      savedAt: NOW - 80 * DAY,
      checkedAt,
    });

  it('sends it as the bearer token in environment-only remote mode', async () => {
    store(NOW + 60 * DAY);
    const r = await cli(['log', '--json'], { env: remoteEnv });
    expect(r.code, r.stderr).toBe(EXIT_OK);
    const log = fake.requests.find((q) => q.path === '/api/brains/main/log');
    expect(log?.auth).toBe(`Bearer ${TOKEN}`);
    expect(r.stderr).toBe('');
    expect(fake.requests.some((q) => q.path === '/api/auth/me')).toBe(false);
  });

  it('warns once in the last 14 days, after asking the server whether it was renewed', async () => {
    store(NOW + 5 * DAY, NOW - 2 * DAY);
    fake.expiresAt = NOW + 5 * DAY;
    const r = await cli(['log', '--json'], { env: remoteEnv });
    expect(r.code, r.stderr).toBe(EXIT_OK);
    expect(r.stdout.trim()).toBe(JSON.stringify({ changes: [] }, null, 2));
    const warnings = r.stderr.split('\n').filter((l) => l.includes('expires on'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('in 5 days');
    expect(warnings[0]).toContain('renews it on the Clients page');

    // Renewed by the owner: the next check (an hour later) learns it, and stops warning.
    fake.expiresAt = NOW + 90 * DAY;
    const later = await cli(['log'], { env: remoteEnv, now: NOW + 2 * 3600 });
    expect(later.stderr).not.toContain('expires on');
    expect(storedLogin(env(), SERVER)?.expiresAt).toBe(NOW + 90 * DAY);
  });

  it('warns for a client token from SOMEMEMOS_TOKEN too, asking the server at most daily', async () => {
    fake.expiresAt = NOW + 3 * DAY;
    const tokenEnv = { ...remoteEnv, SOMEMEMOS_TOKEN: TOKEN };
    const r = await cli(['log'], { env: tokenEnv });
    expect(r.stderr).toContain('expires on');
    const asked = fake.requests.filter((q) => q.path === '/api/auth/me').length;
    expect(asked).toBe(1);
    await cli(['log'], { env: tokenEnv, now: NOW + 60 });
    expect(fake.requests.filter((q) => q.path === '/api/auth/me').length).toBe(1);
    expect(readFileSync(credentialsPath(env()), 'utf8')).not.toContain(TOKEN);
  });

  it('an expired or revoked token says to log in again', async () => {
    store(NOW + 60 * DAY);
    fake.brainStatus = 401;
    const r = await cli(['log'], { env: remoteEnv });
    expect(r.code).toBe(EXIT_FAILURE);
    expect(r.stderr).toContain("the server no longer accepts this machine's token");
    expect(r.stderr).toContain(`run 'somememos login ${SERVER}'`);
    expect(r.stderr).toContain('owner approves');
    expect(r.stderr.trim().split('\n')).toHaveLength(1);
  });

  it('a copy id that belongs to another client explains what to do', async () => {
    store(NOW + 60 * DAY);
    fake.brainStatus = 403;
    const r = await cli(['log'], { env: { ...remoteEnv, SOMEMEMOS_CLIENT_ID: 'hermes-agent' } });
    expect(r.code).toBe(EXIT_FAILURE);
    expect(r.stderr).toContain("refused this copy's client id hermes-agent");
    expect(r.stderr).toContain('revoke the old client on the Clients page');
  });

  it('never prints the token or the device code', () => {
    for (const t of outputs) {
      expect(t).not.toContain(TOKEN);
      expect(t).not.toContain(DEVICE_CODE);
    }
  });
});
