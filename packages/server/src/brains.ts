// The brains a server hosts, and the one write path every request takes.
//
// Storage. Each brain is a git repository under `<dataDir>/brains/<id>/`
// holding each note's stored form as `<note id>.md` and the name table as
// `names.json` (./git-text.ts, ./names-file.ts): git is the only copy of note
// text. Postgres holds the event log (events and name entries), change
// records, index and scores (pg-store), plus the server's tables:
// `server_brains` (owner, config, and `git_head`, the commit the database
// has recorded) and `note_versions` (every note version by note id, mutation
// number and commit). pg-store's `content` table is not used by the server.
//
// One request, one transaction. `withBrain` runs a request for one brain:
//
//   1. BEGIN, then `pg_advisory_xact_lock` keyed by the brain: every request
//      for the brain, from any server process, runs one at a time.
//   2. Recover: if the repository is not exactly at `git_head` (a commit the
//      database never recorded, or a dirty working tree), put it back
//      (`BrainRepo.recover`; an unrecorded commit is kept under a ref, never
//      deleted). A brain still in log format 1 is converted first, in a
//      transaction of its own (./convert.ts).
//   3. The request runs the engine over pg-store's stores opened on this
//      transaction (./tx-pool.ts) and the working tree.
//   4. Mutation numbers, in this order, so that a name always has a smaller
//      number than any text that needs it: the request's pending name entries
//      (the engine's creates, renames, moves and deletes) are accepted
//      (`stampNames`); then each change set becomes one git commit with
//      `names.json` rewritten (`commitChanges`) and its note versions take
//      theirs; then events and change records (`stampEntries`).
//   5. `git_head` is set to the new commit, and COMMIT.
//
// The database commit is the single commit point. If the process dies (or
// anything fails) after the git commit but before the database commit, the
// database still records the old `git_head` and none of the request's rows:
// the next request for the brain finds the repository ahead, keeps the
// unrecorded commit under `refs/somememos/unrecorded/`, and resets the
// working tree to `git_head`. The client got no response, so it retries; its
// ops then apply again (or are duplicates), and its events and change
// records are deduplicated by id. The reverse cannot happen: the database
// never records a commit that is not already in the repository, because git
// commits first. (If the data volume is restored from a backup older than
// the database, the recorded commit is missing; requests then fail with a
// clear error rather than guess.) A request the server refuses itself (an
// HttpError, BrainError or EngineError answered in the 400s) is put back at
// once and keeps no ref: it was refused, so nothing it made is worth keeping.
// Its objects are not pruned (`git prune` walks the whole repository, too
// costly per refused request); the limits are checked before `git add`, so
// a write refused at a limit writes no object at all, and anything else
// left unreferenced goes with git's own gc.
//
// Names revisions. On the server the names revision a client sees is the
// mutation number (./server-names.ts): every route that returns visible text
// says which number it was rendered at, and takes `asOf` as a mutation
// number. The engine's own revisions (pg-store's `NameStore`) stay inside.
//
// Names, keys and owners (migration 7). A request names a brain by its name,
// which is unique per owner; every method here takes the owner and resolves
// the name within it, so a brain another owner holds answers exactly as one
// that does not exist. Rows and the repository directory use the brain's
// key (`brain_id`): a single-user brain's key is its name (as before), a
// brain created for an account gets a generated key (`b_…`), which no name
// can collide with.
//
// Attribution (accounts mode). A request run for an authenticated client
// (`RequestOptions.authClient`) records that client on every entry it
// numbers (`auth_client` on events, name entries, change records and note
// versions), authors its git commits, and updates the client's last change.
// Limits per account (`BrainServiceOptions.limits`) are checked before each
// git commit, from what the working tree is about to store (so a refused
// write leaves nothing in the repository), and again before the database
// commit. Each check holds the account's own advisory lock until the
// transaction ends, so writes to different brains of one account cannot
// pass a limit together.
//
// Pure reads take neither the lock nor the repository check. `readBrain`
// runs a request that logs nothing (search, lists, status, titles, dangling
// links, the change log, history, a note read with `record=false`) in a
// `REPEATABLE READ READ ONLY` transaction: one snapshot of the database, in
// which the index, scores and `git_head` were all committed together. Note
// text comes from git's object store at that recorded commit
// (`snapshotTextStore`), never from the working tree a concurrent write
// may be changing, and git objects never change, so a read sees exactly one
// committed state of the brain. Postgres refuses any write in the
// transaction. A read that would need one (a brain without an index
// baseline yet, or a note whose index entry is stale) gives up and runs as
// an ordinary locked request instead (`NeedsLockError`).

import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { engine as coreEngine, indexing, storage, sync, type engine as Eng } from '@somememos/core';
import {
  advanceMutationSeq,
  createPgStores,
  ensureBrain,
  ensureMigrated,
  logFormat,
  migrate,
  type PgStores,
} from '@somememos/pg-store';
import type pg from 'pg';
import { OWNER_ID } from './auth.js';
import type { Limits } from './config.js';
import { convertBrain } from './convert.js';
import { HttpError } from './errors.js';
import { BrainRepo, type CommitInput, type StagedChange } from './git.js';
import { NeedsLockError, createGitTextStore, noteOfFile, snapshotTextStore } from './git-text.js';
import { NAMES_FILE, namesFileOf, serializeNamesFile } from './names-file.js';
import { NamesCache } from './names-cache.js';
import { revisionAt, type ServerNames } from './server-names.js';
import { newId } from './secrets.js';
import { TransactionPool } from './tx-pool.js';

export { NeedsLockError } from './git-text.js';

/** A brain id (its name): lower-case letters, digits and dashes, 1 to 63 characters, starting with a letter or digit. */
export const BRAIN_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** A brain's internal key: a single-user brain's name, or a generated `b_…` key. */
export const BRAIN_KEY = /^(?:[a-z0-9][a-z0-9-]{0,62}|b_[0-9a-z]{26})$/;

/** What a request runs as, besides its owner. */
export interface RequestOptions {
  /** The client id the server's engine records entries under (default `server`, or `authClient`). */
  readonly clientId?: string;
  /** Accounts mode: the authenticated client, recorded on everything the request numbers. */
  readonly authClient?: string;
  /** A pure read's change log lists only changes attributed to this client. */
  readonly changesBy?: string;
}

/** A client id, as `BrainConfig.clientId` allows. */
export const CLIENT_ID = storage.CLIENT_ID;

/** The client id the server's engine uses when a request names none. */
export const SERVER_CLIENT_ID = 'server';

export type BrainErrorCode =
  'invalid-brain-id' | 'brain-not-found' | 'brain-exists' | 'invalid-config' | 'repository';

/** What a brain holds, for the limits per account. */
interface Usage {
  readonly notes: number;
  readonly names: number;
  readonly bytes: number;
  /** Stored events (name entries are counted as `names`). */
  readonly events: number;
}

const USAGE_KEYS = ['notes', 'names', 'bytes', 'events'] as const;

/** What a brain held when a request began (unmeasured: nothing). */
function usageOf(row: BrainRow): Usage {
  return {
    notes: Number(row.usage_notes ?? 0),
    names: Number(row.usage_names ?? 0),
    bytes: Number(row.usage_bytes ?? 0),
    events: Number(row.usage_events ?? 0),
  };
}

/** The brain's stored events now, during a request. */
type EventCounter = () => Promise<number>;

/** Runs before a commit's files are staged, with the accepted name records; throws to refuse. */
type CommitGuard = (acceptedNames: number) => Promise<void>;

/**
 * True for an error that is the server refusing the request (a 4xx answer),
 * not a failure: the commits of a refused request are not worth keeping.
 */
function refusedByServer(error: unknown): boolean {
  if (error instanceof HttpError || error instanceof BrainError) return error.status < 500;
  return error instanceof coreEngine.EngineError;
}

/** A brain-level failure, with the HTTP status it maps to. Never names a note. */
export class BrainError extends Error {
  readonly code: BrainErrorCode;
  readonly status: number;
  override name = 'BrainError';
  constructor(code: BrainErrorCode, message: string, status: number) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export interface BrainInfo {
  readonly id: string;
  readonly createdAt: number;
  /** The brain's mutation counter. */
  readonly mutation: number;
}

/** A brain's config as the server stores and returns it: everything but the client id. */
export type StoredConfig = Omit<storage.BrainConfig, 'clientId'>;

export interface BrainServiceOptions {
  readonly pool: pg.Pool;
  readonly dataDir: string;
  /** The clock, whole Unix seconds. */
  readonly now?: () => number;
  /**
   * Test hook: runs after a request's git commits, just before the database
   * commit (also a conversion's). Throwing from it simulates a crash between
   * the two.
   */
  readonly beforeDatabaseCommit?: (brainId: string) => void | Promise<void>;
  /** Limits per account, applied to brains an account owns (never to single-user ones). */
  readonly limits?: Limits;
  /** Where storage failures are logged in detail (callers get a plain message). */
  readonly log?: Pick<Console, 'error'>;
}

/** What a request sees while it holds a brain. */
export interface BrainContext {
  readonly brainId: string;
  readonly engine: Eng.Engine;
  readonly stores: PgStores;
  /** The notes' stored form by id (the working tree, or the recorded commit in a pure read). */
  readonly text: storage.NoteTextStore;
  readonly repo: BrainRepo;
  /** The brain's config, with the request's client id (`engine.config`: a folder move may rewrite its roles). */
  readonly config: storage.BrainConfig;
  /** Uses `config` from now on (the shared config changed in this request): a new engine. */
  useConfig(config: storage.BrainConfig): void;
  /** The request's time, Unix seconds. */
  readonly now: number;
  /** True in a pure read (`readBrain`): nothing may be written. */
  readonly readOnly: boolean;
  /** Runs a query in the request's transaction. */
  query<R extends pg.QueryResultRow>(text: string, values?: readonly unknown[]): Promise<R[]>;
  /** The brain's mutation counter now. */
  counter(): Promise<number>;
  /** The server's names (accepted entries, by mutation number), read now. */
  names(): Promise<ServerNames>;
  /** The engine's names revision for server mutation `asOf` (./server-names.ts). */
  revisionAt(asOf: number): Promise<number>;
  /**
   * Accepts the pending name entries, rewrites `names.json`, stages the
   * working tree and, if anything changed, commits it as one commit. Each
   * changed note becomes a version with a mutation number of its own, taken
   * from `mutations` when it has one there.
   */
  commitChanges(
    input: CommitInput,
    mutations?: ReadonlyMap<string, number>,
  ): Promise<CommittedChanges | null>;
  /** Numbers everything written so far that has no mutation number: name entries, then events and change records. */
  numberEntries(): Promise<void>;
}

export interface CommittedChanges {
  readonly commit: string;
  readonly changes: StagedChange[];
  /** The note versions the commit made. */
  readonly versions: readonly {
    readonly note: string;
    readonly mutation: number;
    readonly hash: string | null;
  }[];
}

/** A request's result with the brain's mutation counter when it finished. */
export interface AtMutation<T> {
  readonly result: T;
  readonly mutation: number;
}

/** Postgres: "cannot execute … in a read-only transaction". */
const READ_ONLY_SQL_TRANSACTION = '25006';

const configOf = (config: storage.BrainConfig): StoredConfig => {
  const { clientId: _clientId, ...rest } = config;
  return rest;
};

/** Validates a config given when a brain is created; `null`/`undefined` means the default layout. */
export function parseStoredConfig(value: unknown): StoredConfig {
  if (value === undefined || value === null) return configOf(storage.defaultBrainConfig('server'));
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new BrainError('invalid-config', 'config must be a JSON object', 400);
  }
  if ('clientId' in value) {
    throw new BrainError(
      'invalid-config',
      'config must not carry a clientId (each client has its own)',
      400,
    );
  }
  try {
    return configOf(storage.parseBrainConfig({ ...(value as object), clientId: 'server' }));
  } catch (error) {
    if (error instanceof storage.ConfigError) {
      throw new BrainError('invalid-config', error.message, 400);
    }
    throw error;
  }
}

interface BrainRow {
  owner_id: string;
  config: string;
  git_head: string | null;
  usage_notes: string | null;
  usage_names: string | null;
  usage_bytes: string | null;
  usage_events: string | null;
}

export class BrainService {
  private readonly options: BrainServiceOptions;
  readonly tx: TransactionPool;
  private readonly now: () => number;
  /** Brains known to be in log format 2 (a conversion never goes back). */
  private readonly format2 = new Set<string>();
  /** The server's names per brain (./names-cache.ts). */
  readonly namesCache = new NamesCache();

  constructor(options: BrainServiceOptions) {
    this.options = options;
    this.tx = new TransactionPool(options.pool);
    this.now = options.now ?? storage.unixNow;
  }

  get pool(): pg.Pool {
    return this.options.pool;
  }

  /** Applies pending migrations (safe from several processes at once). */
  async migrate(): Promise<void> {
    await migrate(this.options.pool);
  }

  repoDir(brainId: string): string {
    return join(this.options.dataDir, 'brains', brainId);
  }

  private checkId(brainId: unknown): string {
    if (typeof brainId !== 'string' || !BRAIN_ID.test(brainId)) {
      throw new BrainError(
        'invalid-brain-id',
        'a brain id is 1 to 63 lower-case letters, digits and dashes, starting with a letter or digit',
        400,
      );
    }
    return brainId;
  }

  /**
   * The key of the brain `owner` calls `name`; BrainError 404 when the owner
   * has none of that name (whoever else may).
   */
  async keyOf(owner: string, name: unknown): Promise<string> {
    const id = this.checkId(name);
    await ensureMigrated(this.options.pool);
    const { rows } = await this.options.pool.query<{ brain_id: string }>(
      'SELECT brain_id FROM server_brains WHERE owner_id = $1 AND name = $2',
      [owner, id],
    );
    const key = rows[0]?.brain_id;
    if (key === undefined || !BRAIN_KEY.test(key)) {
      throw new BrainError('brain-not-found', 'no such brain', 404);
    }
    return key;
  }

  private async lock(client: pg.PoolClient, brainId: string): Promise<void> {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
      `somememos-brain:${brainId}`,
    ]);
  }

  /**
   * Creates a brain owned by `owner` and named `brainId`, with an empty
   * repository. "Exists" is answered only within the owner's own brains. A
   * single-user brain's key is its name (when no other brain has that key);
   * an account's brain gets a generated key.
   */
  async create(owner: string, brainId: unknown, config: unknown): Promise<BrainInfo> {
    const name = this.checkId(brainId);
    const stored = parseStoredConfig(config);
    await ensureMigrated(this.options.pool);
    const now = this.now();
    return this.tx.run(async (client) => {
      await this.lock(client, `${owner}/${name}`);
      const existing = await client.query(
        'SELECT 1 FROM server_brains WHERE owner_id = $1 AND name = $2',
        [owner, name],
      );
      if ((existing.rowCount ?? 0) > 0) {
        throw new BrainError('brain-exists', 'a brain with that id exists', 409);
      }
      let id = name;
      if (owner === OWNER_ID) {
        await this.lock(client, id);
        const taken = await client.query('SELECT 1 FROM brains WHERE brain_id = $1', [id]);
        if ((taken.rowCount ?? 0) > 0) id = newId('b_');
      } else id = newId('b_');
      if (id !== name) await this.lock(client, id);
      if (owner !== OWNER_ID && this.options.limits) {
        // One account creates one brain at a time, so the count holds.
        await this.lock(client, `${owner}/`);
        const { rows } = await client.query<{ n: string }>(
          'SELECT count(*) AS n FROM server_brains WHERE owner_id = $1',
          [owner],
        );
        const max = this.options.limits.brains;
        if (Number(rows[0]?.n ?? 0) >= max) {
          throw new HttpError(
            403,
            'limit-exceeded',
            `this account has reached its limit of ${max} second brains; nothing was changed`,
          );
        }
      }
      const repo = new BrainRepo(this.repoDir(id));
      if (repo.exists() && (await repo.head()) !== null) {
        throw new BrainError(
          'repository',
          'a repository with history already exists for that id in the data directory; move it away first',
          409,
        );
      }
      await ensureBrain(this.tx.asPool(), id, now);
      await client.query(
        `INSERT INTO server_brains (brain_id, owner_id, name, config, git_head, created_at)
         VALUES ($1, $2, $3, $4, NULL, $5)`,
        [id, owner, name, JSON.stringify(stored), now],
      );
      await repo.init();
      return { id: name, createdAt: now, mutation: 0 };
    });
  }

  /**
   * Gives `account` the brains a single-user server left (owner `OWNER_ID`),
   * except any whose name the account already uses. Returns how many it took.
   */
  async adopt(account: string): Promise<number> {
    if (account === OWNER_ID) return 0;
    await ensureMigrated(this.options.pool);
    const { rowCount } = await this.options.pool.query(
      `UPDATE server_brains SET owner_id = $1
       WHERE owner_id = $2 AND name NOT IN (SELECT name FROM server_brains WHERE owner_id = $1)`,
      [account, OWNER_ID],
    );
    return rowCount ?? 0;
  }

  /** The brains `owner` owns, by id. */
  async list(owner: string): Promise<BrainInfo[]> {
    await ensureMigrated(this.options.pool);
    const { rows } = await this.options.pool.query<{
      id: string;
      created_at: string;
      mutation: string;
    }>(
      `SELECT s.name AS id, s.created_at, b.mutation_seq AS mutation
       FROM server_brains s JOIN brains b USING (brain_id)
       WHERE s.owner_id = $1 ORDER BY s.name`,
      [owner],
    );
    return rows.map((r) => ({
      id: r.id,
      createdAt: Number(r.created_at),
      mutation: Number(r.mutation),
    }));
  }

  /** One brain `owner` owns, with its config; BrainError 404 otherwise. */
  async get(
    owner: string,
    brainId: unknown,
  ): Promise<BrainInfo & { config: StoredConfig; configRevision: number }> {
    const id = this.checkId(brainId);
    await ensureMigrated(this.options.pool);
    const { rows } = await this.options.pool.query<{
      created_at: string;
      mutation: string;
      config: string;
      config_revision: string;
    }>(
      `SELECT s.created_at, b.mutation_seq AS mutation, s.config, s.config_revision
       FROM server_brains s JOIN brains b USING (brain_id)
       WHERE s.name = $1 AND s.owner_id = $2`,
      [id, owner],
    );
    const row = rows[0];
    if (!row) throw new BrainError('brain-not-found', 'no such brain', 404);
    return {
      id,
      createdAt: Number(row.created_at),
      mutation: Number(row.mutation),
      config: parseStoredConfig(JSON.parse(row.config)),
      configRevision: Number(row.config_revision),
    };
  }

  /**
   * Converts the brain if it is still in log format 1 (./convert.ts), in a
   * transaction of its own under the brain's lock. Only its owner's request
   * converts it; anyone else's finds no such brain later.
   */
  private async ensureConverted(owner: string, id: string): Promise<void> {
    if (this.format2.has(id)) return;
    let format: 1 | 2;
    try {
      format = await logFormat(this.options.pool, id);
    } catch (error) {
      if (error instanceof RangeError) return; // no such brain: the request says so
      throw error;
    }
    if (format === 1) {
      await this.tx.run(async (client) => {
        await this.lock(client, id);
        const row = await this.brainRow(client, id);
        if (!row || row.owner_id !== owner) return;
        const repo = this.repoOf(id);
        const recorded = row.git_head;
        await this.recover(repo, recorded);
        try {
          const roles = storage.parseBrainConfig({
            ...JSON.parse(row.config),
            clientId: 'server',
          }).roles;
          const done = await convertBrain({
            tx: this.tx,
            brainId: id,
            repo,
            roles,
            now: this.now(),
          });
          if (done) await this.options.beforeDatabaseCommit?.(id);
        } catch (error) {
          await repo.recover(recorded).catch(() => undefined);
          throw error;
        }
      });
      if ((await logFormat(this.options.pool, id)) !== 2) return;
    }
    this.format2.add(id);
  }

  private async brainRow(client: pg.PoolClient, id: string): Promise<BrainRow | undefined> {
    const { rows } = await client.query<BrainRow>(
      `SELECT owner_id, config, git_head, usage_notes, usage_names, usage_bytes, usage_events
       FROM server_brains WHERE brain_id = $1`,
      [id],
    );
    return rows[0];
  }

  private repoOf(id: string): BrainRepo {
    const repo = new BrainRepo(this.repoDir(id));
    if (!repo.exists()) {
      throw new BrainError(
        'repository',
        'the brain repository is missing from the data directory (is SOMEMEMOS_DATA_DIR on the right volume?)',
        500,
      );
    }
    return repo;
  }

  private async recover(repo: BrainRepo, recorded: string | null): Promise<void> {
    try {
      await repo.recover(recorded);
    } catch (error) {
      // Git and file system messages can name server paths: log them, answer plainly.
      (this.options.log ?? console).error(
        `somememos: the repository of a brain could not be prepared: ${(error as Error)?.stack ?? String(error)}`,
      );
      throw new BrainError(
        'repository',
        "the brain's stored history could not be read; the server's log has the details",
        500,
      );
    }
  }

  /**
   * Runs `fn` holding the brain (see the top of this file): in one
   * transaction, under the brain's lock, with the repository at the recorded
   * commit. Changes `fn` leaves in the working tree and the names are
   * committed as one change set; every log entry and change record it wrote
   * is numbered.
   */
  async withBrain<T>(
    owner: string,
    brainId: unknown,
    options: RequestOptions,
    fn: (ctx: BrainContext) => Promise<T>,
  ): Promise<T> {
    return (await this.withBrainAt(owner, brainId, options, fn)).result;
  }

  /** `withBrain`, also giving the brain's mutation counter when the request finished. */
  async withBrainAt<T>(
    owner: string,
    brainId: unknown,
    options: RequestOptions,
    fn: (ctx: BrainContext) => Promise<T>,
  ): Promise<AtMutation<T>> {
    const id = await this.keyOf(owner, brainId);
    const auth = options.authClient ?? null;
    const clientId = options.clientId ?? auth ?? SERVER_CLIENT_ID;
    if (!CLIENT_ID.test(clientId)) throw new BrainError('invalid-config', 'bad client id', 400);
    await this.ensureConverted(owner, id);
    const now = this.now();
    let published: (() => void) | null = null;
    const done = await this.tx.run(async (client) => {
      await this.lock(client, id);
      const row = await this.brainRow(client, id);
      if (!row || row.owner_id !== owner) {
        throw new BrainError('brain-not-found', 'no such brain', 404);
      }
      const repo = this.repoOf(id);
      const recorded = row.git_head;
      await this.recover(repo, recorded);
      // Everything numbered above this belongs to this request (it holds the lock).
      const start = await this.counter(id);
      const events = owner === OWNER_ID ? null : await this.eventCounter(client, id, row);
      try {
        const config = storage.parseBrainConfig({ ...JSON.parse(row.config), clientId });
        const stores = await createPgStores({
          pool: this.tx.asPool(),
          brainId: id,
          now: this.now,
          analyzer: config.analyzer,
          ...(options.changesBy !== undefined ? { changesBy: options.changesBy } : {}),
        });
        // The engine's names history follows the log (it is empty after a conversion).
        await storage.refreshNames(stores.events, stores.names);
        const text = createGitTextStore(repo.dir);
        let crossed = false;
        const open = (c: storage.BrainConfig) =>
          coreEngine.createEngine({
            stores,
            text,
            config: c,
            now: this.now,
            // A folder move rewrote role patterns: the brain's shared config changes with it.
            onConfigChange: (next) => this.storeRewrittenConfig(id, next),
          });
        let engine = open(config);
        // An index with no baseline (a new brain, or derived data that was
        // reset) would take the next change for the baseline and log nothing
        // for it. Everything in the working tree is already recorded, so take
        // the baseline now.
        if ((await stores.indexMeta.get(indexing.META_BASELINE)) === undefined) {
          await engine.index();
        }
        const q = async <R extends pg.QueryResultRow>(
          sql: string,
          values: readonly unknown[] = [],
        ) => (await client.query<R>(sql, values as unknown[])).rows;
        const counter = async () => this.counter(id);
        const session = this.namesCache.session(id, stores.events, q);
        const names = () => session.names();
        published = session.publish;
        // An account's brain: a commit that would take it over a limit is refused before it is made.
        const guard: CommitGuard | null =
          owner === OWNER_ID
            ? null
            : async (accepted) => {
                await this.checkLimits(client, owner, id, row, {
                  ...(await this.workingUsage(text)),
                  names: accepted,
                  events: await (events as EventCounter)(),
                });
              };
        const ctx: BrainContext = {
          brainId: id,
          get engine() {
            return engine;
          },
          stores,
          text,
          repo,
          get config() {
            return engine.config;
          },
          useConfig: (next) => {
            engine = open(next);
          },
          now,
          readOnly: false,
          query: q,
          counter,
          names,
          revisionAt: async (asOf) => revisionAt(stores, await names(), asOf, await counter()),
          commitChanges: (input, mutations) =>
            this.commitChanges(id, auth, repo, text, names, guard, input, mutations),
          numberEntries: async () => {
            crossed ||= (await this.stampNames(id, auth)).crossed500;
            crossed ||= (await this.stampEntries(id, auth)).crossed500;
          },
        };
        const result = await fn(ctx);
        // Leftovers (an engine route's save, move, delete or diary entry): one
        // change set. A note the engine wrote without a change record (a new
        // diary entry) gets one, so the change log and git history agree.
        if (!(await repo.isClean())) {
          if ((await stores.indexMeta.get(indexing.META_BASELINE)) !== undefined) {
            await engine.commit({ message: null });
          }
        }
        crossed ||= (await this.stampNames(id, auth)).crossed500;
        await this.commitLeftovers(id, auth, repo, stores, text, names, guard, clientId, now);
        crossed ||= (await this.stampEntries(id, auth)).crossed500;
        const head = await repo.head();
        if (head !== recorded) {
          await client.query('UPDATE server_brains SET git_head = $2 WHERE brain_id = $1', [
            id,
            head,
          ]);
        }
        if (auth !== null) {
          // Every entry this request numbered (sync's name entries come numbered) is the client's.
          for (const table of ['events', 'changes', 'note_versions']) {
            await client.query(
              `UPDATE ${table} SET auth_client = $3
               WHERE brain_id = $1 AND mutation > $2 AND auth_client IS NULL`,
              [id, start, auth],
            );
          }
        }
        if (owner !== OWNER_ID) {
          const accepted = (await names()).entries.length;
          const stored = await (events as EventCounter)();
          await this.measure(client, owner, id, row, repo, head, recorded, accepted, stored);
          if (auth !== null && head !== recorded) {
            await client.query(
              'UPDATE clients SET last_change_at = $2, last_change_brain = $3 WHERE client_id = $1',
              [auth, now, id],
            );
          }
        }
        const mutation = await this.counter(id);
        await this.options.beforeDatabaseCommit?.(id);
        if (head !== recorded && crossed) await repo.maintain();
        return { result, mutation };
      } catch (error) {
        // Still holding the lock: put the working tree back before the rollback. A
        // commit made for a request the server refused itself is not kept: only a
        // failure (a crash, a database error) leaves a commit worth keeping.
        await repo.recover(recorded, { keep: !refusedByServer(error) }).catch(() => undefined);
        throw error;
      }
    });
    // Committed: what the request read and added may now serve other requests.
    (published as (() => void) | null)?.();
    return done;
  }

  /**
   * Runs `fn`, which must only read, without the brain's lock (see the top of
   * this file): on one read-only snapshot of the database, with note text
   * from the recorded commit. `commitChanges` and `numberEntries` refuse. If
   * `fn` turns out to need a write, it runs again under `withBrain`.
   */
  async readBrain<T>(
    owner: string,
    brainId: unknown,
    options: RequestOptions,
    fn: (ctx: BrainContext) => Promise<T>,
  ): Promise<T> {
    return (await this.readBrainAt(owner, brainId, options, fn)).result;
  }

  /** `readBrain`, also giving the mutation counter of the snapshot it read. */
  async readBrainAt<T>(
    owner: string,
    brainId: unknown,
    options: RequestOptions,
    fn: (ctx: BrainContext) => Promise<T>,
  ): Promise<AtMutation<T>> {
    const id = await this.keyOf(owner, brainId);
    const clientId = options.clientId ?? options.authClient ?? SERVER_CLIENT_ID;
    if (!CLIENT_ID.test(clientId)) throw new BrainError('invalid-config', 'bad client id', 400);
    await this.ensureConverted(owner, id);
    const now = this.now();
    try {
      return await this.tx.run(async (client) => {
        await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
        const row = await this.brainRow(client, id);
        if (!row || row.owner_id !== owner) {
          throw new BrainError('brain-not-found', 'no such brain', 404);
        }
        const recorded = row.git_head;
        if (recorded === null) throw new NeedsLockError('the brain has no commit yet');
        const repo = new BrainRepo(this.repoDir(id));
        if (!repo.exists()) throw new NeedsLockError('the repository is missing');
        const config = storage.parseBrainConfig({ ...JSON.parse(row.config), clientId });
        const stores = await createPgStores({
          pool: this.tx.asPool(),
          brainId: id,
          now: this.now,
          analyzer: config.analyzer,
          readOnly: true,
          ...(options.changesBy !== undefined ? { changesBy: options.changesBy } : {}),
        });
        if ((await stores.indexMeta.get(indexing.META_BASELINE)) === undefined) {
          throw new NeedsLockError('the brain has no index baseline yet');
        }
        const text = snapshotTextStore(repo, recorded);
        const engine = coreEngine.createEngine({ stores, text, config, now: this.now });
        const refuse = (): never => {
          throw new NeedsLockError('a read-only request cannot commit');
        };
        const counter = () => this.counter(id);
        const q = async <R extends pg.QueryResultRow>(
          sql: string,
          values: readonly unknown[] = [],
        ) => (await client.query<R>(sql, values as unknown[])).rows;
        const session = this.namesCache.session(id, stores.events, q);
        const names = () => session.names();
        const ctx: BrainContext = {
          brainId: id,
          engine,
          stores,
          text,
          repo,
          config,
          useConfig: refuse,
          now,
          readOnly: true,
          query: q,
          counter,
          names,
          revisionAt: async (asOf) => revisionAt(stores, await names(), asOf, await counter()),
          commitChanges: refuse,
          numberEntries: refuse,
        };
        const result = await fn(ctx);
        const at = { result, mutation: await counter() };
        // A read-only snapshot holds only committed entries.
        session.publish();
        return at;
      });
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (error instanceof NeedsLockError || code === READ_ONLY_SQL_TRANSACTION) {
        return this.withBrainAt(owner, brainId, options, fn);
      }
      throw error;
    }
  }

  /** The brain's mutation counter, in the current transaction. */
  private async counter(brainId: string): Promise<number> {
    const { rows } = await this.tx.query(
      'SELECT mutation_seq AS m FROM brains WHERE brain_id = $1',
      [brainId],
    );
    return Number((rows[0] as { m?: string } | undefined)?.m ?? 0);
  }

  /** Stores a config whose role patterns a folder move rewrote, as a new shared-config revision. */
  private async storeRewrittenConfig(brainId: string, config: storage.BrainConfig): Promise<void> {
    await this.tx.query(
      `UPDATE server_brains SET config = $2, config_revision = config_revision + 1
       WHERE brain_id = $1`,
      [brainId, JSON.stringify(sync.sharedConfigOf(config))],
    );
  }

  private async commitChanges(
    brainId: string,
    auth: string | null,
    repo: BrainRepo,
    text: storage.NoteTextStore,
    names: () => Promise<ServerNames>,
    guard: CommitGuard | null,
    input: CommitInput,
    mutations: ReadonlyMap<string, number> = new Map(),
  ): Promise<CommittedChanges | null> {
    // Names first: names.json says what the commit's notes are called.
    await this.stampNames(brainId, auth);
    const { table, entries } = await names();
    const file = join(repo.dir, NAMES_FILE);
    if (entries.length > 0 || existsSync(file)) {
      const last = entries.at(-1)?.mutation ?? 0;
      writeFileSync(file, serializeNamesFile(namesFileOf(table, last)));
    }
    // Before anything reaches git's object store (`git add` writes the blobs).
    await guard?.(entries.length);
    const changes = await repo.stageAll();
    if (changes.length === 0) return null;
    // An authenticated client authors its own commits, whatever the request said.
    const author = auth === null ? input : { ...input, author: auth };
    const commit = await repo.commit(author, this.now());
    const notes = changes.flatMap((c) => {
      const note = noteOfFile(c.path);
      return note === null ? [] : [{ note, deleted: c.status === 'deleted' }];
    });
    const fresh = notes.filter((n) => !mutations.has(n.note)).length;
    let next = fresh > 0 ? (await advanceMutationSeq(this.tx.asPool(), brainId, fresh)) - fresh : 0;
    const versions: { note: string; mutation: number; hash: string | null }[] = [];
    for (const n of notes) {
      const mutation = mutations.get(n.note) ?? ++next;
      let hash: string | null = null;
      if (!n.deleted) {
        const stored = await text.read(n.note);
        if (stored === undefined)
          throw new Error('a committed note vanished from the working tree');
        hash = await storage.contentHash(stored);
      }
      versions.push({ note: n.note, mutation, hash });
    }
    if (versions.length > 0) {
      await this.tx.query(
        `INSERT INTO note_versions (brain_id, mutation, note, hash, commit, auth_client)
         SELECT $1, u.m, u.n, u.h, $5, $6
         FROM unnest($2::int8[], $3::text[], $4::text[]) AS u(m, n, h)`,
        [
          brainId,
          versions.map((v) => v.mutation),
          versions.map((v) => v.note),
          versions.map((v) => v.hash),
          commit,
          auth,
        ],
      );
    }
    return { commit, changes, versions };
  }

  /** Commits what an engine route left (texts and names), named by the change record it wrote. */
  private async commitLeftovers(
    brainId: string,
    auth: string | null,
    repo: BrainRepo,
    stores: storage.Stores,
    text: storage.NoteTextStore,
    names: () => Promise<ServerNames>,
    guard: CommitGuard | null,
    clientId: string,
    now: number,
  ): Promise<void> {
    const { rows } = await this.tx.query(
      `SELECT c.client, c.message, c.time,
              (SELECT count(*) FROM change_notes n
               WHERE n.brain_id = c.brain_id AND n.change_seq = c.seq) AS notes
       FROM changes c WHERE c.brain_id = $1 AND c.mutation IS NULL
       ORDER BY c.seq DESC LIMIT 1`,
      [brainId],
    );
    const change = rows[0] as
      { client: string; message: string | null; time: string; notes: string } | undefined;
    const author = change?.client ?? clientId;
    const n = Number(change?.notes ?? 0);
    await this.commitChanges(brainId, auth, repo, text, names, guard, {
      author,
      time: Math.min(change ? Number(change.time) : now, now),
      message:
        change?.message ?? `${author}: ${n === 0 ? 'names' : `${n} ${n === 1 ? 'note' : 'notes'}`}`,
    });
  }

  /**
   * Measures what an account's brain holds after a request (notes with text
   * and their bytes, from the commit's tree; accepted name records), stores
   * it, and refuses the request (403 `limit-exceeded`; it then rolls back)
   * when the account's total is over a limit that this request grew.
   */
  private async measure(
    client: pg.PoolClient,
    owner: string,
    brainId: string,
    row: BrainRow,
    repo: BrainRepo,
    head: string | null,
    recorded: string | null,
    names: number,
    events: number,
  ): Promise<void> {
    const before = usageOf(row);
    let { notes, bytes } = before;
    const unmeasured = row.usage_notes === null || row.usage_bytes === null;
    if (head !== null && (head !== recorded || unmeasured)) {
      notes = 0;
      bytes = 0;
      for (const [path, size] of await repo.listTree(head)) {
        if (noteOfFile(path) === null) continue;
        notes++;
        bytes += size;
      }
    }
    const after: Usage = { notes, names, bytes, events };
    if (
      unmeasured ||
      row.usage_names === null ||
      row.usage_events === null ||
      USAGE_KEYS.some((k) => after[k] !== before[k])
    ) {
      await client.query(
        `UPDATE server_brains SET usage_notes = $2, usage_names = $3, usage_bytes = $4, usage_events = $5
         WHERE brain_id = $1`,
        [brainId, after.notes, after.names, after.bytes, after.events],
      );
    }
    await this.checkLimits(client, owner, brainId, row, after);
  }

  /**
   * Counts the brain's stored events (not name entries) during a request:
   * what it held when the request began (`usage_events`, counted once when
   * unmeasured) plus the rows the request has added since (seq is per brain
   * and has no gaps, so they are the rows past the first seq).
   */
  private async eventCounter(
    client: pg.PoolClient,
    brainId: string,
    row: BrainRow,
  ): Promise<EventCounter> {
    const count = async (where: string, seq: number) => {
      const { rows } = await client.query<{ n: string }>(
        `SELECT count(*) AS n FROM events WHERE brain_id = $1 AND kind <> 'name' AND ${where}`,
        [brainId, seq],
      );
      return Number(rows[0]?.n ?? 0);
    };
    const { rows } = await client.query<{ s: string }>(
      'SELECT coalesce(max(seq), 0) AS s FROM events WHERE brain_id = $1',
      [brainId],
    );
    const first = Number(rows[0]?.s ?? 0);
    let base = row.usage_events === null ? null : Number(row.usage_events);
    return async () => {
      base ??= await count('seq <= $2', first);
      return base + (await count('seq > $2', first));
    };
  }

  /** What the working tree is about to store: notes with text and their bytes (git's blob sizes). */
  private async workingUsage(text: storage.NoteTextStore): Promise<Pick<Usage, 'notes' | 'bytes'>> {
    let notes = 0;
    let bytes = 0;
    for (const entry of await text.list()) {
      notes++;
      bytes += entry.size;
    }
    return { notes, bytes };
  }

  /**
   * Refuses (403 `limit-exceeded`) when the account would hold more than a
   * limit that `after`, this brain's usage, grows past what the brain held
   * when the request began. A check that finds something grown first takes
   * the account's advisory lock, held until the transaction ends: the other
   * brains' usage it reads is committed and cannot change until this
   * request is done, so measuring and committing are one step per account.
   */
  private async checkLimits(
    client: pg.PoolClient,
    owner: string,
    brainId: string,
    row: BrainRow,
    after: Usage,
  ): Promise<void> {
    const limits = this.options.limits;
    const before = usageOf(row);
    const grew = USAGE_KEYS.filter((k) => after[k] > before[k]);
    if (!limits || grew.length === 0) return;
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
      `somememos-account:${owner}`,
    ]);
    const { rows } = await client.query<Record<keyof Usage, string>>(
      `SELECT coalesce(sum(usage_notes), 0) AS notes, coalesce(sum(usage_names), 0) AS names,
              coalesce(sum(usage_bytes), 0) AS bytes, coalesce(sum(usage_events), 0) AS events
       FROM server_brains WHERE owner_id = $1 AND brain_id <> $2`,
      [owner, brainId],
    );
    const others = rows[0] as Record<keyof Usage, string>;
    const limit: Record<keyof Usage, readonly [number, string]> = {
      notes: [limits.notes, 'notes'],
      names: [limits.nameRecords, 'name records'],
      bytes: [limits.bytes, 'bytes of note text'],
      events: [limits.events, 'stored events'],
    };
    for (const k of grew) {
      const [max, what] = limit[k];
      if (Number(others[k]) + after[k] > max) {
        throw new HttpError(
          403,
          'limit-exceeded',
          `this account has reached its limit of ${max} ${what}; nothing was changed`,
        );
      }
    }
  }

  /** Accepts the brain's pending name entries: each takes the next mutation number, in seq order. */
  private async stampNames(brainId: string, auth: string | null): Promise<{ crossed500: boolean }> {
    const where = `brain_id = $1 AND kind = 'name' AND mutation IS NULL AND reason IS NULL`;
    const { rows } = await this.tx.query(`SELECT count(*) AS n FROM events WHERE ${where}`, [
      brainId,
    ]);
    const n = Number((rows[0] as { n?: string } | undefined)?.n ?? 0);
    if (n === 0) return { crossed500: false };
    const last = await advanceMutationSeq(this.tx.asPool(), brainId, n);
    const base = last - n;
    await this.tx.query(
      `UPDATE events t SET mutation = $2 + u.rn, auth_client = $3
       FROM (SELECT seq, row_number() OVER (ORDER BY seq) AS rn FROM events WHERE ${where}) u
       WHERE t.brain_id = $1 AND t.seq = u.seq`,
      [brainId, base, auth],
    );
    return { crossed500: Math.floor(base / 500) !== Math.floor(last / 500) };
  }

  /**
   * Numbers every event and change record of the brain that has no mutation
   * number yet: events in seq order, then change records. (Name entries are
   * `stampNames`'; a rejected one is never numbered.)
   */
  private async stampEntries(
    brainId: string,
    auth: string | null,
  ): Promise<{ crossed500: boolean }> {
    const events = `brain_id = $1 AND kind <> 'name' AND mutation IS NULL`;
    const changes = `brain_id = $1 AND mutation IS NULL`;
    const { rows } = await this.tx.query(
      `SELECT (SELECT count(*) FROM events WHERE ${events}) AS e,
              (SELECT count(*) FROM changes WHERE ${changes}) AS c`,
      [brainId],
    );
    const e = Number((rows[0] as { e?: string } | undefined)?.e ?? 0);
    const c = Number((rows[0] as { c?: string } | undefined)?.c ?? 0);
    if (e + c === 0) return { crossed500: false };
    const last = await advanceMutationSeq(this.tx.asPool(), brainId, e + c);
    const base = last - (e + c);
    for (const [table, where, offset] of [
      ['events', events, base],
      ['changes', changes, base + e],
    ] as const) {
      await this.tx.query(
        `UPDATE ${table} t SET mutation = $2 + u.rn, auth_client = $3
         FROM (SELECT seq, row_number() OVER (ORDER BY seq) AS rn FROM ${table} WHERE ${where}) u
         WHERE t.brain_id = $1 AND t.seq = u.seq`,
        [brainId, offset, auth],
      );
    }
    return { crossed500: Math.floor(base / 500) !== Math.floor(last / 500) };
  }
}
