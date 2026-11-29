// An offline copy's sync state (PLAN.md section 7, "Sync protocol, version
// 2"): what it has pulled from and pushed to its server. Durable meta (beside
// the event log, never deleted by `resetIndex`), one JSON value under
// `sync.state`, with `version: 2`:
//
// - `since`: the copy's base, the last server mutation number it applied.
//   The next request asks for everything after it.
// - `pushedEventSeq` / `pushedChangeSeq`: the local `seq` of the last event
//   and change record the server acknowledged. The next request pushes the
//   events and change records after them. Name entries are not pushed by
//   cursor: every pending one is sent as a `name` op until the server settles
//   it (`EventLog.settleNames`).
// - `bases`: for each note id, the hash of its stored form at the last sync
//   (the server's version). A note whose hash differs is a local edit to push
//   with that base (`write`); a base whose note has no text any more is a
//   local delete; a note with text and no base is new to the server.
// - `lastSyncAt`: when a sync last completed, Unix seconds.
// - `configRevision` / `configKey`: the server's shared-config revision this
//   copy last agreed with, and `sharedConfigKey` of that config. 0 / null:
//   not known yet (the first sync compares).
// - `conflictCopies`: the conflict copies this copy made, each with the note
//   it belongs to (copy id → original id). Forgotten once the copy has no text.
//
// A state written by version 1 (keyed by path, no `version`) cannot be
// mapped to ids; it reads as the empty state, so the copy starts again from
// the server (PLAN.md section 4, "Upgrading").

import type { MetaStore, NoteId } from '../storage/types.js';

export const META_SYNC_STATE = 'sync.state';

/** The format of the stored state. */
export const SYNC_STATE_VERSION = 2;

export interface SyncState {
  readonly since: number;
  readonly pushedEventSeq: number;
  readonly pushedChangeSeq: number;
  readonly bases: Readonly<Record<NoteId, string>>;
  readonly lastSyncAt: number | null;
  readonly configRevision: number;
  readonly configKey: string | null;
  readonly conflictCopies: Readonly<Record<NoteId, NoteId>>;
}

export const EMPTY_SYNC_STATE: SyncState = Object.freeze({
  since: 0,
  pushedEventSeq: 0,
  pushedChangeSeq: 0,
  bases: Object.freeze({}),
  lastSyncAt: null,
  configRevision: 0,
  configKey: null,
  conflictCopies: Object.freeze({}),
});

const nonNegativeInteger = (value: unknown): number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;

function stringMap(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (typeof v === 'string') out[k] = v;
    }
  }
  return out;
}

/** The stored sync state, or the empty state when there is none (or it is unreadable, or version 1). */
export async function readSyncState(meta: MetaStore): Promise<SyncState> {
  const text = await meta.get(META_SYNC_STATE);
  if (text === undefined) return EMPTY_SYNC_STATE;
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return EMPTY_SYNC_STATE;
  }
  if (value === null || typeof value !== 'object' || value.version !== SYNC_STATE_VERSION) {
    return EMPTY_SYNC_STATE;
  }
  return {
    since: nonNegativeInteger(value.since),
    pushedEventSeq: nonNegativeInteger(value.pushedEventSeq),
    pushedChangeSeq: nonNegativeInteger(value.pushedChangeSeq),
    bases: stringMap(value.bases),
    lastSyncAt: typeof value.lastSyncAt === 'number' ? value.lastSyncAt : null,
    configRevision: nonNegativeInteger(value.configRevision),
    configKey: typeof value.configKey === 'string' ? value.configKey : null,
    conflictCopies: stringMap(value.conflictCopies),
  };
}

const sorted = (map: Readonly<Record<string, string>>): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const k of Object.keys(map).sort()) out[k] = map[k] as string;
  return out;
};

export async function writeSyncState(meta: MetaStore, state: SyncState): Promise<void> {
  await meta.set(
    META_SYNC_STATE,
    JSON.stringify({
      version: SYNC_STATE_VERSION,
      since: state.since,
      pushedEventSeq: state.pushedEventSeq,
      pushedChangeSeq: state.pushedChangeSeq,
      bases: sorted(state.bases),
      lastSyncAt: state.lastSyncAt,
      configRevision: state.configRevision,
      configKey: state.configKey,
      conflictCopies: sorted(state.conflictCopies ?? {}),
    }),
  );
}

/** Records the shared-config revision (and its config's key) this copy now agrees with. */
export async function recordConfigRevision(
  meta: MetaStore,
  revision: number,
  key: string,
): Promise<void> {
  const state = await readSyncState(meta);
  await writeSyncState(meta, { ...state, configRevision: revision, configKey: key });
}

/**
 * Durable meta, beside the sync state but kept through `clearSyncState`: for
 * each note this copy deleted, the hash of the stored form it removed, until
 * a server has taken the delete. After a reset a delete goes by name only,
 * and the server may still hold the note's text: this tells the text this
 * copy deleted (deleted on the server too) from a version it never had (kept
 * as a conflict copy). JSON, note id → hash.
 */
export const META_SYNC_REMOVED = 'sync.removed';

/** The hashes of the texts this copy removed by deleting their notes (`META_SYNC_REMOVED`). */
export async function readRemoved(meta: MetaStore): Promise<Record<NoteId, string>> {
  const text = await meta.get(META_SYNC_REMOVED);
  if (text === undefined) return {};
  try {
    return stringMap(JSON.parse(text));
  } catch {
    return {};
  }
}

/** Records (hash) or forgets (null) the text removed by deleting each note. */
export async function updateRemoved(
  meta: MetaStore,
  changes: Readonly<Record<NoteId, string | null>>,
): Promise<void> {
  const ids = Object.keys(changes);
  if (ids.length === 0) return;
  const removed = await readRemoved(meta);
  let changed = false;
  for (const id of ids) {
    const hash = changes[id];
    if (typeof hash === 'string') {
      changed ||= removed[id] !== hash;
      removed[id] = hash;
    } else if (removed[id] !== undefined) {
      delete removed[id];
      changed = true;
    }
  }
  if (!changed) return;
  if (Object.keys(removed).length === 0) await meta.delete(META_SYNC_REMOVED);
  else await meta.set(META_SYNC_REMOVED, JSON.stringify(sorted(removed)));
}

/** Forgets the sync state (before syncing with a different server or brain). */
export async function clearSyncState(meta: MetaStore): Promise<void> {
  await meta.delete(META_SYNC_STATE);
}
