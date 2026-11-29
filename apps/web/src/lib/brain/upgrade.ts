// Upgrading a second brain kept on this device by an older version of the
// app (event log format 1, notes keyed by path) to permanent ids (PLAN.md
// section 4, "Migration" and "Upgrading").
//
// The conversion itself is sqlite-store's: opening the stores over a version
// 1 file converts it in place, in one transaction, and keeps a record of what
// it did in the file until the app says it has acted on it. So a tab that
// closes mid-way leaves either the old file (converted again next time) or
// the new one with its record (shown next time). This module does the app's
// side, which is restartable the same way:
//
// 1. Before the conversion (`noteUpgrade`, on the version 1 file): decide what
//    sync must do afterwards. A copy that never synced has nothing to do. A
//    synced copy with nothing waiting to send starts again from the server
//    (its notes get new ids here, which the server's own conversion does not
//    share, so it cannot simply carry on). One with changes the server has not
//    received is told to export them first. The decision is written to the
//    file's own meta, so it survives a crash before or during the conversion.
// 2. After it (`settleUpgrade`): note how many change records the converted
//    copy holds, so a change made after the upgrade (which would be lost by
//    starting again from the server) is noticed.
//
// Nothing here reads note text except to hash it; nothing leaves the device.

import { markdown, storage } from '@somememos/core';
import type { SqlDriver } from '@somememos/sqlite-store';

/** Durable meta: what the upgrade from version 1 asks of sync. Removed once settled. */
export const META_UPGRADE = 'web.upgrade';

/**
 * - `none`: the copy never synced; nothing to do.
 * - `restart`: synced, nothing waiting: start again from the server.
 * - `export-first`: synced, with changes the server has not received.
 */
export type UpgradeSync = 'none' | 'restart' | 'export-first';

export interface UpgradeRecord {
  readonly sync: UpgradeSync;
  /** Change records in the converted copy (set by `settleUpgrade`); null before. */
  readonly changes: number | null;
}

/** The upgrade notice for the person (`BrainHost.upgradeNotice`). Plain data. */
export interface UpgradeNotice {
  /** When the conversion ran, Unix seconds. */
  readonly convertedAt: number;
  readonly notes: number;
  readonly folders: number;
  /** Notes placed under another name because theirs could not be kept. */
  readonly renamed: readonly {
    readonly from: string;
    readonly to: string;
    readonly reason: string;
  }[];
  /** Files on the device that were not notes and were kept aside (by their old paths). */
  readonly leftOut: readonly string[];
  /** What sync still has to do (null when nothing). */
  readonly sync: Exclude<UpgradeSync, 'none'> | null;
}

const META_SYNC_STATE_V1 = 'sync.state';
const META_CONNECTION = 'web.sync.connection';
const META_CONFIG = 'web.config';

function metaValue(driver: SqlDriver, key: string): string | undefined {
  try {
    const row = driver
      .prepare(`SELECT value FROM user_meta WHERE key = :key`)
      .get<{ value: string }>({ key });
    return row?.value;
  } catch {
    return undefined;
  }
}

function writeMeta(driver: SqlDriver, key: string, value: string): void {
  driver
    .prepare(
      `INSERT INTO user_meta (key, value) VALUES (:key, :value)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    )
    .run({ key, value });
}

function json(text: string | undefined): Record<string, unknown> | null {
  if (text === undefined) return null;
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const count = (value: unknown): number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0;

/** The highest `seq` of a version 1 table, or 0. */
function maxSeq(driver: SqlDriver, table: 'events' | 'changes'): number {
  try {
    return Number(
      driver.prepare(`SELECT max(seq) AS n FROM ${table}`).get<{ n: number }>()?.n ?? 0,
    );
  } catch {
    return 0;
  }
}

/**
 * On a version 1 file, before the stores convert it: records what sync must
 * do afterwards (see the top of this file). Keeps a decision already made by
 * an earlier open that did not get to convert.
 */
export async function noteUpgrade(events: SqlDriver): Promise<UpgradeRecord> {
  const existing = readUpgrade(events);
  if (existing) return existing;
  const record: UpgradeRecord = { sync: await syncDecision(events), changes: null };
  writeMeta(events, META_UPGRADE, JSON.stringify(record));
  return record;
}

async function syncDecision(events: SqlDriver): Promise<UpgradeSync> {
  const state = json(metaValue(events, META_SYNC_STATE_V1));
  const connected = metaValue(events, META_CONNECTION) !== undefined;
  const since = count(state?.since);
  const bases =
    state?.bases && typeof state.bases === 'object' ? (state.bases as Record<string, unknown>) : {};
  if (!state || (since === 0 && Object.keys(bases).length === 0)) {
    // Never synced: no server copy to start again from.
    return 'none';
  }
  if (!connected) {
    // Disconnected since: connecting again is the person's choice, and a
    // later connect compares both sides (PLAN.md section 7).
    return 'none';
  }
  if (maxSeq(events, 'events') > count(state.pushedEventSeq)) return 'export-first';
  if (maxSeq(events, 'changes') > count(state.pushedChangeSeq)) return 'export-first';
  // Notes whose text differs from the version the server has.
  let classify: (path: string) => string | null = () => 'memo';
  const config = json(metaValue(events, META_CONFIG));
  if (config) {
    try {
      const classifier = markdown.createRoleClassifier(
        storage.parseBrainConfig(config, 'the saved config').roles,
      );
      classify = (path) => classifier.classify(path)?.role ?? null;
    } catch {
      // Unreadable roles: every note counts.
    }
  }
  let rows: { path: string; text: string }[];
  try {
    rows = events.prepare(`SELECT path, text FROM content`).all<{ path: string; text: string }>();
  } catch {
    rows = [];
  }
  const seen = new Set<string>();
  for (const row of rows) {
    const role = classify(row.path);
    if (role === null || role === 'excluded') continue;
    seen.add(row.path);
    const base = bases[row.path];
    if (typeof base !== 'string' || base !== (await storage.contentHash(row.text))) {
      return 'export-first';
    }
  }
  // A note the server has that was deleted here.
  for (const path of Object.keys(bases)) {
    const role = classify(path);
    if (role !== null && role !== 'excluded' && !seen.has(path)) return 'export-first';
  }
  return 'restart';
}

export function readUpgrade(events: SqlDriver): UpgradeRecord | null {
  const v = json(metaValue(events, META_UPGRADE));
  if (!v) return null;
  const sync: UpgradeSync = v.sync === 'restart' || v.sync === 'export-first' ? v.sync : 'none';
  return { sync, changes: typeof v.changes === 'number' ? v.changes : null };
}

/** The upgrade record through the stores' meta (after the conversion). */
export async function upgradeRecord(meta: storage.MetaStore): Promise<UpgradeRecord | null> {
  const v = json(await meta.get(META_UPGRADE));
  if (!v) return null;
  const sync: UpgradeSync = v.sync === 'restart' || v.sync === 'export-first' ? v.sync : 'none';
  return { sync, changes: typeof v.changes === 'number' ? v.changes : null };
}

/**
 * After the conversion: records how many change records the converted copy
 * holds (once), so changes made after the upgrade are noticed. Drops a record
 * that asks nothing of sync.
 */
export async function settleUpgrade(
  meta: storage.MetaStore,
  changes: () => Promise<number>,
): Promise<UpgradeRecord | null> {
  const record = await upgradeRecord(meta);
  if (!record) return null;
  if (record.sync === 'none') {
    await meta.delete(META_UPGRADE);
    return null;
  }
  if (record.changes !== null) return record;
  const next: UpgradeRecord = { ...record, changes: await changes() };
  await meta.set(META_UPGRADE, JSON.stringify(next));
  return next;
}

/** The notice for the person, from the stores' conversion record and the upgrade record. */
export function upgradeNotice(
  conversion: {
    readonly convertedAt: number;
    readonly report: storage.ConvertV1Report;
    readonly contentLeftOut: readonly string[];
  },
  record: UpgradeRecord | null,
): UpgradeNotice {
  return {
    convertedAt: conversion.convertedAt,
    notes: conversion.report.placed,
    folders: conversion.report.folders,
    renamed: conversion.report.renamed.map((r) => ({ from: r.from, to: r.to, reason: r.reason })),
    leftOut: [...conversion.contentLeftOut],
    sync: record && record.sync !== 'none' ? record.sync : null,
  };
}
