// The server's names (./server-names.ts), cached per brain (PLAN.md section
// 4, "Sequencing"). Replaying every accepted name entry costs about 25 ms for
// a brain with 5,000 notes, and a sync request needed it four times. Accepted
// entries are numbered by the brain's mutation counter, under its lock, and
// are never renumbered or removed, so the table for a brain only grows: a
// cached table is brought up to date by applying the entries numbered after
// it, in order, exactly as a full replay would.
//
// Safety:
//
// - Every use checks the cache against the database, in the request's own
//   transaction: the number of accepted entries, the highest mutation number
//   and that entry's id. Another server process sharing the database (or a
//   restored backup) changes them; the cache then extends, or, if they do
//   not follow from it, replays in full.
// - A request builds on a private copy. What it adds is published to the
//   shared cache only after its transaction committed (`publish`), so a
//   request that rolls back never leaves entries behind.
// - Tables handed out are read only. A caller that applies records (the
//   sync route) clones its own.

import type { storage } from '@somememos/core';
import type pg from 'pg';
import { serverNames, type ServerNames } from './server-names.js';

interface Cached extends ServerNames {
  readonly count: number;
  readonly last: number;
  readonly lastId: string | null;
}

/** What the database says the accepted names are now. */
interface Fingerprint {
  readonly count: number;
  readonly last: number;
  readonly lastId: string | null;
}

const same = (a: Fingerprint, b: Fingerprint) =>
  a.count === b.count && a.last === b.last && a.lastId === b.lastId;

type Query = <R extends pg.QueryResultRow>(
  text: string,
  values?: readonly unknown[],
) => Promise<R[]>;

async function fingerprint(query: Query, brainId: string): Promise<Fingerprint> {
  const rows = await query<{ n: string; m: string | null; last_id: string | null }>(
    `SELECT count(*) AS n, max(mutation) AS m,
            (SELECT id FROM events
             WHERE brain_id = $1 AND kind = 'name' AND reason IS NULL AND mutation IS NOT NULL
             ORDER BY mutation DESC LIMIT 1) AS last_id
     FROM events
     WHERE brain_id = $1 AND kind = 'name' AND reason IS NULL AND mutation IS NOT NULL`,
    [brainId],
  );
  const row = rows[0];
  return {
    count: Number(row?.n ?? 0),
    last: row?.m === null || row?.m === undefined ? 0 : Number(row.m),
    lastId: row?.last_id ?? null,
  };
}

/** Per-brain cache of the server's names, shared by the requests of one process. */
export class NamesCache {
  readonly #byBrain = new Map<string, Cached>();
  readonly #max: number;
  /** Full replays and extensions done, for tests. */
  readonly stats = { full: 0, extended: 0, hits: 0 };

  constructor(maxBrains = 64) {
    this.#max = maxBrains;
  }

  /**
   * A reader for one request: `names()` gives the current names (read only),
   * `publish()` offers what the request saw to the shared cache once its
   * transaction has committed.
   */
  session(
    brainId: string,
    log: storage.EventLog,
    query: Query,
  ): { names(): Promise<ServerNames>; publish(): void } {
    let local: Cached | null = null;
    return {
      names: async () => {
        const now = await fingerprint(query, brainId);
        if (local && same(local, now)) {
          this.stats.hits++;
          return local;
        }
        const base = local ?? this.#byBrain.get(brainId) ?? null;
        local = await this.#bring(base, now, log);
        return local;
      },
      publish: () => {
        if (!local) return;
        const shared = this.#byBrain.get(brainId);
        if (shared && shared.last > local.last) return;
        this.#byBrain.delete(brainId);
        this.#byBrain.set(brainId, local);
        while (this.#byBrain.size > this.#max) {
          this.#byBrain.delete(this.#byBrain.keys().next().value as string);
        }
      },
    };
  }

  /** Forgets a brain (its log was rewritten: a conversion). */
  forget(brainId: string): void {
    this.#byBrain.delete(brainId);
  }

  async #bring(base: Cached | null, now: Fingerprint, log: storage.EventLog): Promise<Cached> {
    if (base && same(base, now)) {
      this.stats.hits++;
      return base;
    }
    if (base && base.last < now.last && base.count < now.count) {
      const added = await log.names({ afterMutation: base.last });
      const accepted = added.filter((e) => e.mutation !== null);
      if (base.count + accepted.length === now.count && accepted.at(-1)?.id === now.lastId) {
        const table = base.table.clone();
        for (const e of accepted) table.apply(e.record, e.mutation as number);
        this.stats.extended++;
        return { table, entries: [...base.entries, ...accepted], ...now };
      }
    }
    this.stats.full++;
    const full = await serverNames(log);
    const lastEntry = full.entries.at(-1);
    return {
      ...full,
      count: full.entries.length,
      last: lastEntry?.mutation ?? 0,
      lastId: lastEntry?.id ?? null,
    };
  }
}
