// The effective name table and the local names-revision history (PLAN.md
// section 4, "Replay order on a syncing client"; `NameStore` in ./types.ts).
//
// The effective table is the replay of the log's name entries in replay order
// (accepted by mutation, then pending by local sequence, rejected left out),
// keeping each record the table accepts. `refreshNames` brings the stored
// history in step with it: a record replayed on top of the head is one new
// revision; a replay that differs from the stored chain (a sync put another
// replica's record ahead of a pending one, a pending one was rejected, or the
// server applied a record other than the one sent) forks from the last
// revision both share and adds every record after it as a new revision.
// Revisions are never reused or renumbered, so a working folder's recorded
// revision keeps meaning the table it was rendered at.

import { NameTable, type NameRejection } from '../names/table.js';
import type { NameRecord } from '../names/records.js';
import {
  NamesConflictError,
  type EventLog,
  type NameRevision,
  type NameStore,
  type StoredName,
} from './types.js';

export interface NamesRefresh {
  /** The head before the refresh. */
  readonly previous: number;
  /** The head after it. */
  readonly head: number;
  /** The effective table, at `head` (`NameTable.revision` is `head`; `asOf` reads any revision on its chain). */
  readonly table: NameTable;
  /** True when the head changed. */
  readonly changed: boolean;
  /** True when the new head does not descend from the previous one (the replay changed order). */
  readonly forked: boolean;
  /**
   * Name entries in replay order that the table refused, with why. They stay
   * in the log as they are (a pending one may yet be rejected by the server)
   * and are left out of the table.
   */
  readonly refused: readonly { readonly entry: string; readonly rejection: NameRejection }[];
}

/** A name table from a chain of revisions (`NameStore.chain`), each applied with seq = its revision. */
export function tableFromChain(chain: readonly NameRevision[]): NameTable {
  const table = new NameTable();
  for (const r of chain) {
    const result = table.apply(r.record, r.revision);
    if (!result.ok) {
      throw new RangeError(`names revision ${r.revision} does not apply: ${result.reason}`);
    }
  }
  return table;
}

/** The name table at `revision` (default: the head) of the stored history. */
export async function namesAt(store: NameStore, revision?: number): Promise<NameTable> {
  return tableFromChain(await store.chain(revision));
}

const sameRecord = (a: NameRecord, b: NameRecord): boolean =>
  a.op === b.op &&
  a.id === b.id &&
  a.object === b.object &&
  a.parent === b.parent &&
  a.name === b.name &&
  a.target === b.target &&
  a.into === b.into;

interface Plan {
  revisions: NameRevision[];
  head: number;
  table: NameTable;
  forked: boolean;
  refused: { entry: string; rejection: NameRejection }[];
}

/**
 * The revisions that make the stored history match `entries` (in replay
 * order), given the stored chain to the head and the highest revision stored.
 */
function plan(
  entries: readonly StoredName[],
  chain: readonly NameRevision[],
  highest: number,
): Plan {
  // The effective sequence: the entries whose records apply, in replay order.
  // Whether a record applies depends on the order alone, not on seq numbers.
  const scratch = new NameTable();
  const effective: { entry: string; record: NameRecord }[] = [];
  const refused: Plan['refused'] = [];
  for (const e of entries) {
    const result = scratch.apply(e.record, scratch.revision + 1);
    if (result.ok) effective.push({ entry: e.id, record: e.record });
    else refused.push({ entry: e.id, rejection: result });
  }
  // The longest prefix the stored chain already holds.
  let shared = 0;
  while (
    shared < chain.length &&
    shared < effective.length &&
    (chain[shared] as NameRevision).entry === (effective[shared] as { entry: string }).entry &&
    sameRecord(
      (chain[shared] as NameRevision).record,
      (effective[shared] as { record: NameRecord }).record,
    )
  ) {
    shared++;
  }
  let keep = shared;
  const forked = shared < chain.length;
  // A replay that is a strict prefix of the chain is an older revision's
  // table, but the head must still move to a new revision: the last shared
  // record is applied again, as a new revision on its parent. (A replay with
  // no names left at all is the empty table, revision 0.)
  if (forked && shared === effective.length && shared > 0) keep = shared - 1;
  const kept = chain.slice(0, keep);
  let parent = keep === 0 ? 0 : (chain[keep - 1] as NameRevision).revision;
  let next = highest;
  const revisions: NameRevision[] = [];
  for (const e of effective.slice(keep)) {
    const revision = ++next;
    revisions.push({ revision, parent, entry: e.entry, record: e.record });
    parent = revision;
  }
  return {
    revisions,
    head: parent,
    table: tableFromChain([...kept, ...revisions]),
    forked,
    refused,
  };
}

/**
 * The reference refresh: replays every name entry, then rebuilds the table
 * from the stored chain. `NamesReplay` must always agree with it (a property
 * test); nothing else uses it.
 */
export async function refreshNamesByFullReplay(
  log: EventLog,
  store: NameStore,
  options: { readonly maxConflictRetries?: number } = {},
): Promise<NamesRefresh> {
  const maxRetries = options.maxConflictRetries ?? 100;
  for (let conflicts = 0; ; conflicts++) {
    const previous = await store.head();
    const chain = await store.chain(previous);
    const later = await store.revisionsAfter(previous);
    const highest = later.at(-1)?.revision ?? previous;
    const entries = await log.names();
    const p = plan(entries, chain, highest);
    if (p.head === previous && p.revisions.length === 0) {
      return {
        previous,
        head: previous,
        table: p.table,
        changed: false,
        forked: false,
        refused: p.refused,
      };
    }
    try {
      await store.advance({ fromHead: previous, revisions: p.revisions, head: p.head });
    } catch (error) {
      if (error instanceof NamesConflictError && conflicts < maxRetries) continue;
      throw error;
    }
    return {
      previous,
      head: p.head,
      table: p.table,
      changed: true,
      forked: p.forked,
      refused: p.refused,
    };
  }
}

/** The chain ending at `head`, from every stored revision (one read in place of one per revision). */
async function chainOf(
  store: NameStore,
  head: number,
): Promise<{
  chain: NameRevision[];
  highest: number;
}> {
  if (head === 0) {
    const all = await store.revisionsAfter(0);
    return { chain: [], highest: all.at(-1)?.revision ?? 0 };
  }
  const all = await store.revisionsAfter(0);
  const byRevision = new Map(all.map((r) => [r.revision, r]));
  const chain: NameRevision[] = [];
  for (let at = head; at !== 0;) {
    const r = byRevision.get(at);
    if (!r) return { chain: await store.chain(head), highest: all.at(-1)?.revision ?? head };
    chain.push(r);
    at = r.parent;
  }
  chain.reverse();
  return { chain, highest: all.at(-1)?.revision ?? head };
}

interface ReplayState {
  readonly log: EventLog;
  readonly store: NameStore;
  /** The stored head, and the revision of `table`. */
  head: number;
  /** The highest revision stored (above `head` after a fork). */
  highest: number;
  /** The log's last seq that has been looked at. */
  lastSeq: number;
  /** The effective table at `head`; seq = revision. */
  readonly table: NameTable;
  refused: { entry: string; rejection: NameRejection }[];
}

/**
 * Keeps the effective names in step with the log and the stored history,
 * doing only the work new entries need (PLAN.md section 4).
 *
 * The replay order is accepted entries by mutation, then pending ones by
 * seq. A pending entry appended since the last refresh therefore comes after
 * every entry already replayed, so it is applied on top of the table and
 * stored as one revision on top of the head, exactly as a full replay would
 * place it. Anything else (an accepted entry arriving, a settlement, another
 * process moving the head, a table changed by its holder) replays everything
 * from the log, in one pass, against the stored chain.
 *
 * The table it returns is its own and is updated in place by later
 * refreshes; take `table.snapshot()` to keep a view of one revision. Records
 * applied to it by anyone else are noticed (its revision moves) and the next
 * refresh replays in full.
 */
export class NamesReplay {
  #state: ReplayState | null = null;

  /** Forgets the cached table: the next refresh replays in full. */
  invalidate(): void {
    this.#state = null;
  }

  /**
   * Brings the stored history in step with the log and returns the effective
   * table (see `refreshNames`). `full` replays everything: after settling
   * entries, which can reorder the replay without appending to the log.
   */
  async refresh(
    log: EventLog,
    store: NameStore,
    options: { readonly full?: boolean; readonly maxConflictRetries?: number } = {},
  ): Promise<NamesRefresh> {
    const maxRetries = options.maxConflictRetries ?? 100;
    for (let conflicts = 0; ; conflicts++) {
      try {
        if (!options.full) {
          const quick = (await this.#incremental(log, store)) ?? (await this.#adopt(log, store));
          if (quick) return quick;
        }
        return await this.#full(log, store);
      } catch (error) {
        this.#state = null;
        if (error instanceof NamesConflictError && conflicts < maxRetries) continue;
        throw error;
      }
    }
  }

  async #incremental(log: EventLog, store: NameStore): Promise<NamesRefresh | null> {
    const s = this.#state;
    if (!s || s.log !== log || s.store !== store || s.table.revision !== s.head) return null;
    const head = await store.head();
    if (head !== s.head) return null;
    const lastSeq = await log.lastSeq();
    const previous = s.head;
    if (lastSeq === s.lastSeq) {
      return { previous, head, table: s.table, changed: false, forked: false, refused: s.refused };
    }
    if (lastSeq < s.lastSeq) return null;
    const later = await log.readAfter(s.lastSeq);
    const names: StoredName[] = [];
    for (const e of later) {
      if (e.kind !== 'name') continue;
      if (e.state !== 'pending') return null;
      names.push(e);
    }
    const seenTo = later.at(-1)?.seq ?? s.lastSeq;
    if (names.length === 0) {
      s.lastSeq = seenTo;
      return { previous, head, table: s.table, changed: false, forked: false, refused: s.refused };
    }
    const revisions: NameRevision[] = [];
    const refused: ReplayState['refused'] = [];
    let parent = s.head;
    let next = s.highest;
    for (const e of names) {
      const result = s.table.apply(e.record, next + 1);
      if (!result.ok) {
        refused.push({ entry: e.id, rejection: result });
        continue;
      }
      next++;
      revisions.push({ revision: next, parent, entry: e.id, record: e.record });
      parent = next;
    }
    if (revisions.length > 0) {
      // The table already holds them; if the store refuses, nothing is kept.
      try {
        await store.advance({ fromHead: s.head, revisions, head: parent });
      } catch (error) {
        this.#state = null;
        throw error;
      }
    }
    s.head = parent;
    s.highest = next;
    s.lastSeq = seenTo;
    if (refused.length > 0) s.refused = [...s.refused, ...refused];
    return {
      previous,
      head: parent,
      table: s.table,
      changed: revisions.length > 0,
      forked: false,
      refused: s.refused,
    };
  }

  /**
   * Takes over the table the last `refreshNames` on these stores replayed,
   * when nothing was appended and the head has not moved since: the table
   * at a head is the same whoever replayed it. (A host refreshes, then opens
   * the engine: the engine need not replay again.)
   */
  async #adopt(log: EventLog, store: NameStore): Promise<NamesRefresh | null> {
    if (this.#state) return null;
    const last = lastFull.get(store);
    if (!last || last.log !== log) return null;
    lastFull.delete(store);
    if (last.table.revision !== last.head) return null;
    if ((await store.head()) !== last.head || (await log.lastSeq()) !== last.lastSeq) return null;
    this.#state = { ...last, refused: [...last.refused] };
    return {
      previous: last.head,
      head: last.head,
      table: last.table,
      changed: false,
      forked: false,
      refused: this.#state.refused,
    };
  }

  /** What the last full replay found, for `refreshNames` to hand on (`#adopt`). */
  get replayed(): Readonly<ReplayState> | null {
    return this.#state;
  }

  /** Replays every entry once against the stored chain. */
  async #full(log: EventLog, store: NameStore): Promise<NamesRefresh> {
    this.#state = null;
    const before = await log.lastSeq();
    const previous = await store.head();
    const { chain, highest } = await chainOf(store, previous);
    const entries = await log.names();
    // Where the next incremental refresh starts reading: nothing appended
    // after the names were read may be taken as replayed already.
    const lastSeq =
      (await log.lastSeq()) === before ? before : entries.reduce((m, e) => Math.max(m, e.seq), 0);
    let table = new NameTable();
    const refused: ReplayState['refused'] = [];
    const revisions: NameRevision[] = [];
    let shared = 0;
    let diverged = false;
    let parent = 0;
    let next = highest;
    let lastShared: { entry: string; record: NameRecord } | null = null;
    for (const e of entries) {
      const stored = chain[shared];
      if (
        !diverged &&
        stored !== undefined &&
        stored.entry === e.id &&
        sameRecord(stored.record, e.record)
      ) {
        const result = table.apply(e.record, stored.revision);
        if (result.ok) {
          shared++;
          parent = stored.revision;
          lastShared = { entry: e.id, record: e.record };
          continue;
        }
        refused.push({ entry: e.id, rejection: result });
        continue;
      }
      const result = table.apply(e.record, next + 1);
      if (!result.ok) {
        refused.push({ entry: e.id, rejection: result });
        continue;
      }
      diverged = true;
      next++;
      revisions.push({ revision: next, parent, entry: e.id, record: e.record });
      parent = next;
    }
    const forked = shared < chain.length;
    if (forked && revisions.length === 0 && lastShared !== null) {
      // The replay is a strict prefix of the chain: an older revision's table,
      // but the head must still move to a new revision, so the last shared
      // record is applied again, as a new revision on its parent.
      const keep = chain.slice(0, shared - 1);
      table = tableFromChain(keep);
      const base = keep.at(-1)?.revision ?? 0;
      next++;
      const again: NameRevision = {
        revision: next,
        parent: base,
        entry: lastShared.entry,
        record: lastShared.record,
      };
      const result = table.apply(again.record, again.revision);
      if (!result.ok) throw new RangeError(`names revision ${next} does not apply`);
      revisions.push(again);
      parent = next;
    }
    const head = revisions.length > 0 ? parent : forked ? 0 : previous;
    const changed = head !== previous || revisions.length > 0;
    if (changed) {
      await store.advance({ fromHead: previous, revisions, head });
    }
    this.#state = {
      log,
      store,
      head,
      highest: next,
      lastSeq,
      table,
      refused,
    };
    return { previous, head, table, changed, forked: changed && forked, refused };
  }
}

/**
 * Brings the stored names-revision history in step with the log's name
 * entries and returns the effective table, a new one of the caller's own.
 * Safe to run from several processes at once: an update computed from a head
 * that another process has since moved is recomputed (`NamesConflictError`).
 *
 * Replays every name entry once (it cannot know what settled since it last
 * ran). The engine keeps a `NamesReplay` and does only the work new entries
 * need.
 */
export async function refreshNames(
  log: EventLog,
  store: NameStore,
  options: { readonly maxConflictRetries?: number } = {},
): Promise<NamesRefresh> {
  const replay = new NamesReplay();
  const r = await replay.refresh(log, store, { ...options, full: true });
  const state = replay.replayed;
  // The caller owns the table returned; a copy is kept for the next replay.
  if (state) lastFull.set(store, { ...state, table: r.table.clone() });
  return r;
}

/** The latest `refreshNames` result of each store, until a `NamesReplay` takes it over. */
const lastFull = new WeakMap<NameStore, ReplayState>();
