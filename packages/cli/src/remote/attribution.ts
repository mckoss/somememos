// Which client made each change (PLAN.md section 8: "The change log and a
// note's history show the client by name, and can be filtered by it").
//
// On a server with sign-in, the log and history routes give each change and
// version `by: { id, name } | null`: the authenticated client that sent it,
// by its current name (docs/server.md, "The engine over HTTP" and "History
// and restore"). A record's own `client` is the copy id, which a copy chose
// and which passes to the next client once its first one is revoked, so it
// cannot name the client by itself.
//
// An offline copy (`somememos clone`) learns the same from the server's log
// at sync time and keeps it in `.somememos/clients.json`: each change
// record's client id, and each client's last known name, so `somememos log`
// shows names offline. Sync protocol 2 itself carries no attribution.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { engine } from '@somememos/core';
import { terminalField } from '../brain/output.js';
import { SIDECAR_DIR } from '../store/open.js';
import { writeJsonFile } from './config.js';
import type { RemoteEngine } from './engine.js';

export const CLIENTS_FILE = 'clients.json';

/** Who made a change: the authenticated client, by id and current name (null: not the account's). */
export interface ClientRef {
  readonly id: string;
  readonly name: string | null;
}

/** A change as the log shows it, with `by` where the server (or a clone's file) knows it. */
export type AttributedChange = engine.ChangeView & { readonly by?: ClientRef | null };

/** A client id as the server gives it (`c_` and 26 base-32 characters). */
export const AUTH_CLIENT_ID = /^c_[0-9a-z]{26}$/;

interface ClientsFile {
  /** Client id → its last known name (null: not the account's). */
  clients: Record<string, string | null>;
  /** Change record id → the client id that sent it (null: before accounts mode, or the server). */
  changes: Record<string, string | null>;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function filePath(root: string): string {
  return join(root, SIDECAR_DIR, CLIENTS_FILE);
}

/** A clone's attribution file, or null when it has none (never synced with a sign-in server). */
export function readAttribution(root: string): ClientsFile | null {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(filePath(root), 'utf8'));
  } catch {
    return null; // missing or unreadable: no names, and the next sync writes it again
  }
  if (!isObject(value) || !isObject(value.clients) || !isObject(value.changes)) return null;
  const clients: Record<string, string | null> = {};
  const changes: Record<string, string | null> = {};
  for (const [id, name] of Object.entries(value.clients)) {
    if (typeof name === 'string' || name === null) clients[id] = name;
  }
  for (const [id, client] of Object.entries(value.changes)) {
    if (typeof client === 'string' || client === null) changes[id] = client;
  }
  return { clients, changes };
}

/** Adds `by` to each change the file knows (changes it does not know are left as they are). */
export function attribute(
  changes: readonly engine.ChangeView[],
  file: ClientsFile | null,
): AttributedChange[] {
  if (!file) return [...changes];
  return changes.map((c) => {
    if (!(c.id in file.changes)) return c;
    const id = file.changes[c.id] ?? null;
    return { ...c, by: id === null ? null : { id, name: file.clients[id] ?? null } };
  });
}

/** The prefix that names a copy id in `--client copy:<id>`. */
export const COPY_PREFIX = 'copy:';

/**
 * Whether a change was made by the client `arg` names: its client id
 * (`c_…`) or its name (any case), both from the server's `by`; or, as
 * `copy:<id>`, the copy id the record carries. A bare copy id never
 * matches (client security review, finding 5): a copy id is chosen by the
 * copy and passes to another client once its first is revoked, so a copy id
 * that equals a client's name must not pass for that client.
 */
export function madeBy(
  record: { readonly client: string; readonly by?: ClientRef | null },
  arg: string,
): boolean {
  if (arg.startsWith(COPY_PREFIX)) return record.client === arg.slice(COPY_PREFIX.length);
  const by = record.by;
  if (!by) return false;
  return by.id === arg || (by.name !== null && by.name.toLowerCase() === arg.toLowerCase());
}

/** How a change's client is shown: its name, else its client id, else the copy id (one terminal-safe field). */
export function clientLabel(record: {
  readonly client: string;
  readonly by?: ClientRef | null;
}): string {
  if (record.by) return terminalField(record.by.name ?? record.by.id);
  return terminalField(record.client);
}

/**
 * After a sync: asks the server's log who made the changes this copy holds
 * and does not know yet (all changes from the oldest of them on), or, when
 * it knows them all, the latest 200 to refresh the names. Only for a server
 * with sign-in, which the caller decides; a failure leaves the file as it was.
 */
export async function refreshAttribution(
  root: string,
  copy: engine.Engine,
  server: RemoteEngine,
): Promise<void> {
  const file = readAttribution(root) ?? { clients: {}, changes: {} };
  const local = await copy.log({ all: true });
  const unknown = local.filter((c) => !(c.id in file.changes));
  const since = unknown.length > 0 ? Math.min(...unknown.map((c) => c.time)) : null;
  const { changes } = await server.changeLog(
    since === null ? { all: true, limit: 200 } : { all: true, since },
  );
  let attributed = false;
  const seen = new Set<string>();
  for (const c of changes) {
    if (!('by' in c)) continue;
    attributed = true;
    seen.add(c.id);
    const by = c.by ?? null;
    file.changes[c.id] = by?.id ?? null;
    if (by) file.clients[by.id] = by.name;
  }
  if (!attributed && changes.length > 0) return; // a server without accounts: nothing to keep
  // Changes the server's log leaves out (about excluded notes) have no client to show.
  for (const c of unknown) if (!seen.has(c.id) && since !== null) file.changes[c.id] ??= null;
  writeJsonFile(filePath(root), file);
}
