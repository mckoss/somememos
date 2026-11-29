// Input checks and small helpers shared by every storage implementation, so
// that SQLite, Postgres and memory accept and reject exactly the same input.

import { resolveAnalyzerOptions, type AnalyzerOptions } from '../keyword/analyze.js';
import { isNoteId } from '../names/ids.js';
import type { NameRecord } from '../names/records.js';
import { nameRecordProblem } from '../names/table.js';
import { InvalidEventError, FutureEventError, assertValidEvent } from '../timescore/events.js';
import type { EventKind } from '../timescore/kinds.js';
import {
  REJECT_REASONS,
  type AnalyzerMismatch,
  type ChangeInput,
  type EventInput,
  type HalfLives,
  type LogInput,
  type NameAdvance,
  type NameInput,
  type NameSettlement,
  type NoteId,
  type NoteLink,
  type NoteRecord,
  type ScoreOp,
} from './types.js';

/** The longest id accepted for an event, name entry or change record. */
export const MAX_ID_LENGTH = 200;

/** The op names the change log recognizes by default (PLAN.md section 4). */
export const DEFAULT_CHANGE_OPS: readonly string[] = Object.freeze([
  'ingest',
  'update',
  'session',
  'query',
  'lint',
]);

/** A new random id (a UUID) for a live event, name entry or change record. */
export function newId(): string {
  return globalThis.crypto.randomUUID();
}

/** The current time in whole Unix seconds. */
export function unixNow(): number {
  return Math.floor(Date.now() / 1000);
}

/** A live event with a new random id, dated now unless `time` is given. */
export function newEvent(fields: {
  readonly kind: EventKind;
  readonly item: NoteId;
  readonly client: string;
  readonly time?: number;
}): EventInput {
  return {
    id: newId(),
    kind: fields.kind,
    item: fields.item,
    time: fields.time ?? unixNow(),
    client: fields.client,
  };
}

/** A name entry for `record` with a new random id, dated now unless `time` is given; pending. */
export function newName(fields: {
  readonly record: NameRecord;
  readonly client: string;
  readonly time?: number;
}): NameInput {
  return {
    id: newId(),
    kind: 'name',
    record: fields.record,
    time: fields.time ?? unixNow(),
    client: fields.client,
  };
}

/**
 * The operation tag of a commit message: its first word when that word is
 * one of `ops` (compared case-sensitively), else null.
 */
export function changeOp(
  message: string | null | undefined,
  ops: readonly string[] = DEFAULT_CHANGE_OPS,
): string | null {
  if (!message) return null;
  const first = /^\s*(\S+)/.exec(message)?.[1];
  return first !== undefined && ops.includes(first) ? first : null;
}

function nonEmptyString(value: unknown, what: string): void {
  if (typeof value !== 'string' || value === '') {
    throw new InvalidEventError(`${what} must be a non-empty string, not ${JSON.stringify(value)}`);
  }
}

function noteId(value: unknown, what: string): void {
  if (typeof value !== 'string' || !isNoteId(value)) {
    throw new InvalidEventError(`${what} must be a note id, not ${JSON.stringify(value)}`);
  }
}

function checkId(id: unknown): void {
  nonEmptyString(id, 'id');
  if ((id as string).length > MAX_ID_LENGTH) {
    throw new InvalidEventError(`id is longer than ${MAX_ID_LENGTH} characters`);
  }
}

function checkTime(time: unknown, now: number): void {
  if (typeof time !== 'number' || !Number.isSafeInteger(time)) {
    throw new InvalidEventError(`time must be an integer (Unix seconds), not ${String(time)}`);
  }
  if (!Number.isFinite(now)) throw new InvalidEventError(`now must be finite, not ${now}`);
  if (time > now) throw new FutureEventError(time, now);
}

function isMutation(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/**
 * Throws `InvalidEventError` or `FutureEventError` unless `entry` is a valid
 * event or name entry at `now`. Events go through `timescore.assertValidEvent`
 * and must name a note id; name entries go through `names.nameRecordProblem`.
 */
export function assertValidLogInput(entry: LogInput, now: number): void {
  if (entry === null || typeof entry !== 'object') {
    throw new InvalidEventError('a log entry must be an object');
  }
  checkId(entry.id);
  nonEmptyString(entry.client, 'client');
  if (entry.kind === 'name') {
    const problem =
      entry.record === null || typeof entry.record !== 'object'
        ? 'not a record'
        : nameRecordProblem(entry.record);
    if (problem) throw new InvalidEventError(`invalid name record: ${problem}`);
    if (entry.mutation !== undefined && entry.mutation !== null && !isMutation(entry.mutation)) {
      throw new InvalidEventError('mutation must be a positive integer or null');
    }
  } else {
    noteId((entry as EventInput).item, 'item');
    // Rejects unknown kinds, non-finite times and future events.
    assertValidEvent({ kind: entry.kind, time: entry.time }, now);
  }
  checkTime(entry.time, now);
}

/** Throws a RangeError unless every settlement is well formed. */
export function assertValidSettlements(settlements: readonly NameSettlement[]): void {
  for (const s of settlements) {
    if (s === null || typeof s !== 'object' || typeof s.id !== 'string' || s.id === '') {
      throw new RangeError('a settlement needs an entry id');
    }
    if (s.state === 'accepted') {
      if (!isMutation(s.mutation)) throw new RangeError('mutation must be a positive integer');
      if (s.record !== undefined) {
        const problem = nameRecordProblem(s.record);
        if (problem) throw new RangeError(`invalid name record: ${problem}`);
      }
    } else if (s.state === 'rejected') {
      if (!REJECT_REASONS.includes(s.reason)) {
        throw new RangeError(`unknown reason ${String(s.reason)}`);
      }
    } else {
      throw new RangeError(`unknown settlement state ${String((s as { state: unknown }).state)}`);
    }
  }
}

/** Throws a RangeError unless `update` can be stored over revisions whose highest is `highest`. */
export function assertValidNameAdvance(
  update: NameAdvance,
  highest: number,
  exists: (revision: number) => boolean,
): void {
  if (!Number.isSafeInteger(update.fromHead) || update.fromHead < 0) {
    throw new RangeError('fromHead must be an integer >= 0');
  }
  let last = highest;
  const added = new Set<number>();
  for (const r of update.revisions) {
    if (!Number.isSafeInteger(r.revision) || r.revision <= last) {
      throw new RangeError(`revision ${r.revision} must be an integer above ${last}`);
    }
    if (
      !Number.isSafeInteger(r.parent) ||
      r.parent >= r.revision ||
      (r.parent !== 0 && !exists(r.parent) && !added.has(r.parent))
    ) {
      throw new RangeError(`revision ${r.revision} has a parent that is not stored`);
    }
    nonEmptyString(r.entry, 'entry');
    const problem = nameRecordProblem(r.record);
    if (problem) throw new RangeError(`invalid name record: ${problem}`);
    last = r.revision;
    added.add(r.revision);
  }
  if (
    !Number.isSafeInteger(update.head) ||
    (update.head !== 0 && !exists(update.head) && !added.has(update.head))
  ) {
    throw new RangeError(`head ${update.head} is not a stored revision`);
  }
}

/** Throws unless `change` is a valid change record at `now`. */
export function assertValidChangeInput(change: ChangeInput, now: number): void {
  if (change === null || typeof change !== 'object') {
    throw new InvalidEventError('a change record must be an object');
  }
  checkId(change.id);
  nonEmptyString(change.client, 'client');
  checkTime(change.time, now);
  if (change.message !== null && typeof change.message !== 'string') {
    throw new InvalidEventError('message must be a string or null');
  }
  if (change.op !== null) nonEmptyString(change.op, 'op');
  if (!Array.isArray(change.notes)) throw new InvalidEventError('notes must be an array');
  for (const id of change.notes) noteId(id, 'note');
  if (change.conflictOf !== undefined && change.conflictOf !== null) {
    noteId(change.conflictOf, 'conflictOf');
  }
}

/** The notes of a change record as stored: deduplicated and sorted. */
export function normalizeChangeNotes(notes: readonly NoteId[]): NoteId[] {
  return [...new Set(notes)].sort(compareStrings);
}

/** Throws a RangeError unless `note` is storable. */
export function assertValidNote(note: NoteRecord): void {
  if (typeof note.id !== 'string' || !isNoteId(note.id)) {
    throw new RangeError('note id must be a note id');
  }
  if (typeof note.path !== 'string' || note.path === '') {
    throw new RangeError('note path must be a non-empty string');
  }
  if (typeof note.title !== 'string') throw new RangeError('note title must be a string');
  if (typeof note.contentHash !== 'string' || note.contentHash === '') {
    throw new RangeError('note contentHash must be a non-empty string');
  }
  if (!Number.isSafeInteger(note.mtime)) {
    throw new RangeError(`note mtime must be an integer (Unix seconds), not ${note.mtime}`);
  }
  if (!['memo', 'dated', 'source', 'blog', 'guide'].includes(note.role)) {
    throw new RangeError(
      `note role must be memo, dated, source, blog or guide, not ${String(note.role)}`,
    );
  }
  if (note.date !== null && !/^\d{4}-\d{2}-\d{2}$/.test(note.date)) {
    throw new RangeError(`note date must be YYYY-MM-DD or null, not ${String(note.date)}`);
  }
}

/** Throws a RangeError unless `link` is storable. */
export function assertValidLink(link: NoteLink): void {
  if (typeof link.target !== 'string' || !isNoteId(link.target)) {
    throw new RangeError('link target must be a note id');
  }
}

/** Throws a RangeError unless every half-life has a valid name and is finite and > 0. */
export function assertValidHalfLives(halfLives: HalfLives): void {
  const names = Object.keys(halfLives);
  if (names.length === 0) throw new RangeError('at least one half-life is required');
  for (const name of names) {
    if (!/^[a-z][a-z0-9_-]*$/.test(name)) {
      throw new RangeError(`half-life name must be lower-case letters, digits, _ or -: ${name}`);
    }
    const h = halfLives[name];
    if (typeof h !== 'number' || !Number.isFinite(h) || !(h > 0)) {
      throw new RangeError(`half-life ${name} must be a finite number of seconds > 0`);
    }
  }
}

/** Whether two half-life tables have the same names and values. */
export function sameHalfLives(a: HalfLives, b: HalfLives): boolean {
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && a[k] === b[k]);
}

/** A canonical JSON form of a half-life table (sorted keys), for storage. */
export function halfLivesToJson(halfLives: HalfLives): string {
  const sorted: Record<string, number> = {};
  for (const k of Object.keys(halfLives).sort()) sorted[k] = halfLives[k] as number;
  return JSON.stringify(sorted);
}

/** Throws a RangeError unless `op` is valid for a batch folded with `halfLives`. */
export function assertValidScoreOp(op: ScoreOp, halfLives: HalfLives): void {
  if (op.type === 'add') {
    if (typeof op.item !== 'string' || !isNoteId(op.item)) {
      throw new RangeError('score item must be a note id');
    }
    if (!['read', 'edit', 'mention'].includes(op.kind as EventKind)) {
      throw new RangeError(`unknown event kind ${String(op.kind)}`);
    }
    if (!Object.hasOwn(halfLives, op.halfLife)) {
      throw new RangeError(`unknown half-life ${String(op.halfLife)}`);
    }
    if (typeof op.logScore !== 'number' || !Number.isFinite(op.logScore)) {
      throw new RangeError(`log score must be finite, not ${String(op.logScore)}`);
    }
  } else if (op.type === 'last') {
    if (typeof op.item !== 'string' || !isNoteId(op.item)) {
      throw new RangeError('burst state item must be a note id');
    }
    if (!['read', 'edit', 'mention'].includes(op.kind as EventKind)) {
      throw new RangeError(`unknown event kind ${String(op.kind)}`);
    }
    if (!Number.isSafeInteger(op.time)) {
      throw new RangeError(`burst state time must be an integer, not ${String(op.time)}`);
    }
  } else {
    throw new RangeError(`unknown score op ${String((op as { type: unknown }).type)}`);
  }
}

/** The burst window recorded in a fold state: 0 when absent. */
export function foldBurstWindow(state: { readonly burstWindow?: number }): number {
  return state.burstWindow ?? 0;
}

/**
 * Counts dangling links per target: most linked first, then by id. `targets`
 * holds the target of every stored link flagged dangling. Every store uses
 * this, so all agree on the order.
 */
export function danglingCounts(targets: Iterable<NoteId>): { id: NoteId; count: number }[] {
  const counts = new Map<NoteId, number>();
  for (const t of targets) counts.set(t, (counts.get(t) ?? 0) + 1);
  return [...counts]
    .map(([id, count]) => ({ id, count }))
    .sort((a, b) => b.count - a.count || compareStrings(a.id, b.id));
}

/** Compares strings by UTF-16 code units, as `Array.prototype.sort` does. */
export function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The id of a note's section: `<note id>#<index>`. Stable across rebuilds and renames. */
export function sectionId(note: NoteId, index: number): string {
  return `${note}#${index}`;
}

/** Splits a section id into its note id and index, or returns null. */
export function parseSectionId(id: string): { note: NoteId; index: number } | null {
  const at = id.lastIndexOf('#');
  if (at <= 0) return null;
  const note = id.slice(0, at);
  if (!isNoteId(note)) return null;
  const index = Number(id.slice(at + 1));
  if (!Number.isSafeInteger(index) || index < 0 || String(index) !== id.slice(at + 1)) return null;
  return { note, index };
}

/** `null` when `requested` resolves to `stored`, else both. */
export function compareAnalyzers(
  stored: AnalyzerOptions,
  requested?: Partial<AnalyzerOptions>,
): AnalyzerMismatch | null {
  const resolved = resolveAnalyzerOptions(requested);
  return resolved.stem === stored.stem && resolved.format === stored.format
    ? null
    : { stored, requested: resolved };
}

/**
 * Parses analyzer options stored as JSON; throws on anything else. Options
 * stored before the format was recorded are format 1.
 */
export function analyzerFromJson(json: string): AnalyzerOptions {
  const parsed: unknown = JSON.parse(json);
  const format = (parsed as { format?: unknown } | null)?.format ?? 1;
  if (
    parsed === null ||
    typeof parsed !== 'object' ||
    typeof (parsed as { stem?: unknown }).stem !== 'boolean' ||
    !Number.isSafeInteger(format) ||
    (format as number) < 1
  ) {
    throw new RangeError(`stored analyzer options are invalid: ${json}`);
  }
  return { stem: (parsed as { stem: boolean }).stem, format: format as number };
}

/** The canonical JSON form of analyzer options, for storage. */
export function analyzerToJson(options: AnalyzerOptions): string {
  return JSON.stringify({ stem: options.stem, format: options.format });
}
