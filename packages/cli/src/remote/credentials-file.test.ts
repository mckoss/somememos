// Client security review (docs/security-review-2026-11-29-clients.md),
// findings 6 and 7: how credentials.json and its folder are checked, and the
// lock around every change. The parallel case runs the one-file build in 30
// processes at once, as the reviewer did. Each test failed before the fix.
// Every token and host is invented.

import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, chownSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { tempDir } from '../brain/testing.js';
import { type HttpFake, fail, startHttpFake } from '../testing/http-fake.js';
import { STALE_LOCK_MS, configDir, withConfigLock } from './config-dir.js';
import {
  type StoredLogin,
  credentialsPath,
  saveLogin,
  storedLogin,
  storedLogins,
} from './credentials.js';

const TOKEN = 'smm_FILEtestTOKENaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const NOW = 1_800_000_000;
const POSIX = process.platform !== 'win32';
const ROOT = POSIX && process.getuid?.() === 0;

const login = (token = TOKEN): StoredLogin => ({
  token,
  clientId: 'c_x',
  clientName: 'Hermes',
  account: { id: 'acct-1', email: 'ada@example.com', name: null },
  expiresAt: NOW + 86_400,
  savedAt: NOW,
  checkedAt: NOW,
});

let tmp: ReturnType<typeof tempDir>;
beforeEach(() => {
  tmp = tempDir('somememos-credfile-');
});
afterEach(() => tmp.remove());

const env = (extra: Record<string, string> = {}) => ({
  HOME: tmp.dir,
  SOMEMEMOS_CONFIG_DIR: join(tmp.dir, 'config'),
  ...extra,
});

describe.skipIf(!POSIX)('finding 6: the file and its folder', () => {
  it('refuses a file others can read, says how to fix it, and never shows its content', () => {
    const path = saveLogin(env(), 'https://brain.example.com', login());
    chmodSync(path, 0o644);
    let message = '';
    try {
      storedLogin(env(), 'https://brain.example.com');
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain('can be read or written by other users (mode 0644)');
    expect(message).toContain(`chmod 600 ${path}`);
    expect(message).not.toContain(TOKEN);
    chmodSync(path, 0o600);
    expect(storedLogin(env(), 'https://brain.example.com')?.token).toBe(TOKEN);
  });

  it('refuses a symbolic link instead of following it', () => {
    const elsewhere = join(tmp.dir, 'elsewhere.json');
    writeFileSync(elsewhere, JSON.stringify({ servers: {} }), { mode: 0o600 });
    mkdirSync(join(tmp.dir, 'config'), { mode: 0o700 });
    symlinkSync(elsewhere, credentialsPath(env()));
    expect(() => storedLogin(env(), 'https://brain.example.com')).toThrow(/is a symbolic link/);
  });

  it('refuses a folder others can write, and one that belongs to someone else', () => {
    const dir = join(tmp.dir, 'config');
    mkdirSync(dir, { mode: 0o700 });
    chmodSync(dir, 0o777);
    expect(() => saveLogin(env(), 'https://brain.example.com', login())).toThrow(
      /can be written by other users \(mode 0777\).*chmod 700/,
    );
    expect(() => storedLogins(env())).toThrow(/can be written by other users/);
    chmodSync(dir, 0o755);
    saveLogin(env(), 'https://brain.example.com', login());
    if (ROOT) {
      chownSync(dir, 4242, 4242);
      expect(() => storedLogins(env())).toThrow(/belongs to another user/);
    }
  });

  it('needs an absolute SOMEMEMOS_CONFIG_DIR and ignores a relative XDG_CONFIG_HOME', () => {
    expect(() => configDir({ SOMEMEMOS_CONFIG_DIR: 'conf' })).toThrow(/must be an absolute path/);
    expect(configDir({ HOME: '/home/ada', XDG_CONFIG_HOME: 'conf' })).toBe(
      '/home/ada/.config/somememos',
    );
    expect(configDir({ HOME: '/home/ada', XDG_CONFIG_HOME: '/xdg' })).toBe('/xdg/somememos');
  });
});

describe('finding 7: the lock', () => {
  it('takes over a lock left by a crashed command', () => {
    const dir = join(tmp.dir, 'config');
    mkdirSync(dir, { mode: 0o700 });
    const lock = join(dir, '.lock');
    writeFileSync(lock, '99999\n');
    const old = new Date(Date.now() - STALE_LOCK_MS - 5_000);
    execFileSync('touch', ['-d', old.toISOString(), lock]);
    expect(withConfigLock(dir, () => 'ran')).toBe('ran');
  });
});

describe('finding 7: thirty logins at once keep every token', () => {
  let bin: string;
  let server: HttpFake;
  const built = tempDir('somememos-credfile-bin-');
  beforeAll(async () => {
    const pkgDir = join(import.meta.dirname, '..', '..');
    bin = join(built.dir, 'somememos.mjs');
    execFileSync(process.execPath, [join(pkgDir, 'scripts', 'bundle.mjs'), '--out', bin], {
      stdio: 'pipe',
    });
    // Every server path approves at the first poll, with a token of its own.
    server = await startHttpFake((request) => {
      const prefix = request.path.replace(/\/api\/auth\/device(\/token)?$/, '');
      if (request.path.endsWith('/api/auth/device')) {
        return {
          status: 200,
          body: {
            deviceCode: `device${prefix.replaceAll('/', '-')}`,
            userCode: 'BCDF-GHJK',
            verificationUri: `${server.url}${prefix}/auth/device`,
            verificationUriComplete: `${server.url}${prefix}/auth/device?code=BCDF-GHJK`,
            expiresIn: 600,
            interval: 1,
          },
        };
      }
      if (request.path.endsWith('/api/auth/device/token')) {
        return {
          status: 200,
          body: {
            token: `smm_parallel${prefix.replaceAll('/', '')}aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`,
            client: { id: 'c_x', name: `box ${prefix}`, expiresAt: null },
            account: { id: 'acct-1', email: 'ada@example.com', name: null },
          },
        };
      }
      return fail(404, 'not-found');
    });
  }, 120_000);
  afterAll(async () => {
    await server.close();
    built.remove();
  });

  it('stores all thirty', async () => {
    const e = env();
    const runs = Array.from(
      { length: 30 },
      (_, i) =>
        new Promise<number>((resolve) => {
          execFile(
            process.execPath,
            [bin, 'login', `${server.url}/s${i}`, '--json'],
            { env: { ...e, PATH: process.env.PATH ?? '' } },
            (error) => resolve(error ? Number(error.code ?? 1) : 0),
          );
        }),
    );
    expect(await Promise.all(runs)).toEqual(Array.from({ length: 30 }, () => 0));
    const stored = storedLogins(e);
    expect(Object.keys(stored)).toHaveLength(30);
    for (let i = 0; i < 30; i++) {
      expect(stored[`${server.url}/s${i}`]?.token).toBe(
        `smm_parallels${i}aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`,
      );
    }
  }, 120_000);
});
