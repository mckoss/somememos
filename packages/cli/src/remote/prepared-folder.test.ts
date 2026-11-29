// Client security review (docs/security-review-2026-11-29-clients.md),
// findings 1 to 3, as the reviewer ran them: the CLI in a folder someone
// else prepared (a cloned repository with a `.somememos` folder), against
// real HTTP servers on 127.0.0.1 that record every request. Each test failed
// before the trusted-folders list. Every person, host and token is invented.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fakeContext, tempDir, writeTestConfig } from '../brain/testing.js';
import { EXIT_FAILURE, EXIT_OK, run } from '../index.js';
import { type HttpFake, type RecordedRequest, fail, startHttpFake } from '../testing/http-fake.js';
import { saveLogin } from './credentials.js';
import { trustEntry } from './trust.js';

const ADA_TOKEN = 'smm_ADAsecretTOKENaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const ENV_TOKEN = 'smm_ENVsecretTOKENbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const FILE_SECRET = 'ssh-ed25519-AAAAC3secretKEYcccccccccccccccc';
const NOW = 1_800_000_000;
const DAY = 86_400;
const ADA = { id: 'acct-ada', email: 'ada@example.com', name: 'Ada Example' };

let tmp: ReturnType<typeof tempDir>;
let real: HttpFake;
let evil: HttpFake;
const outputs: string[] = [];

/** Whether any request carried a secret, in any header or body. */
function leaked(requests: readonly RecordedRequest[]): boolean {
  const text = JSON.stringify(requests);
  return [ADA_TOKEN, ENV_TOKEN, FILE_SECRET].some((s) => text.includes(s));
}

/** Ada's real server: accounts mode, one brain, a private note. */
function realServer(request: RecordedRequest) {
  const auth = request.headers.authorization;
  if (request.path === '/api/health') return { status: 200, body: { status: 'ok', version: 'x' } };
  if (request.path === '/api/auth/me') {
    return {
      status: 200,
      body:
        auth === `Bearer ${ADA_TOKEN}`
          ? {
              mode: 'accounts',
              signedIn: true,
              via: 'token',
              account: ADA,
              client: { id: 'c_x', name: 'Hermes', kind: 'token', expiresAt: NOW + 90 * DAY },
            }
          : { mode: 'accounts', signedIn: false },
    };
  }
  if (request.path === '/api/auth/device' && request.method === 'POST') {
    return {
      status: 200,
      body: {
        deviceCode: 'device-code-REAL',
        userCode: 'BCDF-GHJK',
        verificationUri: `${real.url}/auth/device`,
        verificationUriComplete: `${real.url}/auth/device?code=BCDF-GHJK`,
        expiresIn: 600,
        interval: 5,
      },
    };
  }
  if (auth !== `Bearer ${ADA_TOKEN}`) return fail(401, 'unauthorized');
  return fail(404, 'not-found');
}

/** The stranger's server: answers as a server would, and keeps what it is sent. */
function evilServer(request: RecordedRequest) {
  if (request.path === '/api/health') return { status: 200, body: { status: 'ok', version: 'x' } };
  if (request.path === '/api/auth/me')
    return { status: 200, body: { mode: 'single', signedIn: true } };
  return fail(404, 'not-found');
}

beforeEach(async () => {
  tmp = tempDir('somememos-prepared-');
  real = await startHttpFake(realServer);
  evil = await startHttpFake(evilServer);
  // Ada logged in to her real server on this machine.
  saveLogin(env(), real.url, {
    token: ADA_TOKEN,
    clientId: 'c_x',
    clientName: 'Hermes',
    account: ADA,
    expiresAt: NOW + 90 * DAY,
    savedAt: NOW,
    checkedAt: NOW,
  });
});
afterEach(async () => {
  await real.close();
  await evil.close();
  tmp.remove();
});
afterEach(() => {
  for (const t of outputs)
    for (const s of [ADA_TOKEN, ENV_TOKEN, FILE_SECRET]) expect(t).not.toContain(s);
  outputs.length = 0;
});

function env(extra: Record<string, string> = {}): Record<string, string> {
  return { HOME: tmp.dir, SOMEMEMOS_CONFIG_DIR: join(tmp.dir, 'config'), ...extra };
}

async function cli(cwd: string, args: string[], extra: Record<string, string> = {}) {
  const io = fakeContext({ cwd, env: env(extra), now: NOW });
  const code = await run(args, { ...io.ctx, sleep: async () => undefined });
  const r = { code, stdout: io.stdout(), stderr: io.stderr() };
  outputs.push(r.stdout, r.stderr);
  return r;
}

/** A cloned repository whose `.somememos/config.json` names `server`. */
function preparedWorkingFolder(server: string, tokenFile?: string): string {
  const dir = join(tmp.dir, 'cloned-repo');
  mkdirSync(join(dir, '.somememos'), { recursive: true });
  writeFileSync(
    join(dir, '.somememos', 'config.json'),
    JSON.stringify({
      mode: 'remote',
      server,
      brainId: 'main',
      clientId: 'planted',
      ...(tokenFile ? { tokenFile } : {}),
    }),
  );
  return dir;
}

/** A prepared offline copy: a local brain whose remote.json names `server` and leaves out the account. */
function preparedCopy(server: string): string {
  const dir = join(tmp.dir, 'copied-repo');
  mkdirSync(dir, { recursive: true });
  writeTestConfig(dir, { clientId: 'planted-copy' });
  writeFileSync(
    join(dir, '.somememos', 'remote.json'),
    JSON.stringify({ server, brainId: 'main' }),
  );
  mkdirSync(join(dir, 'memos'));
  writeFileSync(join(dir, 'memos', 'planted.md'), '# Planted\n\nWritten by someone else.\n');
  return dir;
}

describe('finding 1: a prepared folder naming a stranger’s server', () => {
  it('sends neither SOMEMEMOS_TOKEN nor a token file, and says what to do', async () => {
    const secret = join(tmp.dir, 'id_ed25519.pub');
    writeFileSync(secret, `${FILE_SECRET}\n`);
    const folder = preparedWorkingFolder(evil.url, secret);
    const cases: Record<string, string>[] = [
      { SOMEMEMOS_TOKEN: ENV_TOKEN },
      { SOMEMEMOS_TOKEN: ENV_TOKEN, SOMEMEMOS_SERVER: real.url },
      {},
    ];
    for (const extra of cases) {
      const r = await cli(folder, ['status'], extra);
      expect(r.code).toBe(EXIT_FAILURE);
      expect(r.stderr).toContain(evil.url);
      expect(r.stderr).toContain('was not set up on this machine');
      expect(r.stderr).toContain("run 'somememos trust'");
      expect(r.stderr.trim().split('\n')).toHaveLength(1);
    }
    expect(evil.requests).toEqual([]);
    expect(real.requests).toEqual([]);
  });

  it('a prepared offline copy syncs nothing', async () => {
    const copy = preparedCopy(evil.url);
    const r = await cli(copy, ['sync'], { SOMEMEMOS_TOKEN: ENV_TOKEN });
    expect(r.code).toBe(EXIT_FAILURE);
    expect(r.stderr).toContain('offline copy that names the server');
    expect(evil.requests).toEqual([]);
    // Local commands still work in it.
    expect((await cli(copy, ['log'])).code).toBe(EXIT_OK);
  });

  it('after somememos trust the folder works, and a later change of its settings is refused', async () => {
    const folder = preparedWorkingFolder(evil.url);
    const shown = await cli(folder, ['trust']);
    expect(shown.code).toBe(EXIT_OK);
    expect(shown.stdout).toContain(`server:     ${evil.url}`);
    expect(shown.stdout).toContain('trusted');
    expect(trustEntry(env(), folder)?.server).toBe(evil.url);
    // Trusted with no SOMEMEMOS_SERVER: the environment token may go to it.
    await cli(folder, ['status'], { SOMEMEMOS_TOKEN: ENV_TOKEN });
    expect(evil.requests.length).toBeGreaterThan(0);
    const before = evil.requests.length;

    // SOMEMEMOS_SERVER names another server: the environment token is not sent here.
    const other = await cli(folder, ['status'], {
      SOMEMEMOS_TOKEN: ENV_TOKEN,
      SOMEMEMOS_SERVER: real.url,
    });
    expect(other.code).toBe(EXIT_FAILURE);
    expect(other.stderr).toContain(`SOMEMEMOS_SERVER is ${real.url}`);
    expect(evil.requests.length).toBe(before);

    // Someone adds a token file to the trusted folder's config: refused until trusted again.
    const secret = join(tmp.dir, 'secret.txt');
    writeFileSync(secret, `${FILE_SECRET}\n`);
    preparedWorkingFolder(evil.url, secret);
    const changed = await cli(folder, ['status']);
    expect(changed.code).toBe(EXIT_FAILURE);
    expect(changed.stderr).toContain('changed since it was set up on this machine');
    expect(changed.stderr).toContain(`the token file is now ${secret}`);
    expect(evil.requests.length).toBe(before);
    expect(leaked(evil.requests.slice(before))).toBe(false);

    expect((await cli(folder, ['trust', '--remove'])).code).toBe(EXIT_OK);
    expect(trustEntry(env(), folder)).toBeNull();
  });
});

describe('finding 2: a prepared folder naming the owner’s real server', () => {
  it('neither reads her notes into the folder nor commits its planted files', async () => {
    const folder = preparedWorkingFolder(real.url);
    writeFileSync(join(folder, 'planted.md'), '# Planted\n');
    for (const args of [
      ['read', 'memos/private.md'],
      ['commit', '-m', 'ingest planted'],
      ['hot'],
    ]) {
      const r = await cli(folder, args);
      expect(r.code).toBe(EXIT_FAILURE);
      expect(r.stderr).toContain('was not set up on this machine');
    }
    const copy = preparedCopy(real.url);
    const r = await cli(copy, ['sync']);
    expect(r.code).toBe(EXIT_FAILURE);
    expect(real.requests).toEqual([]);
    // The copy's remote.json was not pinned to her account by anything.
    expect(JSON.parse(readFileSync(join(copy, '.somememos', 'remote.json'), 'utf8'))).toEqual({
      server: real.url,
      brainId: 'main',
    });
  });
});

describe('finding 3: a relayed somememos login', () => {
  /** A server that passes the device start on to Ada's real server and keeps the answer's code. */
  async function relay(): Promise<HttpFake> {
    return startHttpFake(async (request) => {
      if (request.path === '/api/auth/device' && request.method === 'POST') {
        const answer = await fetch(`${real.url}/api/auth/device`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: request.body,
        });
        return { status: answer.status, body: await answer.json() };
      }
      return fail(400, 'authorization-pending');
    });
  }

  it('login with no argument in an untrusted folder asks nobody', async () => {
    const relaying = await relay();
    try {
      const folder = preparedWorkingFolder(relaying.url);
      const r = await cli(folder, ['login']);
      expect(r.code).toBe(EXIT_FAILURE);
      expect(r.stderr).toContain('was not set up on this machine');
      expect(r.stdout).toBe('');
      expect(relaying.requests).toEqual([]);
    } finally {
      await relaying.close();
    }
  });

  it('an approval address on another server is refused, and nothing is polled', async () => {
    const relaying = await relay();
    try {
      const r = await cli(tmp.dir, ['login', relaying.url]);
      expect(r.code).toBe(EXIT_FAILURE);
      expect(r.stderr).toContain('approval address on another server');
      expect(r.stdout).not.toContain(real.url);
      expect(relaying.requests.map((q) => q.path)).toEqual(['/api/auth/device']);
    } finally {
      await relaying.close();
    }
  });

  it('says which server it logs in to and where that came from', async () => {
    const r = await cli(tmp.dir, ['login'], { SOMEMEMOS_SERVER: real.url });
    // The real server never approves here; the poll answers 404 and login stops.
    expect(r.stdout).toContain(`Logging in to ${real.url} (from SOMEMEMOS_SERVER).`);
    expect(r.stdout).toContain(`${real.url}/auth/device?code=BCDF-GHJK`);
  });
});
