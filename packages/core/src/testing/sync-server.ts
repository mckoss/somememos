// A small, faithful in-memory model of a sync protocol 2 server (PLAN.md
// section 7, "Sync protocol, version 2", and the conflict table in section 4,
// "When two replicas disagree"). Tests sync engine replicas through it; the
// real server (`packages/server`) reads it as the reference for the rules.
// It keeps no git history, pages nothing, and has no shared config.
//
// The rules, applied per request in `seq` order on top of the server's names:
//
// - Every accepted change (a name record, a note version or delete, an event,
//   a change record) takes the next mutation number. The name table replays
//   accepted records with seq = mutation.
// - `name` ops (deduplicated by the entry's id: a retry is `duplicate`):
//   - the same object renamed or moved by two replicas: the later arrival wins;
//   - a rename or move to a name already taken in that folder: `rejected`,
//     `name-taken`, with `name` = the object's name on the server;
//   - a folder moved inside itself: `rejected`, `cycle`;
//   - a new note whose name is taken in its folder: accepted as
//     `<name>.conflict-<client>-<date>` (`result.name`, and the record applied
//     comes back in `names`);
//   - a new folder whose name is taken by a folder: merged, the new id an
//     alias of the old (`mergedInto`), so records placing things in it land
//     in the survivor;
//   - a new dangling target (a note with no folder) whose key matches an
//     unplaced note: merged into it the same way;
//   - placing a note another replica already placed, or that is an alias
//     (a dangling target claimed twice): `rejected`, `claimed`;
//   - a name in excluded territory, or a record acting on an excluded object
//     from outside (its object, a link's note, or something inside a folder
//     it moves, renames or deletes is excluded): `rejected`, `excluded`;
//   - anything else the table refuses: `rejected`, `invalid`.
// - `write` ops: applied when `baseHash` is the note's current hash (null:
//   no text) and the note is placed; the same text again is `duplicate`;
//   otherwise `conflict` with the current hash and text (a note with no
//   folder was deleted, so a write to it is an edit racing that delete). A write to an existing `source` note is `rejected`,
//   `source-immutable`; to an excluded note (or an alias or link of one),
//   `rejected`, `excluded`, with no text or hash.
// - `delete` ops: the same base check; deleting text that is already gone is
//   `duplicate`.
// - Dependencies: an op on an object whose earlier op in the request failed
//   (rejected, or a stale write or delete), or whose folder or link target
//   failed, is `rejected`, `depends-on-rejected`. So a stale delete keeps the
//   note whole: its delete name record after it is rejected too.
// - Every other failed `write` or `delete` carries the server's current hash
//   and text (null when it has none), so the copy can take them.
// - A placed name is stored only at a path a client can hold (`syncPathProblem`;
//   for a folder moved or renamed, every path inside it too).
// - Events and change records are deduplicated by id.
// - With `bindClients` (a server in accounts mode, where every request is
//   from one authenticated client): a `name` op whose entry id the server
//   holds under another client is `rejected`, `invalid` (never `duplicate`),
//   and a request with an event or change record whose id the server holds
//   under another client is refused whole (`ClientIdTakenError`).
// - The response holds every name entry, note state, event and change record
//   after the request's `since` (the copy's own included), and the counter.

import { isMarkdownPath } from '../markdown/paths.js';
import { createRoleClassifier, type RoleClassifier } from '../markdown/roles.js';
import { normalizeDanglingKey } from '../markdown/resolve.js';
import { mergeRecord, newNameProblem, type NameRecord } from '../names/records.js';
import { NameTable, entryKey } from '../names/table.js';
import type { BrainConfig } from '../storage/config.js';
import { contentHash } from '../storage/content.js';
import type { ChangeInput, EventInput, NoteId, RejectReason } from '../storage/types.js';
import {
  conflictName,
  folderPathProblem,
  syncPathProblem,
  type SyncOpResult,
  type SyncResponse,
} from '../sync/protocol.js';
import { SyncRequestSchema, issueMessage, parseWith } from '../sync/schema.js';

interface Entry {
  readonly id: string;
  readonly record: NameRecord;
  readonly time: number;
  readonly client: string;
  readonly mutation: number;
}

export interface ModelServerOptions {
  /** The brain's folder roles (for `source` and `excluded`). Default: none declared. */
  readonly roles?: BrainConfig['roles'];
  /** The clock, Unix seconds, for conflict names' dates. */
  readonly now?: () => number;
  /** Refuse record ids another client used (see the top of this file). Default false. */
  readonly bindClients?: boolean;
}

/** A request reused the id of another client's event or change record (with `bindClients`). */
export class ClientIdTakenError extends Error {
  override name = 'ClientIdTakenError';
}

/** The model server (see the top of this file). */
export class ModelSyncServer {
  mutation = 0;
  readonly table = new NameTable();
  readonly entries: Entry[] = [];
  readonly texts = new Map<NoteId, { text: string; hash: string }>();
  readonly #classifier: RoleClassifier;
  readonly #now: () => number;
  readonly #entryIds = new Map<string, number>();
  readonly #bindClients: boolean;
  /** The client of every event and change record id held. */
  readonly #recordClients = new Map<string, string>();
  readonly #noteChanged = new Map<NoteId, number>();
  readonly #events: { e: EventInput; mutation: number }[] = [];
  readonly #eventIds = new Set<string>();
  readonly #changes: { c: ChangeInput; mutation: number }[] = [];
  readonly #changeIds = new Set<string>();
  /** Every request's results, in order, for tests that check what was reported. */
  readonly log: { client: string; results: SyncOpResult[] }[] = [];

  constructor(options: ModelServerOptions = {}) {
    this.#classifier = createRoleClassifier(options.roles ?? {});
    this.#now = options.now ?? (() => Math.floor(Date.now() / 1000));
    this.#bindClients = options.bindClients ?? false;
  }

  /** Answers one sync request (as `POST /api/brains/{brain}/sync` would). Throws on a malformed request. */
  async handle(request: unknown): Promise<SyncResponse> {
    const parsed = parseWith(SyncRequestSchema, JSON.parse(JSON.stringify(request)));
    if (!parsed.ok) throw new Error(`bad request: ${issueMessage(parsed.issue)}`);
    const req = parsed.value;
    const client = req.client ?? 'unknown';
    if (this.#bindClients) {
      const held = (id: string, by: string) => {
        const owner = this.#recordClients.get(id) ?? this.entries.find((e) => e.id === id)?.client;
        return owner !== undefined && owner !== by;
      };
      if (
        req.events.some((e) => held(e.id, e.client)) ||
        req.changes.some((c) => held(c.id, c.client))
      ) {
        throw new ClientIdTakenError("the request reuses the id of another client's record");
      }
    }
    const failed = new Set<string>();
    const results: SyncOpResult[] = [];
    for (const op of req.ops) {
      if (op.op === 'name') results.push(this.#name(op, client, failed));
      else results.push(await this.#text(op, failed));
    }
    for (const e of req.events) {
      if (this.#eventIds.has(e.id)) continue;
      this.#eventIds.add(e.id);
      this.#recordClients.set(e.id, e.client);
      this.#events.push({ e: { ...e }, mutation: ++this.mutation });
    }
    for (const c of req.changes) {
      if (this.#changeIds.has(c.id)) continue;
      this.#changeIds.add(c.id);
      this.#recordClients.set(c.id, c.client);
      const change: ChangeInput = {
        id: c.id,
        time: c.time,
        client: c.client,
        message: c.message ?? null,
        op: c.op ?? null,
        notes: [...(c.notes ?? [])],
        conflictOf: c.conflictOf ?? null,
      };
      this.#changes.push({ c: change, mutation: ++this.mutation });
    }
    this.log.push({ client, results });
    const since = req.since;
    const notes: SyncResponse['notes'][number][] = [];
    for (const [id, m] of [...this.#noteChanged].sort((a, b) => a[1] - b[1])) {
      if (m <= since) continue;
      const t = this.texts.get(id);
      notes.push(t ? { id, hash: t.hash, text: t.text } : { id, deleted: true });
    }
    const response: SyncResponse = {
      protocol: 2,
      mutation: this.mutation,
      more: false,
      results,
      names: this.entries
        .filter((e) => e.mutation > since)
        .map((e) => ({
          mutation: e.mutation,
          id: e.id,
          time: e.time,
          client: e.client,
          record: e.record,
        })),
      notes,
      events: this.#events.filter((x) => x.mutation > since).map((x) => x.e),
      changes: this.#changes
        .filter((x) => x.mutation > since)
        .map((x) => ({ ...x.c, conflictOf: x.c.conflictOf ?? null })),
    };
    return JSON.parse(JSON.stringify(response)) as SyncResponse;
  }

  /** Every accepted event's id (the server's log). */
  eventIds(): string[] {
    return this.#events.map((x) => x.e.id);
  }

  #rejected(seq: number, reason: RejectReason, extra: Partial<SyncOpResult> = {}): SyncOpResult {
    return { seq, status: 'rejected', reason, ...extra };
  }

  /** The object's path role is excluded (an unplaced note: its name read as a path). */
  #excludedObject(id: string): boolean {
    const t = this.table;
    const entry = t.get(id);
    if (!entry) return false;
    const role = (p: string) => this.#classifier.classify(p)?.role ?? null;
    const path = t.path(entry.id);
    if (path === null) {
      if (entry.object !== 'note' || entry.name === null) return false;
      return role(isMarkdownPath(entry.name) ? entry.name : `${entry.name}.md`) === 'excluded';
    }
    if (entry.object === 'folder') return role(`${path}/x.md`) === 'excluded';
    return role(path) === 'excluded';
  }

  /** As the real server's `isExcludedRef`: the object (alias resolved), or a link's note, is excluded. */
  #excludedRef(id: string): boolean {
    const t = this.table;
    const resolved = t.resolveAlias(id);
    if (this.#excludedObject(resolved)) return true;
    const entry = t.get(resolved);
    return (
      entry?.object === 'link' &&
      typeof entry.target === 'string' &&
      this.#excludedObject(t.resolveAlias(entry.target))
    );
  }

  #holdsExcluded(folder: string): boolean {
    const stack = [folder];
    for (let f = stack.pop(); f !== undefined; f = stack.pop()) {
      for (const c of this.table.children(f)) {
        if (this.#excludedObject(c.id)) return true;
        if (c.object === 'folder') stack.push(c.id);
      }
    }
    return false;
  }

  #touchesExcluded(record: NameRecord): boolean {
    const t = this.table;
    if (t.get(record.id) !== undefined) {
      if (this.#excludedRef(record.id)) return true;
      const id = t.resolveAlias(record.id);
      if (t.get(id)?.object === 'folder' && this.#holdsExcluded(id)) return true;
    }
    if (typeof record.target === 'string' && this.#excludedRef(record.target)) return true;
    if (typeof record.into === 'string' && this.#excludedRef(record.into)) return true;
    return false;
  }

  /** As the real server: a placed name only at paths a client can hold, a folder's contents included. */
  #storable(record: NameRecord): boolean {
    if (record.name === null) return true;
    if (record.parent === null) return newNameProblem(record.name) === null;
    const t = this.table;
    const folder = t.path(t.resolveAlias(record.parent));
    if (folder === null) return true;
    const path = folder === '' ? record.name : `${folder}/${record.name}`;
    if (record.object !== 'folder') return syncPathProblem(`${path}.md`) === null;
    if (folderPathProblem(path) !== null) return false;
    const id = t.resolveAlias(record.id);
    if (t.get(id)?.parent == null) return true;
    const stack: { id: string; at: string }[] = [{ id, at: path }];
    for (let f = stack.pop(); f !== undefined; f = stack.pop()) {
      for (const c of t.children(f.id)) {
        if (c.name === null) continue;
        const at = `${f.at}/${c.name}`;
        if (c.object === 'folder') {
          if (folderPathProblem(at) !== null) return false;
          stack.push({ id: c.id, at });
        } else if (syncPathProblem(`${at}.md`) !== null) return false;
      }
    }
    return true;
  }

  #excludedPath(record: NameRecord): boolean {
    if (record.parent === null || record.name === null) return false;
    const folder = this.table.path(this.table.resolveAlias(record.parent));
    if (folder === null) return false;
    const file = record.object === 'folder' ? `${record.name}/x.md` : `${record.name}.md`;
    const path = folder === '' ? file : `${folder}/${file}`;
    return this.#classifier.classify(path)?.role === 'excluded';
  }

  #name(
    op: { seq: number; id: string; time: number; record: NameRecord },
    client: string,
    failed: Set<string>,
  ): SyncOpResult {
    const done = this.#entryIds.get(op.id);
    const rec = op.record;
    if (done !== undefined) {
      if (this.#bindClients && this.entries.find((e) => e.id === op.id)?.client !== client) {
        failed.add(rec.id);
        return this.#rejected(op.seq, 'invalid');
      }
      return { seq: op.seq, status: 'duplicate', mutation: done };
    }
    const deps = [rec.id, rec.parent, rec.target].filter((d): d is string => typeof d === 'string');
    if (deps.some((d) => failed.has(d))) {
      failed.add(rec.id);
      return this.#rejected(op.seq, 'depends-on-rejected');
    }
    if (this.#touchesExcluded(rec) || this.#excludedPath(rec)) {
      failed.add(rec.id);
      return this.#rejected(op.seq, 'excluded');
    }
    const t = this.table;
    let applied: NameRecord = rec;
    const extra: Partial<SyncOpResult> = {};
    const next = this.mutation + 1;
    if (rec.op === 'create' && rec.object === 'note' && rec.parent !== null) {
      const existing = t.get(rec.id);
      if (t.isAlias(rec.id) || (existing && existing.parent !== null)) {
        failed.add(rec.id);
        return this.#rejected(op.seq, 'claimed');
      }
      const check = t.check(rec, next);
      if (!check.ok && check.reason === 'name-taken') {
        const parent = t.resolveAlias(rec.parent);
        const taken = (candidate: string) =>
          t
            .children(parent)
            .some(
              (c) => c.name !== null && entryKey(c.object, c.name) === entryKey('note', candidate),
            );
        const date = new Date(this.#now() * 1000).toISOString().slice(0, 10);
        const name = conflictName(rec.name as string, client, date, taken);
        applied = { ...rec, name };
        extra.name = name;
      }
    } else if (rec.op === 'create' && rec.object === 'note' && rec.parent === null) {
      if (!t.get(rec.id) && rec.name !== null) {
        const first = t.danglingByKey(normalizeDanglingKey(rec.name))[0];
        if (first !== undefined) {
          applied = mergeRecord({ id: rec.id, object: 'note', parent: null, name: null }, first);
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
        applied = mergeRecord(
          { id: rec.id, object: 'folder', parent: null, name: null },
          check.existing,
        );
        extra.mergedInto = check.existing;
      }
    }
    if (!this.#storable(applied)) {
      failed.add(rec.id);
      return this.#rejected(op.seq, 'invalid');
    }
    const result = t.apply(applied, next);
    if (!result.ok) {
      failed.add(rec.id);
      if (result.reason === 'name-taken') {
        const name = t.get(rec.id)?.name;
        return this.#rejected(op.seq, 'name-taken', name ? { name } : {});
      }
      if (result.reason === 'cycle') return this.#rejected(op.seq, 'cycle');
      return this.#rejected(op.seq, 'invalid');
    }
    this.mutation = next;
    this.entries.push({ id: op.id, record: applied, time: op.time, client, mutation: next });
    this.#entryIds.set(op.id, next);
    return { seq: op.seq, status: 'applied', mutation: next, ...extra };
  }

  async #text(
    op:
      | { seq: number; op: 'write'; id: string; baseHash: string | null; text: string }
      | { seq: number; op: 'delete'; id: string; baseHash: string },
    failed: Set<string>,
  ): Promise<SyncOpResult> {
    if (this.#excludedRef(op.id)) {
      failed.add(op.id);
      return this.#rejected(op.seq, 'excluded');
    }
    const cur = this.texts.get(op.id);
    const current = { currentHash: cur?.hash ?? null, currentText: cur?.text ?? null };
    if (failed.has(op.id)) return this.#rejected(op.seq, 'depends-on-rejected', current);
    if (this.table.isAlias(op.id)) {
      failed.add(op.id);
      return this.#rejected(op.seq, 'claimed', current);
    }
    const path = this.table.path(op.id);
    const role = path === null ? null : (this.#classifier.classify(path)?.role ?? null);
    const curHash = cur?.hash ?? null;
    if (op.op === 'write') {
      if (cur && cur.text === op.text) return { seq: op.seq, status: 'duplicate', hash: cur.hash };
      // A note with no folder here was deleted by another replica (a copy only
      // writes a note it holds placed, after its own names in the request): an
      // edit racing a delete, refused as stale even when the delete took no
      // text with it (after a reset), so the copy keeps its text as a conflict copy.
      if (op.baseHash !== curHash || path === null) {
        failed.add(op.id);
        return { seq: op.seq, status: 'conflict', ...current };
      }
      if (role === 'source' && cur) {
        failed.add(op.id);
        return this.#rejected(op.seq, 'source-immutable', current);
      }
      const hash = await contentHash(op.text);
      this.texts.set(op.id, { text: op.text, hash });
      this.#noteChanged.set(op.id, ++this.mutation);
      return { seq: op.seq, status: 'applied', mutation: this.mutation, hash };
    }
    if (curHash === null) return { seq: op.seq, status: 'duplicate' };
    if (op.baseHash !== curHash) {
      failed.add(op.id);
      return { seq: op.seq, status: 'conflict', ...current };
    }
    this.texts.delete(op.id);
    this.#noteChanged.set(op.id, ++this.mutation);
    return { seq: op.seq, status: 'applied', mutation: this.mutation };
  }
}
