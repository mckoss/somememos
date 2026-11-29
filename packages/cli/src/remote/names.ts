// A remote working folder's copy of the brain's name table (PLAN.md section
// 4, "Details settled after mapping the code": "the remote CLI keeps a copy
// of the name table in its working folder"), in `.somememos/names.json`:
// every name entry the server accepted, in mutation order, as
// `GET /api/brains/{brain}/names?since=` returns them (`sync.NamesResponse`).
// The table at any mutation number is the replay of the entries up to it, so
// a file rendered at an older number can still be read back.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { names, sync } from '@somememos/core';
import { CommandError } from '../brain/output.js';
import { SIDECAR_DIR } from '../store/open.js';
import { writeJsonFile } from './config.js';

export const NAMES_FILE = 'names.json';

/** The file's shape. */
export interface NamesCacheFile {
  readonly version: 1;
  /** The server's mutation number the entries run to. */
  readonly mutation: number;
  readonly names: sync.SyncName[];
}

/** The cached table, as of the cache's mutation number. */
export interface NamesCache {
  readonly mutation: number;
  readonly entries: readonly sync.SyncName[];
  /** The table with every entry applied (revision = the last entry's mutation number). */
  readonly table: names.NameTable;
  /** The table as of a mutation number (every entry up to it). */
  at(mutation: number): names.NameView;
}

/** Builds the table from accepted entries in mutation order. An entry the table refuses is skipped (it cannot be, for a server's). */
export function buildNamesCache(mutation: number, entries: readonly sync.SyncName[]): NamesCache {
  const table = new names.NameTable();
  const sorted = [...entries].sort((a, b) => a.mutation - b.mutation);
  for (const e of sorted) {
    if (e.mutation <= table.revision) continue;
    table.apply(e.record as names.NameRecord, e.mutation);
  }
  return {
    mutation,
    entries: sorted,
    table,
    at(m) {
      return m >= table.revision ? table : table.asOf(m);
    },
  };
}

export function namesCachePath(root: string): string {
  return join(root, SIDECAR_DIR, NAMES_FILE);
}

/** Reads `names.json` (an empty table when there is none yet). */
export function readNamesCache(root: string): NamesCache {
  const path = namesCachePath(root);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return buildNamesCache(0, []);
    throw error;
  }
  let value: NamesCacheFile;
  try {
    value = JSON.parse(text) as NamesCacheFile;
  } catch {
    throw new CommandError(`${path} is not valid JSON; delete it and run the command again`);
  }
  if (value?.version !== 1 || !Array.isArray(value.names) || typeof value.mutation !== 'number') {
    throw new CommandError(
      `${path} is not a somememos name table; delete it and run the command again`,
    );
  }
  return buildNamesCache(value.mutation, value.names);
}

export function writeNamesCache(root: string, cache: NamesCache): void {
  const file: NamesCacheFile = { version: 1, mutation: cache.mutation, names: [...cache.entries] };
  writeJsonFile(namesCachePath(root), file);
}

/**
 * Adds a `names?since=` response to the cache: entries already held (same
 * record id) are skipped. Returns the new cache (not yet written).
 */
export function extendNamesCache(cache: NamesCache, response: sync.NamesResponse): NamesCache {
  const seen = new Set(cache.entries.map((e) => e.id));
  const added = response.names.filter((n) => !seen.has(n.id));
  if (added.length === 0 && response.mutation <= cache.mutation) return cache;
  return buildNamesCache(Math.max(cache.mutation, response.mutation), [...cache.entries, ...added]);
}
