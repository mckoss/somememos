// Core's `Engine` over the server's HTTP routes (PLAN.md section 7, "Remote
// clients use the engine over HTTP"): every call is one request, and the
// server's engine logs the read, edit and mention events. The engine routes
// send and receive visible text with the names revision it was rendered at
// (`NoteView.namesRevision`, `asOf`; "Sync protocol, version 2").
//
// The routes are docs/server.md's ("The engine over HTTP", "Change sets",
// "Names", "History and restore"). Every request carries
// `X-Somememos-Protocol: 2` (./client.ts). A commit of the working folder is
// one change set (`POST …/changes`, core's `sync.BatchRequest`); `mv` and
// `rm` of notes go the same way from the working folder's ops (./ops.ts),
// which name objects by id from the folder's copy of the name table. Links
// and folder deletes have routes of their own. Methods the server does not
// offer (an index pass, the local-mode commit, export and import, and an
// offline copy's side of sync) throw a `CommandError` saying they are not
// available in remote mode.

import { type engine, storage, sync as coreSync, type sync } from '@somememos/core';
import { CommandError } from '../brain/output.js';
import type { AttributedChange, ClientRef } from './attribution.js';
import { type RemoteClient, RemoteError, SYNC_TIMEOUT_MS, encodeNotePath } from './client.js';

type Engine = engine.Engine;

/** The server's brain record: `GET /api/brains/{id}`. */
export interface RemoteBrainInfo {
  readonly id: string;
  readonly createdAt: number;
  readonly mutation: number;
  /** The brain's config without a client id. */
  readonly config: Omit<storage.BrainConfig, 'clientId'>;
}

/** A note version: `GET …/notes/{ref}/history` (docs/server.md, "History and restore"). */
export interface RemoteNoteVersion {
  /** The note's path as of this version. */
  readonly path: string | null;
  readonly mutation: number;
  readonly commit: string;
  /** The stored form's hash; null for the version that deleted the text. */
  readonly hash: string | null;
  /** 1 for a version from before the brain's conversion (stored by path), 2 after. */
  readonly format?: 1 | 2;
  readonly time: number;
  readonly client: string;
  readonly message: string;
  /** Accounts mode: the authenticated client that made it (null: before accounts mode, or the server). */
  readonly by?: ClientRef | null;
}

/** A change of the note's name (`NoteNameChange`): a rename or move is a name change, never a version. */
export interface RemoteNameChange {
  readonly mutation: number;
  readonly op: string;
  readonly path: string | null;
  readonly time: number;
  readonly client: string;
  readonly by?: ClientRef | null;
}

export interface RemoteNoteHistory {
  readonly id: storage.NoteId;
  /** The note's current path; null when it is not placed. */
  readonly path: string | null;
  readonly versions: RemoteNoteVersion[];
  /** The note's name changes, newest first (older servers may leave it out). */
  readonly names?: RemoteNameChange[];
}

/** The engine over HTTP, plus the routes that have no engine method. */
export interface RemoteEngine extends Engine {
  readonly client: RemoteClient;
  /** The brain's record and config (cached after the first call). */
  brainInfo(): Promise<RemoteBrainInfo>;
  /** The brain's config with this client's id, as core parses it. */
  brainConfig(): Promise<storage.BrainConfig>;
  /** Forgets the cached brain record (a folder move may have rewritten role patterns). */
  forgetBrainInfo(): void;
  /** `GET …/names?since=`: the name entries the server accepted after `since`. */
  namesSince(since: number): Promise<sync.NamesResponse>;
  /** A note's versions; `client` (a `c_…` id, accounts mode) keeps only that client's. */
  history(id: string, limit?: number, client?: string): Promise<RemoteNoteHistory>;
  /** The change log with `by` on each change (accounts mode); `client` (a `c_…` id) keeps only that client's. */
  changeLog(
    options: engine.LogOptions & { readonly client?: string },
  ): Promise<{ changes: AttributedChange[] }>;
  restore(
    id: string,
    commit: string,
    options?: { readonly message?: string | null; readonly baseHash?: string | null },
  ): Promise<engine.SaveResult>;
  /**
   * One sync round (`POST …/sync`), for an offline copy's `runSync`. A 409
   * `config-changed` becomes a `sync.ConfigChangedError`.
   */
  sync(request: sync.SyncRequest): Promise<sync.SyncResponse>;
  /**
   * One change set (`POST …/changes`): every op applied, as one change
   * record and one commit, or none (status `conflict`, with each failed op).
   */
  changes(request: sync.BatchRequest): Promise<sync.BatchResult>;
  /** The brain's shared config and its revision (`GET …/config`). */
  getConfig(): Promise<sync.ConfigView>;
  /** Replaces the shared config (`PUT …/config`); a stale base resolves to status `conflict`. */
  putConfig(request: sync.ConfigPutRequest): Promise<sync.ConfigPutResult>;
}

/** The config a 409 `config-changed`/`config-conflict` carries, or null. */
function staleConfig(error: unknown, code: string): sync.ConfigView | null {
  if (!(error instanceof RemoteError) || error.status !== 409 || error.code !== code) return null;
  const { config, revision } = error.details as { config?: unknown; revision?: unknown };
  if (typeof revision !== 'number' || !config || typeof config !== 'object') return null;
  return { revision, config: config as sync.SharedConfig };
}

/** Thrown by engine methods the server does not offer. */
export class NotInRemoteModeError extends CommandError {
  override name = 'NotInRemoteModeError';
}

function unavailable(what: string, hint: string): never {
  throw new NotInRemoteModeError(`${what} is not available in remote mode: ${hint}`);
}

/** A note ref in a URL: an id as it is, a path with each segment encoded. */
const noteRef = (ref: string) =>
  ref.endsWith('.md') ? encodeNotePath(ref) : encodeURIComponent(ref);

export function createRemoteEngine(client: RemoteClient): RemoteEngine {
  let info: Promise<RemoteBrainInfo> | null = null;
  let parsedConfig: storage.BrainConfig | null = null;

  const brainInfo = (): Promise<RemoteBrainInfo> => {
    info ??= client.brain<RemoteBrainInfo>('GET', '').catch((error: unknown) => {
      info = null;
      throw error;
    });
    return info;
  };
  const brainConfig = async (): Promise<storage.BrainConfig> => {
    if (parsedConfig) return parsedConfig;
    const { config } = await brainInfo();
    parsedConfig = storage.parseBrainConfig(
      { ...config, clientId: client.clientId },
      `the server's config for brain ${client.brainId}`,
    );
    return parsedConfig;
  };
  const note = (ref: string, suffix = '') => `notes/${noteRef(ref)}${suffix}`;
  const msg = (m: string | null | undefined) => (m ? { message: m } : {});

  const remote: RemoteEngine = {
    client,
    get config(): storage.BrainConfig {
      if (parsedConfig) return parsedConfig;
      return unavailable('the brain config', 'call brainConfig() first');
    },
    brainInfo,
    brainConfig,
    forgetBrainInfo() {
      info = null;
      parsedConfig = null;
    },

    index: async () => unavailable('somememos index', 'the server indexes its brain itself'),
    search: (query, options = {}) =>
      client.brain('GET', 'search', {
        query: {
          q: query,
          mode: options.mode,
          limit: options.limit,
          since: options.since,
          until: options.until,
        },
      }),
    list: (mode = 'hot', options = {}) =>
      client.brain('GET', 'list', { query: { mode, limit: options.limit } }),
    readNote: (ref, options = {}) =>
      client.brain('GET', note(ref), {
        query: options.record === false ? { record: false } : {},
      }),
    saveNote: (ref, text, options = {}) =>
      client.brain('PUT', note(ref), {
        body: {
          text,
          ...(options.baseHash !== undefined ? { baseHash: options.baseHash } : {}),
          ...(options.asOf !== undefined ? { asOf: options.asOf } : {}),
          ...(options.message !== undefined && options.message !== null
            ? { message: options.message }
            : {}),
        },
        // A repeated PUT is refused as a conflict whose current hash is the
        // text's own, which the caller treats as saved.
        idempotent: options.baseHash !== undefined,
        resultStatuses: [409],
      }),
    saveStored: async () => unavailable('saving stored text', 'it is for offline copies'),
    move: (from, to, options = {}) =>
      client.brain('POST', 'move', {
        body: {
          from,
          to,
          ...(options.asOf !== undefined ? { asOf: options.asOf } : {}),
          ...msg(options.message),
        },
      }),
    deleteNote: (ref, options = {}) =>
      client.brain('DELETE', note(ref), {
        query: options.message ? { message: options.message } : {},
      }),
    deleteFolder: (folder, options = {}) =>
      client.brain('POST', 'folders/delete', { body: { folder, ...msg(options.message) } }),
    createFolder: async () =>
      unavailable('making an empty folder', 'make it with its first note, or in the web app'),
    folders: async () =>
      (await client.brain<{ folders: engine.FolderView[] }>('GET', 'folders')).folders,
    guidance: async () =>
      unavailable('the guidance places', 'run it in a clone, or add them from the web app'),
    createGuidance: async () =>
      unavailable('adding the guidance places', 'run it in a clone, or add them from the web app'),
    guide: (options = {}) =>
      client.brain('GET', 'guide', { query: options.record === false ? { record: false } : {} }),
    tree: (options = {}) =>
      client.brain('GET', 'tree', { query: { folder: options.folder, depth: options.depth } }),
    createLink: (noteRef, path, options = {}) =>
      client.brain('POST', 'links', { body: { note: noteRef, path, ...msg(options.message) } }),
    retargetLink: (link, noteRef, options = {}) =>
      client.brain('POST', 'links/retarget', {
        body: { link, note: noteRef, ...msg(options.message) },
      }),
    deleteLink: (link, options = {}) =>
      client.brain('POST', 'links/delete', { body: { link, ...msg(options.message) } }),
    links: async () =>
      (await client.brain<{ links: engine.LinkObjectView[] }>('GET', 'links')).links,
    brokenLinks: async () =>
      (
        await client.brain<{ links: engine.LinkObjectView[] }>('GET', 'links', {
          query: { broken: true },
        })
      ).links,
    names: async () => unavailable('engine.names', 'the working folder keeps names.json'),
    render: async () => unavailable('rendering stored text', 'the server renders what it sends'),
    commit: async () =>
      unavailable(
        'the local-mode commit',
        'somememos commit sends the working folder’s edited files instead',
      ),
    log: async (options = {}) => (await remote.changeLog(options)).changes,
    changeLog: (options) =>
      client.brain<{ changes: AttributedChange[] }>('GET', 'log', {
        query: {
          note: options.note,
          op: options.op,
          q: options.query,
          since: options.since,
          until: options.until,
          limit: options.limit,
          all: options.all,
          client: options.client,
        },
      }),
    status: () => client.brain('GET', 'status'),
    noteTitles: async () =>
      (await client.brain<{ notes: engine.NoteTitle[] }>('GET', 'titles')).notes,
    danglingLinks: async () =>
      (await client.brain<{ dangling: engine.DanglingView[] }>('GET', 'dangling')).dangling,
    diaryPath: (date) => client.brain('GET', 'diary', { query: { date } }),
    ensureDiary: (date) =>
      client.brain('POST', 'diary', { body: date === undefined ? {} : { date }, idempotent: true }),
    exportLog: async () =>
      unavailable('somememos export', 'clone the brain (somememos clone) and export the copy'),
    importLog: async () =>
      unavailable('somememos import-log', 'import into a local brain and sync'),
    applyRemote: async () => unavailable('applyRemote', 'it is the server’s side of sync'),
    syncStatus: async () => unavailable('sync', 'a working folder holds no copy to sync'),
    prepareSync: async () => unavailable('sync', 'a working folder holds no copy to sync'),
    applySync: async () => unavailable('sync', 'a working folder holds no copy to sync'),
    resetSync: async () => unavailable('sync', 'a working folder holds no copy to sync'),
    conflictOriginals: async () => ({}),

    async namesSince(since) {
      const raw = await client.brain<unknown>('GET', 'names', { query: { since } });
      const parsed = coreSync.parseWith(coreSync.NamesResponseSchema, raw);
      if (!parsed.ok) {
        throw new RemoteError(
          `the server's name table is not in the expected shape (${coreSync.issueMessage(parsed.issue, 'the response')}); update somememos`,
          200,
          'bad-response',
        );
      }
      return parsed.value;
    },
    history: (id, limit, only) =>
      client.brain('GET', note(id, '/history'), { query: { limit, client: only } }),
    restore: (id, commit, options = {}) =>
      client.brain('POST', note(id, '/restore'), {
        body: {
          commit,
          ...(options.message ? { message: options.message } : {}),
          ...(options.baseHash !== undefined ? { baseHash: options.baseHash } : {}),
        },
        resultStatuses: [409],
      }),
    sync: async (request) => {
      try {
        return await client.brain<sync.SyncResponse>('POST', 'sync', {
          body: request,
          idempotent: true, // retries re-send the same ids (PLAN.md section 7)
          timeoutMs: SYNC_TIMEOUT_MS,
        });
      } catch (error) {
        const view = staleConfig(error, 'config-changed');
        if (view) throw new coreSync.ConfigChangedError(view);
        throw error;
      }
    },
    changes: (request) =>
      client.brain<sync.BatchResult>('POST', 'changes', {
        body: request,
        // Every op carries its base, so a repeated request is all `unchanged`.
        idempotent: true,
        resultStatuses: [409],
        timeoutMs: SYNC_TIMEOUT_MS,
      }),
    getConfig: () => client.brain<sync.ConfigView>('GET', 'config'),
    putConfig: async (request) => {
      try {
        return await client.brain<sync.ConfigPutResult>('PUT', 'config', {
          body: request,
          idempotent: true,
        });
      } catch (error) {
        const view = staleConfig(error, 'config-conflict');
        if (view) return { status: 'conflict', ...view };
        throw error;
      }
    },
  };
  return remote;
}
