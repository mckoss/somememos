// The server's HTTP API, on web-standard `Request` and `Response`, so the
// SvelteKit app mounts it with one catch-all route (apps/web/src/routes/api)
// and tests call it directly. docs/server.md lists every route with its
// request and response shapes; this file is the reference for what each
// does. All JSON; every route but health needs `Authorization: Bearer
// <token>`, and every `/api/brains` route needs `X-Somememos-Protocol: 2`
// (refused with 426 `protocol-mismatch` before anything else is read).
//
//   GET    /api/health
//   GET    /api/brains                         → { brains: BrainInfo[] }
//   POST   /api/brains        { id, config? }  → 201 BrainInfo
//   GET    /api/brains/{b}                     → BrainInfo & { config, configRevision }
//   GET    /api/brains/{b}/config              → { revision, config }
//   PUT    /api/brains/{b}/config { baseRevision, config } → ConfigPutResult (409 config-conflict)
//   POST   /api/brains/{b}/sync   SyncRequest  → SyncResponse (409 config-changed when its configRevision is stale)
//   GET    /api/brains/{b}/names?since=        → NamesResponse
//   POST   /api/brains/{b}/changes BatchRequest → BatchResult (409: nothing applied)
//   GET    /api/brains/{b}/search?q=&mode=&limit=&since=&until=  → SearchResponse
//   GET    /api/brains/{b}/list?mode=&limit=                     → SearchResponse
//   GET    /api/brains/{b}/notes/{ref}?record=false              → NoteView (logs a read)
//   PUT    /api/brains/{b}/notes/{ref}  { text, baseHash?, asOf?, message? } → SaveResult (409 on conflict)
//   DELETE /api/brains/{b}/notes/{ref}?message=                  → DeleteResult
//   GET    /api/brains/{b}/notes/{ref}/history?limit=            → NoteHistory
//   GET    /api/brains/{b}/notes/{ref}/versions/{commit}         → PastVersion
//   GET    /api/brains/{b}/notes/{ref}/versions?hash=            → PastVersion (the latest with that hash)
//   POST   /api/brains/{b}/notes/{ref}/restore { commit, baseHash?, message? } → SaveResult
//   POST   /api/brains/{b}/move   { from, to, asOf?, message? } → MoveResult
//   GET    /api/brains/{b}/links?broken=                         → { links: LinkObjectView[] }
//   POST   /api/brains/{b}/links  { note, path, message? }       → LinkResult
//   POST   /api/brains/{b}/links/retarget { link, note, message? } → LinkResult
//   POST   /api/brains/{b}/links/delete { link, message? }       → LinkResult
//   GET    /api/brains/{b}/folders                               → { folders: FolderView[] }
//   GET    /api/brains/{b}/tree?folder=&depth=                   → TreeView
//   GET    /api/brains/{b}/guide?record=false                    → GuideView (logs a read of the instructions)
//   POST   /api/brains/{b}/folders/delete { folder, message? }   → { id, path }
//   GET    /api/brains/{b}/log?note=&op=&since=&until=&limit=&all=&q=  → { changes: ChangeView[] }
//   GET    /api/brains/{b}/status                                → EngineStatus
//   GET    /api/brains/{b}/titles                                → { notes: NoteTitle[] }
//   GET    /api/brains/{b}/dangling                              → { dangling: DanglingView[] }
//   GET    /api/brains/{b}/diary?date=                           → DiaryPath
//   POST   /api/brains/{b}/diary  { date? }                      → DiaryEntry
//   GET    /api/brains/{b}/blog                                  → BlogSettingsView
//   PUT    /api/brains/{b}/blog   BlogSettings                   → BlogSettingsView (409 slug-taken)
//   GET    /api/brains/{b}/blog/slug?slug=                       → { slug, available, taken, problem }
//   GET    /api/brains/{b}/blog/address?path=                    → { url } (null unless the blog is on and path is a post)
//
// Accounts mode (./auth-routes.ts) adds `/auth/…` (sign-in pages and device
// approval), `GET /api/auth/me`, `POST /api/auth/sign-out`,
// `POST /api/auth/device[/token]` and `/api/clients…`; there every request
// is authorized by a session cookie or a client token, brains are resolved
// within the account, and every record is bound to the authenticated client.
//
// `{ref}` is a note id (`n_…`) or a note path (`a/Name.md`, a link's path
// reaching its note). Text in these routes is **visible** text (links by
// name); the sync route alone carries the stored form. Every brain route
// answers with `X-Somememos-Mutation: <n>`, the brain's mutation number the
// response reflects, and every `namesRevision` in a body is that number: the
// names revision the text was rendered at, which a client passes back as
// `asOf`.
//
// The public blog pages themselves are not here: `App.blogs` (./blog.ts)
// serves their data and apps/web renders them under /blog.
//
// A request may name its client with `X-Somememos-Client: <client id>`: the
// server's engine records events, name entries and change records under it,
// and git commits are authored by it.
//
// In accounts mode a brain request may also name the account its copy is
// pinned to with `X-Somememos-Account: <account id>`; when the authenticated
// account is another one, it is refused with 403 `account-mismatch` before
// anything else is read (client security review: a copy never reaches an
// account someone else signed in as meanwhile). Single-user mode ignores it.
//
// Requests that log nothing (search, list, names, log, status, titles,
// dangling, links, folders, tree, history and versions, GET diary, a note read
// or the guide with `record=false`) run without the brain's lock on a read-only snapshot
// (`BrainService.readBrain`); everything else is serialized per brain
// (`BrainService.withBrain`).
//
// Every body, query string and path parameter is checked by a schema
// (./requests.ts and core's sync schemas) before a route does anything.
//
// Errors are `{ error: { code, message, path? } }` with a proper status.
// Cross-origin browser requests are refused: there are no CORS headers, and
// a request whose Origin is another host (in accounts mode, another origin:
// scheme, host and port) gets 403.

import { VERSION, engine as coreEngine, markdown, names, storage, sync } from '@somememos/core';
import { ensureMigrated, MIGRATIONS } from '@somememos/pg-store';
import pg from 'pg';
import { Accounts } from './accounts.js';
import {
  FailureLimiter,
  SESSION_COOKIE,
  WindowLimiter,
  accountsAuthorizer,
  siteCookie,
  tokenAuthorizer,
  type Authorizer,
  type Principal,
} from './auth.js';
import { messagePage } from './auth-pages.js';
import { AuthRoutes, sameOrigin, sameSite } from './auth-routes.js';
import { OidcClient } from './oidc.js';
import { PublicBlogs } from './blog.js';
import { parseBlogSettings, readBlogSettings, writeBlogSettings } from './blog-settings.js';
import { checkBlogSlug, postAddress } from './blog-owner.js';
import { BatchRejected, applyBatch, parseBatch } from './batch.js';
import {
  type AtMutation,
  BrainError,
  BrainService,
  CLIENT_ID,
  type RequestOptions,
  type BrainContext,
} from './brains.js';
import {
  type AuthMode,
  DEFAULT_LIMITS,
  DEFAULT_SESSION_MAX_DAYS,
  loadServerConfig,
  type ServerConfig,
} from './config.js';
import { ENGINE_ERROR_STATUS, HttpError } from './errors.js';
import { noteHistory, pastVersion } from './history.js';
import {
  isExcludedEntry,
  isExcludedObject,
  isExcludedRef,
  subtreePathProblem,
  wireName,
} from './server-names.js';
import { parseSyncRequest, runSync } from './sync.js';
import { SMALL_BODY, body, errorResponse, json, readJson } from './respond.js';
import {
  AddressQuery,
  ClientQuery,
  CommitIdSchema,
  CreateBrainBody,
  DeleteQuery,
  DiaryBody,
  DiaryQuery,
  FolderDeleteBody,
  HistoryQuery,
  LinkCreateBody,
  LinkDeleteBody,
  LinkRetargetBody,
  LinksQuery,
  TreeQuery,
  ListQuery,
  LogQuery,
  MoveBody,
  NamesQuery,
  ReadQuery,
  RestoreBody,
  SaveNoteBody,
  SearchQuery,
  SlugQuery,
  VersionQuery,
  parseQuery,
  parseRequest,
} from './requests.js';
import {
  checkSyncConfigRevision,
  parseConfigPut,
  putSharedConfig,
  readSharedConfig,
} from './config-sync.js';

export interface RequestInfo {
  /** The client's address, for rate limiting failed attempts. */
  readonly clientAddress?: string;
}

export interface App {
  handle(request: Request, info?: RequestInfo): Promise<Response>;
  /** Validates, connects and migrates; logs and keeps serving (503) on failure. */
  start(): Promise<void>;
  close(): Promise<void>;
  readonly service: BrainService | null;
  /** The public blogs (./blog.ts), when there is a database. */
  readonly blogs: PublicBlogs | null;
}

export interface AppOptions {
  /** A valid config, or the problems found in it (the API then answers 503). */
  readonly config: ServerConfig | { readonly problems: readonly string[] };
  /** Defaults to a pool on `config.databaseUrl`. */
  readonly pool?: pg.Pool;
  /** Defaults to the token authorizer over `config.tokens`. */
  readonly authorizer?: Authorizer;
  readonly limiter?: FailureLimiter;
  readonly now?: () => number;
  /** Passed to the brain service (tests). */
  readonly beforeDatabaseCommit?: (brainId: string) => void | Promise<void>;
  /** Where to log; default `console`. */
  readonly log?: Pick<Console, 'error' | 'info' | 'warn'>;
}

/** How long a browser keeps to https for this site once told (one year). */
export const HSTS_SECONDS = 365 * 24 * 3600;

/** The header every brain route answers with: the mutation number the response reflects. */
export const MUTATION_HEADER = 'X-Somememos-Mutation';

/** The header a brain request names the account its copy is pinned to with (accounts mode). */
export const ACCOUNT_HEADER = 'X-Somememos-Account';

function decodeSegments(segments: readonly string[]): string[] {
  try {
    return segments.map((s) => decodeURIComponent(s));
  } catch {
    throw new HttpError(400, 'invalid-path', 'the URL is not correctly percent-encoded');
  }
}

/** A note from the URL: an id, or a path checked as sync checks it (no `..`, no dot folders, …). */
function noteRef(segments: readonly string[]): string {
  if (segments.length === 1 && names.isNoteId(segments[0] as string)) return segments[0] as string;
  return parseRequest(
    sync.NotePathSchema,
    segments.join('/'),
    () => [400, 'invalid-path'],
    'the note path',
  );
}

/** `value` with its `namesRevision` (if it has one) set to the server's mutation number. */
function atMutation<T>(value: T, mutation: number): T {
  if (value !== null && typeof value === 'object' && 'namesRevision' in value) {
    return { ...value, namesRevision: mutation };
  }
  return value;
}

/** True when `origin` names the host of `url` (a single-user server's same-site check). */
function sameHost(origin: string, url: URL): boolean {
  try {
    return new URL(origin).host === url.host;
  } catch {
    return false; // "null" (a sandboxed page or file) or garbage
  }
}

/** Removes `undefined` entries, for options objects under `exactOptionalPropertyTypes`. */
function defined<T extends object>(value: T): { [K in keyof T]: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(value).filter(([, x]) => x !== undefined)) as {
    [K in keyof T]: Exclude<T[K], undefined>;
  };
}

/** Creates the API from a config (see `createAppFromEnv` for the usual way). */
export function createApp(options: AppOptions): App {
  const log = options.log ?? console;
  const problems = 'problems' in options.config ? options.config.problems : null;
  const config = 'problems' in options.config ? null : options.config;
  const pool =
    options.pool ??
    (config?.databaseUrl ? new pg.Pool({ connectionString: config.databaseUrl, max: 10 }) : null);
  pool?.on('error', (error) => log.error(`somememos: database connection error: ${error.message}`));
  const mode: AuthMode = config?.mode ?? 'single';
  const limits = config?.limits ?? DEFAULT_LIMITS;
  const clock = options.now ?? storage.unixNow;
  const service =
    pool && config?.dataDir
      ? new BrainService({
          pool,
          dataDir: config.dataDir,
          log,
          ...(mode === 'accounts' ? { limits } : {}),
          ...(options.now ? { now: options.now } : {}),
          ...(options.beforeDatabaseCommit
            ? { beforeDatabaseCommit: options.beforeDatabaseCommit }
            : {}),
        })
      : null;
  const blogs = service
    ? new PublicBlogs({ pool: service.pool, repoDir: (id) => service.repoDir(id) })
    : null;
  const accounts =
    mode === 'accounts' && service
      ? new Accounts({
          pool: service.pool,
          now: clock,
          sessionMaxSeconds: (config?.sessionMaxDays ?? DEFAULT_SESSION_MAX_DAYS) * 86400,
        })
      : null;
  const oidc = mode === 'accounts' && config?.oidc ? new OidcClient(config.oidc) : null;
  const authorizer =
    options.authorizer ??
    (accounts
      ? accountsAuthorizer(accounts, config?.allowedEmails ?? null)
      : config
        ? tokenAuthorizer(config.tokens)
        : null);
  const limiter = options.limiter ?? new FailureLimiter();
  const pageSize = config?.pageSize ?? 2000;
  const requestLimiter = new WindowLimiter(limits.requestsPerMinute);
  const authRoutes = new AuthRoutes({
    mode,
    accounts,
    oidc,
    service,
    authorizer,
    allowedEmails: config?.allowedEmails ?? null,
    ownerEmail: config?.ownerEmail ?? null,
    authLimiter: new WindowLimiter(limits.authRequestsPerMinute),
    guessLimiter: new WindowLimiter(10, { windowMs: 10 * 60_000 }),
    failures: limiter,
    now: clock,
    log,
  });

  const unavailable = (): Response | null => {
    if (problems) {
      return errorResponse(
        503,
        'server-misconfigured',
        `the server's configuration is invalid: ${problems.join('; ')}`,
      );
    }
    if (!service) {
      return errorResponse(
        503,
        'no-database',
        'this server has no database (DATABASE_URL is not set), so it offers no API; the web app works on its own',
      );
    }
    return null;
  };

  const health = async (): Promise<Response> => {
    const body: Record<string, unknown> = {
      version: VERSION,
      protocol: sync.SYNC_PROTOCOL_VERSION,
    };
    if (problems) {
      return json(503, { ...body, status: 'misconfigured', problems });
    }
    if (!pool) {
      return json(200, { ...body, status: 'ok', database: { configured: false } });
    }
    try {
      const { rows } = await pool.query<{ v: number | null }>(
        `SELECT max(version) AS v FROM schema_migrations`,
      );
      const current = rows[0]?.v ?? 0;
      const expected = Math.max(...MIGRATIONS.map((m) => m.version));
      const ok = current === expected;
      return json(ok ? 200 : 503, {
        ...body,
        status: ok ? 'ok' : 'migrations-pending',
        database: { configured: true, connected: true, migration: { current, expected } },
        // How requests are authorized: the environment token, or accounts (no secrets).
        auth: { mode },
      });
    } catch (error) {
      const code = (error as { code?: string }).code;
      const missing = code === '42P01'; // schema_migrations does not exist yet
      return json(503, {
        ...body,
        status: missing ? 'migrations-pending' : 'database-unreachable',
        database: {
          configured: true,
          connected: missing,
          ...(missing
            ? { migration: { current: 0, expected: Math.max(...MIGRATIONS.map((m) => m.version)) } }
            : { error: 'cannot reach the database' }),
        },
      });
    }
  };

  const route = async (
    request: Request,
    segments: string[],
    principal: Principal,
  ): Promise<Response> => {
    const svc = service as BrainService;
    const owner = principal.userId;
    const method = request.method;
    const url = new URL(request.url);
    const params = url.searchParams;
    // Accounts mode: the authenticated client, which every record of this request is bound to.
    const authClient = principal.client;
    const account = principal.account;

    if (segments.length === 1) {
      if (method === 'GET') return json(200, { brains: await svc.list(owner) });
      if (method === 'POST') {
        const { id, config } = await body(request, CreateBrainBody);
        return json(201, await svc.create(owner, id, config));
      }
      throw new HttpError(405, 'method-not-allowed', 'use GET or POST');
    }

    const brainId = segments[1] as string;
    const rest = segments.slice(2);
    const clientHeader = request.headers.get('x-somememos-client');
    if (clientHeader !== null && !CLIENT_ID.test(clientHeader)) {
      throw new HttpError(400, 'invalid-argument', 'X-Somememos-Client must be a client id');
    }
    const clientId = clientHeader ?? undefined;
    /** Binds the copy ids a request names to its authenticated client (403 `client-mismatch`). */
    const bind = async (ids: Iterable<string>) => {
      if (accounts && account && authClient) await accounts.bindCopies(account.id, authClient, ids);
    };
    const brainOptions: RequestOptions = {
      ...(clientId ? { clientId } : {}),
      ...(authClient ? { authClient: authClient.id } : {}),
    };
    let bound = false;
    const bindHeader = async () => {
      if (!bound && clientId !== undefined) await bind([clientId]);
      bound = true;
    };
    const withBrain = async <T>(fn: (ctx: BrainContext) => Promise<T>): Promise<AtMutation<T>> => {
      await bindHeader();
      return svc.withBrainAt(owner, brainId, brainOptions, fn);
    };
    // A pure read that logs nothing: no brain lock, no repository check (brains.ts).
    const readBrain = async <T>(
      fn: (ctx: BrainContext) => Promise<T>,
      extra: RequestOptions = {},
    ): Promise<AtMutation<T>> => {
      await bindHeader();
      return svc.readBrainAt(owner, brainId, { ...brainOptions, ...extra }, fn);
    };
    /** Who made each change (accounts mode): the authenticated client's id and current name. */
    const attribution = async (ids: readonly (string | null)[]) => {
      const names =
        account && accounts
          ? await accounts.clientNames(
              account.id,
              ids.filter((i): i is string => i !== null),
            )
          : new Map<string, string>();
      return (id: string | null) => (id === null ? null : { id, name: names.get(id) ?? null });
    };
    /** A JSON answer from a brain request: its mutation in the header and in `namesRevision`. */
    const answer = <T>(done: AtMutation<T>, status?: number | ((result: T) => number)) =>
      json(
        typeof status === 'function' ? status(done.result) : (status ?? 200),
        atMutation(done.result, done.mutation),
        { [MUTATION_HEADER.toLowerCase()]: String(done.mutation) },
      );
    const conflictStatus = (r: { status: string }) => (r.status === 'conflict' ? 409 : 200);
    const allow = (...methods: string[]) => {
      if (!methods.includes(method)) {
        throw new HttpError(405, 'method-not-allowed', `use ${methods.join(' or ')}`, {
          allow: methods.join(', '),
        });
      }
    };

    if (rest.length === 0) {
      allow('GET');
      return json(200, await svc.get(owner, brainId));
    }
    const [action, ...tail] = rest as [string, ...string[]];

    if (action === 'sync' && tail.length === 0) {
      allow('POST');
      const parsed = parseSyncRequest(
        await readJson(request, sync.SYNC_LIMITS.maxRequestBytes),
        clock(),
      );
      // Every client the request writes under must be the authenticated one's:
      // the header's and the request's at once, the records' in the brain's
      // transaction (only those it does not hold yet; ./sync.ts).
      bound = true;
      await bind([
        ...(clientId !== undefined ? [clientId] : []),
        ...(parsed.client !== undefined ? [parsed.client] : []),
      ]);
      return answer(
        await withBrain(async (ctx) => {
          await checkSyncConfigRevision(ctx, parsed.configRevision);
          return runSync(
            ctx,
            parsed,
            pageSize,
            authClient ? { bindClients: true, defaultClient: authClient.id, bind } : {},
          );
        }),
      );
    }

    if (action === 'names' && tail.length === 0) {
      // The remote CLI's copy of the name table (PLAN.md section 4).
      allow('GET');
      const since = parseQuery(NamesQuery, params).since ?? 0;
      return answer(
        await readBrain(async (ctx): Promise<sync.NamesResponse> => {
          const mutation = await ctx.counter();
          if (since > mutation) {
            throw new HttpError(
              409,
              'since-ahead',
              `since (${since}) is ahead of this brain's mutation counter (${mutation})`,
            );
          }
          const { table } = await ctx.names();
          const classifier = markdown.createRoleClassifier(ctx.config.roles);
          const entries = await ctx.stores.events.names({
            afterMutation: since,
            throughMutation: mutation,
          });
          return {
            protocol: sync.SYNC_PROTOCOL_VERSION,
            mutation,
            names: entries.filter((e) => !isExcludedEntry(classifier, table, e)).map(wireName),
          };
        }),
      );
    }

    if (action === 'changes' && tail.length === 0) {
      // One change set of writes, deletes and moves, all or none (./batch.ts).
      allow('POST');
      const batch = parseBatch(await readJson(request, sync.SYNC_LIMITS.maxRequestBytes));
      try {
        const done = await withBrain((ctx) => applyBatch(ctx, batch));
        const result =
          done.result.status === 'saved'
            ? { ...done.result, mutation: done.mutation }
            : { ...done.result, mutation: done.mutation };
        return answer({ result, mutation: done.mutation }, conflictStatus);
      } catch (error) {
        if (!(error instanceof BatchRejected)) throw error;
        const { mutation } = await svc.get(owner, brainId);
        return answer({ result: { ...error.result, mutation }, mutation }, 409);
      }
    }

    if (action === 'config' && tail.length === 0) {
      // The brain's shared config (./config-sync.ts).
      allow('GET', 'PUT');
      if (method === 'GET') return answer(await readBrain((ctx) => readSharedConfig(ctx)));
      const put = parseConfigPut(await readJson(request, SMALL_BODY));
      return answer(await withBrain((ctx) => putSharedConfig(ctx, put)));
    }

    if (action === 'blog' && tail.length === 1 && (tail[0] === 'slug' || tail[0] === 'address')) {
      // The owner's slug check and a post's public address (./blog-owner.ts).
      allow('GET');
      const key = await svc.keyOf(owner, brainId);
      if (tail[0] === 'slug') {
        const { slug } = parseQuery(SlugQuery, params);
        return json(200, await checkBlogSlug(svc.pool, key, slug));
      }
      const { path } = parseQuery(AddressQuery, params);
      return json(200, await postAddress(svc.pool, key, path));
    }

    if (action === 'blog' && tail.length === 0) {
      // The brain's blog settings (./blog-settings.ts); the owner only.
      allow('GET', 'PUT');
      const key = await svc.keyOf(owner, brainId);
      if (method === 'GET') return json(200, await readBlogSettings(svc.pool, key));
      const settings = parseBlogSettings(await readJson(request, SMALL_BODY));
      return json(200, await writeBlogSettings(svc.pool, key, settings, clock()));
    }

    if (action === 'notes' && tail.length > 0) {
      const decoded = decodeSegments(tail);
      const last = decoded.at(-1) as string;
      // .../{ref}/history, .../{ref}/versions[/{commit}], .../{ref}/restore
      if (last === 'history' && decoded.length > 1) {
        allow('GET');
        const ref = noteRef(decoded.slice(0, -1));
        const { limit } = parseQuery(HistoryQuery, params);
        const { client: only } = parseQuery(ClientQuery, params);
        return answer(
          await readBrain(async (ctx) => {
            const id = await noteIdOf(ctx, ref);
            const history = await noteHistory(ctx, id, limit);
            if (!accounts) return history;
            // Accounts mode: who made each version and name change, and the filter by client.
            const rows = await ctx.query<{ mutation: string; auth_client: string | null }>(
              `SELECT mutation, auth_client FROM note_versions WHERE brain_id = $1 AND note = $2
               UNION ALL
               SELECT mutation, auth_client FROM events WHERE brain_id = $1 AND kind = 'name' AND item = $2
                 AND mutation IS NOT NULL`,
              [ctx.brainId, id],
            );
            const byMutation = new Map(rows.map((r) => [Number(r.mutation), r.auth_client]));
            const of = await attribution([...byMutation.values()]);
            const keep = (m: number) => only === undefined || byMutation.get(m) === only;
            return {
              ...history,
              versions: history.versions
                .filter((v) => keep(v.mutation))
                .map((v) => ({ ...v, by: of(byMutation.get(v.mutation) ?? null) })),
              names: history.names
                .filter((n) => keep(n.mutation))
                .map((n) => ({ ...n, by: of(byMutation.get(n.mutation) ?? null) })),
            };
          }),
        );
      }
      if (decoded.length > 2 && decoded.at(-2) === 'versions') {
        allow('GET');
        const ref = noteRef(decoded.slice(0, -2));
        const commit = parseRequest(
          CommitIdSchema,
          last,
          () => [400, 'invalid-argument'],
          'the commit',
        );
        return answer(
          await readBrain(async (ctx) => pastVersion(ctx, await noteIdOf(ctx, ref), commit)),
        );
      }
      if (last === 'versions' && decoded.length > 1) {
        allow('GET');
        const ref = noteRef(decoded.slice(0, -1));
        const { hash } = parseQuery(VersionQuery, params);
        return answer(
          await readBrain(async (ctx) => {
            const id = await noteIdOf(ctx, ref);
            const rows = await ctx.query<{ commit: string }>(
              `SELECT commit FROM note_versions WHERE brain_id = $1 AND note = $2 AND hash = $3
               ORDER BY mutation DESC LIMIT 1`,
              [ctx.brainId, id, hash],
            );
            if (!rows[0])
              throw new HttpError(404, 'not-found', 'no version of that note has that hash');
            return pastVersion(ctx, id, rows[0].commit);
          }),
        );
      }
      if (last === 'restore' && decoded.length > 1) {
        allow('POST');
        const ref = noteRef(decoded.slice(0, -1));
        const { commit, baseHash, message } = await body(request, RestoreBody);
        return answer(
          await withBrain(async (ctx) => {
            const id = await noteIdOf(ctx, ref);
            const past = await pastVersion(ctx, id, commit);
            // A deleted note comes back at its last path (else where that version had it), keeping its id.
            const { table } = await ctx.names();
            let placeAt: string | undefined;
            if (table.path(id) === null) {
              const { names: changes } = await noteHistory(ctx, id, 1000);
              placeAt = changes.find((c) => c.path !== null)?.path ?? past.path ?? undefined;
            }
            const opts = {
              ...(baseHash !== undefined ? { baseHash } : {}),
              ...(placeAt !== undefined ? { placeAt } : {}),
              message: message ?? `restore to the version of ${past.commit.slice(0, 12)}`,
            };
            // A version 1 version is visible text: read it back at the current names.
            return past.stored !== null
              ? ctx.engine.saveStored(id, past.stored, opts)
              : ctx.engine.saveNote(id, past.text, opts);
          }),
          conflictStatus,
        );
      }
      const ref = noteRef(decoded);
      if (method === 'GET') {
        const { record } = parseQuery(ReadQuery, params);
        // A read that logs nothing needs no lock; one that logs a read event does.
        const run = record === false ? readBrain : withBrain;
        return answer(
          await run((ctx) => ctx.engine.readNote(ref, record === undefined ? {} : { record })),
        );
      }
      if (method === 'PUT') {
        const { text, baseHash, asOf, message } = await body(request, SaveNoteBody);
        return answer(
          await withBrain(async (ctx) =>
            ctx.engine.saveNote(ref, text, {
              ...(baseHash !== undefined ? { baseHash } : {}),
              ...(asOf !== undefined ? { asOf: await ctx.revisionAt(asOf) } : {}),
              ...(message != null ? { message } : {}),
            }),
          ),
          conflictStatus,
        );
      }
      if (method === 'DELETE') {
        const { message } = parseQuery(DeleteQuery, params);
        return answer(
          await withBrain((ctx) =>
            ctx.engine.deleteNote(ref, message !== undefined ? { message } : {}),
          ),
        );
      }
      throw new HttpError(405, 'method-not-allowed', 'use GET, PUT or DELETE', {
        allow: 'GET, PUT, DELETE',
      });
    }

    if (action === 'links') {
      if (tail.length === 0 && method === 'GET') {
        const { broken } = parseQuery(LinksQuery, params);
        return answer(
          await readBrain(async (ctx) => ({
            links: await visibleLinks(
              ctx,
              await (broken ? ctx.engine.brokenLinks() : ctx.engine.links()),
            ),
          })),
        );
      }
      if (tail.length === 0) {
        allow('GET', 'POST');
        const { note, path, message } = await body(request, LinkCreateBody);
        return answer(
          await withBrain((ctx) => ctx.engine.createLink(note, path, defined({ message }))),
        );
      }
      if (tail.length === 1 && tail[0] === 'retarget') {
        allow('POST');
        const { link, note, message } = await body(request, LinkRetargetBody);
        return answer(
          await withBrain((ctx) => ctx.engine.retargetLink(link, note, defined({ message }))),
        );
      }
      if (tail.length === 1 && tail[0] === 'delete') {
        allow('POST');
        const { link, message } = await body(request, LinkDeleteBody);
        return answer(await withBrain((ctx) => ctx.engine.deleteLink(link, defined({ message }))));
      }
      throw new HttpError(404, 'not-found', 'no such route');
    }

    if (action === 'folders') {
      if (tail.length === 0) {
        allow('GET');
        return answer(
          await readBrain(async (ctx) => ({
            folders: await visibleFolders(ctx, await ctx.engine.folders()),
          })),
        );
      }
      if (tail.length === 1 && tail[0] === 'delete') {
        allow('POST');
        const { folder, message } = await body(request, FolderDeleteBody);
        return answer(
          await withBrain((ctx) => ctx.engine.deleteFolder(folder, defined({ message }))),
        );
      }
      throw new HttpError(404, 'not-found', 'no such route');
    }

    // The outline (Browse, `somememos tree`). The engine leaves excluded
    // folders, their notes and links into them out before counting.
    if (action === 'tree' && tail.length === 0) {
      allow('GET');
      const { folder, depth } = parseQuery(TreeQuery, params);
      return answer(await readBrain((ctx) => ctx.engine.tree(defined({ folder, depth }))));
    }

    // Guidance for agents (`somememos guide`). The engine leaves excluded
    // notes out; reading the instructions logs a read, as a note read does.
    if (action === 'guide' && tail.length === 0) {
      allow('GET');
      const { record } = parseQuery(ReadQuery, params);
      const run = record === false ? readBrain : withBrain;
      return answer(await run((ctx) => ctx.engine.guide(record === undefined ? {} : { record })));
    }

    if (tail.length > 0) throw new HttpError(404, 'not-found', 'no such route');
    switch (action) {
      case 'search': {
        allow('GET');
        const { q, mode, limit, since, until } = parseQuery(SearchQuery, params);
        return answer(
          await readBrain((ctx) => ctx.engine.search(q, defined({ mode, limit, since, until }))),
        );
      }
      case 'list': {
        allow('GET');
        const { mode, limit } = parseQuery(ListQuery, params);
        return answer(await readBrain((ctx) => ctx.engine.list(mode ?? 'hot', defined({ limit }))));
      }
      case 'move': {
        allow('POST');
        const { from, to, asOf, message } = await body(request, MoveBody);
        movePathCheck(to);
        return answer(
          await withBrain(async (ctx) => {
            await movedSubtreeCheck(ctx, from, to);
            return ctx.engine.move(from, to, {
              ...(asOf !== undefined ? { asOf: await ctx.revisionAt(asOf) } : {}),
              ...(message != null ? { message } : {}),
            });
          }),
        );
      }
      case 'log': {
        allow('GET');
        const { note, op, since, until, limit, all, q: query } = parseQuery(LogQuery, params);
        const { client: only } = parseQuery(ClientQuery, params);
        if (!accounts) {
          return answer(
            await readBrain(async (ctx) => ({
              changes: await ctx.engine.log(defined({ note, op, query, since, until, limit, all })),
            })),
          );
        }
        // Accounts mode: each change says which client made it, and `client` filters by it.
        return answer(
          await readBrain(
            async (ctx) => {
              const changes = await ctx.engine.log(
                defined({ note, op, query, since, until, limit, all }),
              );
              const rows = changes.length
                ? await ctx.query<{ id: string; auth_client: string | null }>(
                    'SELECT id, auth_client FROM changes WHERE brain_id = $1 AND id = ANY($2::text[])',
                    [ctx.brainId, changes.map((c) => c.id)],
                  )
                : [];
              const byId = new Map(rows.map((r) => [r.id, r.auth_client]));
              const of = await attribution([...byId.values()]);
              return { changes: changes.map((c) => ({ ...c, by: of(byId.get(c.id) ?? null) })) };
            },
            only !== undefined ? { changesBy: only } : {},
          ),
        );
      }
      case 'status':
        allow('GET');
        return answer(
          await readBrain(async (ctx) => {
            const status = await ctx.engine.status();
            const mutation = await ctx.counter();
            return { ...status, names: { ...status.names, revision: mutation } };
          }),
        );
      case 'titles':
        allow('GET');
        return answer(await readBrain(async (ctx) => ({ notes: await ctx.engine.noteTitles() })));
      case 'dangling':
        allow('GET');
        return answer(
          await readBrain(async (ctx) => ({ dangling: await ctx.engine.danglingLinks() })),
        );
      case 'diary': {
        const date =
          method === 'POST'
            ? ((await body(request, DiaryBody)).date ?? undefined)
            : parseQuery(DiaryQuery, params).date;
        if (method === 'GET') return answer(await readBrain((ctx) => ctx.engine.diaryPath(date)));
        allow('POST');
        // The server records every file it writes: the new entry gets a change record.
        return answer(
          await withBrain((ctx) => ctx.engine.ensureDiary(date, { uncommitted: true })),
        );
      }
      default:
        throw new HttpError(404, 'not-found', 'no such route');
    }
  };

  const handleRequest = async (request: Request, info: RequestInfo = {}): Promise<Response> => {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return errorResponse(400, 'invalid-request', 'bad URL');
    }
    const raw = url.pathname.replace(/\/+$/, '').split('/').slice(1); // ['api', ...]
    // Sign-in pages (accounts mode): HTML and redirects, with their own checks.
    if (raw[0] === 'auth') {
      if (unavailable()) {
        return messagePage(503, 'Sign-in is unavailable', 'This server has no working database.');
      }
      return authRoutes.page(request, raw.slice(1), info.clientAddress ?? 'unknown');
    }
    if (raw[0] !== 'api') return errorResponse(404, 'not-found', 'no such route');
    const segments = raw.slice(1);
    const address = info.clientAddress ?? 'unknown';

    /**
     * The request's principal: failed credentials are counted and throttled
     * per address; in accounts mode each account is rate-limited, and a
     * cookie-authenticated request that changes state must come from this
     * site. `optional`: a request with no credential at all answers null.
     */
    const authenticate = async (optional: boolean): Promise<Principal | null> => {
      const presented =
        request.headers.has('authorization') ||
        (mode === 'accounts' && siteCookie(request, SESSION_COOKIE) !== null);
      if (optional && !presented) return null;
      const admission = limiter.admit(address);
      if (admission.kind === 'refuse') {
        throw new HttpError(429, 'too-many-attempts', 'too many failed attempts; try again later', {
          'retry-after': String(admission.retryAfter),
        });
      }
      // A throttled address waits for its turn before its token is compared,
      // so it learns nothing sooner by giving up on a slow answer.
      if (admission.delayMs > 0) await new Promise((r) => setTimeout(r, admission.delayMs));
      const principal = await (authorizer as Authorizer).authorize(request, info);
      if (!principal) {
        limiter.fail(address);
        if (limiter.throttled(address)) {
          throw new HttpError(
            429,
            'too-many-attempts',
            'too many failed attempts; try again later',
            {
              'retry-after': String(limiter.retryAfter()),
            },
          );
        }
        if (optional) return null;
        throw new HttpError(
          401,
          'unauthorized',
          mode === 'accounts'
            ? 'sign in, or send a valid client token as a bearer token'
            : 'a valid bearer token is required',
          { 'www-authenticate': 'Bearer realm="somememos"' },
        );
      }
      if (principal.via !== undefined) {
        const wait = requestLimiter.take(principal.userId);
        if (wait > 0) {
          throw new HttpError(
            429,
            'rate-limited',
            'too many requests for this account; slow down',
            {
              'retry-after': String(wait),
            },
          );
        }
        const safe = request.method === 'GET' || request.method === 'HEAD';
        if (principal.via === 'session' && !safe && !sameSite(request)) {
          throw new HttpError(403, 'cross-origin', 'cross-origin requests are not allowed');
        }
      }
      return principal;
    };
    try {
      // Same origin only: browsers on other origins get no CORS headers, and
      // a cross-origin request that would not need a preflight is refused here.
      // Accounts mode compares the whole origin (scheme, host and port); a
      // single-user server, as before, the host.
      const origin = request.headers.get('origin');
      if (
        origin !== null &&
        !(mode === 'accounts' ? sameOrigin(origin, url) : sameHost(origin, url))
      ) {
        throw new HttpError(403, 'cross-origin', 'cross-origin requests are not allowed');
      }
      if (request.method === 'OPTIONS') {
        throw new HttpError(405, 'method-not-allowed', 'cross-origin requests are not allowed');
      }

      if (segments.length === 1 && segments[0] === 'health') {
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          throw new HttpError(405, 'method-not-allowed', 'use GET', { allow: 'GET' });
        }
        return await health();
      }
      if (segments[0] === 'auth' || segments[0] === 'clients') {
        // Sign-in state, device approval and clients (./auth-routes.ts): no protocol header.
        const down = unavailable();
        if (down) return down;
        return await authRoutes.api(request, segments, address, authenticate);
      }
      if (segments[0] !== 'brains') throw new HttpError(404, 'not-found', 'no such route');

      // Protocol 2 only, refused plainly before anything else is read (an
      // older client must not be half understood).
      const problem = sync.protocolProblem(request.headers.get(sync.PROTOCOL_HEADER));
      if (problem !== null) throw new HttpError(426, sync.PROTOCOL_MISMATCH, problem);

      const down = unavailable();
      if (down) return down;

      const principal = (await authenticate(false)) as Principal;
      const pinned = request.headers.get(ACCOUNT_HEADER);
      if (mode === 'accounts' && pinned !== null && pinned !== principal.account?.id) {
        throw new HttpError(
          403,
          'account-mismatch',
          'this copy belongs to another account than the one signed in; nothing was read or changed',
        );
      }
      return await route(
        request,
        decodeSegments(segments.slice(0, 2)).concat(segments.slice(2)),
        principal,
      );
    } catch (error) {
      if (error instanceof HttpError) {
        return errorResponse(error.status, error.code, error.message, error.extra, error.headers);
      }
      if (error instanceof BrainError)
        return errorResponse(error.status, error.code, error.message);
      if (error instanceof coreEngine.EngineError) {
        const status = ENGINE_ERROR_STATUS[error.code] ?? 400;
        return errorResponse(
          status,
          error.code,
          error.message,
          error.path !== null ? { path: error.path } : {},
        );
      }
      log.error(
        `somememos: ${request.method} ${url.pathname.split('/').slice(0, 4).join('/')} failed: ${(error as Error)?.stack ?? String(error)}`,
      );
      return errorResponse(500, 'internal', 'the server failed to handle this request');
    }
  };

  /**
   * Accounts mode over https: every answer says to use https only from now
   * on (`Strict-Transport-Security`), so a later plain-http request, which
   * could plant a cookie, is never made. Not for subdomains: they are not
   * this server's to promise.
   */
  const handle = async (request: Request, info: RequestInfo = {}): Promise<Response> => {
    const response = await handleRequest(request, info);
    if (mode === 'accounts' && request.url.startsWith('https:')) {
      try {
        response.headers.set('strict-transport-security', `max-age=${HSTS_SECONDS}`);
      } catch {
        // Immutable headers: left as they are.
      }
    }
    return response;
  };

  return {
    handle,
    service,
    blogs,
    async start() {
      if (problems) {
        log.error(
          `somememos: the server configuration is invalid, so the API answers 503:\n  - ${problems.join('\n  - ')}`,
        );
        return;
      }
      if (!service) {
        log.info('somememos: DATABASE_URL is not set; serving the web app without an API');
        return;
      }
      try {
        for (const warning of config?.warnings ?? []) log.warn(`somememos: ${warning}`);
        await service.migrate();
        await ensureMigrated(service.pool);
        log.info(
          mode === 'accounts'
            ? `somememos: accounts mode: people sign in with Google; SOMEMEMOS_TOKEN is not accepted`
            : 'somememos: single-user mode: requests need SOMEMEMOS_TOKEN',
        );
        log.info(`somememos ${VERSION}: database ready`);
      } catch (error) {
        log.error(`somememos: could not prepare the database: ${(error as Error).message}`);
      }
    },
    async close() {
      if (pool && !options.pool) await pool.end();
    },
  };
}

/**
 * Refuses a move's target no sync could carry (`sync.syncPathProblem` for a
 * note or link path, `sync.folderPathProblem` for a folder's): the engine
 * checks names, the server also checks the whole path.
 */
function movePathCheck(to: string): void {
  const problem = markdown.isMarkdownPath(to)
    ? sync.syncPathProblem(to)
    : sync.folderPathProblem(to);
  if (problem !== null) throw new HttpError(400, 'invalid-path', `to: ${problem}`);
}

/** A folder move whose contents would get paths no client can hold is refused (400). */
async function movedSubtreeCheck(ctx: BrainContext, from: string, to: string): Promise<void> {
  const { table } = await ctx.names();
  const id = names.isObjectId(from)
    ? table.resolveAlias(from)
    : table.lookup(from.replace(/\/+$/, ''));
  if (id === undefined || table.get(id)?.object !== 'folder') return;
  const problem = subtreePathProblem(table, id, to.replace(/\/+$/, ''));
  if (problem !== null) throw new HttpError(400, 'invalid-path', `to: ${problem}`);
}

/**
 * The note `ref` names, for routes that read git and the version table
 * directly (history, versions, restore), with the engine's checks: an
 * excluded note is refused without being named, a path with no role or
 * that names nothing is not found. An id stays valid after its note was
 * deleted (its history is still there).
 */
async function noteIdOf(ctx: BrainContext, ref: string): Promise<string> {
  const { table } = await ctx.names();
  const classifier = markdown.createRoleClassifier(ctx.config.roles);
  const excluded = () =>
    new coreEngine.EngineError('excluded', 'that path is excluded from somememos', null);
  if (names.isNoteId(ref)) {
    const id = table.resolveAlias(ref);
    const entry = table.get(id);
    if (!entry || entry.object !== 'note') {
      throw new coreEngine.EngineError('not-found', 'no note with that id', ref);
    }
    if (isExcludedObject(classifier, table, id)) throw excluded();
    return id;
  }
  const role = classifier.classify(ref)?.role;
  if (role === 'excluded') throw excluded();
  if (role === undefined) {
    throw new coreEngine.EngineError(
      'not-found',
      "that path has no role in this brain's config",
      null,
    );
  }
  const id = table.lookupNote(ref);
  if (id === undefined) throw new coreEngine.EngineError('not-found', `no note at ${ref}`, ref);
  // A link (a second name) leads to its note: an excluded note stays refused.
  if (isExcludedRef(classifier, table, id)) throw excluded();
  return id;
}

/** The links and folders a request may see: none in excluded territory, and no link into it. */
async function visibleLinks(
  ctx: BrainContext,
  links: readonly coreEngine.LinkObjectView[],
): Promise<coreEngine.LinkObjectView[]> {
  const { table } = await ctx.names();
  const classifier = markdown.createRoleClassifier(ctx.config.roles);
  return links.filter((l) => !isExcludedRef(classifier, table, l.id));
}

async function visibleFolders(
  ctx: BrainContext,
  folders: readonly coreEngine.FolderView[],
): Promise<coreEngine.FolderView[]> {
  const { table } = await ctx.names();
  const classifier = markdown.createRoleClassifier(ctx.config.roles);
  return folders
    .filter((f) => !isExcludedObject(classifier, table, f.id))
    .map((f) => {
      // Counts that would reveal what an excluded child folder holds are of visible children only.
      const children = table.children(f.id).filter((c) => !isExcludedRef(classifier, table, c.id));
      return {
        ...f,
        notes: children.filter((c) => c.object === 'note').length,
        folders: children.filter((c) => c.object === 'folder').length,
      };
    });
}

/** The app for this process's environment. */
export function createAppFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): App {
  const result = loadServerConfig(env);
  return createApp({ config: result.ok ? result.config : { problems: result.problems } });
}
