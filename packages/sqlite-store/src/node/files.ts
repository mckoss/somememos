// Opening the stores over two database files with the `node:sqlite` driver.

import { existsSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { createSqliteStores, eventsSchemaVersion, type SqliteStores } from '../stores.js';
import type { V1UpgradeSource } from '../upgrade.js';
import type { storage } from '@somememos/core';
import { open, type Database } from './database.js';

export interface OpenSqliteFilesOptions extends storage.StoresOptions {
  /** The original-data file (the CLI's `events.sqlite`). Created if missing; its folder must exist. */
  readonly eventsPath: string;
  /** The derived file (the CLI's `index.sqlite`). */
  readonly indexPath: string;
  /** How long to wait for another process's write lock, in ms. Default 5000. */
  readonly busyTimeoutMs?: number;
  /** What converting a version 1 `events.sqlite` needs (`SqliteStoresOptions.v1`). */
  readonly v1?: V1UpgradeSource;
  /**
   * Before converting a version 1 file, copy it to `v1BackupPath(eventsPath)`
   * (unless that file exists). Default true.
   */
  readonly backupV1?: boolean;
}

export interface SqliteFileStores extends SqliteStores {
  readonly eventsPath: string;
  readonly indexPath: string;
}

/** Where a version 1 `events.sqlite` is copied before it is converted: `events.v1.sqlite` beside it. */
export function v1BackupPath(eventsPath: string): string {
  const ext = extname(eventsPath);
  return join(dirname(eventsPath), `${basename(eventsPath, ext)}.v1${ext}`);
}

/**
 * Opens (creating as needed) the two files with WAL journaling and a busy
 * timeout, so several processes can use them at once, and creates the stores
 * over them (`createSqliteStores`). A version 1 `events.sqlite` is first
 * copied to `v1BackupPath(eventsPath)`, then converted in place; the
 * conversion is in `converted`. Close the stores when done.
 */
export function openSqliteFiles(options: OpenSqliteFilesOptions): SqliteFileStores {
  const { eventsPath, indexPath, busyTimeoutMs, backupV1, ...storesOptions } = options;
  const dbOptions = busyTimeoutMs === undefined ? {} : { busyTimeoutMs };
  const events = open(eventsPath, dbOptions);
  let index: Database | undefined;
  try {
    if ((backupV1 ?? true) && eventsSchemaVersion(events) === 1) {
      const backup = v1BackupPath(eventsPath);
      if (!existsSync(backup)) {
        try {
          events.run(`VACUUM INTO :path`, { path: backup });
        } catch (error) {
          // Another process may have made it first.
          if (!existsSync(backup)) throw error;
        }
      }
    }
    index = open(indexPath, dbOptions);
    const stores = createSqliteStores({ ...storesOptions, events, index });
    return Object.assign(stores, { eventsPath, indexPath });
  } catch (error) {
    index?.close();
    events.close();
    throw error;
  }
}
