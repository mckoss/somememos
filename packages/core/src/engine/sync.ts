// The engine's sync methods (PLAN.md section 7, "Sync protocol, version 2"):
// storing changes that arrived from elsewhere without logging events
// (`applyRemote`, used by the server and by offline copies), and an offline
// copy's side of the protocol (`prepareSync`, `applySync`). Wired into
// `createEngine`, which serializes them with every other call. Isomorphic.
//
// What a copy sends (`prepareSync`), as one ordered op queue:
// 1. `delete` ops: notes with a base whose text is gone here (a working
//    folder's missing file is not a delete);
// 2. `name` ops: every pending name entry, in local sequence order;
// 3. `write` ops: notes whose stored form's hash differs from their base
//    (no base: new to the server, `baseHash: null`).
// Text deletes go first so that a stale delete (a conflict) makes the
// server reject the note's own `delete` name record after it
// (`depends-on-rejected`), and the note survives whole. Then events and change
// records after the pushed cursors (name entries never travel as events).
//
// What a copy does with the answer (`applySync`): settles its pending name
// entries (accepted with the server's mutation number and the record it
// applied; rejected with a reason, and then the server's name holds since the
// entry is never replayed), appends the server's names, refreshes the names
// (a new revision, a respell of a working folder), takes each write's result
// (a stale or refused write keeps this copy's text as a conflict copy, a new
// note beside the original whose change record has `conflictOf`, and takes
// the server's version), applies the server's notes unless changed here since
// the last sync, appends events and change records, and moves its cursors.
// The reference for the server's side is `testing/sync-server.ts`.

import { addPendingRemote } from '../indexing/state.js';
import * as markdown from '../markdown/index.js';
import { createFolderRecord, createNoteRecord, type NameRecord } from '../names/records.js';
import { ROOT_FOLDER_ID } from '../names/ids.js';
import { ensureFolders, type NameTable } from '../names/table.js';
import { withoutAliases } from '../names/text.js';
import { foldOptions } from '../storage/config.js';
import { contentHash, utf8Length } from '../storage/content.js';
import { foldWithNames } from '../storage/fold.js';
import {
  REJECT_REASONS,
  type AppendResult,
  type ChangeInput,
  type ChangeRecord,
  type EventInput,
  type NameInput,
  type NameSettlement,
  type NoteId,
  type RejectReason,
  type StoredEvent,
} from '../storage/types.js';
import {
  SYNC_CLOCK_SKEW,
  conflictCopyPath,
  isSyncablePath,
  truncateChangeMessage,
  type SyncChange,
  type SyncEvent,
  type SyncName,
  type SyncOp,
  type SyncResponse,
} from '../sync/protocol.js';
import { SyncResponseSchema, issueMessage, parseWith } from '../sync/schema.js';
import {
  clearSyncState,
  readRemoved,
  readSyncState,
  updateRemoved,
  writeSyncState,
  type SyncState,
} from '../sync/state.js';
import {
  ConfigChangedError,
  ConfigConflictError,
  configWithClient,
  sharedConfigKey,
  sharedConfigOf,
  type ConfigPutRequest,
  type ConfigPutResult,
  type ConfigView,
} from '../sync/config.js';
import type { BrainConfig } from '../storage/config.js';
import type { BrainContext } from './context.js';
import { localDate } from './dates.js';
import {
  EngineError,
  type Engine,
  type PrepareSyncOptions,
  type PreparedSync,
  type RemoteApplyInput,
  type RemoteApplyResult,
  type SyncConflict,
  type SyncOutcome,
  type SyncStatus,
  type TooLargeNote,
} from './types.js';

/** The message of the change record that keeps a conflict copy; `conflictOf` names the original. */
export const CONFLICT_COPY_MESSAGE = "sync conflict: kept this copy's version";

const DEFAULT_PREPARE: Required<PrepareSyncOptions> = {
  maxOps: 500,
  maxEditBytes: 8 * 1024 * 1024,
  maxEvents: 5000,
  maxChanges: 1000,
};

/** An event on the wire. */
export function toSyncEvent(e: StoredEvent | EventInput): SyncEvent {
  return { id: e.id, kind: e.kind, item: e.item, time: e.time, client: e.client };
}

/** A change record on the wire. */
export function toSyncChange(c: ChangeRecord | ChangeInput): SyncChange {
  return {
    id: c.id,
    time: c.time,
    client: c.client,
    message: c.message,
    op: c.op,
    notes: [...c.notes],
    conflictOf: c.conflictOf ?? null,
  };
}

function fromSyncChange(c: SyncChange): ChangeInput {
  return {
    id: c.id,
    time: c.time,
    client: c.client,
    message: c.message ?? null,
    op: c.op ?? null,
    notes: [...(c.notes ?? [])],
    conflictOf: c.conflictOf ?? null,
  };
}

/** A name entry the server accepted, as a log entry to append. */
export function fromSyncName(n: SyncName): NameInput {
  return {
    id: n.id,
    kind: 'name',
    record: n.record,
    time: n.time,
    client: n.client,
    mutation: n.mutation,
  };
}

/**
 * True when a path (or a dangling key read as a path) has the `excluded`
 * role. For hosts that still hold paths (an import by path).
 */
export function isExcludedItem(classifier: markdown.RoleClassifier, item: string): boolean {
  const asPath = markdown.isMarkdownPath(item) ? item : `${item}.md`;
  return classifier.classify(asPath)?.role === 'excluded';
}

const asReason = (reason: string | undefined): RejectReason =>
  REJECT_REASONS.includes(reason as RejectReason) ? (reason as RejectReason) : 'invalid';

export function createSyncMethods(ctx: BrainContext) {
  const { stores, now } = ctx;

  /** True when sync may store or send a note here: placed at a syncable path with a role, not excluded. */
  const acceptsPath = (path: string | null): boolean => {
    if (path === null || !isSyncablePath(path)) return false;
    const role = ctx.roleAt(path);
    return role !== null && role !== 'excluded';
  };

  /** Appends events and change records from elsewhere (excluded ones dropped), then folds. */
  const appendRemote = async (
    events: readonly SyncEvent[],
    changes: readonly SyncChange[],
  ): Promise<{ events: AppendResult; changes: AppendResult; skipped: number }> => {
    const { table } = await ctx.names();
    let skipped = 0;
    const log: EventInput[] = [];
    for (const e of events) {
      if (ctx.isExcludedObject(table, e.item)) {
        skipped++;
        continue;
      }
      log.push({ id: e.id, kind: e.kind, item: e.item, time: e.time, client: e.client });
    }
    const records: ChangeInput[] = [];
    for (const c of changes) {
      if ((c.notes ?? []).some((id) => ctx.isExcludedObject(table, id))) {
        skipped++;
        continue;
      }
      records.push(fromSyncChange(c));
    }
    const at = now() + SYNC_CLOCK_SKEW;
    const appendedEvents =
      log.length > 0
        ? await stores.events.append(log, { now: at })
        : { appended: 0, duplicates: 0 };
    const appendedChanges =
      records.length > 0
        ? await stores.events.appendChanges(records, { now: at })
        : { appended: 0, duplicates: 0 };
    await foldWithNames(
      stores.events,
      stores.scores,
      stores.indexMeta,
      (await ctx.names()).table,
      foldOptions(ctx.config),
    );
    return { events: appendedEvents, changes: appendedChanges, skipped };
  };

  /**
   * Stores the server's name entries: this copy's own pending ones are
   * settled (with the record the server applied), the rest appended as
   * accepted. Then the names are refreshed and a working folder respelled.
   */
  const storeNames = async (
    names: readonly SyncName[],
    rejected: readonly NameSettlement[] = [],
  ) => {
    const settlements: NameSettlement[] = [...rejected];
    for (const n of names) {
      settlements.push({ id: n.id, state: 'accepted', mutation: n.mutation, record: n.record });
    }
    const settled =
      settlements.length > 0
        ? await stores.events.settleNames(settlements)
        : { settled: 0, ignored: 0 };
    const appended =
      names.length > 0
        ? await stores.events.append(names.map(fromSyncName), { now: now() + SYNC_CLOCK_SKEW })
        : { appended: 0, duplicates: 0 };
    const refreshed = await ctx.refreshNames();
    ctx.lastRespell = null;
    const respelled = ctx.working ? ((await ctx.syncWorking()) ?? ctx.lastRespell) : null;
    return { appended, settled: settled.settled, refreshed, respelled };
  };

  /** Writes (or removes) a note as it came from elsewhere, recorded as pending first. */
  const writeRemote = async (id: NoteId, stored: string | null, hash?: string | null) => {
    await addPendingRemote(stores.meta, {
      [id]: stored === null ? null : (hash ?? (await contentHash(stored))),
    });
    if (stored === null) await ctx.removeText(id);
    else await ctx.writeStored(id, stored, now());
  };

  const applyRemote = async (input: RemoteApplyInput): Promise<RemoteApplyResult> => {
    // Local changes first, logged as the local edits they are.
    await ctx.pass();
    const stored = await storeNames(input.names ?? []);
    const { table } = await ctx.names();
    const written: NoteId[] = [];
    const removed: NoteId[] = [];
    let skipped = 0;
    const notes = input.notes ?? [];
    const accepted = notes.filter((n) => {
      const path = table.path(n.id);
      const ok =
        path === null ? !ctx.working && !ctx.isExcludedObject(table, n.id) : acceptsPath(path);
      if (!ok) skipped++;
      return ok;
    });
    const pending: Record<NoteId, string | null> = {};
    for (const n of accepted) pending[n.id] = 'text' in n ? n.hash : null;
    await addPendingRemote(stores.meta, pending);
    for (const n of accepted) {
      if ('text' in n) {
        if (typeof n.text !== 'string' || (await contentHash(n.text)) !== n.hash) {
          throw new EngineError('invalid-argument', 'a note from sync does not match its hash');
        }
        await ctx.writeStored(n.id, n.text, now());
        written.push(n.id);
      } else if (await ctx.removeText(n.id)) {
        removed.push(n.id);
      }
    }
    const index = await ctx.pass({ ids: [...written, ...removed], record: false });
    const appended = await appendRemote(input.events ?? [], input.changes ?? []);
    const names = await ctx.names();
    return {
      written,
      removed,
      names: { ...stored.appended, settled: stored.settled },
      namesRevision: names.head,
      skipped: skipped + appended.skipped,
      events: appended.events,
      changes: appended.changes,
      respelled: stored.respelled,
      index,
    };
  };

  const changesAfter = async (cursor: number): Promise<ChangeRecord[]> =>
    (await stores.events.changes()).filter((c) => c.seq > cursor).sort((a, b) => a.seq - b.seq);

  const lastChangeSeq = async (): Promise<number> => {
    let last = 0;
    for (const c of await stores.events.changes()) last = Math.max(last, c.seq);
    return last;
  };

  /** Text ops this copy would send: deletes and writes, against the bases. */
  const textChanges = async (state: SyncState) => {
    const { table } = await ctx.names();
    const deletes: { id: NoteId; baseHash: string }[] = [];
    for (const [id, base] of Object.entries(state.bases)) {
      if ((await ctx.text.stat(id)) !== undefined) continue;
      const path = table.path(id);
      // A working folder's missing file is reported, never taken for a delete.
      if (ctx.working && path !== null) continue;
      if (ctx.isExcludedObject(table, id)) continue;
      if (path !== null && !acceptsPath(path)) continue;
      deletes.push({ id, baseHash: base });
    }
    deletes.sort((a, b) => (a.id < b.id ? -1 : 1));
    const writes: { id: NoteId; path: string; baseHash: string | null; hash: string }[] = [];
    let pending: Set<string> | null = null;
    for (const entry of await ctx.text.list()) {
      const path = table.path(entry.id);
      const own = table.get(entry.id);
      if (own?.id !== entry.id) continue;
      if (!acceptsPath(path)) {
        // Text this copy holds for a note another copy deleted by name (an
        // accepted record; after a reset, before this copy had sent it): it
        // goes too, so the copy that deleted it can tell the text it removed
        // (deleted again) from a version it never had (kept as a conflict copy).
        if (path !== null || ctx.working || own.object !== 'note') continue;
        if (ctx.isExcludedObject(table, entry.id)) continue;
        pending ??= new Set((await pendingNames()).map((e) => e.record.id));
        if (pending.has(entry.id)) continue;
      }
      const hash = await ctx.storedHash(entry.id);
      if (hash === null || hash === state.bases[entry.id]) continue;
      writes.push({
        id: entry.id,
        path: path ?? '',
        baseHash: state.bases[entry.id] ?? null,
        hash,
      });
    }
    writes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return { deletes, writes };
  };

  const pendingNames = async () => {
    const { table } = await ctx.names();
    return (await stores.events.names()).filter(
      (e) => e.state === 'pending' && !ctx.isExcludedObject(table, e.record.id),
    );
  };

  /** Events (not name entries) after `cursor`, and the seq read up to. */
  const eventsAfter = async (cursor: number, limit: number) => {
    const entries = await stores.events.readAfter(cursor, { limit });
    const events = entries.filter((e): e is StoredEvent => e.kind !== 'name');
    return { events, last: entries.at(-1)?.seq ?? cursor, full: entries.length === limit };
  };

  const conflictOriginals = async (ids: readonly NoteId[]): Promise<Record<NoteId, NoteId>> => {
    const wanted = new Set(ids);
    const out: Record<NoteId, NoteId> = {};
    const state = await readSyncState(stores.meta);
    for (const id of wanted) {
      const original = state.conflictCopies[id];
      if (original !== undefined) out[id] = original;
    }
    if (Object.keys(out).length < wanted.size) {
      const records = [...(await stores.events.changes())].sort((a, b) => b.seq - a.seq);
      for (const c of records) {
        if (c.conflictOf === null) continue;
        for (const copy of c.notes) {
          if (copy !== c.conflictOf && wanted.has(copy) && out[copy] === undefined) {
            out[copy] = c.conflictOf;
          }
        }
      }
    }
    return out;
  };

  /** The size of a note's stored form when it is over the sync limit; null otherwise. */
  const oversize = async (id: NoteId): Promise<number | null> => {
    const entry = await ctx.text.stat(id);
    // Rendered and stored forms differ only in how links are spelled.
    if (entry !== undefined && entry.size <= ctx.maxSyncNoteBytes / 2) return null;
    const text = await ctx.loadStored(id, false);
    if (text === undefined) return null;
    const size = utf8Length(text);
    return size > ctx.maxSyncNoteBytes ? size : null;
  };

  const syncStatus = async (): Promise<SyncStatus> => {
    const state = await readSyncState(stores.meta);
    const { deletes, writes } = await textChanges(state);
    const { table } = await ctx.names();
    const tooLarge: (TooLargeNote & { path: string })[] = [];
    for (const w of writes) {
      const bytes = await oversize(w.id);
      if (bytes !== null) tooLarge.push({ id: w.id, path: w.path, bytes });
    }
    let events = 0;
    for (const e of await stores.events.readAfter(state.pushedEventSeq)) {
      if (e.kind !== 'name' && !ctx.isExcludedObject(table, e.item)) events++;
    }
    return {
      since: state.since,
      pushedEventSeq: state.pushedEventSeq,
      pushedChangeSeq: state.pushedChangeSeq,
      synced: Object.keys(state.bases).length,
      lastSyncAt: state.lastSyncAt,
      pending: {
        names: (await pendingNames()).length,
        notes: deletes.length + writes.length - tooLarge.length,
        events,
        changes: (await changesAfter(state.pushedChangeSeq)).length,
      },
      tooLarge,
    };
  };

  /**
   * The record to send for a pending entry. Only a server merges, but after
   * `resetSync` a merge another server made is pending again: it goes as the
   * create it stood for (the object's id, with the survivor's name, in a
   * folder the server already knows: the survivor's, or an alias of it sent
   * earlier), so the new server merges the two itself where they clash, by
   * its own rules. Null when there is nothing to send (a survivor with no
   * name).
   */
  const recordToSend = (
    view: NameTable,
    record: NameRecord,
    known: (id: string) => boolean,
    aliasesOf: (id: string) => readonly string[],
  ): NameRecord | null => {
    if (record.op !== 'merge') return record;
    const survivor = view.get(view.resolveAlias(record.into as string));
    if (!survivor || survivor.name === null) return null;
    if (record.object === 'folder') {
      if (survivor.parent === null) return null;
      const parent =
        [survivor.parent, ...aliasesOf(survivor.parent)].find(known) ?? survivor.parent;
      return createFolderRecord(record.id, parent, survivor.name);
    }
    if (record.object === 'note') return createNoteRecord(record.id, null, survivor.name);
    return null;
  };

  const prepareSync = async (options: PrepareSyncOptions = {}): Promise<PreparedSync> => {
    const limits = { ...DEFAULT_PREPARE, ...options };
    for (const [key, value] of Object.entries(limits)) {
      if (!Number.isSafeInteger(value) || value < 1) {
        throw new EngineError('invalid-argument', `${key} must be a positive integer`);
      }
    }
    await ctx.pass();
    const state = await readSyncState(stores.meta);
    const { table } = await ctx.names();
    const { deletes, writes } = await textChanges(state);

    const ops: SyncOp[] = [];
    const plan: PreparedSync['ops'][number][] = [];
    const tooLarge: TooLargeNote[] = [];
    let more = false;
    let seq = 0;
    const full = () => {
      if (ops.length < limits.maxOps) return false;
      more = true;
      return true;
    };
    for (const d of deletes) {
      if (full()) break;
      ops.push({ seq: ++seq, op: 'delete', id: d.id, baseHash: d.baseHash });
      plan.push({ seq, op: 'delete', id: d.id });
    }
    const pending = await pendingNames();
    const pendingIds = new Set(pending.map((e) => e.record.id));
    const sent = new Set<string>();
    const known = (id: string) => id === ROOT_FOLDER_ID || sent.has(id) || !pendingIds.has(id);
    // Aliases by the pending merges themselves: before the new server settles
    // them, the names replay in local order, where a merge may come before
    // the object it merges into and so be missing from the table.
    const mergedFrom = new Map<string, string[]>();
    for (const e of pending) {
      if (e.record.op !== 'merge' || typeof e.record.into !== 'string') continue;
      mergedFrom.set(e.record.into, [...(mergedFrom.get(e.record.into) ?? []), e.record.id]);
    }
    const aliasesOf = (id: string): string[] => {
      const out = new Set(table.aliasesOf(id));
      const stack = [id, ...out];
      for (let x = stack.pop(); x !== undefined; x = stack.pop()) {
        for (const a of mergedFrom.get(x) ?? []) {
          if (!out.has(a)) {
            out.add(a);
            stack.push(a);
          }
        }
      }
      return [...out];
    };
    for (const e of pending) {
      if (full()) break;
      const record = recordToSend(table, e.record, known, aliasesOf);
      if (record === null) continue;
      sent.add(record.id);
      ops.push({ seq: ++seq, op: 'name', id: e.id, time: e.time, record });
      plan.push({ seq, op: 'name', entry: e.id });
    }
    let bytes = 0;
    for (const w of writes) {
      if (full()) break;
      const text = await ctx.loadStored(w.id, false);
      if (text === undefined) continue;
      const size = utf8Length(text);
      if (size > ctx.maxSyncNoteBytes) {
        tooLarge.push({ id: w.id, bytes: size });
        continue;
      }
      if (bytes > 0 && bytes + size > limits.maxEditBytes) {
        more = true;
        break;
      }
      bytes += size;
      ops.push({ seq: ++seq, op: 'write', id: w.id, baseHash: w.baseHash, text });
      plan.push({ seq, op: 'write', id: w.id });
    }

    const read = await eventsAfter(state.pushedEventSeq, limits.maxEvents);
    if (read.full && (await stores.events.lastSeq()) > read.last) more = true;
    const allChanges = await changesAfter(state.pushedChangeSeq);
    const changes = allChanges.slice(0, limits.maxChanges);
    if (allChanges.length > changes.length) more = true;
    // Entries about notes this config excludes are never sent (the cursor
    // still moves past them).
    const sendable = read.events.filter((e) => !ctx.isExcludedObject(table, e.item));
    const sendableChanges = changes.filter(
      (c) => !c.notes.some((id) => ctx.isExcludedObject(table, id)),
    );

    return {
      request: {
        since: state.since,
        client: ctx.config.clientId,
        ...(state.configRevision > 0 ? { configRevision: state.configRevision } : {}),
        ops,
        events: sendable.map(toSyncEvent),
        changes: sendableChanges.map((c) => truncateChangeMessage(toSyncChange(c))),
      },
      cursor: {
        eventSeq: read.last,
        changeSeq: changes.at(-1)?.seq ?? state.pushedChangeSeq,
      },
      ops: plan,
      more,
      tooLarge,
    };
  };

  const applySync = async (
    prepared: PreparedSync,
    untrusted: SyncResponse,
  ): Promise<SyncOutcome> => {
    const sentOps = prepared?.request?.ops;
    if (!Array.isArray(sentOps) || !Array.isArray(prepared.ops)) {
      throw new EngineError(
        'invalid-argument',
        'applySync needs a prepared request and its response',
      );
    }
    // The server's answer is checked once, here, for every copy (the web
    // app, a clone, tests); the message never repeats note text.
    const checked = parseWith(SyncResponseSchema, untrusted);
    if (!checked.ok) {
      throw new EngineError(
        'invalid-argument',
        `the server's sync response is malformed (${issueMessage(checked.issue, 'the response')})`,
      );
    }
    const response = checked.value;
    if (!Number.isSafeInteger(response.mutation) || response.mutation < prepared.request.since) {
      throw new EngineError(
        'invalid-argument',
        `the server's mutation number (${response.mutation}) is behind this copy's (${prepared.request.since}); was the server reset?`,
      );
    }
    const results = new Map(response.results.map((r) => [r.seq, r]));
    for (const op of sentOps) {
      if (!results.has(op.seq)) {
        throw new EngineError(
          'invalid-argument',
          'the response has no result for an op that was sent',
        );
      }
    }

    // Local changes made since `prepareSync`, logged as local edits.
    await ctx.pass();
    const state: SyncState = await readSyncState(stores.meta);
    const pushedEventSeq = Math.max(state.pushedEventSeq, prepared.cursor.eventSeq);
    const pushedChangeSeq = Math.max(state.pushedChangeSeq, prepared.cursor.changeSeq);
    const eventsCaughtUp = (await stores.events.lastSeq()) === pushedEventSeq;
    const changesCaughtUp = (await lastChangeSeq()) === pushedChangeSeq;
    const before = (await ctx.names()).table.snapshot();

    const bases: Record<NoteId, string> = { ...state.bases };
    const conflicts: SyncConflict[] = [];
    const touched = new Set<NoteId>();
    let applied = 0;
    let duplicates = 0;

    // --- Names: settle this copy's entries, store the server's.
    const rejected: NameSettlement[] = [];
    for (const op of sentOps) {
      if (op.op !== 'name') continue;
      const r = results.get(op.seq) as NonNullable<ReturnType<typeof results.get>>;
      if (r.status === 'applied') applied++;
      else if (r.status === 'duplicate') duplicates++;
      else {
        rejected.push({ id: op.id, state: 'rejected', reason: asReason(r.reason) });
        const id = op.record.id;
        conflicts.push({
          id,
          path: before.path(id),
          status: 'rejected',
          reason: r.reason ?? null,
          conflictId: null,
          conflictPath: null,
        });
      }
    }
    const named = await storeNames(response.names, rejected);
    let { table } = await ctx.names();

    // --- Text ops.
    const copies: { id: NoteId; original: NoteId }[] = [];
    const handled = new Set<NoteId>();
    const written: { id: NoteId; text: string }[] = [];
    const today = localDate(now());
    const keepCopy = async (
      original: NoteId,
      stored: string,
    ): Promise<{ id: NoteId; path: string } | null> => {
      const intended =
        before.path(original) ??
        table.path(original) ??
        `${before.get(original)?.name ?? 'note'}.md`;
      const path = conflictCopyPath(
        intended,
        ctx.config.clientId,
        today,
        (p) => table.lookup(p) !== undefined,
        (p) => acceptsPath(p) && table.lookup(p) === undefined,
        ctx.config.roles,
      );
      const folders = ensureFolders(table, markdown.dirName(path), ctx.newId);
      if (!folders.ok) return null;
      const id = ctx.newId('note');
      const name = markdown.stripMd(markdown.baseName(path));
      try {
        await ctx.appendNames(
          [...folders.records, createNoteRecord(id, folders.folder, name)],
          path,
        );
      } catch (error) {
        if (error instanceof EngineError) return null;
        throw error;
      }
      table = (await ctx.names()).table;
      // This copy's edit was logged when it was made; keeping it aside logs nothing.
      await writeRemote(id, stored);
      touched.add(id);
      copies.push({ id, original });
      return { id, path: table.path(id) ?? path };
    };
    const takeServer = async (
      id: NoteId,
      hash: string | null | undefined,
      text: string | null | undefined,
    ) => {
      if (typeof text === 'string' && typeof hash === 'string') {
        if ((await ctx.storedHash(id)) !== hash) await writeRemote(id, text, hash);
        bases[id] = hash;
      } else {
        if ((await ctx.text.stat(id)) !== undefined) await writeRemote(id, null);
        delete bases[id];
      }
      touched.add(id);
      handled.add(id);
    };

    for (const op of sentOps) {
      if (op.op === 'name') continue;
      const r = results.get(op.seq) as NonNullable<ReturnType<typeof results.get>>;
      if (r.status === 'applied' || r.status === 'duplicate') {
        if (r.status === 'applied') applied++;
        else duplicates++;
        if (op.op === 'write') {
          bases[op.id] = r.hash ?? (await contentHash(op.text));
          written.push(op);
        } else delete bases[op.id];
        continue;
      }
      let kept: { id: NoteId; path: string } | null = null;
      if (op.op === 'write') {
        const mine = (await ctx.loadStored(op.id, false)) ?? op.text;
        const mineHash = await contentHash(mine);
        if (mineHash !== (r.currentHash ?? null)) kept = await keepCopy(op.id, mine);
      }
      await takeServer(op.id, r.currentHash, r.currentText);
      conflicts.push({
        id: op.id,
        path: before.path(op.id) ?? table.path(op.id),
        status: r.status === 'conflict' ? 'conflict' : 'rejected',
        reason: r.status === 'conflict' ? null : (r.reason ?? null),
        conflictId: kept?.id ?? null,
        conflictPath: kept?.path ?? null,
      });
    }

    // --- The server's notes, unless this copy changed them since the last sync.
    table = (await ctx.names()).table;
    const waiting: NoteId[] = [];
    let skipped = 0;
    let took = 0;
    const removed = await readRemoved(stores.meta);
    const forget: Record<NoteId, null> = {};
    for (const op of sentOps) {
      const r = results.get(op.seq);
      if (op.op === 'delete' && (r?.status === 'applied' || r?.status === 'duplicate')) {
        forget[op.id] = null;
      }
    }
    for (const note of response.notes) {
      if (handled.has(note.id)) continue;
      const path = table.path(note.id);
      // Text the server still holds for a note deleted here (its delete went
      // by name only, as after a reset, with no base to delete the text by):
      // not taken back; its delete goes next round, against the server's hash.
      // A version this copy never had (another copy's edit, sent before this
      // delete arrived) is kept first, as a conflict copy.
      if (
        path === null &&
        'text' in note &&
        bases[note.id] === undefined &&
        table.get(note.id)?.object === 'note' &&
        (await ctx.storedHash(note.id)) === null
      ) {
        const mine = removed[note.id];
        if (mine !== undefined && mine !== note.hash) {
          if ((await contentHash(note.text)) !== note.hash) {
            throw new EngineError('invalid-argument', 'a note from sync does not match its hash');
          }
          await keepCopy(note.id, note.text);
        }
        bases[note.id] = note.hash;
        forget[note.id] = null;
        waiting.push(note.id);
        continue;
      }
      if (!('text' in note)) forget[note.id] = null;
      const ok =
        path === null ? !ctx.working && !ctx.isExcludedObject(table, note.id) : acceptsPath(path);
      if (!ok) {
        skipped++;
        continue;
      }
      const mine = await ctx.storedHash(note.id);
      const base = bases[note.id] ?? null;
      if ('text' in note) {
        if (mine === note.hash) {
          bases[note.id] = note.hash;
        } else if (mine === base) {
          if ((await contentHash(note.text)) !== note.hash) {
            throw new EngineError('invalid-argument', 'a note from sync does not match its hash');
          }
          // A file made here over a note whose text had not arrived was never
          // its text: it is kept beside it, as a conflict copy.
          const stray = await ctx.strayFile(note.id);
          if (stray !== undefined && (await contentHash(stray)) !== note.hash) {
            await keepCopy(note.id, stray);
          }
          await writeRemote(note.id, note.text, note.hash);
          bases[note.id] = note.hash;
          touched.add(note.id);
          took++;
        } else {
          waiting.push(note.id);
        }
      } else if (mine === null) {
        delete bases[note.id];
      } else if (mine === base) {
        await writeRemote(note.id, null);
        delete bases[note.id];
        touched.add(note.id);
        took++;
      } else {
        waiting.push(note.id);
      }
    }

    // Text this copy wrote that names an alias: a dangling target it made,
    // which the server merged into another replica's in this very request.
    // Stored text is never rewritten for a merge, but this copy's own version
    // is its to settle: it takes the survivors' ids here and sends the result
    // as an ordinary write next round, so every replica, a working folder
    // (which reads back the survivors anyway) included, ends with the same
    // stored text and hash. Skipped when the note changed here since it was sent.
    let respelledWrites = 0;
    for (const op of written) {
      if (handled.has(op.id)) continue;
      // Only a note this copy can send again: one with no folder (deleted
      // elsewhere) keeps the text the server holds, so its delete still applies.
      if (!acceptsPath(table.path(op.id))) continue;
      const canonical = withoutAliases(op.text, table);
      const hash = await contentHash(canonical);
      const mine = await ctx.storedHash(op.id);
      if (mine === hash) continue;
      // Only what this copy sent, unchanged since (a working folder holds it
      // as the text it reads back to).
      const sent = await contentHash(op.text);
      if (mine !== sent && (await ctx.loadStored(op.id, false)) !== op.text) continue;
      await writeRemote(op.id, canonical, hash);
      touched.add(op.id);
      respelledWrites++;
    }

    await ctx.pass({ ids: [...touched], record: false });

    // Entries: when nothing local was waiting to be pushed, the cursor moves
    // past what arrived, so it is not pushed back.
    const appended = await appendRemote(response.events, response.changes);
    skipped += appended.skipped;
    const nextEventSeq = eventsCaughtUp ? await stores.events.lastSeq() : pushedEventSeq;
    const nextChangeSeq = changesCaughtUp ? await lastChangeSeq() : pushedChangeSeq;

    // Each conflict copy gets a change record of its own (after the cursor, so it is pushed).
    for (const c of copies) await ctx.recordChange([c.id], CONFLICT_COPY_MESSAGE, c.original);

    const conflictCopies: Record<NoteId, NoteId> = {};
    for (const [copy, original] of [
      ...Object.entries(state.conflictCopies),
      ...copies.map((c) => [c.id, c.original] as const),
    ]) {
      if ((await ctx.text.stat(copy)) !== undefined) conflictCopies[copy] = original;
    }

    await updateRemoved(stores.meta, forget);
    await writeSyncState(stores.meta, {
      ...(await readSyncState(stores.meta)),
      since: response.mutation,
      pushedEventSeq: nextEventSeq,
      pushedChangeSeq: nextChangeSeq,
      bases,
      lastSyncAt: now(),
      conflictCopies,
    });

    return {
      mutation: response.mutation,
      // A conflict copy, or a note waiting behind a local change, is pushed next round.
      more:
        response.more ||
        prepared.more ||
        copies.length > 0 ||
        waiting.length > 0 ||
        respelledWrites > 0,
      pushed: {
        ops: sentOps.length,
        applied,
        duplicates,
        events: prepared.request.events.length,
        changes: prepared.request.changes.length,
      },
      conflicts,
      received: {
        names: named.appended.appended,
        notes: took,
        events: appended.events.appended,
        changes: appended.changes.appended,
      },
      renamed: named.refreshed.forked,
      waiting,
      skipped,
    };
  };

  return {
    applyRemote,
    syncStatus,
    prepareSync,
    applySync,
    resetSync: async () => {
      await clearSyncState(stores.meta);
      // The names go again too: every entry a server accepted is pending
      // once more, in local order, and is settled by the server this copy
      // syncs with next. The same server answers `duplicate` with the
      // numbers it gave before (nothing changes); another applies them by
      // its usual rules (same-name folders merge, a taken note name gets a
      // conflict name). Until then the names replay in local order, which can
      // differ from the old server's where two replicas renamed one object.
      if (stores.events.unsettleNames) {
        await stores.events.unsettleNames();
        await ctx.refreshNames();
        await ctx.syncWorking();
      }
    },
    conflictOriginals,
  };
}

export type SyncMethods = ReturnType<typeof createSyncMethods>;

/**
 * Sends one sync request and returns the server's response (over HTTP, or
 * directly in tests). A transport turns the server's 409 `config-changed`
 * into a `sync.ConfigChangedError`.
 */
export type SyncTransport = (request: PreparedSync['request']) => Promise<SyncResponse>;

/**
 * How a copy keeps its shared config in step with the server
 * (`sync.SharedConfig`). The host owns where its config lives and how it is
 * replaced; the logic is `syncSharedConfig`, `adoptServerConfig` and
 * `resolveConfigConflict`, which `runSync` calls.
 */
export interface SharedConfigSync {
  /** This copy's config now. */
  current(): BrainConfig | Promise<BrainConfig>;
  /** This copy's sync state (`sync.readSyncState`). */
  readState(): Promise<SyncState>;
  /** Records the revision (and config key) this copy now agrees with (`sync.recordConfigRevision`). */
  record(revision: number, key: string): Promise<void>;
  /** Replaces this copy's config and re-indexes (`engine.applyConfigChange`). */
  apply(config: BrainConfig): Promise<void>;
  /** `GET …/config`. */
  get(): Promise<ConfigView>;
  /** `PUT …/config`; a 409 resolves to a result with status `conflict`. */
  put(request: ConfigPutRequest): Promise<ConfigPutResult>;
}

/**
 * What the config step did: nothing to do (`in-step`), sent this copy's
 * change (`pushed`), or took the server's (`pulled`).
 */
export type ConfigStep = 'in-step' | 'pushed' | 'pulled';

/**
 * The config step before a sync. When this copy does not know the server's
 * revision yet, it compares configs: equal ones are recorded, different
 * ones are a conflict. When this copy changed its config since it last
 * agreed with the server, the change is sent with the revision it was based
 * on; a server that moved on meanwhile makes it a conflict. Throws
 * `sync.ConfigConflictError`; never overwrites either side by itself.
 */
export async function syncSharedConfig(io: SharedConfigSync): Promise<ConfigStep> {
  const state = await io.readState();
  const local = await io.current();
  const key = sharedConfigKey(local);
  if (state.configRevision === 0 || state.configKey === null) {
    const view = await io.get();
    if (sharedConfigKey(view.config) !== key) {
      throw new ConfigConflictError(sharedConfigOf(local), view);
    }
    await io.record(view.revision, key);
    return 'in-step';
  }
  if (key === state.configKey) return 'in-step';
  const result = await io.put({
    baseRevision: state.configRevision,
    config: sharedConfigOf(local),
  });
  if (result.status === 'conflict' && sharedConfigKey(result.config) !== key) {
    throw new ConfigConflictError(sharedConfigOf(local), result);
  }
  await io.record(result.revision, key);
  return result.status === 'saved' ? 'pushed' : 'in-step';
}

/**
 * Takes the server's shared config after a sync round was refused with
 * `config-changed`, unless this copy changed its own config meanwhile (then
 * it is a `sync.ConfigConflictError`).
 */
export async function adoptServerConfig(io: SharedConfigSync, view: ConfigView): Promise<void> {
  const state = await io.readState();
  const local = await io.current();
  const key = sharedConfigKey(local);
  const theirs = sharedConfigKey(view.config);
  if (theirs !== key) {
    if (state.configKey === null || key !== state.configKey) {
      throw new ConfigConflictError(sharedConfigOf(local), view);
    }
    await io.apply(configWithClient(view.config, local.clientId, "the server's config"));
  }
  await io.record(view.revision, theirs);
}

/**
 * Settles a `sync.ConfigConflictError`: 'theirs' takes the server's config
 * (`server`, from the error), 'mine' replaces the server's with this copy's.
 * If the server changed again meanwhile, 'mine' throws a new conflict.
 */
export async function resolveConfigConflict(
  io: SharedConfigSync,
  choice: 'mine' | 'theirs',
  server: ConfigView,
): Promise<ConfigStep> {
  const local = await io.current();
  if (choice === 'theirs') {
    const theirs = sharedConfigKey(server.config);
    if (theirs !== sharedConfigKey(local)) {
      await io.apply(configWithClient(server.config, local.clientId, "the server's config"));
    }
    await io.record(server.revision, theirs);
    return 'pulled';
  }
  const key = sharedConfigKey(local);
  const result = await io.put({ baseRevision: server.revision, config: sharedConfigOf(local) });
  if (result.status === 'conflict' && sharedConfigKey(result.config) !== key) {
    throw new ConfigConflictError(sharedConfigOf(local), result);
  }
  await io.record(result.revision, key);
  return 'pushed';
}

export interface RunSyncResult {
  /** Rounds made (requests sent and applied). */
  readonly rounds: number;
  readonly mutation: number;
  readonly conflicts: SyncConflict[];
  readonly waiting: NoteId[];
  readonly outcomes: SyncOutcome[];
  /** Notes too large to sync (`sync.SYNC_LIMITS.maxNoteBytes`), with their sizes: they stay on this copy only. */
  readonly tooLarge: TooLargeNote[];
  /** What the shared-config step did; null when the sync ran without one. */
  readonly config: ConfigStep | null;
}

/** The engine `runSync` drives: an engine, or a function returning the current one (it is replaced when the config changes). */
export type SyncEngineSource =
  Pick<Engine, 'prepareSync' | 'applySync'> | (() => Pick<Engine, 'prepareSync' | 'applySync'>);

/**
 * Syncs until nothing is left to push or pull: with `config`, the shared
 * config step first (`syncSharedConfig`), then `prepareSync`, `send`,
 * `applySync`, repeated while the outcome says `more` (at most `maxRounds`
 * times). A round refused with `config-changed` takes the server's config
 * (`adoptServerConfig`) and is sent again. Calls made on the engine
 * meanwhile (a read, a save) run between rounds; anything they change is
 * picked up by the next round.
 */
export async function runSync(
  engine: SyncEngineSource,
  send: SyncTransport,
  options: PrepareSyncOptions & {
    readonly maxRounds?: number;
    readonly config?: SharedConfigSync;
  } = {},
): Promise<RunSyncResult> {
  const { maxRounds = 1000, config, ...prepare } = options;
  const current = typeof engine === 'function' ? engine : () => engine;
  let step: ConfigStep | null = config ? await syncSharedConfig(config) : null;
  const outcomes: SyncOutcome[] = [];
  const tooLarge = new Map<NoteId, number>();
  let adopted = 0;
  let round = 0;
  while (round < maxRounds) {
    const prepared = await current().prepareSync(prepare);
    for (const p of prepared.tooLarge) tooLarge.set(p.id, p.bytes);
    let response: SyncResponse;
    try {
      response = await send(prepared.request);
    } catch (error) {
      if (config && error instanceof ConfigChangedError && adopted < 5) {
        adopted++;
        await adoptServerConfig(config, error.view);
        step = 'pulled';
        continue;
      }
      throw error;
    }
    round++;
    const outcome = await current().applySync(prepared, response);
    outcomes.push(outcome);
    if (!outcome.more) {
      return {
        rounds: round,
        mutation: outcome.mutation,
        conflicts: outcomes.flatMap((o) => o.conflicts),
        waiting: outcome.waiting,
        outcomes,
        tooLarge: [...tooLarge]
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([id, bytes]) => ({ id, bytes })),
        config: step,
      };
    }
  }
  throw new EngineError('invalid-argument', `sync did not finish in ${maxRounds} rounds`);
}
