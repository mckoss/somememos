// What every route accepts, as valibot schemas, and how a refused input
// becomes an HTTP error. The sync protocol's shapes (sync, change sets, the
// shared config) are core's (`sync.SyncRequestSchema` and others, shared
// with every client); the rest are the server's own and live here, beside
// the blog settings' schema in ./blog-settings.ts (with the rules it uses).
//
// Errors keep the codes the API has always used:
//
// - a body that is not a JSON object, or has a field it does not know:
//   400 `invalid-request`;
// - a field with a bad value: 400 `invalid-argument` (`invalid-request` on
//   the sync and change-set routes, `invalid-event` for a log entry or
//   change record in a sync request, `invalid-slug` for a blog slug);
// - a bad note path: 400 `invalid-path`; a note over the size limit: 413
//   `too-large`; too many entries in a list: `too-large` (400 on sync, 413
//   on a change set).
//
// What needs the brain (roles and exclusions, duplicate ids and paths,
// clocks, base hashes, name clashes) is checked by each route's handler,
// after its input has passed its schema.

import { type engine as coreEngine, sync } from '@somememos/core';
import * as v from 'valibot';
import { HttpError } from './errors.js';
import { isCommitId } from './git.js';

type Issue = sync.Issue;
/** An error's status and code. */
export type ErrorCode = readonly [status: number, code: string];

/**
 * `schema`'s value for `input`, or an `HttpError` for its first problem,
 * with the status and code `codeOf` gives it and a message that names the
 * field (`edit 2, to: …`) but never repeats the refused value.
 */
export function parseRequest<S extends v.GenericSchema>(
  schema: S,
  input: unknown,
  codeOf: (issue: Issue) => ErrorCode,
  whole = 'the request',
): v.InferOutput<S> {
  const parsed = sync.parseWith(schema, input);
  if (parsed.ok) return parsed.value;
  const [status, code] = codeOf(parsed.issue);
  throw new HttpError(status, code, sync.issueMessage(parsed.issue, whole));
}

/** The issue is about the body as a whole: not an object, or a field it does not know. */
export const aboutTheBody = (issue: Issue): boolean =>
  !issue.path?.length || (issue.expected === 'never' && issue.path.length === 1);

/** The codes of a body or query string whose bad fields are `field`. */
export const fieldCodes =
  (field = 'invalid-argument') =>
  (issue: Issue): ErrorCode => {
    if (issue.expected === sync.CHECKS.notePath) return [400, 'invalid-path'];
    if (issue.expected === sync.CHECKS.noteSize) return [413, 'too-large'];
    if (aboutTheBody(issue)) return [400, 'invalid-request'];
    return [400, field];
  };

/** `POST …/sync` (`sync.SyncRequestSchema`). */
export function syncCodes(issue: Issue): ErrorCode {
  if (issue.expected === sync.CHECKS.notePath) return [400, 'invalid-path'];
  if (issue.expected === sync.CHECKS.noteSize) return [413, 'too-large'];
  if (issue.expected === sync.CHECKS.count) return [400, 'too-large'];
  const keys = (issue.path ?? []).map((p) => p.key);
  const entry = keys[0] === 'events' || keys[0] === 'changes';
  // A log entry or change record whose fields are wrong (not one that is
  // not an object, has an unknown field or an over-long message).
  if (entry && issue.expected === sync.CHECKS.entry) return [400, 'invalid-event'];
  if (
    entry &&
    keys.length >= 3 &&
    issue.expected !== 'never' &&
    issue.expected !== sync.CHECKS.messageLength
  ) {
    return [400, 'invalid-event'];
  }
  return [400, 'invalid-request'];
}

/** `POST …/changes` (`sync.BatchRequestSchema`). */
export function batchCodes(issue: Issue): ErrorCode {
  if (issue.expected === sync.CHECKS.count) return [413, 'too-large'];
  return fieldCodes('invalid-request')(issue);
}

// ---------------------------------------------------------------------------
// Bodies

const optionalMessage = v.nullish(sync.MessageSchema);
const COMMIT = 'must be a commit id';
/** A full git commit id (path parameter or field). */
export const CommitIdSchema = v.pipe(
  v.string(COMMIT),
  v.check((s: string) => isCommitId(s), COMMIT),
);

/** `POST /api/brains`: the id and config are checked by the brain service (`BRAIN_ID`, `parseStoredConfig`). */
export const CreateBrainBody = sync.jsonObject(
  v.strictObject({ id: v.optional(v.unknown()), config: v.optional(v.unknown()) }),
);

const MUTATION = 'must be a mutation number (an integer >= 0)';
/** A names revision on the server: a mutation number. */
export const MutationSchema = v.pipe(
  v.number(MUTATION),
  v.safeInteger(MUTATION),
  v.minValue(0, MUTATION),
);

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const REF = 'must be a note id or a brain-relative path';
/**
 * A note or object as a client names it (`engine.NoteRef`, `engine.ObjectRef`):
 * an id, or a path (`a/Name.md`, or `a/b` for a folder). The engine checks the
 * rest.
 */
export const RefSchema = v.pipe(
  v.string(REF),
  v.minLength(1, REF),
  v.check((s) => new TextEncoder().encode(s).length <= sync.SYNC_LIMITS.maxPathBytes, REF),
  v.check((s) => !CONTROL.test(s), REF),
);

/** `PUT …/notes/{ref}`. An absent `baseHash` saves whatever is there; null creates. `asOf`: the mutation the text was rendered at (default: now). */
export const SaveNoteBody = sync.jsonObject(
  v.strictObject({
    text: sync.NoteTextSchema,
    baseHash: v.optional(v.nullable(sync.HashSchema)),
    asOf: v.optional(MutationSchema),
    message: optionalMessage,
  }),
);

/** `POST …/notes/{path}/restore`. */
export const RestoreBody = sync.jsonObject(
  v.strictObject({
    commit: CommitIdSchema,
    baseHash: v.optional(v.nullable(sync.HashSchema)),
    message: optionalMessage,
  }),
);

/** `POST …/move`: a note, folder or link (`from`: an id or a path) to the path `to`. */
export const MoveBody = sync.jsonObject(
  v.strictObject({
    from: RefSchema,
    to: RefSchema,
    asOf: v.optional(MutationSchema),
    message: optionalMessage,
  }),
);

/** `POST …/links`: another name (`path`) for `note`. */
export const LinkCreateBody = sync.jsonObject(
  v.strictObject({ note: RefSchema, path: sync.NotePathSchema, message: optionalMessage }),
);
/** `POST …/links/retarget`. */
export const LinkRetargetBody = sync.jsonObject(
  v.strictObject({ link: RefSchema, note: RefSchema, message: optionalMessage }),
);
/** `POST …/links/delete`. */
export const LinkDeleteBody = sync.jsonObject(
  v.strictObject({ link: RefSchema, message: optionalMessage }),
);
/** `POST …/folders/delete`. */
export const FolderDeleteBody = sync.jsonObject(
  v.strictObject({ folder: RefSchema, message: optionalMessage }),
);

/** `POST …/diary`; the date (default today) is checked by the engine. */
export const DiaryBody = sync.jsonObject(v.strictObject({ date: v.nullish(sync.MessageSchema) }));

// `PUT …/config` is core's `sync.ConfigPutRequestSchema`; `PUT …/blog` is
// `BlogSettingsBody` (./blog-settings.ts).

// ---------------------------------------------------------------------------
// Query strings (a parameter given empty counts as not given, except for text)

/**
 * A query string as an object: the first value of each parameter, on an
 * object with no prototype (so no parameter name can mean anything else).
 */
export function queryOf(params: URLSearchParams): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  for (const [key, value] of params) if (!(key in out)) out[key] = value;
  return out;
}

const blank = (value: string | undefined) => (value === '' ? undefined : value);
const INTEGER = /^-?[0-9]+$/;
const integer = (what = 'an integer') =>
  v.pipe(
    v.optional(v.string()),
    v.transform(blank),
    v.check((s) => s === undefined || INTEGER.test(s), `must be ${what}`),
    v.transform((s) => (s === undefined ? undefined : Number(s))),
    v.check((n) => n === undefined || Number.isSafeInteger(n), `must be ${what}`),
  );
const FLAGS: readonly (string | undefined)[] = [undefined, 'true', '1', 'false', '0'];
const flag = v.pipe(
  v.optional(v.string()),
  v.transform(blank),
  v.check((s) => FLAGS.includes(s), 'must be true or false'),
  v.transform((s) => (s === undefined ? undefined : s === 'true' || s === '1')),
);
const MODES: readonly (string | undefined)[] = [undefined, 'hot', 'trending', 'neglected', 'all'];
const mode = v.pipe(
  v.optional(v.string()),
  v.transform(blank),
  v.check((s) => MODES.includes(s), 'must be hot, trending, neglected or all'),
  v.transform((s) => s as coreEngine.RankMode | undefined),
);
const text = v.optional(v.string());

export const SearchQuery = v.object({
  q: v.optional(v.string(), ''),
  mode,
  limit: integer(),
  since: text,
  until: text,
});
export const ListQuery = v.object({ mode, limit: integer() });
export const LogQuery = v.object({
  note: v.optional(RefSchema),
  op: text,
  q: text,
  since: integer(),
  until: integer(),
  limit: integer(),
  all: flag,
});
export const ReadQuery = v.object({ record: flag });
const nonNegative = v.pipe(
  integer('an integer >= 0'),
  v.transform((n) => n ?? 0),
  v.minValue(0, 'must be an integer >= 0'),
);
export const NamesQuery = v.object({ since: nonNegative });
export const LinksQuery = v.object({ broken: flag });
/** `GET …/tree`: the outline from `folder` (an id or a path; default the root), `depth` levels deep. */
export const TreeQuery = v.object({
  folder: v.optional(RefSchema),
  depth: integer('an integer >= 0'),
});
export const DeleteQuery = v.object({ message: v.optional(sync.MessageSchema) });
export const HistoryQuery = v.object({
  limit: v.pipe(
    integer('1 to 1000'),
    v.transform((n) => n ?? 200),
    v.minValue(1, 'must be 1 to 1000'),
    v.maxValue(1000, 'must be 1 to 1000'),
  ),
});
export const VersionQuery = v.object({ hash: sync.HashSchema });
export const DiaryQuery = v.object({ date: text });
export const SlugQuery = v.object({ slug: v.optional(v.string(), '') });
export const AddressQuery = v.object({ path: sync.NotePathSchema });

/** A query string's value (`invalid-argument`, or `invalid-path` for a note path). */
export function parseQuery<S extends v.GenericSchema>(
  schema: S,
  params: URLSearchParams,
): v.InferOutput<S> {
  return parseRequest(schema, queryOf(params), fieldCodes(), 'the query');
}

// ---------------------------------------------------------------------------
// Accounts mode: device approval and clients (./auth-routes.ts)

const NAME = 'must be a client name: 1 to 100 characters';
/** A client's name, as the owner gives it. */
export const ClientNameSchema = v.pipe(
  v.string(NAME),
  v.check((s) => s.trim().length >= 1 && s.length <= 100, NAME),
);
const DAYS = 'must be 30, 90 or 365';
/** A token client's expiry, in days. */
export const ExpiryDaysSchema = v.pipe(
  v.number(DAYS),
  v.check((n) => n === 30 || n === 90 || n === 365, DAYS),
  v.transform((n) => n as 30 | 90 | 365),
);
/** `POST /api/auth/device`: what the CLI says it is (shown to the owner as unverified). */
export const DeviceStartBody = sync.jsonObject(
  v.strictObject({
    machine: v.optional(
      v.pipe(v.string('must be a string'), v.maxLength(100, 'must be at most 100 characters')),
    ),
  }),
);
/** `POST /api/auth/device/token`: the CLI's poll. */
export const DeviceTokenBody = sync.jsonObject(
  v.strictObject({
    deviceCode: v.pipe(
      v.string('must be the device code'),
      v.minLength(1, 'must be the device code'),
      v.maxLength(200, 'must be the device code'),
    ),
  }),
);
/** `POST /api/clients`: a token to copy. */
export const ClientCreateBody = sync.jsonObject(
  v.strictObject({ name: ClientNameSchema, expiresInDays: v.optional(ExpiryDaysSchema) }),
);
/** `POST /api/clients/{id}/rename`. */
export const ClientRenameBody = sync.jsonObject(v.strictObject({ name: ClientNameSchema }));
/** `POST /api/clients/{id}/renew`. */
export const ClientRenewBody = sync.jsonObject(
  v.strictObject({ expiresInDays: v.optional(ExpiryDaysSchema) }),
);
const CLIENT = 'must be a client id';
/** `?client=` on the change log and note history: a client id. */
export const ClientQuery = v.object({
  client: v.pipe(
    v.optional(v.string()),
    v.transform(blank),
    v.check((s) => s === undefined || /^c_[0-9a-z]{26}$/.test(s), CLIENT),
  ),
});
