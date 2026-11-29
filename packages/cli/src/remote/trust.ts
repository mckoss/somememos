// The folders this user set up or approved on this machine (client security
// review, findings 1 and 2). A folder's remote settings (a working folder's
// `.somememos/config.json`, an offline copy's `.somememos/remote.json`) are
// the folder's word, and a folder may have been prepared by someone else (a
// cloned repository, an unpacked archive). So the CLI sends a credential to
// the server a folder names, or reads the token file it names, only when
// this list has the folder with the same server, brain and token file.
//
// The list is `trusted-folders.json` in the user's configuration folder,
// beside credentials.json, with the same protection (./config-dir.ts): each
// entry is the folder's real path, what it is (a working folder or an
// offline copy), the server, the brain, the token file, and on a server with
// sign-in the account it belongs to, which pins it: a token of another
// account is refused for it, and every request names the account
// (`X-Somememos-Account`) so the server refuses one too. `connect`, `clone`
// and `sync --server` add the folder they set up; `somememos trust` shows
// what a folder asks for and adds it.

import { realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CommandError } from '../brain/output.js';
import {
  checkConfigDir,
  configDir,
  readPrivateFile,
  withConfigLock,
  writePrivateFile,
} from './config-dir.js';

type Env = Readonly<Record<string, string | undefined>>;

export const TRUST_FILE = 'trusted-folders.json';

/** What a folder asks for: the settings an entry must match. */
export interface FolderAsk {
  readonly kind: 'working' | 'clone';
  readonly server: string;
  readonly brainId: string;
  readonly tokenFile: string | null;
}

export interface TrustedAccount {
  readonly id: string;
  readonly email: string;
}

export interface TrustEntry extends FolderAsk {
  /** The folder's real path (the key). */
  readonly folder: string;
  /** On a server with sign-in: the account this folder belongs to, once known. */
  readonly account: TrustedAccount | null;
  /** Unix seconds. */
  readonly addedAt: number;
  /** What added it. */
  readonly by: 'connect' | 'clone' | 'sync' | 'trust';
}

interface TrustFile {
  folders: Record<string, TrustEntry>;
}

/** A folder named by its real path (symbolic links resolved), or its absolute path if it is gone. */
export function folderKey(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return resolve(dir);
  }
}

export function trustPath(env: Env): string {
  return join(configDir(env), TRUST_FILE);
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function validEntry(v: unknown): v is TrustEntry {
  if (!isObject(v)) return false;
  const account = v.account;
  return (
    typeof v.folder === 'string' &&
    (v.kind === 'working' || v.kind === 'clone') &&
    typeof v.server === 'string' &&
    typeof v.brainId === 'string' &&
    (v.tokenFile === null || typeof v.tokenFile === 'string') &&
    (account === null ||
      (isObject(account) && typeof account.id === 'string' && typeof account.email === 'string')) &&
    typeof v.addedAt === 'number' &&
    typeof v.by === 'string'
  );
}

function read(env: Env): TrustFile {
  const path = trustPath(env);
  if (!checkConfigDir(configDir(env), false)) return { folders: {} };
  const text = readPrivateFile(path);
  if (text === undefined) return { folders: {} };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new CommandError(
      `${path} is not valid JSON; fix it, or delete it and run 'somememos trust' in each folder you use with a server`,
    );
  }
  const folders: Record<string, TrustEntry> = {};
  if (isObject(value) && isObject(value.folders)) {
    for (const [key, entry] of Object.entries(value.folders)) {
      if (validEntry(entry) && entry.folder === key) folders[key] = entry;
    }
  }
  return { folders };
}

function update<T>(env: Env, change: (file: TrustFile) => T): T {
  return withConfigLock(configDir(env), () => {
    const file = read(env);
    const result = change(file);
    writePrivateFile(trustPath(env), `${JSON.stringify(file, null, 2)}\n`);
    return result;
  });
}

/** Every trusted folder, by real path. */
export function trustedFolders(env: Env): Readonly<Record<string, TrustEntry>> {
  return read(env).folders;
}

/** The entry for `dir`, or null. */
export function trustEntry(env: Env, dir: string): TrustEntry | null {
  return read(env).folders[folderKey(dir)] ?? null;
}

/** Adds (or replaces) the entry for `dir`; keeps a pinned account when the server is the same. */
export function addTrust(
  env: Env,
  dir: string,
  ask: FolderAsk,
  by: TrustEntry['by'],
  now: number,
  account: TrustedAccount | null = null,
): TrustEntry {
  const folder = folderKey(dir);
  return update(env, (file) => {
    const before = file.folders[folder];
    const kept =
      account ??
      (before && before.server === ask.server && before.brainId === ask.brainId
        ? before.account
        : null);
    const entry: TrustEntry = {
      folder,
      kind: ask.kind,
      server: ask.server,
      brainId: ask.brainId,
      tokenFile: ask.tokenFile,
      account: kept,
      addedAt: now,
      by,
    };
    file.folders[folder] = entry;
    return entry;
  });
}

/** Records the account a trusted folder belongs to (no-op when the folder is not on the list). */
export function pinTrustAccount(env: Env, dir: string, account: TrustedAccount): void {
  const folder = folderKey(dir);
  update(env, (file) => {
    const entry = file.folders[folder];
    if (entry) file.folders[folder] = { ...entry, account };
  });
}

/** Removes the entry for `dir` (or for a folder key as listed); the removed entry, or null. */
export function removeTrust(env: Env, dir: string): TrustEntry | null {
  const folder = folderKey(dir);
  return update(env, (file) => {
    const key =
      folder in file.folders ? folder : resolve(dir) in file.folders ? resolve(dir) : null;
    if (key === null) return null;
    const entry = file.folders[key] as TrustEntry;
    delete file.folders[key];
    return entry;
  });
}

/** Refused: a folder's remote settings that were not set up or approved on this machine. */
export class UntrustedFolderError extends CommandError {
  override name = 'UntrustedFolderError';
}

const what = (kind: FolderAsk['kind']) => (kind === 'working' ? 'working folder' : 'offline copy');

/** How a folder's settings differ from its entry; empty when they match. */
export function trustDifferences(entry: TrustEntry, ask: FolderAsk): string[] {
  const diff: string[] = [];
  if (entry.server !== ask.server)
    diff.push(`the server is now ${ask.server} (was ${entry.server})`);
  if (entry.brainId !== ask.brainId)
    diff.push(`the brain is now ${ask.brainId} (was ${entry.brainId})`);
  if (entry.tokenFile !== ask.tokenFile) {
    diff.push(
      `the token file is now ${ask.tokenFile ?? 'none'} (was ${entry.tokenFile ?? 'none'})`,
    );
  }
  if (entry.kind !== ask.kind)
    diff.push(`it is now an ${what(ask.kind)} (was a ${what(entry.kind)})`);
  return diff;
}

/**
 * The entry that lets the CLI use `dir`'s settings, or an
 * `UntrustedFolderError` that says which server the folder names, that it
 * was not set up on this machine, and what to run.
 */
export function requireTrusted(env: Env, dir: string, ask: FolderAsk): TrustEntry {
  const folder = folderKey(dir);
  const entry = read(env).folders[folder];
  const names = `the server ${ask.server} (brain ${ask.brainId}${ask.tokenFile ? `, token file ${ask.tokenFile}` : ''})`;
  if (!entry) {
    throw new UntrustedFolderError(
      `${folder} is a somememos ${what(ask.kind)} that names ${names}, but it was not set up on this machine (by somememos connect or clone), so nothing was read or sent: a folder someone else prepared could send your token or notes to their server. If you expect this folder to use that server, run 'somememos trust' in it once; it shows what the folder asks for and remembers it`,
    );
  }
  const diff = trustDifferences(entry, ask);
  if (diff.length > 0) {
    throw new UntrustedFolderError(
      `the settings of ${folder} changed since it was set up on this machine: ${diff.join('; ')}; so nothing was read or sent. If you made that change, run 'somememos trust' in it to approve the new settings`,
    );
  }
  return entry;
}
