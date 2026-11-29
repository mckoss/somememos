// The user's configuration folder and the private files in it
// (`credentials.json`, which `somememos login` writes, and
// `trusted-folders.json`, the folders this user set up or approved on this
// machine): where the folder is, how a file in it is read and written, and
// the lock around every read-modify-write.
//
//   $SOMEMEMOS_CONFIG_DIR (an absolute path), else $XDG_CONFIG_HOME/somememos
//   (when that is absolute; a relative one is ignored, as the XDG Base
//   Directory specification says), else ~/.config/somememos.
//
// Checks (client security review, findings 6 and 7):
//
// - The folder must belong to this user and not be writable by group or
//   others; one this user owns is narrowed to mode 0700.
// - A file is opened without following a symbolic link, and must be a
//   regular file owned by this user with no group or other access (0600).
//   Anything else is refused with a message that says how to fix it; it is
//   never used silently.
// - Every change takes `.lock` in the folder (created with O_EXCL; a lock
//   older than STALE_LOCK_MS is taken over), then reads, changes and writes
//   the file (a temporary file renamed into place), so commands running at
//   once never lose each other's entries.
//
// On Windows there are no POSIX modes or owners: the owner and mode checks
// are skipped, a symbolic link is refused by an lstat before reading, and
// the files are as private as the user's profile folder.
//
// Nothing here prints a file's content; errors name the file only.

import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import process from 'node:process';
import { CommandError } from '../brain/output.js';

type Env = Readonly<Record<string, string | undefined>>;

/** A lock older than this is left from a crashed command and is taken over. */
export const STALE_LOCK_MS = 10_000;
/** How long a command waits for the lock before taking it over anyway. */
const LOCK_WAIT_MS = 15_000;
export const LOCK_FILE = '.lock';

const POSIX = process.platform !== 'win32' && typeof process.getuid === 'function';

/** The user's configuration folder (see the top of this file). */
export function configDir(env: Env): string {
  const given = env.SOMEMEMOS_CONFIG_DIR;
  if (given) {
    if (!isAbsolute(given)) {
      throw new CommandError(
        `SOMEMEMOS_CONFIG_DIR must be an absolute path (it is ${JSON.stringify(given)}), so that every folder you run somememos in uses the same configuration folder`,
      );
    }
    return given;
  }
  const xdg = env.XDG_CONFIG_HOME;
  if (xdg && isAbsolute(xdg)) return join(xdg, 'somememos');
  return join(env.HOME || homedir(), '.config', 'somememos');
}

const octal = (mode: number) => `0${(mode & 0o777).toString(8)}`;

/** Checks the folder (and creates it, mode 0700, when it does not exist). */
export function checkConfigDir(dir: string, create: boolean): boolean {
  let stat;
  try {
    stat = statSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new CommandError(
        `cannot use the configuration folder ${dir}: ${(error as NodeJS.ErrnoException).code ?? 'error'}`,
      );
    }
    if (!create) return false;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    stat = statSync(dir);
  }
  if (!stat.isDirectory()) {
    throw new CommandError(`the configuration folder ${dir} is not a folder; move it away`);
  }
  if (!POSIX) return true;
  if (stat.uid !== process.getuid!()) {
    throw new CommandError(
      `the configuration folder ${dir} belongs to another user, who could read or replace this machine's tokens; use a folder of your own (set SOMEMEMOS_CONFIG_DIR to an absolute path you own)`,
    );
  }
  if ((stat.mode & 0o022) !== 0) {
    throw new CommandError(
      `the configuration folder ${dir} can be written by other users (mode ${octal(stat.mode)}), who could plant or replace files in it; check what is in it, then run 'chmod 700 ${dir}'`,
    );
  }
  if ((stat.mode & 0o077) !== 0) {
    try {
      chmodSync(dir, 0o700);
    } catch {
      // Readable by others but ours: the files themselves are still 0600.
    }
  }
  return true;
}

/**
 * Reads a private file of the folder: undefined when it does not exist.
 * Refuses a symbolic link, anything but a regular file, a file of another
 * user and one that group or others can read or write.
 */
export function readPrivateFile(path: string): string | undefined {
  if (!POSIX) {
    try {
      if (lstatSync(path).isSymbolicLink()) throw symlinkError(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    try {
      return readFileSync(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw new CommandError(
        `cannot read ${path}: ${(error as NodeJS.ErrnoException).code ?? 'error'}`,
      );
    }
  }
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return undefined;
    if (code === 'ELOOP' || code === 'EMLINK') throw symlinkError(path);
    throw new CommandError(`cannot read ${path}: ${code ?? 'error'}`);
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new CommandError(`${path} is not a regular file; move it away`);
    }
    if (stat.uid !== process.getuid!()) {
      throw new CommandError(
        `${path} belongs to another user, so it is not used; move it away (its tokens may not be yours)`,
      );
    }
    if ((stat.mode & 0o077) !== 0) {
      throw new CommandError(
        `${path} can be read or written by other users (mode ${octal(stat.mode)}), so it is not used; if the tokens in it may have been seen, log out and log in again; then run 'chmod 600 ${path}'`,
      );
    }
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

function symlinkError(path: string): CommandError {
  return new CommandError(
    `${path} is a symbolic link, so it is not used (it could send this machine's tokens elsewhere); replace it with the file itself`,
  );
}

/** Writes a private file atomically (mode 0600, renamed into place). */
export function writePrivateFile(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw new CommandError(
      `cannot write ${path}: ${(error as NodeJS.ErrnoException).code ?? 'error'}`,
    );
  }
}

const sleeper = new Int32Array(new SharedArrayBuffer(4));
/** Waits `ms` milliseconds without returning to the event loop (the lock is short-lived). */
function pause(ms: number): void {
  Atomics.wait(sleeper, 0, 0, ms);
}

/**
 * Runs `fn` holding the folder's lock: `.lock`, created with O_EXCL. A lock
 * older than STALE_LOCK_MS (a command that crashed while holding it) is
 * taken over; so is one still held after LOCK_WAIT_MS.
 */
export function withConfigLock<T>(dir: string, fn: () => T): T {
  checkConfigDir(dir, true);
  const lock = join(dir, LOCK_FILE);
  const start = Date.now();
  let fd: number | null = null;
  let delay = 2;
  while (fd === null) {
    try {
      fd = openSync(lock, 'wx', 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw new CommandError(
          `cannot lock ${dir}: ${(error as NodeJS.ErrnoException).code ?? 'error'}`,
        );
      }
      let age: number;
      try {
        age = Date.now() - lstatSync(lock).mtimeMs;
      } catch {
        continue; // released meanwhile
      }
      if (age > STALE_LOCK_MS || Date.now() - start > LOCK_WAIT_MS) {
        rmSync(lock, { force: true });
        continue;
      }
      pause(delay);
      delay = Math.min(50, delay * 2);
    }
  }
  try {
    writeFileSync(fd, `${process.pid}\n`);
    return fn();
  } finally {
    closeSync(fd);
    rmSync(lock, { force: true });
  }
}
