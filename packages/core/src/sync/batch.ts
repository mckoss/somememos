// One change set from a remote client (`POST /api/brains/{brain}/changes`):
// several writes, deletes and moves, each write and delete with the hash it
// was based on, applied all together or not at all, as one change record,
// one git commit and one range of mutation numbers. The CLI's remote `commit`
// sends one. Text is visible text, read back by the server at the request's
// `asOf` (PLAN.md section 7, version 2). Plain JSON shapes, shared by the
// server and its clients; the request's schema is in ./schema.ts.

import type * as v from 'valibot';
import type { ChangeRecord, ObjectId, RejectReason } from '../storage/types.js';
import type { BatchOpSchema, BatchRequestSchema } from './schema.js';

/** One op of a change set (`BatchOpSchema`, ./schema.ts). */
export type BatchOp = v.InferOutput<typeof BatchOpSchema>;

/** A change set (`BatchRequestSchema`). */
export type BatchRequest = v.InferOutput<typeof BatchRequestSchema>;

export interface BatchOpResult {
  readonly op: BatchOp['op'];
  /** The object the op acted on (a new note's new id for a write by path). */
  readonly id: ObjectId;
  /** Its path afterwards, for display; null when it is no longer placed (a delete). */
  readonly path: string | null;
  /** `unchanged`: the server already had exactly this result (a retry). */
  readonly status: 'applied' | 'unchanged';
  /** A note's stored-form hash afterwards; null for a delete or a move. */
  readonly hash: string | null;
}

/** An op the server could not apply: a stale base, or a name the table refuses. */
export interface BatchConflict {
  /** The op's position in the request, from 0. */
  readonly index: number;
  /** The note or object concerned; null for a write by a path that names nothing. */
  readonly id: ObjectId | null;
  /** Its path at the server's current names (or the path asked for), for display. */
  readonly path: string | null;
  /** `stale`: the base hash is not the note's; `rejected`: see `reason`. */
  readonly status: 'stale' | 'rejected';
  readonly reason: RejectReason | null;
  /** For a stale note: the server's stored-form hash and visible text; null when it has none. */
  readonly currentHash: string | null;
  readonly currentText: string | null;
}

/**
 * The answer: `saved` (HTTP 200) with one change record (null when every op
 * was `unchanged`) and the names revision after it (`mutation`, so the
 * client fetches `names?since=` and respells its working folder), or
 * `conflict` (HTTP 409): nothing was applied, and every op that failed is
 * listed.
 */
export type BatchResult =
  | {
      readonly status: 'saved';
      readonly change: ChangeRecord | null;
      readonly results: readonly BatchOpResult[];
      readonly mutation: number;
    }
  | { readonly status: 'conflict'; readonly conflicts: readonly BatchConflict[] };

/** The most ops one change set may carry. */
export const MAX_BATCH_OPS = 1000;
