// What the indexer remembers between passes, beyond the notes table. Every
// key is a note id (version 2: PLAN.md section 4, "Identity").
//
// Derived (index meta, deleted by `resetIndex` and rebuilt by the next pass):
// - `indexer.baseline`: set by the first pass over an empty index. Its absence
//   means the next pass is a baseline pass, which logs no events.
// - `indexer.files`: every indexed note's text fingerprint, by id, so an
//   unchanged note is never read.
// - `indexer.namesRevision`: the names revision the index was rendered at.
//   When the names move on, the pass works out which notes render
//   differently (a renamed or moved note, and every note linking to an
//   object whose spelling changed) and reindexes only those.
//
// Durable (meta beside the event log, never deleted):
// - `indexer.firstIndexedAt`: when the brain was first indexed (Unix seconds).
//   `import-git` stops there.
// - `indexer.uncommitted`: note ids the index pass saw change that no change
//   record covers yet. `commit` writes a change record for them and clears them.
// - `indexer.pendingRemote`: notes sync is about to write (id → the stored
//   form's hash it writes, or null for a remove), recorded before the first
//   write. The pass that follows treats a note whose hash equals its pending
//   hash as a change from elsewhere and logs nothing for it, even if the copy
//   crashed before the no-logging pass sync runs (`record: false`). Every pass
//   that indexes clears what it found here.

import type { MetaStore, NoteId } from '../storage/types.js';

export const META_BASELINE = 'indexer.baseline';
export const META_FILES = 'indexer.files';
export const META_INDEX_NAMES_REVISION = 'indexer.namesRevision';
export const META_FIRST_INDEXED = 'indexer.firstIndexedAt';
export const META_UNCOMMITTED = 'indexer.uncommitted';
export const META_PENDING_REMOTE = 'indexer.pendingRemote';

type Meta = MetaStore;

function parseJson<T>(text: string | undefined, fallback: T): T {
  if (text === undefined) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Note id → text fingerprint of every note indexed by the last pass. */
export async function readFingerprints(indexMeta: Meta): Promise<Record<NoteId, string>> {
  const value = parseJson<unknown>(await indexMeta.get(META_FILES), {});
  const out: Record<NoteId, string> = {};
  if (!isRecord(value)) return out;
  for (const [id, print] of Object.entries(value)) if (typeof print === 'string') out[id] = print;
  return out;
}

export async function writeFingerprints(
  indexMeta: Meta,
  fingerprints: Readonly<Record<NoteId, string>>,
): Promise<void> {
  await indexMeta.set(META_FILES, JSON.stringify(fingerprints));
}

/** The names revision the index was last rendered at; null when unknown (an empty or rebuilt index). */
export async function readIndexNamesRevision(indexMeta: Meta): Promise<number | null> {
  const value = await indexMeta.get(META_INDEX_NAMES_REVISION);
  if (value === undefined) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

export async function writeIndexNamesRevision(indexMeta: Meta, revision: number): Promise<void> {
  await indexMeta.set(META_INDEX_NAMES_REVISION, String(revision));
}

/** When the brain was first indexed (Unix seconds), or null if never. */
export async function firstIndexedAt(meta: Meta): Promise<number | null> {
  const value = await meta.get(META_FIRST_INDEXED);
  return value === undefined ? null : Number(value);
}

/**
 * Note ids changed since the last change record (sorted). Written only by the
 * index pass and `commit`, both while holding the index write lock.
 */
export async function readUncommitted(meta: Meta): Promise<NoteId[]> {
  const value = parseJson<unknown>(await meta.get(META_UNCOMMITTED), []);
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

export async function writeUncommitted(meta: Meta, ids: Iterable<NoteId>): Promise<void> {
  const sorted = [...new Set(ids)].sort();
  if (sorted.length === 0) await meta.delete(META_UNCOMMITTED);
  else await meta.set(META_UNCOMMITTED, JSON.stringify(sorted));
}

/** Notes sync is writing: id → the stored form's hash written, or null for a remove. */
export type PendingRemote = Record<NoteId, string | null>;

/** The notes sync recorded as being written from elsewhere (see the top of this file). */
export async function readPendingRemote(meta: Meta): Promise<PendingRemote> {
  const value = parseJson<unknown>(await meta.get(META_PENDING_REMOTE), {});
  if (!isRecord(value)) return {};
  const out: PendingRemote = {};
  for (const [id, hash] of Object.entries(value)) {
    if (typeof hash === 'string' || hash === null) out[id] = hash;
  }
  return out;
}

/**
 * Records, durably and before writing, that sync is about to write these
 * notes from elsewhere. A later entry for the same id replaces the earlier.
 */
export async function addPendingRemote(meta: Meta, entries: PendingRemote): Promise<void> {
  if (Object.keys(entries).length === 0) return;
  await meta.set(
    META_PENDING_REMOTE,
    JSON.stringify({ ...(await readPendingRemote(meta)), ...entries }),
  );
}

/** Forgets the pending entries in `seen` (those still holding the same value). */
export async function clearPendingRemote(meta: Meta, seen: PendingRemote): Promise<void> {
  const current = await readPendingRemote(meta);
  for (const [id, hash] of Object.entries(seen)) {
    if (current[id] === hash) delete current[id];
  }
  if (Object.keys(current).length === 0) await meta.delete(META_PENDING_REMOTE);
  else await meta.set(META_PENDING_REMOTE, JSON.stringify(current));
}
