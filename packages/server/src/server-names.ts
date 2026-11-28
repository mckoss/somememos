// The server's names (PLAN.md section 4, "Sequencing"): every name entry the
// server accepted, replayed in mutation order with seq = its mutation number,
// so the table as of any mutation number is `table.asOf(m)`. On the server
// the names revision a client sees *is* the mutation number (the remote CLI
// sends it back as `asOf`). The engine keeps its own local revisions in
// pg-store's `NameStore`; `revisionAt` maps a mutation number onto them.

import { markdown, names, storage } from '@somememos/core';
import { HttpError } from './errors.js';

/** The server's name table and the accepted entries it was built from. */
export interface ServerNames {
  /** Accepted entries applied with seq = mutation; `revision` is the last name entry's mutation. */
  readonly table: names.NameTable;
  /** Accepted name entries, in mutation order. */
  readonly entries: readonly storage.StoredName[];
}

/** The accepted name entries of `log`, replayed by mutation number. */
export async function serverNames(log: storage.EventLog): Promise<ServerNames> {
  const entries = await log.names({ afterMutation: 0 });
  const table = new names.NameTable();
  for (const e of entries) {
    if (e.mutation === null) continue;
    // Every accepted entry applied when it was accepted; one that does not now is skipped.
    table.apply(e.record, e.mutation);
  }
  return { table, entries };
}

/**
 * True when the object `id` is in excluded territory in `view` (as the
 * engine judges it): a placed object by its path, an unplaced note by its
 * name read as a path.
 */
export function isExcludedObject(
  classifier: markdown.RoleClassifier,
  view: names.NameView,
  id: string,
): boolean {
  const entry = view.get(id);
  if (!entry) return false;
  const role = (path: string) => classifier.classify(path)?.role ?? null;
  const path = view.path(entry.id);
  if (path === null) {
    if (entry.object !== 'note' || entry.name === null) return false;
    return (
      role(markdown.isMarkdownPath(entry.name) ? entry.name : `${entry.name}.md`) === 'excluded'
    );
  }
  if (entry.object === 'folder') return role(`${path}/x.md`) === 'excluded';
  return role(path) === 'excluded';
}

/**
 * True when a name entry must not leave the server (PLAN.md section 4: "the
 * server leaves excluded objects out of `names`"): its object is excluded
 * now, or the record put it in excluded territory.
 */
export function isExcludedEntry(
  classifier: markdown.RoleClassifier,
  table: names.NameTable,
  entry: { readonly record: names.NameRecord; readonly mutation: number | null },
): boolean {
  const id = entry.record.id;
  if (isExcludedObject(classifier, table, id)) return true;
  if (entry.mutation === null) return false;
  return isExcludedObject(classifier, table.asOf(entry.mutation), id);
}

/** A name entry as sync and `names?since=` send it. */
export function wireName(e: storage.StoredName): {
  mutation: number;
  id: string;
  time: number;
  client: string;
  record: names.NameRecord;
} {
  return {
    mutation: e.mutation as number,
    id: e.id,
    time: e.time,
    client: e.client,
    record: e.record,
  };
}

/**
 * The engine's names revision that shows the names as of server mutation
 * `mutation`: the last revision on the head chain whose entry was accepted
 * at or before it (0 when none was). The stored history must be in step
 * with the log (`storage.refreshNames`, run when a brain is opened under its
 * lock; a read-only request whose history is behind fails in the engine's own
 * refresh and runs again under the lock).
 */
export async function revisionAt(
  stores: storage.Stores,
  server: ServerNames,
  mutation: number,
  counter: number,
): Promise<number> {
  if (!Number.isSafeInteger(mutation) || mutation < 0) {
    throw new HttpError(400, 'invalid-argument', 'asOf must be a mutation number');
  }
  if (mutation > counter) {
    throw new HttpError(
      400,
      'invalid-argument',
      `asOf (${mutation}) is ahead of this brain's mutation counter (${counter})`,
    );
  }
  const mutationOf = new Map(server.entries.map((e) => [e.id, e.mutation]));
  const chain = await stores.names.chain();
  let revision = 0;
  for (const r of chain) {
    const m = mutationOf.get(r.entry);
    if (m === undefined || m === null || m > mutation) break;
    revision = r.revision;
  }
  return revision;
}
