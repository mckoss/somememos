// The wire shapes of sync protocol version 2 and the change-set route as
// valibot schemas (PLAN.md section 7, "Sync protocol, version 2"): one
// definition each, from which the types in ./protocol.ts and ./batch.ts are
// inferred. The server validates every request with them; a copy validates
// the server's sync response with `SyncResponseSchema` (`Engine.applySync`).
// Isomorphic. Every request carries the `PROTOCOL_HEADER`; a server refuses
// one without version 2 before it parses the body (`protocolProblem`).
//
// Notes travel by id, in stored form (links as `[[id:…]]`), on the sync
// route; the change-set route (the remote CLI) sends visible text with the
// names revision it was rendered at (`asOf`). Name records travel as `name`
// ops in a request and in the response's `names`, never among `events`.
//
// Requests are strict: an unknown field is refused, and every limit in
// `SYNC_LIMITS` is checked here. Responses are lenient (fields a newer server
// adds are ignored) and carry no request limits.
//
// Checks that need more than the value itself stay with their callers: a
// path's role in the brain's config, duplicate ids and paths within a
// request, a time ahead of the receiver's clock, base-hash comparison.
//
// Every message is plain and never repeats the input it refuses, apart from
// the name of an unknown field. `parseWith` reports the first problem only
// (validation stops there), as an issue the caller turns into its own error.

import * as v from 'valibot';
import { idKind, isFolderId, isNoteId, isObjectId } from '../names/ids.js';
import type { NameRecord } from '../names/records.js';
import { nameRecordProblem } from '../names/table.js';
import { CLIENT_ID } from '../storage/config.js';
import { MAX_ID_LENGTH } from '../storage/validate.js';
import { EVENT_KINDS } from '../timescore/kinds.js';
import { MAX_BATCH_OPS } from './batch.js';
import { SYNC_LIMITS, folderPathProblem, syncPathProblem } from './protocol.js';

// ---------------------------------------------------------------------------
// Checks with their own error codes

/**
 * Tags on the issues of the checks a caller may answer differently (the
 * server gives each its own status or error code): `issue.expected` is one
 * of these.
 */
export const CHECKS = Object.freeze({
  /** Not a syncable note path (`syncPathProblem`). */
  notePath: 'a syncable note path',
  /** A note text over `SYNC_LIMITS.maxNoteBytes`. */
  noteSize: 'a note within the size limit',
  /** A list with more entries than its limit. */
  count: 'a list within its limit',
  /** A message over `SYNC_LIMITS.maxMessageLength`. */
  messageLength: 'a message within the length limit',
  /** A log entry or name record that is invalid as a whole (`names.nameRecordProblem`). */
  entry: 'a valid log entry',
  /** Ops whose `seq` does not strictly increase. */
  order: 'ops in increasing seq order',
});

type Problem<T> = (value: T) => string | null;

/** A check that reports `problem`'s message (null: fine), tagged `tag`. */
function check<T>(tag: string, problem: Problem<T>) {
  return v.rawCheck<T>(({ dataset, addIssue }) => {
    if (!dataset.typed) return;
    const message = problem(dataset.value);
    if (message !== null) addIssue({ message, expected: tag });
  });
}

/** Whether `text` is at most `max` bytes as UTF-8, encoding it only when its length can't tell. */
export function fitsUtf8(text: string, max: number): boolean {
  if (text.length > max) return false; // every UTF-16 unit is at least one byte
  if (text.length * 3 <= max) return true; // and at most three
  return new TextEncoder().encode(text).length <= max;
}

// ---------------------------------------------------------------------------
// Fields

const isJsonObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * `schema` (an object or a variant of objects) for JSON objects only:
 * valibot's object schemas take an array as an object too.
 */
export function jsonObject<S extends v.GenericSchema>(schema: S) {
  return v.pipe(
    v.custom<Record<string, unknown>>(isJsonObject, 'must be an object'),
    schema as unknown as v.GenericSchema<Record<string, unknown>, v.InferOutput<S>>,
  );
}

const nonNegative = (what = 'an integer >= 0') =>
  v.pipe(
    v.number(`must be ${what}`),
    v.safeInteger(`must be ${what}`),
    v.minValue(0, `must be ${what}`),
  );

const SHA256 = /^[0-9a-f]{64}$/;
const HASH_MESSAGE = 'must be a SHA-256 hex hash';
/** A content hash: SHA-256, lower-case hex. */
export const HashSchema = v.pipe(v.string(HASH_MESSAGE), v.regex(SHA256, HASH_MESSAGE));

/**
 * A syncable note path (`syncPathProblem`; its issue is tagged
 * `CHECKS.notePath`, also when the field is missing or not a string).
 *
 * It starts from `optional` with a default so that an object runs it on a
 * missing field too (as null, which the path rule refuses); its declared
 * type is a required string, which is what it outputs whenever it passes.
 */
export const NotePathSchema = v.pipe(
  v.optional(v.unknown(), null),
  check<unknown>(CHECKS.notePath, syncPathProblem),
  v.transform((value) => value as string),
) as unknown as v.SchemaWithPipe<
  readonly [v.UnknownSchema, v.RawCheckAction<unknown>, v.TransformAction<unknown, string>]
>;

const idSchema = (test: (id: string) => boolean, what: string) =>
  v.pipe(v.string(`must be ${what}`), v.check(test, `must be ${what}`));

/** A note id (`names.isNoteId`). */
export const NoteIdSchema = idSchema(isNoteId, 'a note id');
/** A folder id, `f_root` included (`names.isFolderId`). */
export const FolderIdSchema = idSchema(isFolderId, 'a folder id');
/** A note, folder or link id (`names.isObjectId`). */
export const ObjectIdSchema = idSchema(isObjectId, 'an object id');

/** A path a move goes to: a note or link path (`syncPathProblem`), or a folder path for a folder id (`folderPathProblem`). */
const movePath = v.pipe(v.string('must be a path'), v.minLength(1, 'must be a path'));

const NAME_OPS = ['create', 'rename', 'move', 'retarget', 'delete', 'merge'] as const;
const OBJECTS = ['note', 'folder', 'link'] as const;

const nameRecordEntries = {
  op: v.picklist(NAME_OPS, `must be one of ${NAME_OPS.join(', ')}`),
  id: ObjectIdSchema,
  object: v.picklist(OBJECTS, `must be one of ${OBJECTS.join(', ')}`),
  parent: v.nullable(FolderIdSchema),
  name: v.nullable(v.string('must be a string or null')),
  target: v.optional(NoteIdSchema),
  into: v.optional(ObjectIdSchema),
};
const validRecord = <T extends NameRecord>() => check<T>(CHECKS.entry, (r) => nameRecordProblem(r));
const strictRecord = v.strictObject(nameRecordEntries);
const looseRecord = v.object(nameRecordEntries);

/**
 * A name record (`names.NameRecord`) as a client sends it: never a `merge`,
 * which only the server makes.
 */
export const SyncNameRecordSchema = jsonObject(
  v.pipe(
    strictRecord,
    validRecord<v.InferOutput<typeof strictRecord>>(),
    check<v.InferOutput<typeof strictRecord>>(CHECKS.entry, (r) =>
      r.op === 'merge' ? 'only the server merges' : null,
    ),
  ),
);
/** A name record as the server sends it (any op). */
export const NameRecordSchema = jsonObject(
  v.pipe(looseRecord, validRecord<v.InferOutput<typeof looseRecord>>()),
);

/** A note's text, at most `SYNC_LIMITS.maxNoteBytes` as UTF-8 (`CHECKS.noteSize`). */
export const NoteTextSchema = v.pipe(
  v.string('must be a string'),
  check<string>(CHECKS.noteSize, (text) =>
    fitsUtf8(text, SYNC_LIMITS.maxNoteBytes)
      ? null
      : `the note is larger than ${SYNC_LIMITS.maxNoteBytes} bytes`,
  ),
);

/** A change message, at most `SYNC_LIMITS.maxMessageLength` characters (`CHECKS.messageLength`). */
export const MessageSchema = v.pipe(
  v.string('must be a string'),
  check<string>(CHECKS.messageLength, (text) =>
    text.length > SYNC_LIMITS.maxMessageLength
      ? `is longer than ${SYNC_LIMITS.maxMessageLength} characters`
      : null,
  ),
);

/** A client id, as `BrainConfig.clientId` allows. */
export const ClientIdSchema = v.pipe(
  v.string('must be a client id'),
  v.regex(CLIENT_ID, 'must be a client id (letters, digits, ".", "_", ":" and "-")'),
);

/**
 * A list checked for its count before its entries (`CHECKS.count`), so an
 * over-long one is refused without looking at them.
 */
function limitedList<T extends v.GenericSchema>(item: T, max: number, what: string, min = 0) {
  return v.pipe(
    v.array(v.unknown(), 'must be an array'),
    check<unknown[]>(CHECKS.count, (list) => (list.length > max ? `at most ${max} ${what}` : null)),
    v.check((list) => list.length >= min, 'must not be empty'),
    v.array(item),
    v.readonly<v.InferOutput<T>[]>(),
  );
}

const list = <T extends v.GenericSchema>(item: T) =>
  v.pipe(v.array(item, 'must be an array'), v.readonly<v.InferOutput<T>[]>());

const nonEmpty = v.pipe(
  v.string('must be a non-empty string'),
  v.minLength(1, 'must be a non-empty string'),
);
const ENTRY_ID = `must be a string of 1 to ${MAX_ID_LENGTH} characters`;
const entryId = v.pipe(
  v.string(ENTRY_ID),
  v.minLength(1, ENTRY_ID),
  v.maxLength(MAX_ID_LENGTH, ENTRY_ID),
);
const UNIX_TIME = 'must be an integer (Unix seconds)';
const unixTime = v.pipe(v.number(UNIX_TIME), v.safeInteger(UNIX_TIME));

// ---------------------------------------------------------------------------
// Log entries and change records

const eventEntries = {
  id: entryId,
  kind: v.picklist(EVENT_KINDS, `must be one of ${EVENT_KINDS.join(', ')}`),
  item: NoteIdSchema,
  time: unixTime,
  client: nonEmpty,
};

/** An event as sync sends it (`storage.EventInput`). Name entries never travel here. */
export const SyncEventSchema = jsonObject(v.strictObject(eventEntries));
const responseEvent = jsonObject(v.object(eventEntries));

const changeEntries = <M extends v.GenericSchema<unknown, string>>(message: M) => ({
  id: entryId,
  time: unixTime,
  client: nonEmpty,
  message: v.nullish(message, null),
  op: v.nullish(nonEmpty, null),
  notes: v.optional(list(NoteIdSchema), []),
  conflictOf: v.nullish(NoteIdSchema, null),
});

/** A change record as sync sends it (`storage.ChangeInput`); a request's messages are limited. */
export const SyncChangeSchema = jsonObject(v.strictObject(changeEntries(MessageSchema)));
const responseChange = jsonObject(v.object(changeEntries(v.string('must be a string'))));

// ---------------------------------------------------------------------------
// The sync request

const positive = (what = 'an integer >= 1') =>
  v.pipe(
    v.number(`must be ${what}`),
    v.safeInteger(`must be ${what}`),
    v.minValue(1, `must be ${what}`),
  );

/**
 * One op of a copy's local queue (PLAN.md section 7, version 2), applied by
 * the server in `seq` order inside one transaction, on top of the names as
 * of the request's `since`:
 *
 * - `name`: a name entry (`storage.NameInput` with its record id, time and
 *   the request's client): create, rename, move, retarget or delete of a
 *   note, folder or link. The server checks it against its table (the
 *   conflict table in PLAN.md section 4) and may apply another record in its
 *   place (a clashing new note becomes `name.conflict-<client>-<date>`); the
 *   record it applied comes back in `names`.
 * - `write`: a note's stored form, applied only when `baseHash` is the note's
 *   current hash on the server (`null`: the note has no text there yet).
 * - `delete`: removes a note's text, under the same base check. Deleting a
 *   note is a `delete` op followed by the `name` op with its delete record; a
 *   rejected one rejects the other (`depends-on-rejected`).
 *
 * An op on an object that an earlier rejected op of the request made is
 * rejected with `depends-on-rejected`.
 */
const syncOpShape = v.variant(
  'op',
  [
    v.strictObject({
      /** The op's place in the copy's queue: positive, strictly increasing within a request. Results are matched by it. */
      seq: positive(),
      op: v.literal('name'),
      /** The name entry's record id (`storage.NameInput.id`): retries are deduplicated by it. */
      id: entryId,
      /** When the copy recorded it, Unix seconds. */
      time: unixTime,
      record: SyncNameRecordSchema,
    }),
    v.strictObject({
      seq: positive(),
      op: v.literal('write'),
      id: NoteIdSchema,
      /** The hash the edit was made against; null means "no text yet". */
      baseHash: v.nullable(HashSchema),
      /** The note's new stored form. */
      text: NoteTextSchema,
    }),
    v.strictObject({
      seq: positive(),
      op: v.literal('delete'),
      id: NoteIdSchema,
      baseHash: HashSchema,
    }),
  ],
  'must be "name", "write" or "delete"',
);
export const SyncOpSchema = jsonObject(syncOpShape);

const increasingSeq = <T extends { readonly seq: number }>() =>
  check<readonly T[]>(CHECKS.order, (ops) => {
    for (let i = 1; i < ops.length; i++) {
      if ((ops[i] as T).seq <= (ops[i - 1] as T).seq) {
        return `op ${i + 1}: seq must be greater than the op before it`;
      }
    }
    return null;
  });

/** `POST /api/brains/{brain}/sync`, protocol version 2. */
const syncRequestShape = v.strictObject({
  /** The copy's base: the last server mutation number it has applied (0 for none). */
  since: nonNegative(),
  /** The id of the client sending this (`BrainConfig.clientId`): the client of every `name` op. */
  client: v.optional(ClientIdSchema),
  /**
   * The shared-config revision this copy has (./config.ts). When given and
   * not the server's, the server applies nothing and answers 409
   * `config-changed` with its config and revision.
   */
  configRevision: v.optional(nonNegative()),
  /**
   * A config change that travels with the ops, applied in the same
   * transaction (a folder rename that rewrote a role pattern; PLAN.md section
   * 7). Checked by `parseBrainConfig` on the server. Requires `configRevision`.
   */
  config: v.optional(v.nonNullish(v.unknown(), 'must be a config')),
  /** The local queue, in seq order. */
  ops: v.optional(
    v.pipe(
      limitedList(SyncOpSchema, SYNC_LIMITS.maxOps, 'ops per request'),
      increasingSeq<v.InferOutput<typeof SyncOpSchema>>(),
    ),
    [],
  ),
  /** Events this copy logged (or received from elsewhere and has not pushed). */
  events: v.optional(limitedList(SyncEventSchema, SYNC_LIMITS.maxEvents, 'events per request'), []),
  changes: v.optional(
    limitedList(SyncChangeSchema, SYNC_LIMITS.maxChanges, 'changes per request'),
    [],
  ),
});
export const SyncRequestSchema = jsonObject(syncRequestShape);

// ---------------------------------------------------------------------------
// The sync response (lenient: see the top of this file)

const nullableHash = v.optional(v.nullable(HashSchema));

/**
 * One result per op, matched by `seq`:
 *
 * - `applied`: done, with `mutation`, the number it took. For a `write`,
 *   `hash` is the note's new hash. For a `name` op the record applied is in
 *   the response's `names`; `name` is set when the server gave the object
 *   another name than the one asked for (a new note clashing in its folder).
 * - `duplicate`: the server already holds exactly this (a retried request);
 *   `hash` as for applied.
 * - `conflict` (`write`, `delete`): the note changed on the server since
 *   `baseHash`; nothing was stored. `currentHash`/`currentText` are the
 *   server's stored form (null when it has none). The copy keeps its version
 *   as a conflict copy, a new note beside the original.
 * - `rejected`: not allowed (`reason`); nothing was stored. For
 *   `name-taken`, `name` is the object's name on the server, which the copy
 *   takes. `currentHash`/`currentText` as for a conflict, for a `write`.
 *
 * `mergedInto` is set when the server merged the op's object into another
 * one of the same name (two folders made on two replicas, or two dangling
 * targets): the op's id is now an alias of `mergedInto`.
 */
const syncOpResultShape = v.object({
  seq: v.number('must be a number'),
  status: v.picklist(['applied', 'duplicate', 'conflict', 'rejected']),
  /** `rejected` only. A newer server may send a reason this copy does not know. */
  reason: v.optional(v.string('must be a string')),
  mutation: v.optional(nonNegative()),
  name: v.optional(v.string('must be a string')),
  mergedInto: v.optional(ObjectIdSchema),
  hash: nullableHash,
  currentHash: nullableHash,
  currentText: v.optional(v.nullable(v.string('must be a string'))),
});
export const SyncOpResultSchema = jsonObject(syncOpResultShape);

/**
 * A name entry the server accepted: `storage.NameInput` with its mutation
 * number. Every one after `since`, in mutation order, from any client (the
 * copy's own included, so it can settle them), excluded objects left out.
 */
const syncNameShape = v.object({
  mutation: positive(),
  /** The record id. */
  id: v.string('must be a string'),
  time: unixTime,
  client: v.string('must be a string'),
  record: NameRecordSchema,
});
export const SyncNameSchema = jsonObject(syncNameShape);

/**
 * A note's text after the response's window, by id, in stored form: the
 * current text, or `deleted` when it has none any more. Names come
 * separately, in `names`.
 */
const syncNoteShape = v.union(
  [
    v.object({ id: NoteIdSchema, hash: HashSchema, text: v.string() }),
    v.object({ id: NoteIdSchema, deleted: v.literal(true) }),
  ],
  'must be a note with an id and a hash and text, or deleted: true',
);
export const SyncNoteSchema = jsonObject(syncNoteShape);

const syncResponseShape = v.object({
  /** The protocol version the server speaks (`SYNC_PROTOCOL_VERSION`). */
  protocol: v.optional(nonNegative()),
  /**
   * The server's mutation number this response brings the copy up to: store
   * it as the next `since`. Less than the server's counter while `more`.
   */
  mutation: nonNegative(),
  /** True when more changes remain after `mutation`: repeat the request with it. */
  more: v.optional(v.boolean('must be true or false'), false),
  /** One per op, in request order. */
  results: v.optional(list(SyncOpResultSchema), []),
  /** Name entries after `since` (through `mutation`), in mutation order. Apply them before `notes`. */
  names: v.optional(list(SyncNameSchema), []),
  /** Notes whose text changed after `since` (through `mutation`), in mutation order. */
  notes: v.optional(list(SyncNoteSchema), []),
  /** Events and change records after `since` (through `mutation`), from any client. */
  events: v.optional(list(responseEvent), []),
  changes: v.optional(list(responseChange), []),
});
export const SyncResponseSchema = jsonObject(syncResponseShape);

/** `GET /api/brains/{brain}/names?since=`: the remote CLI's copy of the name table. */
const namesResponseShape = v.object({
  protocol: v.optional(nonNegative()),
  /** The server's mutation number the list runs to: the names revision of the whole table. */
  mutation: nonNegative(),
  /** Name entries with `since < mutation <= mutation`, in mutation order; excluded objects left out. */
  names: v.optional(list(SyncNameSchema), []),
});
export const NamesResponseSchema = jsonObject(namesResponseShape);

// ---------------------------------------------------------------------------
// The change-set route and the shared config

/**
 * One op of a change set (`POST /api/brains/{brain}/changes`), the remote
 * CLI's commit. Text is **visible** text, read back by the server against the
 * names as of the request's `asOf`.
 *
 * - `write` an existing note by `id`, or a new note at `path` (a path that
 *   names an existing note at `asOf` writes that note). Exactly one of the
 *   two. `baseHash` is the stored-form hash the edit was made against (null:
 *   a new note).
 * - `delete` a note by id.
 * - `move` a note, folder or link (`id`) to `to`: a note or link path
 *   (`a/b/Name.md`), or a folder path (`a/b`) for a folder. Renames are moves.
 */
const moveOp = v.strictObject({ op: v.literal('move'), id: ObjectIdSchema, to: movePath });
const batchOpShape = v.variant(
  'op',
  [
    v.pipe(
      v.strictObject({
        op: v.literal('write'),
        id: v.optional(NoteIdSchema),
        path: v.optional(NotePathSchema),
        text: NoteTextSchema,
        baseHash: v.nullable(HashSchema),
      }),
      v.check(
        (o) => (o.id === undefined) !== (o.path === undefined),
        'a write names a note by id or by path, not both',
      ),
    ),
    v.strictObject({ op: v.literal('delete'), id: NoteIdSchema, baseHash: HashSchema }),
    v.pipe(
      moveOp,
      check<v.InferOutput<typeof moveOp>>(CHECKS.notePath, (o) =>
        idKind(o.id) === 'folder' ? folderPathProblem(o.to) : syncPathProblem(o.to),
      ),
    ),
  ],
  'must be "write", "delete" or "move"',
);
export const BatchOpSchema = jsonObject(batchOpShape);

const batchRequestShape = v.strictObject({
  /** The names revision (the server's mutation number) the visible text was rendered at. */
  asOf: nonNegative(),
  /** The change record's message (the reason); optional. */
  message: v.nullish(MessageSchema),
  ops: limitedList(BatchOpSchema, MAX_BATCH_OPS, 'ops per change set', 1),
});
export const BatchRequestSchema = jsonObject(batchRequestShape);

/**
 * `PUT /api/brains/{brain}/config`. The config itself is checked by
 * `parseBrainConfig` (which reports every problem at once).
 */
const configPutRequestShape = v.strictObject({
  baseRevision: nonNegative(),
  config: v.nonNullish(v.unknown(), 'is required'),
});
export const ConfigPutRequestSchema = jsonObject(configPutRequestShape);

// ---------------------------------------------------------------------------
// Running a schema

/** An issue of a failed check (valibot's). */
export type Issue = v.BaseIssue<unknown>;

const NAMED_LISTS: Readonly<Record<string, string>> = {
  names: 'name',
  events: 'event',
  changes: 'change',
  ops: 'op',
  results: 'result',
  notes: 'note',
};

const isUnknownKey = (issue: Issue): boolean =>
  (issue.type === 'strict_object' || issue.type === 'object') && issue.expected === 'never';

/** Where an issue is: `edit 2, to`, `since`, or '' for the whole value. */
export function issueLocation(issue: Issue): string {
  const keys = (issue.path ?? []).map((p) => p.key);
  // An unknown field is reported on the object that has it.
  if (isUnknownKey(issue)) keys.pop();
  const parts: string[] = [];
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const next = keys[i + 1];
    if (typeof key === 'string' && typeof next === 'number' && NAMED_LISTS[key]) {
      parts.push(`${NAMED_LISTS[key]} ${next + 1}`);
      i++;
    } else if (typeof key === 'number') {
      parts.push(`entry ${key + 1}`);
    } else {
      parts.push(String(key));
    }
  }
  return parts.join(', ');
}

const TYPE_NAMES: Readonly<Record<string, string>> = {
  Object: 'an object',
  Array: 'an array',
  string: 'a string',
  number: 'a number',
  boolean: 'true or false',
};

/** A plain message for an issue its schema gave none, never naming the refused value. */
function fallbackMessage(issue: Issue): string {
  if (isUnknownKey(issue)) {
    const key = issue.path?.at(-1)?.key;
    return `unknown field ${JSON.stringify(String(key).slice(0, 64))}`;
  }
  // JSON has no undefined: a missing field.
  if (issue.kind === 'schema' && issue.received === 'undefined') return 'is required';
  const expected = issue.expected ?? 'valid';
  return `must be ${TYPE_NAMES[expected] ?? expected.replace(/[()]/g, '').replaceAll(' | ', ' or ')}`;
}

/** An issue's message with its location (`edit 2, to: …`). */
export function issueMessage(issue: Issue, whole = 'the request'): string {
  const where = issueLocation(issue) || whole;
  return `${where}: ${issue.message}`;
}

export type Parsed<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly issue: Issue };

/**
 * Runs `schema` on `input`, stopping at the first problem. The value is a
 * new object, sharing the input's strings (nothing large is copied).
 */
export function parseWith<S extends v.GenericSchema>(
  schema: S,
  input: unknown,
): Parsed<v.InferOutput<S>> {
  const result = v.safeParse(schema, input, { abortEarly: true, message: fallbackMessage });
  if (result.success) return { ok: true, value: result.output };
  return { ok: false, issue: result.issues[0] as Issue };
}
