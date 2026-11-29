// `POST /api/brains/{brain}/sync`, protocol version 2 (PLAN.md section 7,
// "Sync protocol, version 2", and the conflict table in section 4, "When two
// replicas disagree"): validation of the request, and the server's side of a
// sync, run inside `BrainService.withBrain`. Core's `ModelSyncServer`
// (`@somememos/core/testing/brain`) is the reference for the rules; this
// server gives the same results for the same requests (./sync.test.ts
// checks it on generated request sequences).
//
// Order, all in the brain's one transaction:
//
// 1. A config that travels with the ops (a folder rename that rewrote a role
//    pattern) is applied first (./config-sync.ts).
// 2. The ops, in `seq` order, against the server's names (the accepted
//    entries, as of now) and its notes. Each applied name record takes the
//    next mutation number at once; it is checked against the table with the
//    records before it applied.
// 3. The applied writes and deletes then take their numbers, in seq order:
//    after every name of the request, so a page never carries a note before
//    the names that place it.
// 4. Everything accepted is stored without logging events
//    (`Engine.applyRemote`): the name entries as accepted, the texts, the
//    events and change records (ids the brain has are skipped). One git
//    commit holds the request's texts and `names.json`; events and change
//    records take their numbers last.
// 5. The response page: everything after `since`, from any client (this
//    copy's own included, so it settles its pending names), paged.
//
// Clients (accounts mode, `SyncOptions.bindClients`). The route has already
// bound every client id the request names to the authenticated client
// (`Accounts.bindCopies`). A name op whose entry id the brain holds under
// another client is `rejected`, `invalid`, never `duplicate`; an event or
// change record whose id the brain holds under another client refuses the
// whole request (409 `id-taken`). The model server does the same with
// `bindClients`.
//
// Paging. A page is a window of mutation numbers `(since, mutation]`: at most
// `pageSize` numbers that carry something, and about `PAGE_TEXT_BYTES` of
// note text (always at least one note). A page carries every name entry,
// note state, event and change record numbered in its window, the names
// before the notes. Because every name a note needs has a smaller number than
// the note's text (step 3 above, and `stampNames` for the engine routes), no
// cut can give a copy a note before the names that place it. A copy with
// `more: true` asks again with `since` = the page's `mutation`; it sends its
// ops only once (a repeat is a duplicate), so results always come with the
// first page. Its own names may then arrive on a later page, which is when
// it settles them.

import { markdown, names, storage, sync } from '@somememos/core';
import type { BrainContext } from './brains.js';
import { applySyncConfig } from './config-sync.js';
import { HttpError } from './errors.js';
import { noteFile } from './git-text.js';
import { parseRequest, syncCodes } from './requests.js';
import {
  holdsExcluded,
  isExcludedEntry,
  isExcludedObject,
  isExcludedRef,
  subtreePathProblem,
  wireName,
} from './server-names.js';

/**
 * Validates a sync request: its shape and limits (`sync.SyncRequestSchema`,
 * errors as `syncCodes` maps them), then what needs the clock. Throws an
 * `HttpError` (400, 413 or 422) naming the problem, never a path; nothing is
 * changed by an invalid request.
 */
export function parseSyncRequest(body: unknown, now: number): sync.SyncRequest {
  const request = parseRequest(sync.SyncRequestSchema, body, syncCodes);
  if (request.config !== undefined && request.configRevision === undefined) {
    throw new HttpError(400, 'invalid-request', 'config: needs the configRevision it was based on');
  }
  const at = now + sync.SYNC_CLOCK_SKEW;
  const future = (where: string) =>
    new HttpError(
      422,
      'future-event',
      `${where} is dated in the future; is this device's clock right?`,
    );
  request.events.forEach((e, i) => {
    if (e.time > at) throw future(`event ${i + 1}`);
  });
  request.changes.forEach((c, i) => {
    if (c.time > at) throw future(`change ${i + 1}`);
  });
  request.ops.forEach((op, i) => {
    if (op.op === 'name' && op.time > at) throw future(`op ${i + 1}`);
  });
  return request;
}

/** Text in one response page, at most (beyond the first note). */
export const PAGE_TEXT_BYTES = 16 * 1024 * 1024;

type NameOp = Extract<sync.SyncOp, { op: 'name' }>;
type TextOp = Exclude<sync.SyncOp, NameOp>;

interface Text {
  readonly text: string;
  readonly hash: string;
}

/** What one request does, op by op (see the top of this file). */
class Run {
  readonly results: sync.SyncOpResult[] = [];
  /** Name entries accepted, in order. */
  readonly accepted: sync.SyncName[] = [];
  /** Text ops applied, in seq order, with the result to number. */
  readonly applied: { note: string; state: Text | null; result: { mutation?: number } }[] = [];
  private readonly failed = new Set<string>();
  /** Note texts as this request has left them so far (absent: as stored). */
  private readonly texts = new Map<string, Text | null>();

  private readonly ctx: BrainContext;
  private readonly table: names.NameTable;
  private readonly done: ReadonlyMap<
    string,
    { readonly mutation: number; readonly client: string }
  >;
  /** Entry ids the log holds that are not accepted names (events): never reused. */
  private readonly taken: ReadonlySet<string>;
  private readonly classifier: markdown.RoleClassifier;
  private readonly client: string;
  private readonly bindClients: boolean;

  constructor(
    ctx: BrainContext,
    table: names.NameTable,
    done: ReadonlyMap<string, { readonly mutation: number; readonly client: string }>,
    taken: ReadonlySet<string>,
    classifier: markdown.RoleClassifier,
    client: string,
    bindClients: boolean,
  ) {
    this.ctx = ctx;
    this.table = table;
    this.done = done;
    this.taken = taken;
    this.classifier = classifier;
    this.client = client;
    this.bindClients = bindClients;
  }

  private reject(
    seq: number,
    reason: storage.RejectReason,
    extra: Partial<sync.SyncOpResult> = {},
  ): sync.SyncOpResult {
    return { seq, status: 'rejected', reason, ...extra };
  }

  private excludedPath(record: names.NameRecord): boolean {
    if (record.parent === null || record.name === null) return false;
    const folder = this.table.path(this.table.resolveAlias(record.parent));
    if (folder === null) return false;
    const file = record.object === 'folder' ? `${record.name}/x.md` : `${record.name}.md`;
    const path = folder === '' ? file : `${folder}/${file}`;
    return this.classifier.classify(path)?.role === 'excluded';
  }

  /**
   * True when a record would act on excluded territory from outside it: its
   * object (or, for a link, its note) is excluded now, or it moves, renames
   * or deletes a folder that holds an excluded object. A config that travels
   * with the request (a folder rename that rewrote a role pattern) is
   * already applied, so the patterns judged here are the new ones.
   */
  private touchesExcluded(record: names.NameRecord): boolean {
    const t = this.table;
    if (t.get(record.id) !== undefined) {
      if (isExcludedRef(this.classifier, t, record.id)) return true;
      const id = t.resolveAlias(record.id);
      if (t.get(id)?.object === 'folder' && holdsExcluded(this.classifier, t, id)) return true;
    }
    if (typeof record.target === 'string' && isExcludedRef(this.classifier, t, record.target)) {
      return true;
    }
    if (typeof record.into === 'string' && isExcludedRef(this.classifier, t, record.into)) {
      return true;
    }
    return false;
  }

  async name(op: NameOp): Promise<sync.SyncOpResult> {
    const prior = this.done.get(op.id);
    const done = prior?.mutation ?? this.accepted.find((n) => n.id === op.id)?.mutation;
    const rec = op.record;
    const fail = (reason: storage.RejectReason, extra: Partial<sync.SyncOpResult> = {}) => {
      this.failed.add(rec.id);
      return this.reject(op.seq, reason, extra);
    };
    // Another client's entry id is refused, not taken for a retry of it.
    if (this.bindClients && prior !== undefined && prior.client !== this.client) {
      return fail('invalid');
    }
    if (done !== undefined) return { seq: op.seq, status: 'duplicate', mutation: done };
    if (this.taken.has(op.id)) return fail('invalid');
    const deps = [rec.id, rec.parent, rec.target].filter((d): d is string => typeof d === 'string');
    if (deps.some((d) => this.failed.has(d))) return fail('depends-on-rejected');
    if (this.touchesExcluded(rec) || this.excludedPath(rec)) return fail('excluded');
    const t = this.table;
    let applied: names.NameRecord = rec;
    const extra: Partial<sync.SyncOpResult> = {};
    const next = t.revision + 1;
    if (rec.op === 'create' && rec.object === 'note' && rec.parent !== null) {
      const existing = t.get(rec.id);
      if (t.isAlias(rec.id) || (existing && existing.parent !== null)) return fail('claimed');
      const check = t.check(rec, next);
      if (!check.ok && check.reason === 'name-taken') {
        const parent = t.resolveAlias(rec.parent);
        const taken = (candidate: string) =>
          t
            .children(parent)
            .some(
              (c) =>
                c.name !== null &&
                names.entryKey(c.object, c.name) === names.entryKey('note', candidate),
            );
        const date = new Date(this.ctx.now * 1000).toISOString().slice(0, 10);
        const name = sync.conflictName(rec.name as string, this.client, date, taken);
        applied = { ...rec, name };
        extra.name = name;
      }
    } else if (rec.op === 'create' && rec.object === 'note' && rec.parent === null) {
      if (!t.get(rec.id) && rec.name !== null) {
        const first = t.danglingByKey(names.normalizeDanglingKey(rec.name))[0];
        if (first !== undefined) {
          applied = names.mergeRecord(
            { id: rec.id, object: 'note', parent: null, name: null },
            first,
          );
          extra.mergedInto = first;
        }
      }
    } else if (rec.op === 'create' && rec.object === 'folder') {
      const check = t.check(rec, next);
      if (
        !check.ok &&
        check.reason === 'name-taken' &&
        check.object === 'folder' &&
        !t.get(rec.id)
      ) {
        applied = names.mergeRecord(
          { id: rec.id, object: 'folder', parent: null, name: null },
          check.existing,
        );
        extra.mergedInto = check.existing;
      }
    }
    // A name no syncable path can carry (sync.syncPathProblem: a lone
    // surrogate, a dot segment, a path too long) is never stored here.
    if (!this.storable(applied)) return fail('invalid');
    const check = t.check(applied, next);
    if (!check.ok) {
      if (check.reason === 'name-taken') {
        const name = t.get(rec.id)?.name;
        return fail('name-taken', name ? { name } : {});
      }
      if (check.reason === 'cycle') return fail('cycle');
      return fail('invalid');
    }
    const mutation = await this.number(1);
    const result = t.apply(applied, mutation);
    if (!result.ok) throw new Error('a name record the table accepted did not apply');
    this.accepted.push({
      mutation,
      id: op.id,
      time: op.time,
      client: this.client,
      record: applied,
    });
    return { seq: op.seq, status: 'applied', mutation, ...extra };
  }

  private storable(record: names.NameRecord): boolean {
    if (record.name === null) return true;
    // A new unplaced name: at most 255 bytes, no lone surrogate (names.newNameProblem).
    if (record.parent === null) return names.newNameProblem(record.name) === null;
    const folder = this.table.path(this.table.resolveAlias(record.parent));
    if (folder === null) return true; // the table refuses it anyway
    const path = folder === '' ? record.name : `${folder}/${record.name}`;
    const id = this.table.resolveAlias(record.id);
    // A folder moved or renamed takes everything inside it along: each path must still fit.
    if (record.object === 'folder' && this.table.get(id)?.parent != null) {
      return subtreePathProblem(this.table, id, path) === null;
    }
    return record.object === 'folder'
      ? sync.folderPathProblem(path) === null
      : sync.syncPathProblem(`${path}.md`) === null;
  }

  private async current(id: string): Promise<Text | null> {
    if (this.texts.has(id)) return this.texts.get(id) ?? null;
    const text = await this.ctx.text.read(id);
    const cur = text === undefined ? null : { text, hash: await storage.contentHash(text) };
    this.texts.set(id, cur);
    return cur;
  }

  async text(op: TextOp): Promise<sync.SyncOpResult> {
    // An excluded note is refused before anything about it is read: the
    // result carries no text and no hash (knowing an id never yields content).
    if (isExcludedRef(this.classifier, this.table, op.id)) {
      this.failed.add(op.id);
      return this.reject(op.seq, 'excluded');
    }
    const cur = await this.current(op.id);
    const current = { currentHash: cur?.hash ?? null, currentText: cur?.text ?? null };
    if (this.failed.has(op.id)) return this.reject(op.seq, 'depends-on-rejected', current);
    const fail = (reason: storage.RejectReason) => {
      this.failed.add(op.id);
      return this.reject(op.seq, reason, current);
    };
    if (this.table.isAlias(op.id)) return fail('claimed');
    const path = this.table.path(op.id);
    const role = path === null ? null : (this.classifier.classify(path)?.role ?? null);
    const curHash = cur?.hash ?? null;
    if (op.op === 'write') {
      if (cur && cur.text === op.text) return { seq: op.seq, status: 'duplicate', hash: cur.hash };
      // A note with no folder was deleted by another replica: an edit racing
      // that delete is stale even when the delete took no text with it (after
      // a reset), as in the model server (core's testing/sync-server.ts).
      if (op.baseHash !== curHash || path === null) {
        this.failed.add(op.id);
        return { seq: op.seq, status: 'conflict', ...current };
      }
      if (role === 'source' && cur) return fail('source-immutable');
      // A placed note this brain gives no role (or no syncable path) is not stored here.
      if (path !== null && (role === null || !sync.isSyncablePath(path))) return fail('invalid');
      const state = { text: op.text, hash: await storage.contentHash(op.text) };
      this.texts.set(op.id, state);
      const result: sync.SyncOpResult = { seq: op.seq, status: 'applied', hash: state.hash };
      this.applied.push({ note: op.id, state, result });
      return result;
    }
    if (curHash === null) return { seq: op.seq, status: 'duplicate' };
    if (op.baseHash !== curHash) {
      this.failed.add(op.id);
      return { seq: op.seq, status: 'conflict', ...current };
    }
    this.texts.set(op.id, null);
    const result: sync.SyncOpResult = { seq: op.seq, status: 'applied' };
    this.applied.push({ note: op.id, state: null, result });
    return result;
  }

  /** The next `n` mutation numbers; returns the first. */
  async number(n: number): Promise<number> {
    const rows = await this.ctx.query<{ seq: string }>(
      'SELECT somememos_advance_mutation_seq($1, $2) AS seq',
      [this.ctx.brainId, n],
    );
    return Number((rows[0] as { seq: string }).seq) - n + 1;
  }
}

export interface SyncOptions {
  /** Accounts mode: refuse record ids another client used (see the top of this file). */
  readonly bindClients?: boolean;
  /** The client of the request's name ops when it names none (default `unknown-client`). */
  readonly defaultClient?: string;
  /**
   * Accounts mode: binds the client ids the request writes under to the
   * authenticated client (`Accounts.bindCopies`; throws 403 otherwise):
   * the request's own client and those of the events and change records the
   * brain does not hold yet. A record it already holds under the same client
   * is a duplicate and writes nothing (an export imported on another device
   * pushes such records back).
   */
  readonly bind?: (clientIds: readonly string[]) => Promise<void>;
}

/**
 * Runs a validated sync request against a held brain and builds the
 * response page (see the top of this file).
 */
export async function runSync(
  ctx: BrainContext,
  request: sync.SyncRequest,
  pageSize: number,
  options: SyncOptions = {},
): Promise<sync.SyncResponse> {
  const counter = await ctx.counter();
  if (request.since > counter) {
    throw new HttpError(
      409,
      'since-ahead',
      `since (${request.since}) is ahead of this brain's mutation counter (${counter}): the copy synced with another server or brain; reset its sync state`,
    );
  }
  if (request.config !== undefined) {
    await applySyncConfig(ctx, request.configRevision as number, request.config);
  }
  const classifier = markdown.createRoleClassifier(ctx.config.roles);
  const client = request.client ?? options.defaultClient ?? 'unknown-client';
  const bindClients = options.bindClients ?? false;
  if (bindClients) {
    const held = await refuseTakenIds(ctx, request);
    await options.bind?.([
      client,
      ...request.events.filter((e) => !held.has(`events:${e.id}`)).map((e) => e.client),
      ...request.changes.filter((c) => !held.has(`changes:${c.id}`)).map((c) => c.client),
    ]);
  }

  // --- The ops, in seq order.
  const server = await ctx.names();
  const done = new Map(
    server.entries.map((e) => [e.id, { mutation: e.mutation as number, client: e.client }]),
  );
  const ids = request.ops.flatMap((op) => (op.op === 'name' && !done.has(op.id) ? [op.id] : []));
  const taken = new Set(
    ids.length === 0
      ? []
      : (
          await ctx.query<{ id: string }>(
            'SELECT id FROM events WHERE brain_id = $1 AND id = ANY($2::text[])',
            [ctx.brainId, ids],
          )
        ).map((r) => r.id),
  );
  // The run applies records as it goes: to its own copy (the names handed out are read only).
  const run = new Run(ctx, server.table.clone(), done, taken, classifier, client, bindClients);
  for (const op of request.ops) {
    run.results.push(op.op === 'name' ? await run.name(op) : await run.text(op));
  }

  // --- Texts take their numbers after every name of the request.
  const mutations = new Map<string, number>();
  if (run.applied.length > 0) {
    let m = await run.number(run.applied.length);
    for (const a of run.applied) {
      a.result.mutation = m;
      mutations.set(a.note, m++);
    }
  }
  const notes = new Map<string, sync.SyncNote>();
  for (const a of run.applied) {
    notes.set(
      a.note,
      a.state
        ? { id: a.note, hash: a.state.hash, text: a.state.text }
        : { id: a.note, deleted: true },
    );
  }

  // --- Store it all, logging nothing; one commit.
  await ctx.engine.applyRemote({
    names: run.accepted,
    notes: [...notes.values()],
    events: request.events,
    changes: request.changes,
  });
  const touched = new Set([...notes.keys(), ...run.accepted.map((n) => n.record.id)]);
  const owning = request.changes.filter((c) => (c.notes ?? []).some((n) => touched.has(n)));
  const messages = [...new Set(owning.flatMap((c) => (c.message ? [c.message] : [])))];
  const n = run.accepted.length + run.applied.length;
  await ctx.commitChanges(
    {
      author: client,
      time: Math.min(Math.max(0, ...owning.map((c) => c.time)) || ctx.now, ctx.now),
      message:
        messages.length > 0
          ? messages.join('\n\n')
          : `sync: ${n} ${n === 1 ? 'change' : 'changes'} from ${client}`,
    },
    mutations,
  );
  // Number events and change records now, so this response can carry them.
  await ctx.numberEntries();

  const page = await readPage(ctx, request.since, pageSize);
  return {
    protocol: sync.SYNC_PROTOCOL_VERSION,
    mutation: page.end,
    more: page.more,
    results: run.results,
    names: page.names,
    notes: page.notes,
    events: page.events,
    changes: page.changes,
  };
}

/**
 * Refuses (409 `id-taken`) a request with an event or change record whose id
 * the brain already holds under another client: never a duplicate of it.
 * Returns the records the brain holds (`events:<id>`, `changes:<id>`).
 */
async function refuseTakenIds(ctx: BrainContext, request: sync.SyncRequest): Promise<Set<string>> {
  const all = new Set<string>();
  for (const [table, records] of [
    ['events', request.events],
    ['changes', request.changes],
  ] as const) {
    if (records.length === 0) continue;
    const held = new Map(
      (
        await ctx.query<{ id: string; client: string }>(
          `SELECT id, client FROM ${table} WHERE brain_id = $1 AND id = ANY($2::text[])`,
          [ctx.brainId, records.map((r) => r.id)],
        )
      ).map((r) => [r.id, r.client]),
    );
    for (const id of held.keys()) all.add(`${table}:${id}`);
    const i = records.findIndex((r) => held.has(r.id) && held.get(r.id) !== r.client);
    if (i >= 0) {
      throw new HttpError(
        409,
        'id-taken',
        `${table === 'events' ? 'event' : 'change'} ${i + 1} reuses the id of another client's record`,
      );
    }
  }
  return all;
}

export interface Page {
  /** The window's end: the response's `mutation`. */
  readonly end: number;
  readonly more: boolean;
  readonly names: sync.SyncName[];
  readonly notes: sync.SyncNote[];
  readonly events: sync.SyncEvent[];
  readonly changes: sync.SyncChange[];
}

/**
 * One page of everything after `since` (see the top of this file): at most
 * `pageSize` mutation numbers, and about `PAGE_TEXT_BYTES` of text. Excluded
 * objects, their events and change records, and notes this brain gives no
 * role are left out.
 */
export async function readPage(ctx: BrainContext, since: number, pageSize: number): Promise<Page> {
  const id = ctx.brainId;
  const numbers = (
    await ctx.query<{ m: string }>(
      `SELECT DISTINCT m FROM (
         (SELECT mutation AS m FROM note_versions WHERE brain_id = $1 AND mutation > $2 ORDER BY mutation LIMIT $3)
         UNION ALL
         (SELECT mutation FROM events WHERE brain_id = $1 AND mutation > $2 ORDER BY mutation LIMIT $3)
         UNION ALL
         (SELECT mutation FROM changes WHERE brain_id = $1 AND mutation > $2 ORDER BY mutation LIMIT $3)
       ) x ORDER BY m LIMIT $3`,
      [id, since, pageSize + 1],
    )
  ).map((r) => Number(r.m));
  const counter = await ctx.counter();
  let more = numbers.length > pageSize;
  let end = more ? (numbers[pageSize - 1] as number) : counter;

  // Notes: each note's latest version in (since, end], cut by size.
  const versions = await ctx.query<{
    note: string;
    mutation: string;
    hash: string | null;
    commit: string;
  }>(
    `SELECT DISTINCT ON (note) note, mutation, hash, commit FROM note_versions
     WHERE brain_id = $1 AND mutation > $2 AND mutation <= $3
     ORDER BY note, mutation DESC`,
    [id, since, end],
  );
  versions.sort((a, b) => Number(a.mutation) - Number(b.mutation) || (a.note < b.note ? -1 : 1));
  const texts = await ctx.repo.readAt(
    versions
      .filter((v) => v.hash !== null)
      .map((v) => ({ commit: v.commit, path: noteFile(v.note) })),
  );
  const kept: { note: sync.SyncNote; mutation: number }[] = [];
  let bytes = 0;
  let t = 0;
  for (const v of versions) {
    const mutation = Number(v.mutation);
    if (v.hash === null) {
      kept.push({ mutation, note: { id: v.note, deleted: true } });
      continue;
    }
    const text = texts[t++];
    if (text === undefined)
      throw new Error('a recorded note version is missing from the repository');
    const size = storage.utf8Length(text);
    if (bytes > 0 && bytes + size > PAGE_TEXT_BYTES && mutation > since + 1) {
      // Cut the page before this version's mutation; the rest comes next time.
      // (A note whose latest version was after the cut is sent then, at that version.)
      end = mutation - 1;
      more = true;
      break;
    }
    bytes += size;
    kept.push({ mutation, note: { id: v.note, hash: v.hash, text } });
  }

  // What this brain's config accepts now: an excluded object is never sent
  // (its versions stay in git), nor a placed note with no role.
  const { table } = await ctx.names();
  const classifier = markdown.createRoleClassifier(ctx.config.roles);
  const excluded = (note: string) => isExcludedObject(classifier, table, note);
  const sendable = (note: string): boolean => {
    if (excluded(note)) return false;
    const path = table.path(note);
    return path === null || classifier.classify(path)?.role !== undefined;
  };
  const notes = kept.filter((k) => k.mutation <= end && sendable(k.note.id)).map((k) => k.note);

  const names = (await ctx.stores.events.names({ afterMutation: since, throughMutation: end }))
    .filter((e) => !isExcludedEntry(classifier, table, e))
    .map(wireName);

  const eventRows = await ctx.query<{
    id: string;
    kind: string;
    item: string;
    time: string;
    client: string;
  }>(
    `SELECT id, kind, item, time, client FROM events
     WHERE brain_id = $1 AND kind <> 'name' AND mutation > $2 AND mutation <= $3 ORDER BY mutation`,
    [id, since, end],
  );
  const events: sync.SyncEvent[] = eventRows
    .filter((r) => !excluded(r.item))
    .map((r) => ({
      id: r.id,
      kind: r.kind as sync.SyncEvent['kind'],
      item: r.item,
      time: Number(r.time),
      client: r.client,
    }));
  const changeRows = await ctx.query<{
    seq: string;
    id: string;
    time: string;
    client: string;
    message: string | null;
    op: string | null;
    conflict_of: string | null;
  }>(
    `SELECT seq, id, time, client, message, op, conflict_of FROM changes
     WHERE brain_id = $1 AND mutation > $2 AND mutation <= $3 ORDER BY mutation`,
    [id, since, end],
  );
  const noteRows = changeRows.length
    ? await ctx.query<{ change_seq: string; note: string }>(
        `SELECT change_seq, note FROM change_notes WHERE brain_id = $1 AND change_seq = ANY($2::int8[])`,
        [id, changeRows.map((r) => r.seq)],
      )
    : [];
  const notesOf = new Map<string, string[]>();
  for (const r of noteRows) {
    const list = notesOf.get(String(r.change_seq)) ?? [];
    list.push(r.note);
    notesOf.set(String(r.change_seq), list);
  }
  const changes: sync.SyncChange[] = changeRows
    .map((r) => ({
      id: r.id,
      time: Number(r.time),
      client: r.client,
      message: r.message,
      op: r.op,
      notes: (notesOf.get(String(r.seq)) ?? []).sort(),
      conflictOf: r.conflict_of,
    }))
    .filter((c) => !c.notes.some(excluded));
  return { end, more, names, notes, events, changes };
}
