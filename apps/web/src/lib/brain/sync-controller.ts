// Sync with the server, inside the brain worker, next to the engine
// (PLAN.md section 7). The worker is the one place that holds the access
// token, makes the network requests and runs the engine's side of the
// protocol (`prepareSync` / `applySync`, a round at a time, paged while the
// outcome says `more`). Only the tab that owns the brain runs this worker
// (./open.ts), so only one copy ever syncs; the other tabs see its status
// through `BrainHost.subscribe`.
//
// - The server is the origin the app was loaded from (`/api`); it refuses
//   cross-origin requests.
// - On a server in accounts mode (docs/server.md, "Accounts mode") the device
//   holds no token: requests go with the browser's HttpOnly session cookie
//   (`credentials: 'same-origin'`), and the connection records only who was
//   signed in. A session that has ended stops automatic sync until the
//   person signs in again. Every brain request also names the account the
//   copy belongs to (`X-Somememos-Account`), so the server refuses it with
//   403 `account-mismatch` if another account signed in after the check
//   before sync (shown as "another account is signed in"). While signed in,
//   sync also fetches the names of
//   the account's clients (`GET /api/clients`) and keeps them in the meta,
//   so the change log can name who made each change while offline.
// - The token is stored in the brain's durable meta (the events database in
//   OPFS), beside the sync record, so "Start over" (reset) wipes it with the
//   notes. It is never put in a URL, a message the page can display, an
//   error, a log line or the exported event log. The page only ever gets
//   its last four characters.
// - When to sync is ../sync/schedule.ts; what connecting does is
//   ../sync/connect-plan.ts; how to tell the person what a sync could not
//   apply is ../sync/notices.ts.
// - Every request says which sync protocol it speaks (2: notes by permanent
//   id, PLAN.md section 7). A server on another version answers 426, and
//   automatic sync stops with a plain message.
// - After an upgrade from the version that kept notes by path (./upgrade.ts),
//   a synced copy cannot simply carry on: its notes were given new ids here,
//   which the server's own conversion does not share. With nothing waiting
//   to send it starts again from the server at its next sync; with changes
//   the server never received, sync stays stopped until the person exports
//   them and chooses to start again.

import { engine as core, names, storage, sync as coreSync } from '@somememos/core';
import {
  BRAIN_ID,
  ConnectPlanError,
  canonicalJson,
  parseConflictPath,
  planConnect,
} from '../sync/connect-plan.ts';
import {
  noticeFor,
  renamedNotice,
  restartedNotice,
  serverRenames,
  type ServerRenamed,
} from '../sync/notices.ts';
import type { UpgradeRecord } from './upgrade.ts';
import {
  SyncScheduler,
  indicatorFor,
  realTimers,
  type RunResult,
  type ScheduleOptions,
  type SchedulerState,
  type Timers,
} from '../sync/schedule.ts';
import type {
  BlogSettingsInput,
  BlogSettingsView,
  BlogSlugCheck,
  ConfigConflictView,
  ConnectPlan,
  ConnectRequest,
  NoteSyncState,
  RemoteBrain,
  ServerAvailability,
  SyncConflictView,
  SyncNotice,
  SyncProblem,
  SyncProgress,
  SyncRunSummary,
  SyncView,
  TooLargeView,
  ClientLabel,
  ClientLabels,
  ClientView,
  SignedInAccount,
} from '../sync/types.ts';

/** Durable meta: the connection (brain id and token). Removed by Disconnect. */
export const META_CONNECTION = 'web.sync.connection';
/** Durable meta: the brain (and origin) this device last connected to. Kept by Disconnect. */
export const META_LAST_BRAIN = 'web.sync.brain';
/** Durable meta: sync notices not yet dismissed (`SyncView.notices`). */
export const META_NOTICES = 'web.sync.notices';
const MAX_NOTICES = 50;
/** Durable meta: the last known names of the account's clients (`ClientLabels`), for offline use. */
export const META_CLIENTS = 'web.sync.clients';
/** How often a successful sync refreshes the client names. */
const CLIENTS_REFRESH_SECONDS = 600;

interface Connection {
  readonly brainId: string;
  /** The access token; null when the device syncs with the browser's sign-in (accounts mode). */
  readonly token: string | null;
  /** Accounts mode: who was signed in at connect time. */
  readonly account?: SignedInAccount | null;
  /** Unix seconds. */
  readonly connectedAt: number;
}

/** What the worker tells its page: the status, and the config when sync changed it. */
export interface SyncEventMessage {
  /** 'sync': notes or activity changed; 'syncStatus': only the status did. */
  readonly operation: 'sync' | 'syncStatus';
  readonly sync: SyncView;
  readonly config?: storage.BrainConfig;
}

export interface SyncControllerDeps {
  /** The current engine (it is replaced when the config changes). */
  engine(): core.Engine;
  meta(): storage.MetaStore;
  /** The notes' stored form, by id. */
  text(): storage.NoteTextStore;
  /** The current names (call inside `queue`). */
  table(): Promise<names.NameView>;
  config(): storage.BrainConfig;
  /** What an upgrade from version 1 still asks of sync; null when nothing. */
  upgrade?(): Promise<UpgradeRecord | null>;
  /** Wipes this copy, keeping the connection and the config (queued by the caller's side). */
  restartFromServer?(): Promise<void>;
  /** Forgets the upgrade record (queued by the caller's side). */
  finishUpgrade?(): Promise<void>;
  /** Runs `fn` in the brain's one request queue. */
  queue<T>(fn: () => Promise<T>): Promise<T>;
  /** Replaces the config and re-indexes (queued by the caller's side; call it outside `queue`). */
  updateConfig(next: unknown): Promise<storage.BrainConfig>;
  emit(event: SyncEventMessage): void;
  /** The app's origin, e.g. `https://example.com`. */
  readonly origin: string;
  readonly fetch?: typeof fetch;
  readonly timers?: Timers;
  readonly schedule?: Partial<ScheduleOptions>;
  /** Whether the device thinks it is online (`navigator.onLine`). */
  readonly online?: () => boolean;
}

/** An HTTP failure: `status` 0 when no answer came. Its message never holds the token. */
export class SyncHttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterMs: number | null;
  /** The error body's other fields (a 409's current config and revision). */
  readonly details: Readonly<Record<string, unknown>>;
  override name = 'SyncHttpError';
  constructor(
    status: number,
    code: string,
    message: string,
    retryAfterMs: number | null = null,
    details: Readonly<Record<string, unknown>> = {},
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfterMs = retryAfterMs;
    this.details = details;
  }
}

/** The current config a 409 `config-changed` or `config-conflict` carries. */
function viewFromError(error: SyncHttpError): coreSync.ConfigView | null {
  const { config, revision } = error.details as { config?: unknown; revision?: unknown };
  if (typeof revision !== 'number' || !config || typeof config !== 'object') return null;
  return { revision, config: config as coreSync.SharedConfig };
}

/** How long a sync request (which may carry megabytes) may take to answer. */
export const SYNC_REQUEST_TIMEOUT_MS = 120_000;
/** How long any other request may take. */
export const REQUEST_TIMEOUT_MS = 30_000;

/** Words for a server on another sync protocol. */
const VERSION_MISMATCH =
  'The server runs a different version of somememos, which this app can’t sync with. Reload the app to get the latest version; if that doesn’t help, the server needs updating.';

/** Words for 403 `client-mismatch` (accounts mode). */
const CLIENT_MISMATCH =
  'This device’s copy of your second brain is tied to another sign-in of your account that is still active (for example, this browser was signed in before its cookies were cleared). Revoke that older sign-in on the Clients page, then sync again. Your notes on this device are safe.';

const nowSeconds = (): number => Math.floor(Date.now() / 1000);
const enc = encodeURIComponent;

/** Removes every occurrence of `secret` from `text`. */
function scrub(text: string, secret: string | null | undefined): string {
  return secret && secret.length >= 4 ? text.split(secret).join('•••') : text;
}

/** The credential of a connect call: a token, or null for the browser's sign-in. */
function checkCredential(token: unknown): string | null {
  return token === null ? null : checkToken(token);
}

function checkToken(token: unknown): string {
  if (typeof token !== 'string' || token.trim() === '') {
    throw new ConnectPlanError('Enter the access token for this server.');
  }
  const t = token.trim();
  if (/\s/.test(t)) throw new ConnectPlanError('An access token has no spaces in it.');
  return t;
}

function checkBrainId(id: unknown): string {
  if (typeof id !== 'string' || !BRAIN_ID.test(id)) {
    throw new ConnectPlanError(
      'A second brain’s name is 1 to 63 lower-case letters, digits and dashes, starting with a letter or digit.',
    );
  }
  return id;
}

/** This device's config without its client id, as plain JSON (the form the server stores). */
function storedConfig(config: storage.BrainConfig): Record<string, unknown> {
  const { clientId: _clientId, ...rest } = JSON.parse(
    storage.serializeBrainConfig(config),
  ) as Record<string, unknown>;
  return rest;
}

export class SyncController {
  private readonly deps: SyncControllerDeps;
  private conn: Connection | null = null;
  private previous: Previous | null = null;
  /** Bumped whenever the connection changes, so a run in flight stops applying. */
  private generation = 0;
  private problem: SyncProblem | null = null;
  private progress: SyncProgress | null = null;
  private pending = { names: 0, notes: 0, events: 0, changes: 0 };
  /** Notes too large to sync, which stay on this device (`Engine.syncStatus().tooLarge`). */
  private tooLarge: TooLargeView[] = [];
  private upgrade: UpgradeRecord['sync'] | null = null;
  private conflictCount = 0;
  private lastSyncAt: number | null = null;
  private lastAttemptAt: number | null = null;
  private lastRun: SyncRunSummary | null = null;
  /** A shared-config conflict waiting for the person's choice. */
  private configConflict: coreSync.ConfigConflictError | null = null;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly scheduler: SyncScheduler;
  private readonly fetchFn: typeof fetch;

  constructor(deps: SyncControllerDeps) {
    this.deps = deps;
    this.fetchFn = deps.fetch ?? ((input, init) => fetch(input, init));
    this.scheduler = new SyncScheduler(
      () => this.runSync(),
      deps.timers ?? realTimers,
      deps.schedule ?? {},
      () => this.emitStatus(),
    );
    const scope = globalThis as { addEventListener?: (type: string, fn: () => void) => void };
    scope.addEventListener?.('online', () => this.scheduler.trigger('online'));
  }

  // --- Lifecycle -------------------------------------------------------------

  /** Reads the stored connection and, if there is one, starts syncing. */
  async start(): Promise<void> {
    const { conn, previous, notices } = await this.deps.queue(async () => {
      const meta = this.deps.meta();
      return {
        conn: parseJson<Connection>(await meta.get(META_CONNECTION)),
        previous: parseJson<Previous>(await meta.get(META_LAST_BRAIN)),
        notices: parseJson<SyncNotice[]>(await meta.get(META_NOTICES)),
      };
    });
    this.previous = previous && typeof previous.brainId === 'string' ? previous : null;
    this.notices = Array.isArray(notices) ? notices.slice(-MAX_NOTICES) : [];
    const sync = await this.deps.queue(() => this.deps.engine().syncStatus());
    this.lastSyncAt = sync.lastSyncAt;
    if (
      conn &&
      (typeof conn.token === 'string' || conn.token === null) &&
      typeof conn.brainId === 'string'
    ) {
      this.conn = conn;
      this.scheduler.enable();
      this.scheduler.trigger('now');
    }
    await this.refresh();
  }

  /** After the brain was reset (its databases wiped): forget everything and start again. */
  async reload(): Promise<void> {
    this.generation++;
    this.scheduler.disable();
    this.conn = null;
    this.previous = null;
    this.problem = null;
    this.lastRun = null;
    this.lastSyncAt = null;
    this.configConflict = null;
    await this.start();
  }

  /** The brain changed through this worker: sync soon (and refresh the counts now). */
  noteChange(kind: 'change' | 'read'): void {
    this.scheduler.trigger(kind);
    this.scheduleRefresh();
  }

  /** A hint from a page. */
  hint(kind: unknown): void {
    if (kind === 'online') this.scheduler.trigger('online');
    else if (kind === 'visible') this.scheduler.trigger('visible');
    // The browser signed in again: a sync stopped by an ended session carries on.
    else if (kind === 'signed-in' && this.conn && this.conn.token === null) {
      this.problem = null;
      this.scheduler.trigger('connect');
    }
  }

  // --- Status ----------------------------------------------------------------

  /** The current view, with fresh counts. */
  async status(): Promise<SyncView> {
    await this.refresh(false);
    return this.view();
  }

  private view(): SyncView {
    const s: SchedulerState = this.scheduler.state;
    const connected = this.conn !== null;
    return {
      connected,
      brainId: this.conn?.brainId ?? null,
      tokenHint: this.conn?.token ? this.conn.token.slice(-4) : null,
      via: this.conn ? (this.conn.token === null ? 'session' : 'token') : null,
      account: this.conn?.account ?? null,
      previousBrainId: this.previous?.brainId ?? null,
      indicator: indicatorFor({
        connected,
        running: s.running,
        paused: s.paused,
        offline: s.offline,
        failures: s.failures,
        conflicts: this.conflictCount,
        pendingNotes: this.pending.notes + this.pending.names,
        pendingChanges: this.pending.changes,
        tooLarge: this.tooLarge.length,
      }),
      running: s.running,
      autoSync: connected && s.paused === null,
      offline: s.offline,
      failures: s.failures,
      lastSyncAt: this.lastSyncAt,
      lastAttemptAt: this.lastAttemptAt,
      nextAttemptAt: connected ? s.nextAt : null,
      problem: connected ? this.problem : null,
      pending: { ...this.pending },
      progress: this.progress,
      tooLarge: [...this.tooLarge],
      conflicts: this.conflictCount,
      lastRun: this.lastRun,
      upgrade: connected && this.upgrade !== 'none' ? this.upgrade : null,
      notices: [...this.notices],
    };
  }

  private emitStatus(operation: 'sync' | 'syncStatus' = 'syncStatus', withConfig = false): void {
    this.deps.emit({
      operation,
      sync: this.view(),
      ...(withConfig ? { config: this.deps.config() } : {}),
    });
  }

  private scheduleRefresh(): void {
    if (this.refreshTimer !== null) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      void this.refresh().catch(() => undefined);
    }, 250);
  }

  /** Re-reads what is pending and the conflict copies; emits the status. */
  private async refresh(emit = true): Promise<void> {
    const { status, conflicts, upgrade } = await this.deps.queue(async () => ({
      status: await this.deps.engine().syncStatus(),
      conflicts: (await this.conflictCopies()).length,
      upgrade: (await this.deps.upgrade?.())?.sync ?? null,
    }));
    this.pending = { ...status.pending };
    this.tooLarge = status.tooLarge.map((t) => ({ path: t.path, bytes: t.bytes }));
    this.conflictCount = conflicts;
    this.upgrade = upgrade;
    if (emit) this.emitStatus();
  }

  /** The conflict copies on this device: notes whose name is a conflict copy's (call inside `queue`). */
  private async conflictCopies(): Promise<{ id: string; path: string }[]> {
    const table = await this.deps.table();
    const out: { id: string; path: string }[] = [];
    for (const entry of await this.deps.text().list()) {
      const path = table.path(entry.id);
      if (path !== null && parseConflictPath(path)) out.push({ id: entry.id, path });
    }
    return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }

  // --- The network -----------------------------------------------------------

  private async api(
    token: string | null,
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    const headers: Record<string, string> = {
      accept: 'application/json',
      'x-somememos-client': this.deps.config().clientId,
      [coreSync.PROTOCOL_HEADER]: String(coreSync.SYNC_PROTOCOL_VERSION),
    };
    if (token !== null) headers.authorization = `Bearer ${token}`;
    // The account this copy belongs to: the server refuses a session of another.
    const pinned = token === null ? this.conn?.account?.id : undefined;
    if (pinned && path.startsWith('/brains/')) headers['x-somememos-account'] = pinned;
    if (body !== undefined) headers['content-type'] = 'application/json';
    // A request that never answers must not hold sync forever (one run at a
    // time): give up after a while; the retry is safe (ids deduplicate).
    const signal = AbortSignal.timeout(
      body !== undefined ? SYNC_REQUEST_TIMEOUT_MS : REQUEST_TIMEOUT_MS,
    );
    const timedOut = () => new SyncHttpError(0, 'timeout', 'the server took too long to answer');
    let response: Response;
    try {
      response = await this.fetchFn(`${this.deps.origin}/api${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        cache: 'no-store',
        credentials: 'same-origin',
        redirect: 'error',
        signal,
      });
    } catch {
      if (signal.aborted) throw timedOut();
      throw new SyncHttpError(0, 'network', 'no answer from the server');
    }
    const type = response.headers.get('content-type') ?? '';
    let json: unknown = null;
    if (/\bjson\b/i.test(type)) {
      try {
        json = await response.json();
      } catch {
        if (signal.aborted) throw timedOut();
        json = null;
      }
    }
    if (!response.ok) {
      const error = (
        json as { error?: { code?: unknown; message?: unknown } & Record<string, unknown> } | null
      )?.error;
      if (response.status === 403 && error?.code === 'account-mismatch') {
        throw new AccountMismatchError();
      }
      const retry = Number(response.headers.get('retry-after'));
      const { code: _c, message: _m, ...details } = error ?? {};
      throw new SyncHttpError(
        response.status,
        typeof error?.code === 'string' ? error.code : type.includes('json') ? 'error' : 'not-api',
        scrub(typeof error?.message === 'string' ? error.message : response.statusText, token),
        Number.isFinite(retry) && retry > 0 ? retry * 1000 : null,
        details,
      );
    }
    if (json === null) throw new SyncHttpError(response.status, 'not-api', 'not a JSON answer');
    return json;
  }

  /**
   * Words for a failed request made while connecting (never retried).
   * `token` is the credential the call used (null: the browser's sign-in).
   */
  private connectError(error: unknown, token: string | null | undefined = this.conn?.token): Error {
    if (error instanceof ConnectPlanError) return error;
    if (error instanceof AccountMismatchError) {
      return new ConnectPlanError(
        'This browser is signed in to a different account from the one this device’s second brain belongs to. Sign in as that account, or disconnect this device.',
      );
    }
    if (error instanceof SyncHttpError) {
      if (error.code === 'timeout') {
        return new ConnectPlanError('The server took too long to answer. Try again in a moment.');
      }
      if (error.status === 0) {
        return new ConnectPlanError(
          'The server can’t be reached. Check that this device is online, then try again.',
        );
      }
      if (error.status === 401 && token === null) {
        return new ConnectPlanError('Your sign-in has ended. Sign in again, then try once more.');
      }
      if (error.status === 401) {
        return new ConnectPlanError(
          'The server didn’t accept this access token. Check it and try again.',
        );
      }
      if (error.code === 'client-mismatch') return new ConnectPlanError(CLIENT_MISMATCH);
      if (error.status === 429) {
        return new ConnectPlanError(
          'Too many attempts with a wrong token. Wait a few minutes, then try again.',
        );
      }
      if (error.code === 'no-database' || error.status === 503) {
        return new ConnectPlanError('This server doesn’t offer sync right now.');
      }
      if (error.code === 'brain-exists') {
        return new ConnectPlanError('The server already has a second brain with that name.');
      }
      if (error.status === 426 || error.code === coreSync.PROTOCOL_MISMATCH) {
        return new ConnectPlanError(VERSION_MISMATCH);
      }
      return new ConnectPlanError(`The server refused: ${error.message}`);
    }
    if (error instanceof Error && error.name === 'ConfigError') {
      return new ConnectPlanError(`The server’s folder roles can’t be used here: ${error.message}`);
    }
    return new ConnectPlanError(
      `Connecting failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  // --- Connecting ------------------------------------------------------------

  /** Whether this origin offers sync. Needs no token. */
  async probe(): Promise<ServerAvailability> {
    let response: Response;
    try {
      response = await this.fetchFn(`${this.deps.origin}/api/health`, {
        cache: 'no-store',
        credentials: 'omit',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      return {
        available: false,
        reason: 'unreachable',
        message:
          'The server can’t be reached right now, so sync can’t be set up. The app keeps working on this device.',
      };
    }
    interface Health {
      version?: unknown;
      status?: unknown;
      database?: { configured?: unknown; connected?: unknown };
    }
    const body: Health | null = /\bjson\b/i.test(response.headers.get('content-type') ?? '')
      ? ((await response.json().catch(() => null)) as Health | null)
      : null;
    if (!body || typeof body !== 'object') {
      return {
        available: false,
        reason: 'static',
        message:
          'This copy of the app is served without the somememos server, so it doesn’t offer sync. Everything works on this device.',
      };
    }
    if (body.database?.configured === false) {
      return {
        available: false,
        reason: 'no-database',
        message:
          'This server doesn’t offer sync: it runs without a database. Everything works on this device.',
      };
    }
    if (!response.ok || body.status !== 'ok') {
      return {
        available: false,
        reason: 'unavailable',
        message:
          'This server’s sync isn’t available right now (its database isn’t ready). Try again later; the app keeps working on this device.',
      };
    }
    return { available: true, version: typeof body.version === 'string' ? body.version : null };
  }

  /** The brains a token can see (null: the signed-in account's). The token is used for this call only. */
  async listBrains(token: unknown): Promise<RemoteBrain[]> {
    const t = checkCredential(token);
    try {
      const body = (await this.api(t, 'GET', '/brains')) as { brains?: RemoteBrain[] };
      return (body.brains ?? []).map((b) => ({
        id: String(b.id),
        createdAt: Number(b.createdAt) || 0,
        mutation: Number(b.mutation) || 0,
      }));
    } catch (error) {
      throw this.connectError(error, t);
    }
  }

  /** What connecting would do. Changes nothing. */
  async plan(request: ConnectRequest): Promise<ConnectPlan> {
    try {
      return (await this.gather(request)).plan;
    } catch (error) {
      throw this.connectError(error, request?.token ?? null);
    }
  }

  /**
   * Before anything is sent or received with the browser's sign-in: the
   * browser must still be signed in, and as the account this copy was
   * connected with. Another account's session (someone else signed in on
   * this browser) never receives this copy's notes: sync stops and says so.
   */
  private async checkAccount(conn: Connection): Promise<void> {
    if (conn.token !== null) return;
    const me = (await this.api(null, 'GET', '/auth/me')) as {
      signedIn?: unknown;
      via?: unknown;
      account?: { id?: unknown };
    };
    if (me.signedIn !== true || me.via !== 'session' || !me.account) {
      throw new SyncHttpError(401, 'unauthorized', 'signed out');
    }
    if (!conn.account?.id || me.account.id !== conn.account.id) {
      throw new AccountMismatchError();
    }
  }

  /** Who the browser is signed in as (accounts mode); refuses when it is not. */
  private async signedIn(): Promise<SignedInAccount> {
    const me = (await this.api(null, 'GET', '/auth/me')) as {
      mode?: unknown;
      signedIn?: unknown;
      via?: unknown;
      account?: { id?: unknown; email?: unknown; name?: unknown };
    };
    if (me.mode !== 'accounts' || me.signedIn !== true || me.via !== 'session' || !me.account) {
      throw new ConnectPlanError('Sign in first: this server syncs with your sign-in.');
    }
    return {
      id: String(me.account.id ?? ''),
      email: String(me.account.email ?? ''),
      name: typeof me.account.name === 'string' ? me.account.name : null,
    };
  }

  private async gather(request: ConnectRequest): Promise<{
    plan: ConnectPlan;
    token: string | null;
    account: SignedInAccount | null;
    serverConfig: Record<string, unknown> | null;
  }> {
    const token = checkCredential(request?.token);
    const account = token === null ? await this.signedIn() : null;
    const brainId = checkBrainId(request?.brainId);
    const create = request.create === true;
    const brains = await this.listBrains(token);
    const found = brains.find((b) => b.id === brainId);
    let serverConfig: Record<string, unknown> | null = null;
    if (found) {
      const info = (await this.api(token, 'GET', `/brains/${enc(brainId)}`)) as {
        config?: Record<string, unknown>;
      };
      serverConfig = info.config ?? null;
    }
    const local = await this.deps.queue(async () => {
      const status = await this.deps.engine().status();
      const state = await coreSync.readSyncState(this.deps.meta());
      return {
        notes: status.notes.total,
        hasSyncState:
          state.since > 0 || state.pushedEventSeq > 0 || Object.keys(state.bases).length > 0,
      };
    });
    // A device whose second brain belongs to another account never joins this one.
    const before = this.previous;
    if (
      account !== null &&
      before?.accountId &&
      before.accountId !== account.id &&
      (local.notes > 0 || local.hasSyncState)
    ) {
      throw new ConnectPlanError(
        `The second brain on this device belongs to another account${before.email ? ` (${before.email})` : ''}, so it can’t be synced with this one. Sign in as that account to sync it, or delete everything on this device first (More → Start over) to start afresh with this account.`,
      );
    }
    const plan = planConnect({
      brainId,
      create,
      exists: found !== undefined,
      serverMutation: found?.mutation ?? 0,
      serverConfig,
      localConfig: storedConfig(this.deps.config()),
      localNotes: local.notes,
      hasSyncState: local.hasSyncState,
      previous: this.previous,
      origin: this.deps.origin,
    });
    return { plan, token, account, serverConfig };
  }

  /**
   * Connects: creates the brain if asked, takes the server's config when it
   * differs, clears a sync record from another brain, stores the token, and
   * starts the first sync (it carries on in the background; watch the
   * status). A plan that needs confirmation is refused without `confirmed`.
   */
  async connect(request: ConnectRequest, confirmed: unknown): Promise<SyncView> {
    let configChanged = false;
    try {
      const { plan, token, account, serverConfig } = await this.gather(request);
      if (plan.needsConfirmation && confirmed !== true) {
        throw new ConnectPlanError('This needs your confirmation first.');
      }
      if (plan.create) {
        await this.api(token, 'POST', '/brains', {
          id: plan.brainId,
          config: storedConfig(this.deps.config()),
        });
      } else if (serverConfig && (plan.rolesDiffer || plan.settingsDiffer)) {
        const local = this.deps.config();
        const next = storage.parseBrainConfig(
          { ...serverConfig, clientId: local.clientId },
          'the server’s config',
        );
        if (canonicalJson(storedConfig(next)) !== canonicalJson(storedConfig(local))) {
          await this.deps.updateConfig(next);
          configChanged = true;
        }
      }
      this.generation++;
      this.scheduler.disable();
      if (plan.differentBrain) await this.deps.queue(() => this.deps.engine().resetSync());
      const conn: Connection = {
        brainId: plan.brainId,
        token,
        ...(account ? { account } : {}),
        connectedAt: nowSeconds(),
      };
      const previous: Previous = {
        brainId: plan.brainId,
        origin: this.deps.origin,
        ...(account ? { accountId: account.id, email: account.email } : {}),
      };
      await this.deps.queue(async () => {
        const meta = this.deps.meta();
        await meta.set(META_CONNECTION, JSON.stringify(conn));
        await meta.set(META_LAST_BRAIN, JSON.stringify(previous));
      });
      this.conn = conn;
      this.previous = previous;
      this.problem = null;
      this.lastRun = null;
      this.scheduler.enable();
      this.scheduler.trigger('connect');
      this.emitStatus(configChanged ? 'sync' : 'syncStatus', configChanged);
      return this.view();
    } catch (error) {
      if (configChanged) this.emitStatus('sync', true);
      throw this.connectError(error, request?.token ?? null);
    }
  }

  /** Forgets the token. Notes, activity and the sync record stay on the device. */
  async disconnect(): Promise<SyncView> {
    this.generation++;
    this.scheduler.disable();
    this.conn = null;
    this.problem = null;
    this.progress = null;
    this.configConflict = null;
    await this.deps.queue(() => Promise.resolve(this.deps.meta().delete(META_CONNECTION)));
    await this.refresh();
    return this.view();
  }

  /** Replaces the token (after the server refused the old one), once the server accepts it. */
  async setToken(token: unknown): Promise<SyncView> {
    const conn = this.conn;
    if (!conn) throw new ConnectPlanError('This device isn’t connected to a server.');
    if (conn.token === null) {
      throw new ConnectPlanError('This device syncs with your sign-in, not an access token.');
    }
    const t = checkToken(token);
    try {
      await this.api(t, 'GET', `/brains/${enc(conn.brainId)}`);
    } catch (error) {
      if (error instanceof SyncHttpError && error.code === 'brain-not-found') {
        throw new ConnectPlanError(
          `The server has no second brain called “${conn.brainId}” for this token.`,
        );
      }
      throw this.connectError(error, t);
    }
    const next: Connection = { ...conn, token: t };
    await this.deps.queue(() =>
      Promise.resolve(this.deps.meta().set(META_CONNECTION, JSON.stringify(next))),
    );
    this.conn = next;
    this.problem = null;
    this.scheduler.trigger('connect');
    return this.view();
  }

  /** Syncs now (even while automatic sync is stopped) and resolves when done. */
  async syncNow(): Promise<SyncView> {
    if (!this.conn) throw new ConnectPlanError('This device isn’t connected to a server.');
    this.scheduler.trigger('now');
    await this.scheduler.idle();
    return this.view();
  }

  /**
   * After the server turned out to be behind this device (restored or
   * recreated): forget the sync record and compare everything afresh, as a
   * first sync. Nothing is deleted; differing notes become conflict copies.
   */
  async startOver(): Promise<SyncView> {
    if (!this.conn) throw new ConnectPlanError('This device isn’t connected to a server.');
    this.generation++;
    await this.deps.queue(() => this.deps.engine().resetSync());
    this.problem = null;
    this.scheduler.trigger('connect');
    await this.scheduler.idle();
    return this.view();
  }

  /**
   * Starts this copy again from the server: wipes the notes and activity on
   * this device (the connection and the settings stay) and downloads
   * everything at once. Refused while something here has not reached the
   * server, unless `discard` says the person chose to drop it (after
   * exporting it, when an upgrade asked them to).
   */
  async restartFromServer(discard: unknown): Promise<SyncView> {
    const conn = this.conn;
    if (!conn) throw new ConnectPlanError('This device isn’t connected to a server.');
    if (!this.deps.restartFromServer) throw new ConnectPlanError('This copy can’t start again.');
    const unsent = await this.deps.queue(async () => {
      const up = await this.deps.upgrade?.();
      if (up?.sync === 'export-first') return true;
      if (up?.sync === 'restart') return this.changedSinceUpgrade(up);
      const p = (await this.deps.engine().syncStatus()).pending;
      return p.names + p.notes + p.changes > 0;
    });
    if (unsent && discard !== true) {
      throw new ConnectPlanError(
        'This device has changes the server hasn’t received. Export everything first (below), then start again.',
      );
    }
    try {
      // Only wipe once the server answers for this brain, as this copy's account.
      await this.checkAccount(conn);
      await this.api(conn.token, 'GET', `/brains/${enc(conn.brainId)}`);
    } catch (error) {
      throw this.connectError(error);
    }
    this.generation++;
    this.scheduler.disable();
    await this.deps.restartFromServer();
    await this.deps.finishUpgrade?.();
    this.problem = null;
    this.restarted = true;
    this.scheduler.enable();
    this.scheduler.trigger('connect');
    this.emitStatus('sync', true);
    await this.scheduler.idle();
    return this.view();
  }

  /** True when change records were written after the upgrade (call inside `queue`). */
  private async changedSinceUpgrade(up: UpgradeRecord): Promise<boolean> {
    if (up.changes === null) return false;
    return (await this.deps.engine().status()).changes > up.changes;
  }

  /** Set after this copy started again from the server, for the next run's notices. */
  private restarted = false;

  /** Notices from past runs the person has not dismissed yet, newest last (at most `MAX_NOTICES`). */
  private notices: SyncNotice[] = [];

  private async addNotices(more: readonly SyncNotice[]): Promise<void> {
    this.notices = [...this.notices, ...more].slice(-MAX_NOTICES);
    const text = JSON.stringify(this.notices);
    await this.deps.queue(() => Promise.resolve(this.deps.meta().set(META_NOTICES, text)));
  }

  /** Forgets the notices (the person has read them). */
  async dismissNotices(): Promise<SyncView> {
    this.notices = [];
    await this.deps.queue(() => Promise.resolve(this.deps.meta().delete(META_NOTICES)));
    this.emitStatus();
    return this.view();
  }

  // --- One sync ----------------------------------------------------------------

  /**
   * The upgrade's step before a sync: null to go on, or the result to stop
   * with. A copy waiting to start again does so now (once the server answers
   * for its brain); one with changes the server never received stops.
   */
  private async upgradeStep(conn: Connection): Promise<RunResult | null> {
    if (!this.deps.upgrade) return null;
    const up = await this.deps.queue(async () => {
      const record = await this.deps.upgrade?.();
      if (record?.sync === 'restart' && (await this.changedSinceUpgrade(record))) {
        return 'export-first' as const;
      }
      return record?.sync ?? null;
    });
    this.upgrade = up;
    if (up === null || up === 'none') return null;
    if (up === 'export-first') {
      this.problem = {
        kind: 'upgrade',
        message:
          'This app now keeps every note under a permanent id, and this device’s copy was converted. It has changes the server hasn’t received, and the server’s copy was converted separately, so the two can’t be combined. Export everything first (in More) to keep your changes, then choose “Start again from the server”. Sync is stopped until then.',
        at: nowSeconds(),
      };
      return { ok: false, kind: 'fatal' };
    }
    // Nothing waiting: start again from the server, once it answers for this brain.
    await this.api(conn.token, 'GET', `/brains/${enc(conn.brainId)}`);
    await this.deps.restartFromServer?.();
    await this.deps.finishUpgrade?.();
    this.upgrade = null;
    this.restarted = true;
    return null;
  }

  private async runSync(): Promise<RunResult> {
    const conn = this.conn;
    const generation = this.generation;
    if (!conn) return { ok: true };
    this.lastAttemptAt = nowSeconds();
    const totals = {
      rounds: 0,
      received: { notes: 0, events: 0, changes: 0 },
      pushed: { edits: 0, events: 0, changes: 0 },
      conflicts: 0,
    };
    const tooLarge = new Map<string, number>();
    const conflicts: core.SyncConflict[] = [];
    const renamedByServer: ServerRenamed[] = [];
    let dataChanged = false;
    let configChanged = false;
    const io = this.configIo(conn, () => {
      configChanged = true;
      dataChanged = true;
    });
    try {
      await this.checkAccount(conn);
      const stop = await this.upgradeStep(conn);
      if (stop) return stop;
      if (this.restarted) {
        dataChanged = true;
        configChanged = true;
      }
      if (generation !== this.generation) return { ok: true };
      // The shared config first: push this device's change, or stop on a conflict.
      await core.syncSharedConfig(io);
      if (generation !== this.generation) return { ok: true };
      this.configConflict = null;
      let adopted = 0;
      const start = await this.deps.queue(() => this.deps.engine().syncStatus());
      this.pending = { ...start.pending };
      this.tooLarge = start.tooLarge.map((t) => ({ path: t.path, bytes: t.bytes }));
      let progress: SyncProgress = {
        sent: 0,
        toSend: start.pending.notes + start.pending.names,
        received: 0,
        toReceive: null,
      };
      this.progress = progress;
      this.emitStatus();
      for (;;) {
        const prepared = await this.deps.queue(() => this.deps.engine().prepareSync());
        if (generation !== this.generation) return { ok: true };
        for (const p of prepared.tooLarge) tooLarge.set(p.id, p.bytes);
        let response: coreSync.SyncResponse;
        try {
          response = (await this.api(
            conn.token,
            'POST',
            `/brains/${enc(conn.brainId)}/sync`,
            prepared.request,
          )) as coreSync.SyncResponse;
        } catch (error) {
          const view =
            error instanceof SyncHttpError && error.code === 'config-changed'
              ? viewFromError(error)
              : null;
          if (!view || adopted >= 5) throw error;
          // The brain's config changed on the server: take it, then send again.
          adopted++;
          await core.adoptServerConfig(io, view);
          continue;
        }
        if (generation !== this.generation) return { ok: true };
        const outcome = await this.deps.queue(() =>
          this.deps.engine().applySync(prepared, response),
        );
        totals.rounds++;
        totals.received.notes += outcome.received.notes;
        totals.received.events += outcome.received.events;
        totals.received.changes += outcome.received.changes;
        totals.pushed.edits += outcome.pushed.ops;
        totals.pushed.events += outcome.pushed.events;
        totals.pushed.changes += outcome.pushed.changes;
        totals.conflicts += outcome.conflicts.length;
        conflicts.push(...outcome.conflicts);
        renamedByServer.push(...serverRenames(prepared.request, response.results));
        if (
          outcome.received.notes +
            outcome.received.names +
            outcome.received.events +
            outcome.received.changes >
            0 ||
          outcome.conflicts.length > 0 ||
          outcome.pushed.applied > 0 ||
          outcome.renamed
        ) {
          dataChanged = true;
        }
        let toReceive = progress.toReceive;
        if (outcome.more && toReceive === null && response.more) {
          // A long catch-up: how far it has to go, for the progress bar.
          try {
            const info = (await this.api(conn.token, 'GET', `/brains/${enc(conn.brainId)}`)) as {
              mutation?: number;
            };
            if (typeof info.mutation === 'number')
              toReceive = Math.max(0, info.mutation - start.since);
          } catch {
            // Only the progress bar needs it.
          }
        }
        progress = {
          sent: Math.min(progress.toSend, totals.pushed.edits),
          toSend: progress.toSend,
          received: Math.max(0, outcome.mutation - start.since),
          toReceive,
        };
        this.progress = progress;
        this.emitStatus(dataChanged ? 'sync' : 'syncStatus');
        if (!outcome.more) break;
        if (totals.rounds >= 2000) throw new Error('sync did not finish');
      }
      this.problem = null;
      this.lastSyncAt = nowSeconds();
      const { notices, tooLargePaths } = await this.deps.queue(async () => {
        const table = await this.deps.table();
        const pathNow = (id: string) => table.path(id);
        return {
          notices: [
            ...conflicts.map((c) => noticeFor(c, pathNow)),
            ...renamedByServer.map((r) => renamedNotice(r, pathNow)),
          ],
          tooLargePaths: [...tooLarge]
            .map(([id, bytes]) => ({ path: table.path(id) ?? id, bytes }))
            .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
        };
      });
      this.tooLarge = tooLargePaths;
      if (this.restarted) notices.unshift(restartedNotice());
      this.restarted = false;
      if (notices.length > 0) await this.addNotices(notices);
      this.lastRun = {
        at: this.lastSyncAt,
        ...totals,
        tooLarge: tooLargePaths,
        notices: notices satisfies SyncNotice[],
      };
      if (conn.token === null) {
        void this.refreshClients(false)
          .catch(() => undefined)
          .then(() => this.refreshAttribution())
          // Pages showing who made what read the names again.
          .then((learned) => learned && this.emitStatus('sync'))
          .catch(() => undefined);
      }
      return { ok: true };
    } catch (error) {
      if (error instanceof coreSync.ConfigConflictError) this.configConflict = error;
      const { problem, result } = this.classify(error, conn);
      this.problem = problem;
      return result;
    } finally {
      this.progress = null;
      if (generation === this.generation) {
        await this.refresh(false).catch(() => undefined);
        // The scheduler's own state change emits right after; this one says
        // whether the data changed, so pages refresh what they show.
        this.emitStatus(dataChanged ? 'sync' : 'syncStatus', configChanged);
      }
    }
  }

  /** The shared config's side of sync (core's `SharedConfigSync`) over this connection. */
  private configIo(conn: Connection, onApply: () => void): core.SharedConfigSync {
    const path = `/brains/${enc(conn.brainId)}/config`;
    return {
      current: () => this.deps.config(),
      readState: () => this.deps.queue(() => coreSync.readSyncState(this.deps.meta())),
      record: (revision, key) =>
        this.deps.queue(() => coreSync.recordConfigRevision(this.deps.meta(), revision, key)),
      apply: async (next) => {
        await this.deps.updateConfig(next);
        onApply();
      },
      get: async () => (await this.api(conn.token, 'GET', path)) as coreSync.ConfigView,
      put: async (request) => {
        try {
          return (await this.api(conn.token, 'PUT', path, request)) as coreSync.ConfigPutResult;
        } catch (error) {
          const view =
            error instanceof SyncHttpError && error.code === 'config-conflict'
              ? viewFromError(error)
              : null;
          if (!view) throw error;
          return { status: 'conflict', ...view };
        }
      },
    };
  }

  /** The shared-config conflict waiting for a choice, or null. */
  configConflictView(): ConfigConflictView | null {
    const c = this.configConflict;
    if (!c || !this.conn) return null;
    return {
      local: c.local as unknown as ConfigConflictView['local'],
      server: c.server.config as unknown as ConfigConflictView['server'],
      serverRevision: c.server.revision,
    };
  }

  /**
   * Settles a shared-config conflict: 'mine' replaces the server's config
   * with this device's, 'theirs' takes the server's here. Then syncs.
   */
  async resolveConfigConflict(choice: unknown): Promise<SyncView> {
    const conn = this.conn;
    const conflict = this.configConflict;
    if (!conn) throw new ConnectPlanError('This device isn’t connected to a server.');
    if (!conflict) throw new ConnectPlanError('There is no settings conflict to resolve.');
    if (choice !== 'mine' && choice !== 'theirs') {
      throw new ConnectPlanError('Choose this device’s settings or the server’s.');
    }
    let applied = false;
    try {
      await core.resolveConfigConflict(
        this.configIo(conn, () => (applied = true)),
        choice,
        conflict.server,
      );
    } catch (error) {
      if (error instanceof coreSync.ConfigConflictError) {
        // The server changed again meanwhile: show the newer one.
        this.configConflict = error;
        this.emitStatus('syncStatus');
        throw new ConnectPlanError(
          'The settings changed on the server again in the meantime. Look at them once more, then choose.',
        );
      }
      throw this.connectError(error);
    }
    this.configConflict = null;
    this.problem = null;
    if (applied) this.emitStatus('sync', true);
    this.scheduler.trigger('connect');
    await this.scheduler.idle();
    return this.view();
  }

  private classify(error: unknown, conn: Connection): { problem: SyncProblem; result: RunResult } {
    const at = nowSeconds();
    const problem = (kind: SyncProblem['kind'], message: string): SyncProblem => ({
      kind,
      message: scrub(message, conn.token),
      at,
    });
    // The server is behind this copy: the real server refuses the request
    // (409 `since-ahead`, docs/server.md) before core sees an answer; core
    // notices it itself on a response whose mutation is behind `since`.
    if (
      (error instanceof SyncHttpError && error.code === 'since-ahead') ||
      (core.isEngineError(error) && /behind this copy/.test(error.message))
    ) {
      return {
        problem: problem(
          'reset',
          `The server’s copy of “${conn.brainId}” is older than this device’s: it may have been restored from a backup or recreated. Automatic sync is stopped. “Compare again” sends this device’s notes afresh; nothing is deleted, and notes that differ are kept as conflict copies.`,
        ),
        result: { ok: false, kind: 'fatal' },
      };
    }
    if (error instanceof SyncHttpError) {
      if (error.code === 'timeout') {
        return {
          problem: problem(
            'server',
            'The server took too long to answer. Your changes are kept here; it will try again shortly.',
          ),
          result: { ok: false, kind: 'server' },
        };
      }
      if (error.status === 0) {
        const online = this.deps.online?.() ?? true;
        return {
          problem: problem(
            'offline',
            online
              ? 'The server can’t be reached. Your changes are kept here and sync when it can be reached again.'
              : 'This device is offline. Your changes are kept here and sync when it is back online.',
          ),
          result: { ok: false, kind: 'offline' },
        };
      }
      if (error.status === 401 && conn.token === null) {
        return {
          problem: problem(
            'auth',
            'Your sign-in has ended, so automatic sync is stopped. Sign in again to carry on; your changes are kept here.',
          ),
          result: { ok: false, kind: 'auth' },
        };
      }
      if (error.status === 401) {
        return {
          problem: problem(
            'auth',
            'The server didn’t accept this device’s access token. Automatic sync is stopped until you enter a valid one.',
          ),
          result: { ok: false, kind: 'auth' },
        };
      }
      if (error.code === 'client-mismatch') {
        return {
          problem: problem('client-mismatch', `${CLIENT_MISMATCH} Automatic sync is stopped.`),
          result: { ok: false, kind: 'fatal' },
        };
      }
      if (error.status === 426 || error.code === coreSync.PROTOCOL_MISMATCH) {
        return {
          problem: problem('version', `${VERSION_MISMATCH} Automatic sync is stopped.`),
          result: { ok: false, kind: 'fatal' },
        };
      }
      if (error.code === 'brain-not-found') {
        return {
          problem: problem(
            'gone',
            `The second brain “${conn.brainId}” is no longer on the server. Automatic sync is stopped. Disconnect, then connect to one that exists.`,
          ),
          result: { ok: false, kind: 'fatal' },
        };
      }
      if (error.status === 429) {
        return {
          problem: problem(
            'server',
            'The server is refusing requests for a while after too many failed attempts. Sync will try again later.',
          ),
          result: { ok: false, kind: 'server', retryAfterMs: error.retryAfterMs ?? 60_000 },
        };
      }
      if (error.status === 503) {
        return {
          problem: problem(
            'unavailable',
            'The server’s sync isn’t available right now. It will try again shortly.',
          ),
          result: { ok: false, kind: 'server' },
        };
      }
      return {
        problem: problem(
          'server',
          `The server answered with an error (${error.status}${error.message ? `: ${error.message}` : ''}). It will try again shortly.`,
        ),
        result: { ok: false, kind: 'server' },
      };
    }
    if (error instanceof AccountMismatchError) {
      const who = conn.account?.email ? ` (${conn.account.email})` : '';
      return {
        problem: problem(
          'account-mismatch',
          `This browser is signed in to a different account from the one this device’s second brain belongs to${who}. Nothing was synced, so the two stay apart. Sign in as that account to carry on, or disconnect this device from the server: your notes stay here and nothing is sent.`,
        ),
        result: { ok: false, kind: 'fatal' },
      };
    }
    if (error instanceof coreSync.ConfigConflictError) {
      return {
        problem: problem(
          'config-conflict',
          'The folder roles or other settings of this second brain were changed both here and on another device. Sync is stopped until you choose which to keep (in More, under Folder roles).',
        ),
        result: { ok: false, kind: 'fatal' },
      };
    }
    const message = error instanceof Error ? error.message : String(error);
    return {
      problem: problem('other', `Sync failed: ${message}. It will try again shortly.`),
      result: { ok: false, kind: 'server' },
    };
  }

  // --- Client names (accounts mode) -------------------------------------------

  private async storedClients(): Promise<ClientLabels> {
    const self = this.deps.config().clientId;
    const session = this.conn !== null && this.conn.token === null;
    const stored = await this.deps.queue(async () =>
      parseJson<ClientLabels>(await this.deps.meta().get(META_CLIENTS)),
    );
    if (!stored || typeof stored.labels !== 'object' || stored.labels === null) {
      return { accounts: session, self, selfClient: null, labels: {}, fetchedAt: null };
    }
    return { ...stored, self, accounts: stored.accounts === true || session };
  }

  /**
   * The last known names of the account's clients, by every id a record may
   * carry. With `refresh`, and signed in, asks the server first (a failure
   * keeps the stored names). Never fails for a network problem.
   */
  async clients(refresh: unknown): Promise<ClientLabels> {
    if (refresh === true) {
      await this.refreshClients(true).catch(() => undefined);
      await this.refreshAttribution().catch(() => undefined);
    }
    return this.storedClients();
  }

  /** Fetches the account's clients and stores their names (session connections only). */
  private async refreshClients(force: boolean): Promise<void> {
    if (this.conn === null || this.conn.token !== null) return;
    const before = await this.storedClients();
    if (
      !force &&
      before.fetchedAt !== null &&
      nowSeconds() - before.fetchedAt < CLIENTS_REFRESH_SECONDS
    ) {
      return;
    }
    const body = (await this.api(null, 'GET', '/clients')) as { clients?: ClientView[] };
    const fetched: Record<string, ClientLabel> = {};
    let selfClient: string | null = null;
    for (const c of body.clients ?? []) {
      if (typeof c?.id !== 'string' || typeof c.name !== 'string') continue;
      const label: ClientLabel = { clientId: c.id, name: c.name, kind: c.kind ?? null };
      fetched[c.id] = label;
      for (const copy of c.copies ?? []) if (typeof copy === 'string') fetched[copy] = label;
      if (c.current) selfClient = c.id;
    }
    await this.updateClients((current) => ({
      ...current,
      accounts: true,
      self: this.deps.config().clientId,
      selfClient: selfClient ?? current.selfClient,
      labels: { ...current.labels, ...fetched },
      fetchedAt: nowSeconds(),
    }));
  }

  /**
   * Changes the stored client names in one step of the brain's queue, so the
   * names fetch and the attribution fetch never undo each other's update.
   */
  private updateClients(change: (current: ClientLabels) => ClientLabels): Promise<void> {
    return this.deps.queue(async () => {
      const stored = parseJson<ClientLabels>(await this.deps.meta().get(META_CLIENTS));
      const current: ClientLabels =
        stored && typeof stored.labels === 'object' && stored.labels !== null
          ? stored
          : {
              accounts: true,
              self: this.deps.config().clientId,
              selfClient: null,
              labels: {},
              fetchedAt: null,
            };
      await this.deps.meta().set(META_CLIENTS, JSON.stringify(change(current)));
    });
  }

  /**
   * Who made each change this copy holds (client security review, finding
   * 5): the server's change log names the client of every change (`by`),
   * which is kept per change id, so the change log and a note's history
   * credit the client that made a change, not whoever holds its copy id
   * now. Asks only from the oldest change not known yet; session
   * connections only (the log route takes the session cookie). A failure
   * keeps what was known. True when it learned something.
   */
  private async refreshAttribution(): Promise<boolean> {
    const conn = this.conn;
    if (conn === null || conn.token !== null) return false;
    const before = await this.storedClients();
    const known = before.changes ?? {};
    const local = await this.deps.queue(() => this.deps.engine().log({ all: true }));
    const unknown = local.filter((c) => !(c.id in known));
    if (unknown.length === 0) return false;
    const since = Math.min(...unknown.map((c) => c.time));
    const body = (await this.api(
      null,
      'GET',
      `/brains/${enc(conn.brainId)}/log?all=true&since=${since}`,
    )) as { changes?: { id?: unknown; by?: { id?: unknown; name?: unknown } | null }[] };
    const changes: Record<string, string | null> = {};
    const named: Record<string, ClientLabel> = {};
    for (const c of body.changes ?? []) {
      if (typeof c?.id !== 'string' || !('by' in c)) continue;
      const by = c.by;
      if (by && typeof by.id === 'string') {
        changes[c.id] = by.id;
        if (typeof by.name === 'string') {
          named[by.id] = { clientId: by.id, name: by.name, kind: null };
        }
      } else {
        changes[c.id] = null;
      }
    }
    await this.updateClients((current) => ({
      ...current,
      accounts: true,
      // A client the names fetch lists keeps its entry; others get the log's name.
      labels: { ...named, ...current.labels },
      changes: { ...(current.changes ?? {}), ...changes },
    }));
    return Object.keys(changes).length > 0;
  }

  // --- Conflicts and notes -------------------------------------------------------

  /**
   * The conflict copies on this device, each with the note it belongs to
   * beside it, both as visible text at the current names. Core recorded which
   * note a copy belongs to (`conflictOf`); a copy another device made, or a
   * new note the server gave a conflict name because its name was taken,
   * falls back to the note of the copy's name in the same folder.
   */
  async conflicts(): Promise<SyncConflictView[]> {
    return this.deps.queue(async () => {
      const text = this.deps.text();
      const table = await this.deps.table();
      const copies = await this.conflictCopies();
      const originals = await this.deps.engine().conflictOriginals(copies.map((c) => c.id));
      const out: SyncConflictView[] = [];
      for (const copy of copies) {
        const parsed = parseConflictPath(copy.path);
        const stored = await text.read(copy.id);
        if (!parsed || stored === undefined) continue;
        const recorded = originals[copy.id];
        const originalId =
          recorded !== undefined && table.path(recorded) !== null
            ? recorded
            : (table.lookupNote(parsed.original) ?? null);
        const theirs = originalId === null ? undefined : await text.read(originalId);
        out.push({
          id: copy.id,
          path: copy.path,
          originalId,
          original: originalId === null ? parsed.original : table.path(originalId),
          client: parsed.client,
          date: parsed.date,
          mine: names.render(stored, table),
          theirs: theirs === undefined ? null : names.render(theirs, table),
        });
      }
      return out;
    });
  }

  /**
   * Resolves one conflict copy (by its note id): 'mine' saves this device's
   * text as the note it belongs to, 'theirs' keeps that note as it is, and
   * either way the copy is deleted; 'both' keeps the copy as a note of its
   * own, renamed to `<name> (copy <date>)`. A copy whose note is gone becomes
   * that note again with 'mine'. Each step is an ordinary change, which syncs
   * like any other.
   */
  async resolve(id: unknown, choice: unknown): Promise<{ kept: string | null }> {
    if (typeof id !== 'string') throw new ConnectPlanError('No such conflict copy.');
    if (choice !== 'mine' && choice !== 'theirs' && choice !== 'both') {
      throw new ConnectPlanError('Choose mine, theirs or both.');
    }
    const result = await this.deps.queue(async () => {
      const engine = this.deps.engine();
      const copy =
        (await this.deps
          .engine()
          .readNote(id, { record: false })
          .catch(() => null)) ?? null;
      const parsed = copy ? parseConflictPath(copy.notePath) : null;
      if (!copy || !parsed) throw new ConnectPlanError('That conflict copy is gone already.');
      const table = await this.deps.table();
      const recorded = (await engine.conflictOriginals([id]))[id];
      const originalId =
        recorded !== undefined && table.path(recorded) !== null
          ? recorded
          : (table.lookupNote(parsed.original) ?? null);
      const stored = await this.deps.text().read(id);
      if (stored === undefined) throw new ConnectPlanError('That conflict copy is gone already.');
      let kept: string | null = null;
      if (choice === 'mine' && originalId !== null) {
        const r = await engine.saveStored(originalId, stored, {
          message: 'Resolved a sync conflict: kept this device’s version',
        });
        kept = r.path;
      } else if (choice === 'mine' || choice === 'both') {
        // Keep the copy itself: under the note's own name when that note is
        // gone, else as a note of its own beside it.
        const stem = parsed.original.replace(/\.md$/i, '');
        let target = originalId === null ? parsed.original : `${stem} (copy ${parsed.date}).md`;
        for (let n = 2; table.lookup(target) !== undefined; n++) {
          target = `${stem} (copy ${parsed.date} ${n}).md`;
        }
        const moved = await engine.move(id, target, {
          message:
            originalId === null
              ? 'Resolved a sync conflict: kept this device’s version'
              : `Resolved a sync conflict: kept both versions of ${parsed.original}`,
        });
        return { kept: moved.to };
      }
      // Only now, with the text safe elsewhere (or deliberately dropped), remove the copy.
      await engine.deleteNote(id, { message: 'Resolved a sync conflict' });
      return { kept };
    });
    this.noteChange('change');
    return result;
  }

  // --- The public blog (the owner's settings on the server) ---------------------

  private connected(): Connection {
    if (!this.conn) throw new ConnectPlanError('This device isn’t connected to a server.');
    return this.conn;
  }

  /** The brain's blog settings on the server. */
  async blogSettings(): Promise<BlogSettingsView> {
    const conn = this.connected();
    try {
      return (await this.api(
        conn.token,
        'GET',
        `/brains/${enc(conn.brainId)}/blog`,
      )) as BlogSettingsView;
    } catch (error) {
      throw this.connectError(error);
    }
  }

  /** Replaces the blog settings. A public name another blog has is refused in words. */
  async saveBlogSettings(input: unknown): Promise<BlogSettingsView> {
    const conn = this.connected();
    try {
      await this.checkAccount(conn);
    } catch (error) {
      if (error instanceof AccountMismatchError) {
        throw new ConnectPlanError(
          'This browser is signed in to a different account from the one this device’s second brain belongs to.',
        );
      }
      throw this.connectError(error);
    }
    const s = (input ?? {}) as Partial<BlogSettingsInput>;
    const body: BlogSettingsInput = {
      enabled: s.enabled === true,
      slug: typeof s.slug === 'string' && s.slug.trim() !== '' ? s.slug.trim() : null,
      title: typeof s.title === 'string' ? s.title : null,
      description: typeof s.description === 'string' ? s.description : null,
      author: typeof s.author === 'string' ? s.author : null,
    };
    try {
      return (await this.api(
        conn.token,
        'PUT',
        `/brains/${enc(conn.brainId)}/blog`,
        body,
      )) as BlogSettingsView;
    } catch (error) {
      if (error instanceof SyncHttpError && error.code === 'slug-taken') {
        throw new ConnectPlanError(
          `Another blog on this server already uses the name “${body.slug}”. Choose a different one.`,
        );
      }
      if (error instanceof SyncHttpError && error.status === 400) {
        throw new ConnectPlanError(`The server refused these settings: ${error.message}.`);
      }
      throw this.connectError(error);
    }
  }

  /** Whether a public name could be this brain's blog's (valid, not reserved, not taken). */
  async checkBlogSlug(slug: unknown): Promise<BlogSlugCheck> {
    const conn = this.connected();
    const s = typeof slug === 'string' ? slug : '';
    try {
      return (await this.api(
        conn.token,
        'GET',
        `/brains/${enc(conn.brainId)}/blog/slug?slug=${enc(s)}`,
      )) as BlogSlugCheck;
    } catch (error) {
      throw this.connectError(error);
    }
  }

  /** The public address of a post at `path` when the blog is on (null otherwise, or offline). */
  async postAddress(path: unknown): Promise<string | null> {
    if (!this.conn || typeof path !== 'string') return null;
    try {
      const r = (await this.api(
        this.conn.token,
        'GET',
        `/brains/${enc(this.conn.brainId)}/blog/address?path=${enc(path)}`,
      )) as { url?: unknown };
      return typeof r.url === 'string' ? `${this.deps.origin}${r.url}` : null;
    } catch {
      return null;
    }
  }

  /** Whether the server has this exact version (`hash`) of a note. */
  async noteState(id: unknown, hash: unknown): Promise<NoteSyncState> {
    if (!this.conn) return 'off';
    if (typeof id !== 'string' || typeof hash !== 'string') return 'waiting';
    const state = await this.deps.queue(() => coreSync.readSyncState(this.deps.meta()));
    return state.bases[id] === hash ? 'synced' : 'waiting';
  }
}

/** The brain (and origin, and account) this device last connected to. */
interface Previous {
  readonly brainId: string;
  readonly origin: string;
  /** Accounts mode: the account it belonged to. */
  readonly accountId?: string;
  readonly email?: string;
}

/** The browser is signed in as another account than this copy was connected with. */
class AccountMismatchError extends Error {
  override name = 'AccountMismatchError';
}

function parseJson<T>(text: string | undefined): T | null {
  if (text === undefined) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}
