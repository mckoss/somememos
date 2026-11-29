// Where `somememos login` keeps this machine's client tokens (PLAN.md
// section 8, "Sign-in and client tokens"): one file for the user, outside
// every brain and working folder, readable by the owner only.
//
//   $SOMEMEMOS_CONFIG_DIR, else $XDG_CONFIG_HOME/somememos, else
//   ~/.config/somememos; the file is credentials.json (mode 0600, in a
//   folder of mode 0700).
//
// It maps each server (its normalized URL) to the token the owner approved
// for it, the client the token belongs to and when it expires. The file
// also keeps `tokenStatus`: for a token given in SOMEMEMOS_TOKEN or a token
// file, its expiry as the server last reported it, keyed by a hash of the
// server and the token (never the token itself), so that the expiry warning
// does not cost a request on every command.
//
// Nothing here prints a token; errors name the file, never its content.

import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { CommandError } from '../brain/output.js';

type Env = Readonly<Record<string, string | undefined>>;

export const CREDENTIALS_FILE = 'credentials.json';

/** The account a token reaches, as the server described it at login. */
export interface LoginAccount {
  readonly id: string;
  readonly email: string;
  readonly name: string | null;
}

/** One server's stored login. */
export interface StoredLogin {
  /** The client token (`smm_…`). Never printed. */
  readonly token: string;
  /** The client the token belongs to (`c_…`) and its name on the Clients page. */
  readonly clientId: string;
  readonly clientName: string;
  readonly account: LoginAccount;
  /** Unix seconds; null when the server gave none. */
  readonly expiresAt: number | null;
  /** When the login was stored, and when the expiry was last confirmed with the server. */
  readonly savedAt: number;
  readonly checkedAt: number;
}

/** What the server last said about a token from the environment or a token file. */
export interface TokenStatus {
  readonly mode: 'single' | 'accounts';
  readonly expiresAt: number | null;
  readonly clientName: string | null;
  readonly checkedAt: number;
}

interface CredentialsFile {
  servers: Record<string, StoredLogin>;
  tokenStatus: Record<string, TokenStatus>;
}

/** The folder of the credentials file. */
export function credentialsDir(env: Env): string {
  if (env.SOMEMEMOS_CONFIG_DIR) return resolve(env.SOMEMEMOS_CONFIG_DIR);
  if (env.XDG_CONFIG_HOME) return join(resolve(env.XDG_CONFIG_HOME), 'somememos');
  return join(env.HOME || homedir(), '.config', 'somememos');
}

export function credentialsPath(env: Env): string {
  return join(credentialsDir(env), CREDENTIALS_FILE);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validLogin(value: unknown): value is StoredLogin {
  if (!isObject(value)) return false;
  const account = value.account;
  return (
    typeof value.token === 'string' &&
    value.token !== '' &&
    !/\s/.test(value.token) &&
    typeof value.clientId === 'string' &&
    typeof value.clientName === 'string' &&
    isObject(account) &&
    typeof account.id === 'string' &&
    typeof account.email === 'string' &&
    (value.expiresAt === null || typeof value.expiresAt === 'number') &&
    typeof value.savedAt === 'number' &&
    typeof value.checkedAt === 'number'
  );
}

function read(env: Env): CredentialsFile {
  const path = credentialsPath(env);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { servers: {}, tokenStatus: {} };
    throw new CommandError(
      `cannot read ${path}: ${(error as NodeJS.ErrnoException).code ?? 'error'}`,
    );
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // Never echo the parser's message: it may quote the file, and the file holds tokens.
    throw new CommandError(`${path} is not valid JSON; delete it and run 'somememos login' again`);
  }
  const servers: Record<string, StoredLogin> = {};
  const tokenStatus: Record<string, TokenStatus> = {};
  if (isObject(value) && isObject(value.servers)) {
    for (const [server, login] of Object.entries(value.servers)) {
      if (validLogin(login)) servers[server] = login;
    }
  }
  if (isObject(value) && isObject(value.tokenStatus)) {
    for (const [key, s] of Object.entries(value.tokenStatus)) {
      if (
        isObject(s) &&
        (s.mode === 'single' || s.mode === 'accounts') &&
        (s.expiresAt === null || typeof s.expiresAt === 'number') &&
        typeof s.checkedAt === 'number'
      ) {
        tokenStatus[key] = {
          mode: s.mode,
          expiresAt: s.expiresAt,
          clientName: typeof s.clientName === 'string' ? s.clientName : null,
          checkedAt: s.checkedAt,
        };
      }
    }
  }
  return { servers, tokenStatus };
}

/** Writes the file atomically, readable and writable by the owner only. */
function write(env: Env, file: CredentialsFile): string {
  const path = credentialsPath(env);
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // A folder we cannot chmod (not ours): the file itself is still 0600.
  }
  const tmp = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw new CommandError(
      `cannot write ${path}: ${(error as NodeJS.ErrnoException).code ?? 'error'}`,
    );
  }
  return path;
}

/** The stored login for `server` (a normalized URL), or null. */
export function storedLogin(env: Env, server: string): StoredLogin | null {
  return read(env).servers[server] ?? null;
}

/** Every stored login, by server. */
export function storedLogins(env: Env): Readonly<Record<string, StoredLogin>> {
  return read(env).servers;
}

/** Stores (or replaces) the login for `server`; returns the file's path. */
export function saveLogin(env: Env, server: string, login: StoredLogin): string {
  const file = read(env);
  file.servers[server] = login;
  return write(env, file);
}

/** Updates a stored login's expiry after the server confirmed it (no-op when the token changed meanwhile). */
export function updateLoginExpiry(
  env: Env,
  server: string,
  token: string,
  expiresAt: number | null,
  clientName: string,
  checkedAt: number,
): void {
  const file = read(env);
  const login = file.servers[server];
  if (!login || login.token !== token) return;
  file.servers[server] = { ...login, expiresAt, clientName, checkedAt };
  write(env, file);
}

/** Removes the login for `server`; the removed login, or null when there was none. */
export function removeLogin(env: Env, server: string): StoredLogin | null {
  const file = read(env);
  const login = file.servers[server] ?? null;
  if (!login) return null;
  delete file.servers[server];
  write(env, file);
  return login;
}

/** The key of a token's status: a hash of the server and the token, never the token. */
export function tokenStatusKey(server: string, token: string): string {
  return createHash('sha256').update(`${server}\0${token}`).digest('hex').slice(0, 32);
}

export function readTokenStatus(env: Env, server: string, token: string): TokenStatus | null {
  try {
    return read(env).tokenStatus[tokenStatusKey(server, token)] ?? null;
  } catch {
    return null; // a cache never fails a command
  }
}

export function writeTokenStatus(
  env: Env,
  server: string,
  token: string,
  status: TokenStatus,
): void {
  try {
    const file = read(env);
    file.tokenStatus[tokenStatusKey(server, token)] = status;
    write(env, file);
  } catch {
    // a cache never fails a command
  }
}
