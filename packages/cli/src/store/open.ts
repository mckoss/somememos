// Opening a brain's stores: the two SQLite files in `<brain>/.somememos/`,
// through `@somememos/sqlite-store`'s node:sqlite driver. Only the paths and
// the sidecar directory are this module's business.

import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { storage } from '@somememos/core';
import type { V1UpgradeSource } from '@somememos/sqlite-store';
import { type SqliteFileStores, openSqliteFiles, v1BackupPath } from '@somememos/sqlite-store/node';

/** The sidecar directory inside a brain. */
export const SIDECAR_DIR = '.somememos';
export const EVENTS_FILE = 'events.sqlite';
export const INDEX_FILE = 'index.sqlite';

export interface OpenBrainStoresOptions extends storage.StoresOptions {
  /** How long to wait for another process's write lock, in ms. Default 5000. */
  readonly busyTimeoutMs?: number;
  /**
   * What converting a version 1 `events.sqlite` needs: the brain's current
   * note paths (read only when the file is version 1). The file is first
   * copied to `events.v1.sqlite` beside it.
   */
  readonly v1?: V1UpgradeSource;
}

/** A brain's SQLite stores. */
export interface BrainStores extends SqliteFileStores {
  /** The brain's `.somememos/` directory. */
  readonly sidecarDir: string;
}

/** The paths of a brain's sidecar files. */
export function brainPaths(brainDir: string): {
  sidecarDir: string;
  eventsPath: string;
  indexPath: string;
  /** Where a version 1 `events.sqlite` is kept when it is converted. */
  v1BackupPath: string;
} {
  const sidecarDir = join(resolve(brainDir), SIDECAR_DIR);
  return {
    sidecarDir,
    eventsPath: join(sidecarDir, EVENTS_FILE),
    indexPath: join(sidecarDir, INDEX_FILE),
    v1BackupPath: v1BackupPath(join(sidecarDir, EVENTS_FILE)),
  };
}

/**
 * Opens (creating as needed) `<brainDir>/.somememos/` and its two files
 * (`openSqliteFiles`: schema checks, the analyzer rule, WAL and a busy
 * timeout, so several processes can use one brain at once). Close the stores
 * when done.
 */
export function openBrainStores(
  brainDir: string,
  options: OpenBrainStoresOptions = {},
): BrainStores {
  const paths = brainPaths(brainDir);
  mkdirSync(paths.sidecarDir, { recursive: true });
  const stores = openSqliteFiles({
    ...options,
    backupV1: true,
    eventsPath: paths.eventsPath,
    indexPath: paths.indexPath,
  });
  return Object.assign(stores, { sidecarDir: paths.sidecarDir });
}
