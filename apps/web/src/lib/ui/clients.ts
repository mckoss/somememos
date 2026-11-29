// Words for clients (accounts mode, docs/server.md "Clients and copies"):
// the Clients page's expiry and kind, and who made a record in the change
// log and a note's history. Pure functions, unit-tested.

import type { ClientLabels, ClientView } from '#lib/brain/host.ts';

const DAY = 86400;
/** A token in its last this many days is flagged (the CLI warns then too). */
export const EXPIRY_WARNING_DAYS = 14;
/** The expiries the server offers, in days. */
export const TOKEN_DAYS = [30, 90, 365] as const;
export const DEFAULT_TOKEN_DAYS = 90;

/** "12 Mar 2026". */
export function formatDate(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

export interface Expiry {
  readonly text: string;
  /** `expired`: past it; `soon`: in its last 14 days; null otherwise. */
  readonly flag: 'expired' | 'soon' | null;
}

/** When a client stops working, in words, flagged near and past the end. */
export function expiryOf(
  c: Pick<ClientView, 'kind' | 'expiresAt' | 'status'>,
  now = Date.now() / 1000,
): Expiry {
  if (c.kind === 'browser' || c.expiresAt === null) {
    return { text: 'Stays signed in while it is used (30 days without use ends it)', flag: null };
  }
  const left = c.expiresAt - now;
  if (left <= 0) return { text: `Expired on ${formatDate(c.expiresAt)}`, flag: 'expired' };
  const days = Math.ceil(left / DAY);
  if (days <= EXPIRY_WARNING_DAYS) {
    return {
      text: `Expires in ${days === 1 ? '1 day' : `${days} days`}, on ${formatDate(c.expiresAt)}`,
      flag: 'soon',
    };
  }
  return { text: `Expires on ${formatDate(c.expiresAt)}`, flag: null };
}

export const KIND_WORDS: Readonly<Record<ClientView['kind'], string>> = {
  browser: 'Browser (signed in with Google)',
  token: 'Token (an agent or another machine)',
};

export const STATUS_WORDS: Readonly<Record<ClientView['status'], string>> = {
  active: 'Active',
  expired: 'Expired',
  'signed-out': 'Signed out',
  revoked: 'Revoked',
};

/** Who made a record, for display and for filtering. */
export interface MadeBy {
  /** What to show. */
  readonly name: string;
  /** Records with the same key were made by the same client. */
  readonly key: string;
  /** False when the name isn't known on this device (yet). */
  readonly known: boolean;
  /** This browser. */
  readonly self: boolean;
}

/** A change record or history entry: its id, and the copy id it carries. */
export interface AttributedRecord {
  readonly id: string;
  readonly client: string;
}

/**
 * Who made a record, by the server's own word for that change (`by`, kept
 * per change id: `ClientLabels.changes`), never by which client holds the
 * record's copy id now. A copy id passes on to the next client once its
 * first one is revoked, so naming a record by its copy id would credit a
 * revoked agent's edits to whoever holds the id now (client security
 * review, finding 5). This browser's own records say so; a record the server
 * has not attributed yet (or one from before sign-in) is "Unknown client",
 * with a short form of its copy id so two can be told apart.
 */
export function madeBy(labels: ClientLabels | null, record: AttributedRecord): MadeBy {
  const selfClient = labels?.selfClient ?? null;
  const by = labels?.changes?.[record.id];
  if (by !== undefined && by !== null) {
    if (selfClient !== null && by === selfClient) {
      return { name: 'This browser', key: by, known: true, self: true };
    }
    const label = labels?.labels[by];
    return label
      ? { name: label.name, key: by, known: true, self: false }
      : { name: `Unknown client (${shortId(by)})`, key: by, known: false, self: false };
  }
  if (record.client === 'server') {
    return { name: 'The server', key: 'server', known: true, self: false };
  }
  // Not attributed by the server: a record made here and not synced yet is this browser's.
  if (labels && by === undefined && record.client === labels.self) {
    return {
      name: 'This browser',
      key: selfClient ?? `copy:${labels.self}`,
      known: true,
      self: true,
    };
  }
  return {
    name: `Unknown client (${shortId(record.client)})`,
    key: `copy:${record.client}`,
    known: false,
    self: false,
  };
}

/** The last characters of an id, enough to tell two apart. */
export function shortId(id: string): string {
  return id.length <= 8 ? id : `…${id.slice(-6)}`;
}

/** The distinct clients of some records, for a filter (this browser first, then by name). */
export function clientsOf(
  labels: ClientLabels | null,
  records: Iterable<AttributedRecord>,
): MadeBy[] {
  const byKey = new Map<string, MadeBy>();
  for (const record of records) {
    const m = madeBy(labels, record);
    if (!byKey.has(m.key)) byKey.set(m.key, m);
  }
  return [...byKey.values()].sort((a, b) =>
    a.self !== b.self
      ? a.self
        ? -1
        : 1
      : a.known !== b.known
        ? a.known
          ? -1
          : 1
        : a.name.localeCompare(b.name),
  );
}
