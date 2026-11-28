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
 * Brings the stored names-revision history in step with the log's name
 * entries and returns the effective table. Safe to run from several
 * processes at once: an update computed from a head that another process has
 * since moved is recomputed (`NamesConflictError`).
 */
export async function refreshNames(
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
